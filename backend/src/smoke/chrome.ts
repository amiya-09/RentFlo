import { spawn } from 'node:child_process';
import { setMaxListeners } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Headless Chrome, driven over its DevTools protocol (CDP) with Node's own WebSocket, so the
// screens can be checked in a real browser without a new library. Only what the smoke scripts need.
//
// Its profile is a new folder that is thrown away: nothing of the real browser is seen or changed.

const PLACES = [
  process.env['CHROME_PATH'],
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

type Params = Record<string, unknown>;
// What Chrome sends is read by whoever listens for it; a wrong shape shows up as a failed check.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Event = any;

export interface SentRequest {
  method: string;
  url: string;
  body: string;
  referer: string | null;
}

// One browser profile in one tab, as one person's own browser.
export class Tab {
  private static readonly ANSWER_MS = 30_000;
  private next = 0;
  private readonly waiting = new Map<number, (answer: Event) => void>();
  private readonly listeners = new Map<string, ((event: Event) => unknown)[]>();
  // Everything the page complained about: console errors, exceptions, and what the
  // Content-Security-Policy refused.
  readonly problems: string[] = [];
  readonly requests: SentRequest[] = [];

  private constructor(
    private readonly socket: WebSocket,
    private readonly sessionId: string,
    readonly profile: string,
  ) {}

  static async open(socket: WebSocket, sessionId: string, profile: string): Promise<Tab> {
    const tab = new Tab(socket, sessionId, profile);
    socket.addEventListener('message', ({ data }) => tab.receive(JSON.parse(String(data))));
    tab.on('Runtime.exceptionThrown', ({ exceptionDetails: { exception, text } }) =>
      tab.problems.push(`exception: ${exception?.description ?? text}`),
    );
    tab.on('Runtime.consoleAPICalled', ({ type, args }) => {
      if (type === 'error' || type === 'warning') {
        const words = args.map((arg: Event) => arg.value ?? arg.description).join(' ');
        tab.problems.push(`console.${type}: ${words}`);
      }
    });
    tab.on('Log.entryAdded', ({ entry }) => {
      if (entry.level === 'error') tab.problems.push(`${entry.source}: ${entry.text}`);
    });
    tab.on('Network.requestWillBeSent', ({ request }) =>
      tab.requests.push({
        method: request.method,
        url: request.url + (request.urlFragment ?? ''),
        body: request.postData ?? '',
        referer: request.headers['Referer'] ?? null,
      }),
    );
    for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await tab.send(`${domain}.enable`);
    // Several tabs are open at once, and each must act as if it were the one in front.
    await tab.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    return tab;
  }

  private receive(message: Event): void {
    if (message.sessionId !== this.sessionId) return;
    if (message.id !== undefined) {
      this.waiting.get(message.id)?.(message);
      this.waiting.delete(message.id);
      return;
    }
    for (const listener of this.listeners.get(message.method) ?? []) void listener(message.params);
  }

  on(method: string, listener: (event: Event) => unknown): void {
    this.listeners.set(method, [...(this.listeners.get(method) ?? []), listener]);
  }

  send(method: string, params: Params = {}): Promise<Event> {
    const id = (this.next += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Chrome didn't answer ${method}`)),
        Tab.ANSWER_MS,
      );
      this.waiting.set(id, ({ result, error }) => {
        clearTimeout(timer);
        if (error === undefined) resolve(result);
        else reject(new Error(`Chrome refused ${method}: ${error.message}`));
      });
      this.socket.send(JSON.stringify({ id, sessionId: this.sessionId, method, params }));
    });
  }

  // Runs in the page, and returns its JSON.
  async run<T = Event>(code: string): Promise<T> {
    const { result, exceptionDetails } = await this.send('Runtime.evaluate', {
      expression: code,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true, // as a real click: without it, a pop-up is blocked
    });
    if (exceptionDetails !== undefined) {
      throw new Error(`In the page: ${exceptionDetails.exception?.description ?? code}`);
    }
    return result.value as T;
  }

  async size(width: number, height: number): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: width < 700 ? 2 : 1,
      mobile: width < 700,
    });
  }

  // Loads the address as if it were typed in: a new page, with nothing kept in memory.
  async go(url: string): Promise<void> {
    await this.send('Page.navigate', { url: 'about:blank' });
    await this.send('Page.navigate', { url });
  }

  async until<T>(what: string, code: string, ms = 12_000): Promise<T> {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
      // The page may be between two addresses.
      const found = await this.run<T>(code).catch(() => undefined);
      if (found) return found;
    }
    const seen = await this.run<string>('document.body?.innerText ?? ""').catch(() => '');
    throw new Error(`Waited for ${what}. The page says:\n${seen.slice(0, 1500)}`);
  }

  // Waits until the text can be read on the page.
  see(text: string, ms?: number): Promise<unknown> {
    return this.until(
      `"${text}"`,
      `(document.body.innerText + ' ' + document.title).replace(/\\s+/g, ' ').includes(${JSON.stringify(text)})`,
      ms,
    );
  }

  // Clicks a button or link by its name, as a person would: the middle of what is on screen.
  // The page can move the button between finding it and clicking, when an answer arrives and adds a
  // line above it. So it's checked that the button got the click; if not, once more.
  async click(name: string): Promise<void> {
    for (let tries = 0; tries < 5; tries++) {
      const at = await this.until<{ x: number; y: number }>(
        `a button or link "${name}"`,
        `(() => {
          const named = (el) => (el?.getAttribute('aria-label') ?? el?.textContent ?? '').replace(/\\s+/g, ' ').trim();
          const el = [...document.querySelectorAll('button, a, [role=button]')]
            .find((el) => named(el) === ${JSON.stringify(name)} && !el.disabled && el.getClientRects().length > 0);
          if (el === undefined) return null;
          window.clickMissed = true;
          document.addEventListener('click', ({ target }) => {
            if (named(target.closest('button, a, [role=button]')) === ${JSON.stringify(name)}) window.clickMissed = false;
          }, { once: true, capture: true });
          el.scrollIntoView({ block: 'center' });
          const box = el.getBoundingClientRect();
          return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        })()`,
      );
      const mouse = { ...at, button: 'left', clickCount: 1 };
      await this.send('Input.dispatchMouseEvent', { ...mouse, type: 'mousePressed' });
      await this.send('Input.dispatchMouseEvent', { ...mouse, type: 'mouseReleased' });
      // On a page that the click has just loaded there's no such mark: it hit.
      if ((await this.run('window.clickMissed === true').catch(() => false)) !== true) return;
    }
    throw new Error(`"${name}" moved away from every click`);
  }

  // Puts the text in the field with that label, in place of what's there.
  async fill(label: string, text: string): Promise<void> {
    await this.until(
      `a field "${label}"`,
      `(() => {
        const found = [...document.querySelectorAll('label')].find((el) => el.textContent.trim() === ${JSON.stringify(label)});
        const field = found?.control;
        if (!field || field.disabled) return false;
        field.focus();
        field.select?.();
        return true;
      })()`,
    );
    if (text === '') await this.press('Backspace');
    else await this.send('Input.insertText', { text });
  }

  async press(key: 'Tab' | 'Enter' | 'Escape' | 'Backspace' | ' ', shift = false): Promise<void> {
    const codes = { Tab: 9, Enter: 13, Escape: 27, Backspace: 8, ' ': 32 };
    const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
    const event = {
      key,
      code: key === ' ' ? 'Space' : key,
      windowsVirtualKeyCode: codes[key],
      modifiers: shift ? 8 : 0,
    };
    await this.send('Input.dispatchKeyEvent', {
      ...event,
      type: text === undefined ? 'rawKeyDown' : 'keyDown',
      ...(text !== undefined && { text }),
    });
    await this.send('Input.dispatchKeyEvent', { ...event, type: 'keyUp' });
  }

  async picture(file: string): Promise<void> {
    const { cssContentSize } = await this.send('Page.getLayoutMetrics');
    const { width, height } = cssContentSize;
    const { data } = await this.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height: Math.min(height, 4000), scale: 1 },
    });
    await writeFile(file, Buffer.from(data, 'base64'));
  }
}

