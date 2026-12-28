import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { inspect, promisify } from 'node:util';
import pg from 'pg';
import { CLOUDINARY } from './cloudinary.js';
import { startOutside, type SentEmail } from './outside.js';
import { deliverCapture, RAZORPAY_KEYS, type FakeRazorpay } from './razorpay.js';

// Runs the real API and the real worker, as two processes, and walks through them over HTTP.
// Everything is made for the run and thrown away after it: a new database in the local Postgres
// (docker compose must be up), a Redis container, and a fake outside world (outside.ts). It never
// touches the dev database or Redis, and never reads .env.
//
//   npm run smoke:e
//
// Not Vitest: these are the pieces its tests replace or call directly, such as the worker's
// schedules, the Resend client and starting up from environment variables.

const run = promisify(execFile);
const ADMIN_URL =
  process.env['SMOKE_POSTGRES_URL'] ?? 'postgresql://rentflo:rentflo@localhost:5433/postgres';
export const APP_URL = 'http://localhost:5173';
export const OWNER = { email: 'owner@example.com', password: 'the owner of the smoke run' };

export interface Answer {
  status: number;
  // The scripts read whatever they expect; a wrong shape shows up as a failed check.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  headers: Headers;
}

// Somebody using the app: their access token, their refresh cookie and their own IP address, so
// one person's wrong passwords don't use up the others' tries.
export class Person {
  private static count = 0;
  accessToken: string | null = null;
  cookie: string | null = null;
  readonly ip: string;

  constructor(
    private readonly baseUrl: string,
    ip?: string,
    private readonly origin = APP_URL,
  ) {
    Person.count += 1;
    this.ip = ip ?? `198.51.100.${Person.count}`;
  }

