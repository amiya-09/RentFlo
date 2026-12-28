import { join } from 'node:path';
import type { Tab } from './chrome.js';
import type { Smoke } from './harness.js';
import { checkoutSignature } from './razorpay.js';

// Somebody at a browser: their tab, with Razorpay's window played by a stand-in, and with answers
// of the API that can be replaced or lost on the way. For group J.

// Stands in for https://checkout.razorpay.com/v1/checkout.js. Like the real one, it opens its own
// frame as soon as it runs, and lays its window over the page. What somebody does in the window is
// done from outside, through `standIn`.
const STAND_IN_SCRIPT = `(() => {
  const frame = () => {
    const el = document.createElement('iframe');
    el.src = 'https://api.razorpay.com/v1/checkout/public';
    el.title = 'Razorpay';
    return el;
  };
  const first = frame();
  first.style.display = 'none';
  document.body.append(first);
  window.Razorpay = class {
    constructor(options) { this.options = options; window.standIn = this; }
    on(event, handler) { this.failed = handler; }
    open() {
      this.box = document.createElement('div');
      this.box.className = 'razorpay-container';
      this.box.style.cssText = 'position:fixed;inset:0;z-index:99;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center';
      const el = frame();
      el.style.cssText = 'width:min(340px,92vw);height:300px;border:0;border-radius:8px;background:#fff';
      this.box.append(el);
      document.body.append(this.box);
    }
    gone() { this.box.remove(); }
    close() { this.gone(); this.options.modal.ondismiss(); }
    decline(description) { this.failed({ error: { description } }); }
    pay(id, signature) {
      this.gone();
      this.options.handler({ razorpay_payment_id: id, razorpay_signature: signature });
    }
  };
})()`;
const STAND_IN_FRAME = `<!doctype html><meta charset="utf-8"><title>Razorpay</title>
<body style="font:16px system-ui;padding:24px"><b>Razorpay's window</b>
<p>A stand-in for the smoke run. The real one is Razorpay's own page.</p></body>`;

interface Reply {
  status: number;
  body: object;
  retryAfter?: number;
}
interface Rule {
  method: string;
  path: RegExp;
  // 'never sent': no connection. 'answer lost': our server did it, and its answer never came.
  reply: Reply | 'never sent' | 'answer lost';
  times: number;
}

export const refusal = (status: number, code: string, message: string, retryAfter?: number) => ({
  status,
  body: { error: { code, message } },
  ...(retryAfter !== undefined && { retryAfter }),
});

const base64 = (text: string) => Buffer.from(text).toString('base64');

export class Desk {
  script: 'loads' | 'refused' = 'loads';
  // Changes the security header the page comes with, to see what happens when it blocks something.
  policy: ((sent: string) => string) | null = null;
  private readonly rules: Rule[] = [];

  private constructor(
    readonly s: Smoke,
    readonly tab: Tab,
    readonly url: string,
  ) {}

  static async open(s: Smoke, tab: Tab, url: string): Promise<Desk> {
    const desk = new Desk(s, tab, url);
    tab.on('Fetch.requestPaused', (event) => desk.decide(event).catch(() => undefined)); // gone
    await tab.send('Fetch.enable', {
      patterns: [
        { urlPattern: 'https://*.razorpay.com/*' },
        { urlPattern: `${url}/api/*` },
        { urlPattern: `${url}/*`, resourceType: 'Document', requestStage: 'Response' },
      ],
    });
    return desk;
  }

  // Answers for the API, for the next `times` requests like this.
  instead(method: string, path: RegExp, reply: Rule['reply'], times = 1): void {
    this.rules.push({ method, path, reply, times });
  }

  // The shapes are Chrome's (its DevTools protocol, domain Fetch).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async decide(event: any): Promise<void> {
    const { requestId, request, responseStatusCode, responseHeaders, resourceType } = event;
    const { tab } = this;
    const go = (more: object = {}) => tab.send('Fetch.continueRequest', { requestId, ...more });
    const fail = (errorReason: string) => tab.send('Fetch.failRequest', { requestId, errorReason });
    const fulfil = (status: number, headers: Record<string, string>, body: string) =>
      tab.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: status,
        responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })),
        body: base64(body),
      });
    const url = new URL(request.url);

    if (url.hostname.endsWith('razorpay.com')) {
      if (url.pathname !== '/v1/checkout.js') {
        return fulfil(200, { 'Content-Type': 'text/html' }, STAND_IN_FRAME);
      }
      return this.script === 'refused'
        ? fail('ConnectionRefused')
        : fulfil(200, { 'Content-Type': 'text/javascript' }, STAND_IN_SCRIPT);
    }
    if (resourceType === 'Document') {
      const sent = Object.fromEntries(
        (responseHeaders as { name: string; value: string }[]).map((h) => [
          h.name.toLowerCase(),
          h.value,
        ]),
      );
      const csp = sent['content-security-policy'];
      if (this.policy === null || csp === undefined) return go();
      const { body } = await tab.send('Fetch.getResponseBody', { requestId });
      const html = Buffer.from(body, 'base64').toString();
      return fulfil(
        responseStatusCode,
        { 'Content-Type': 'text/html', 'Content-Security-Policy': this.policy(csp) },
        html,
      );
    }
    if (responseStatusCode !== undefined) return fail('ConnectionReset'); // 'answer lost'
    const rule = this.rules.find(
      ({ method, path, times }) =>
        times > 0 && method === request.method && path.test(url.pathname),
    );
    if (rule === undefined) return go();
    rule.times -= 1;
    if (rule.reply === 'never sent') return fail('ConnectionRefused');
    if (rule.reply === 'answer lost') return go({ interceptResponse: true });
    const { status, body, retryAfter } = rule.reply;
    return fulfil(
      status,
      {
        'Content-Type': 'application/json',
        ...(retryAfter !== undefined && { 'Retry-After': String(retryAfter) }),
      },
      JSON.stringify(body),
    );
  }

  go = (path: string) => this.tab.go(this.url + path);
  path = () => this.tab.run<string>('location.pathname + location.search + location.hash');

  async logIn(email: string, password: string, then: string): Promise<void> {
    await this.tab.fill('Email', email);
    await this.tab.fill('Password', password);
    await this.tab.click('Log in');
    await this.tab.see(then);
  }

  // ── In Razorpay's window ──

  windowOpens = () =>
    this.tab.until("Razorpay's window", "!!document.querySelector('.razorpay-container')");

  // Pays in it. `signature`: one that isn't Razorpay's.
  async paysInWindow(
    how: Parameters<Smoke['razorpay']['attempt']>[1] & { signature?: string } = {},
  ) {
    const { signature, ...attempt } = how;
    const orderId = await this.tab.run<string>('standIn.options.order_id');
    const made = this.s.razorpay.attempt(orderId, attempt);
    const proof = signature ?? checkoutSignature(orderId, made.id);
    await this.tab.run(`standIn.pay(${JSON.stringify(made.id)}, ${JSON.stringify(proof)})`);
    return made;
  }

  // Whether Razorpay's script, or anything it left, is still in this page.
  razorpayIsGone = () =>
    this.tab.run<boolean>(
      `window.Razorpay === undefined && window.standIn === undefined
        && !document.querySelector('script[src*="razorpay"], iframe')`,
    );
}