export interface Browser {
  // A profile of its own: no cookies or memory shared with the other tabs. `beside`: a second tab
  // in that one's browser instead.
  person: (beside?: Tab) => Promise<Tab>;
  close: () => Promise<void>;
}

export async function startChrome(flags: string[] = []): Promise<Browser> {
  const path = PLACES.find((place) => place !== undefined && existsSync(place));
  if (path === undefined) {
    throw new Error('No Chrome found. Set CHROME_PATH to where it is.');
  }
  const profile = await mkdtemp(join(tmpdir(), 'rentflo-chrome-'));
  const chrome = spawn(
    path,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--disable-background-networking',
      '--hide-scrollbars',
      ...flags,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const address = await new Promise<string>((resolve, reject) => {
    let said = '';
    chrome.stderr.on('data', (chunk: Buffer) => {
      said += chunk.toString();
      const found = /DevTools listening on (ws:\S+)/.exec(said)?.[1];
      if (found !== undefined) resolve(found);
    });
    chrome.once('exit', () => reject(new Error(`Chrome stopped:\n${said}`)));
  });
  const socket = new WebSocket(address);
  setMaxListeners(0, socket); // every tab listens to it
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('Chrome refused the connection')), {
      once: true,
    });
  });
  // Messages about the browser itself have no session.
  let next = 1_000_000;
  const ask = (method: string, params: Params = {}) =>
    new Promise<Event>((resolve) => {
      const id = (next += 1);
      const answer = ({ data }: MessageEvent) => {
        const message = JSON.parse(String(data)) as Event;
        if (message.id !== id || message.sessionId !== undefined) return;
        socket.removeEventListener('message', answer);
        resolve(message.result);
      };
      socket.addEventListener('message', answer);
      socket.send(JSON.stringify({ id, method, params }));
    });

  return {
    async person(beside) {
      const browserContextId: string =
        beside?.profile ?? (await ask('Target.createBrowserContext')).browserContextId;
      const { targetId } = await ask('Target.createTarget', {
        url: 'about:blank',
        browserContextId,
      });
      const { sessionId } = await ask('Target.attachToTarget', { targetId, flatten: true });
      return Tab.open(socket, sessionId, browserContextId);
    },
    async close() {
      const gone = new Promise((resolve) => chrome.once('exit', resolve));
      chrome.kill('SIGTERM');
      await gone;
      // Chrome starts Google's updater, which keeps this pipe open and stays. Waiting for its end
      // would keep this script running for ever.
      chrome.stderr.destroy();
      await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