  async call(method: string, path: string, body?: object): Promise<Answer> {
    const res = await fetch(`${this.baseUrl}/api/v1${path}`, {
      method,
      headers: {
        Origin: this.origin,
        'X-Forwarded-For': this.ip,
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(this.accessToken !== null && { Authorization: `Bearer ${this.accessToken}` }),
        ...(this.cookie !== null && { Cookie: this.cookie }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const cookie = res.headers.getSetCookie()[0]?.split(';')[0];
    if (cookie !== undefined) {
      this.cookie = cookie.endsWith('=') ? null : cookie;
    }
    const isJson = res.headers.get('content-type')?.includes('json') ?? false;
    const parsed: unknown = isJson ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: parsed, headers: res.headers };
  }

  get = (path: string) => this.call('GET', path);
  post = (path: string, body: object = {}) => this.call('POST', path, body);
  patch = (path: string, body: object) => this.call('PATCH', path, body);

  // Keeps the token of any answer that logs somebody in.
  async logIn(path: '/auth/login' | '/auth/invite/accept' | '/auth/refresh', body: object = {}) {
    const res = await this.post(path, body);
    if (res.status === 200) {
      this.accessToken = res.body.accessToken;
    }
    return res;
  }
}

export interface Smoke {
  person: (ip?: string) => Person;
  check: (what: string, ok: boolean, details?: unknown) => void;
  // Fails the run at once: later steps would make no sense without this one.
  must: (what: string, answer: Answer, status: number) => Answer['body'];
  emails: SentEmail[];
  // Where our fake of another company's address answers: for what a browser would ask it itself.
  outside: (url: string) => string;
  // Waits for the worker to send an email like this, and returns it.
  waitForEmail: (to: string, subject: RegExp) => Promise<SentEmail>;
  sql: (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>;
  restartWorker: () => Promise<void>;
  // What the two processes have written so far.
  logs: () => { server: string; worker: string };
  // Razorpay's side of a payment, and its message to us that one was captured.
  razorpay: FakeRazorpay;
  captured: (attempt: ReturnType<FakeRazorpay['attempt']>) => Promise<void>;
  apiPort: number;
  // Something to undo when the run is over, whatever happened.
  atTheEnd: (undo: () => Promise<unknown>) => void;
  // From now on this company accepts requests and never answers, or answers again.
  silence: (host: string, silent: boolean) => void;
  // Freezes this run's own Redis where it is, as if its machine hung, or lets it go on.
  freezeRedis: (frozen: boolean) => Promise<unknown>;
  today: string; // in `timezone`
  timezone: string; // one where it's between 09:00 and 23:00 now, so the daily emails run
}

export function linkToken(email: SentEmail): string {
  const token = /#token=([A-Za-z0-9_-]{43})/.exec(email.text)?.[1];
  if (token === undefined) {
    throw new Error(`No link in "${email.subject}"`);
  }
  return token;
}

export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function daytimeZone(): string {
  const zones = ['Asia/Kolkata', 'Pacific/Auckland', 'America/New_York', 'Europe/London'];
  const hourIn = (timeZone: string) =>
    Number(
      new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', hourCycle: 'h23' }).format(),
    );
  return zones.find((zone) => hourIn(zone) >= 9 && hourIn(zone) < 23) ?? 'America/Los_Angeles';
}

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until<T>(what: string, find: () => Promise<T | undefined> | T | undefined) {
  for (const end = Date.now() + 45_000; Date.now() < end; await pause(100)) {
    const found = await find();
    if (found !== undefined) return found;
  }
  throw new Error(`Waited 45 seconds for ${what}`);
}

export interface SmokeOptions {
  // Start with eight months of a landlord's life (npm run db:demo) instead of an empty app. The
  // Owner's password is everybody's.
  demo?: boolean;
  // Where the app is, when the run opens it in a browser.
  appUrl?: string;
}

export async function smoke(
  group: string,
  script: (s: Smoke) => Promise<void>,
  { demo = false, appUrl = APP_URL }: SmokeOptions = {},
): Promise<void> {
  const started = Date.now();
  const cleanups: (() => Promise<unknown> | unknown)[] = [];
  let cleaned: Promise<void> | null = null;
  const cleanUp = () =>
    (cleaned ??= (async () => {
      for (const undo of cleanups.reverse()) {
        try {
          await undo();
        } catch (err) {
          console.error('Clean-up:', err instanceof Error ? err.message : err);
        }
      }
    })());
  process.once('SIGINT', () => void cleanUp().then(() => process.exit(130)));

  let passed = 0;
  let failed = 0;
  const check: Smoke['check'] = (what, ok, details) => {
    if (ok) passed += 1;
    else failed += 1;
    console.log(`${ok ? 'pass' : 'FAIL'}  ${what}`);
    if (!ok && details !== undefined) console.log(`      ${JSON.stringify(details)}`);
  };
  const logs: Record<string, string> = {};

  try {
    const name = `rentflo_smoke_${randomBytes(4).toString('hex')}_test`;
    const outside = await startOutside();
    cleanups.push(() => outside.close());

    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    cleanups.push(() => admin.end());
    await admin.query(`CREATE DATABASE ${name}`);
    cleanups.push(() => admin.query(`DROP DATABASE ${name} WITH (FORCE)`));
    const databaseUrl = new URL(ADMIN_URL);
    databaseUrl.pathname = `/${name}`;

    await run('docker', ['run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::6379', 'redis:7']);
    cleanups.push(() => run('docker', ['stop', '-t', '1', name]));
    const { stdout } = await run('docker', ['port', name, '6379/tcp']);
    const redisPort = stdout.trim().split(':').at(-1);

    // Written out in full: nothing comes from this shell except PATH and HOME, or from .env.
    const core = {
      PATH: process.env['PATH'],
      HOME: process.env['HOME'],
      DOTENV_CONFIG_PATH: '/dev/null',
      NODE_ENV: 'development',
      DATABASE_URL: databaseUrl.href,
      REDIS_URL: `redis://localhost:${redisPort}`,
      SMOKE_OUTSIDE_URL: outside.url,
      APP_URL: appUrl,
      // Through the real Resend client, to the fake Resend.
      SEND_REAL_EMAILS: 'true',
      RESEND_API_KEY: 'smoke-not-a-key',
      EMAIL_FROM: 'RentFlo <smoke@example.com>',
      ...RAZORPAY_KEYS,
    };
    const webhookSecret = randomBytes(32).toString('hex');
    const apiOnly = {
      TRUST_PROXY: '1',
      CORS_ORIGIN: appUrl,
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
      RAZORPAY_WEBHOOK_SECRET: webhookSecret,
      ...CLOUDINARY,
    };
    await run('npx', ['--no-install', 'prisma', 'migrate', 'deploy'], { env: core });
    const first = demo ? 'src/demo/run.ts' : 'prisma/seed.ts';
    await run(process.execPath, ['--import', 'tsx', first], {
      env: {
        ...core,
        ...(demo && { ...apiOnly, DEMO_PASSWORD: OWNER.password }),
        OWNER_EMAIL: OWNER.email,
        OWNER_NAME: 'Smoke Owner',
        OWNER_PASSWORD: OWNER.password,
        BUSINESS_NAME: 'Smoke Properties',
        BUSINESS_ADDRESS: '1 Test Road, Pune',
      },
    });

    const start = async (what: 'server' | 'worker', env: NodeJS.ProcessEnv, ready: string) => {
      const child: ChildProcess = spawn(
        process.execPath,
        ['--import', 'tsx', '--import', './src/smoke/preload.ts', `src/${what}.ts`],
        { env, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      logs[what] = '';
      const collect = (chunk: Buffer) => (logs[what] += chunk.toString());
      child.stdout!.on('data', collect);
      child.stderr!.on('data', collect);
      const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
      const stop = () => {
        child.kill('SIGTERM');
        return exited;
      };
      cleanups.push(stop);
      await until(`the ${what} to start`, () => {
        if (child.exitCode !== null) throw new Error(`The ${what} stopped:\n${logs[what]}`);
        return logs[what]!.includes(ready) ? true : undefined;
      });
      return stop;
    };
    // Only now: a port picked earlier could be taken by another smoke's Redis in the meantime.
    const port = await freePort();
    const apiEnv = { ...core, ...apiOnly, PORT: String(port) };
    const stopServer = await start('server', apiEnv, 'API listening');
    let stopWorker = await start('worker', core, 'Worker started');

    const db = new pg.Client({ connectionString: databaseUrl.href });
    await db.connect();
    cleanups.push(() => db.end());

    const timezone = daytimeZone();
    await script({
      person: (ip) => new Person(`http://localhost:${port}`, ip, appUrl),
      check,
      must(what, answer, status) {
        check(what, answer.status === status, { status: answer.status, body: answer.body });
        if (answer.status !== status) throw new Error('Stopped: the next steps need this one.');
        return answer.body;
      },
      emails: outside.emails,
      outside: (url) => url.replace('https://', `${outside.url}/`),
      waitForEmail: (to, subject) =>
        until(`an email to ${to} about ${subject}`, () =>
          outside.emails.findLast((email) => email.to === to && subject.test(email.subject)),
        ),
      sql: async (text, values) => (await db.query(text, values)).rows,
      restartWorker: async () => {
        check('the worker stops cleanly', (await stopWorker()) === 0);
        stopWorker = await start('worker', core, 'Worker started');
      },
      razorpay: outside.razorpay,
      captured: (attempt) => deliverCapture(`http://localhost:${port}`, webhookSecret, attempt),
      apiPort: port,
      atTheEnd: (undo) => cleanups.push(undo),
      logs: () => ({ server: logs['server'] ?? '', worker: logs['worker'] ?? '' }),
      silence: (host, silent) => {
        if (silent) outside.silent.add(host);
        else outside.silent.delete(host);
      },
      freezeRedis: (frozen) => run('docker', [frozen ? 'pause' : 'unpause', name]),
      timezone,
      today: new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(),
    });

    check('nothing asked the outside world for something unexpected', !outside.unexpected.length, [
      ...outside.unexpected,
    ]);
    check('the worker stops cleanly', (await stopWorker()) === 0);
    check('the API stops cleanly', (await stopServer()) === 0);
  } catch (err) {
    check('the script reached its end', false, inspect(err));
  } finally {
    await cleanUp();
  }

  if (failed > 0) {
    for (const [what, text] of Object.entries(logs)) {
      console.log(`\n── last lines of the ${what} ──\n${text.split('\n').slice(-25).join('\n')}`);
    }
  }
  const seconds = Math.round((Date.now() - started) / 1000);
  console.log(`\nSmoke ${group}: ${passed} passed, ${failed} failed (${seconds} s)`);
  process.exitCode = failed > 0 ? 1 : 0;
}