// ── Pictures ──

export const PHONE = { width: 360, height: 740 };
export const DESKTOP = { width: 1280, height: 800 };

interface Picture {
  group: string;
  title: string;
  files: string[];
}

// Pictures of the screens, each taken only after it was looked over: nothing in the console, nothing
// refused by the security header, nothing wider than the screen, and a name on every control.
export class Album {
  readonly pictures: Picture[] = [];

  constructor(
    private readonly s: Smoke,
    private readonly folder: string,
  ) {}

  async take(
    { tab }: Desk,
    group: string,
    title: string,
    { sizes = [PHONE, DESKTOP], mayComplain = false } = {},
  ): Promise<void> {
    const wrong: string[] = [];
    // "Failed to load resource": Chrome's own line for every refusal of our API, asked for or not.
    const complaints = tab.problems.filter((line) => !line.includes('Failed to load resource'));
    if (!mayComplain) wrong.push(...complaints);
    tab.problems.length = 0;

    const { nodes } = await tab.send('Accessibility.getFullAXTree');
    let headings = 0;
    for (const { ignored, role, name, properties = [] } of nodes) {
      if (ignored) continue;
      if (['button', 'link', 'textbox', 'combobox', 'checkbox', 'Iframe'].includes(role?.value)) {
        if (!name?.value) wrong.push(`a ${role.value} without a name`);
      }
      const level = properties.find((p: { name: string }) => p.name === 'level')?.value.value;
      if (role?.value === 'heading' && level === 1) headings += 1;
    }
    if (headings !== 1) wrong.push(`${headings} main headings`);

    const number = String(this.pictures.length + 1).padStart(2, '0');
    const picture: Picture = { group, title, files: [] };
    this.pictures.push(picture);
    for (const { width, height } of sizes) {
      await tab.size(width, height);
      await tab.run(
        'document.fonts.ready.then(() => new Promise((done) => setTimeout(done, 100)))',
      );
      const wide = await tab.run<number>('document.documentElement.scrollWidth');
      if (wide > width) wrong.push(`${wide} px wide on a screen of ${width}`);
      const file = `${number}-${width}.png`;
      await tab.picture(join(this.folder, file));
      picture.files.push(file);
    }
    this.s.check(`screen: ${title}`, wrong.length === 0, wrong);
  }

  html(): string {
    const text = (words: string) => words.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    const groups = [...new Set(this.pictures.map(({ group }) => group))].sort();
    const sections = groups.map((group) => {
      const figures = this.pictures
        .filter((picture) => picture.group === group)
        .map(
          ({ title, files }) =>
            `<figure><figcaption>${text(title)}</figcaption><div>${files
              .map(
                (file) =>
                  `<a href="${file}"><img loading="lazy" class="${file.endsWith('-360.png') ? 'phone' : 'desktop'}" src="${file}" alt="${text(title)}"></a>`,
              )
              .join('')}</div></figure>`,
        );
      return `<h2>${text(group)}</h2>${figures.join('\n')}`;
    });
    return `<!doctype html><html lang="en"><meta charset="utf-8"><title>RentFlo, group J</title>
<meta name="viewport" content="width=device-width"><style>
body{font:16px system-ui;margin:24px auto;max-width:1180px;padding:0 16px;color:#111;background:#f4f4f5}
figure{margin:0 0 32px;padding:16px;background:#fff;border-radius:12px}
figcaption{font-weight:600;margin-bottom:12px}
figure div{display:flex;gap:16px;align-items:flex-start;flex-wrap:wrap}
img{border:1px solid #d4d4d8;border-radius:8px;display:block}
.phone{width:270px}.desktop{width:min(820px,100%)}
</style><h1>RentFlo, group J: every screen</h1>
<p>Real API and worker, demo data, the built app behind the deploy Caddyfile, headless Chrome.
Razorpay is a stand-in. Left: a 360 px phone. Right: 1280 px.</p>
${sections.join('\n')}</html>`;
  }
}
