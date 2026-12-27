import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { freePort, Person, until, type Answer } from './harness.js';

// Group I: the real images and the real deploy/compose.yml, started on this machine under a name
// of their own, and thrown away afterwards. Nothing is deployed. The first run builds the images
// (a minute or two); later ones are faster.
//
//   npm run smoke:i
//
// Everything in its settings is made up, and the containers can't reach Resend, Razorpay or
// Cloudinary (extra_hosts points their names at the container itself).

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '../../..');
const BACKEND = resolve(ROOT, 'backend');
const name = `rentflo-smoke-${randomBytes(3).toString('hex')}`;
const folder = mkdtempSync(join(tmpdir(), `${name}-`));
const secret = () => randomBytes(24).toString('hex');
const OWNER = { email: 'owner@example.com', password: 'the owner of the smoke run' };
const APP = ['api', 'worker'];
const ALL = ['postgres', 'redis', 'api', 'worker', 'web', 'backup'];

let passed = 0;
let failed = 0;
function check(what: string, ok: boolean, details?: unknown): void {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? 'pass' : 'FAIL'}  ${what}`);
  if (!ok && details !== undefined) console.log(`      ${JSON.stringify(details)}`);
}
function must(what: string, answer: Answer, status: number): Answer['body'] {
  check(what, answer.status === status, { status: answer.status, body: answer.body });
  if (answer.status !== status) throw new Error('Stopped: the next steps need this one.');
  return answer.body;
}

// ── The settings of this run ──

const [httpPort, httpsPort] = [await freePort(), await freePort()];
const settings = {
  DOMAIN: 'localhost',
  HTTP_PORT: String(httpPort),
  HTTPS_PORT: String(httpsPort),
  POSTGRES_PASSWORD: secret(),
  JWT_ACCESS_SECRET: secret(),
  RAZORPAY_KEY_ID: 'rzp_test_smoke',
  RAZORPAY_KEY_SECRET: secret(),
  RAZORPAY_WEBHOOK_SECRET: secret(),
  RESEND_API_KEY: secret(),
  EMAIL_FROM: 'RentFlo <smoke@example.com>',
};
const envFile = join(folder, 'settings');
writeFileSync(
  envFile,
  Object.entries(settings)
    .map(([key, value]) => `${key}=${value}\n`)
    .join(''),
);
const nowhere = {
  extra_hosts: ['api.resend.com', 'api.razorpay.com', 'api.cloudinary.com'].map(
    (host) => `${host}:127.0.0.1`,
  ),
};
// Compose reads JSON as well as YAML. Images of this run's own, so yours keep their names.
const backendImage = `${name}-backend`;
const overrides = join(folder, 'overrides.json');
writeFileSync(
  overrides,
  JSON.stringify({
    services: {
      migrate: { image: backendImage },
      api: { image: backendImage, ...nowhere },
      worker: { image: backendImage, ...nowhere },
      web: { image: `${name}-web` },
    },
  }),
);
const brokenMigration = join(folder, 'broken.json');
writeFileSync(brokenMigration, JSON.stringify({ services: { migrate: { command: ['false'] } } }));

// Nothing from this shell but what Docker needs, so no setting of yours can slip in.
const env = { PATH: process.env['PATH'], HOME: process.env['HOME'] };
const MB = 1024 * 1024;
function docker(...args: string[]) {
  return run('docker', args, { env, maxBuffer: 50 * MB });
}
function composeIn(project: string, extra: string[], ...args: string[]) {
  const files = [join(ROOT, 'deploy/compose.yml'), overrides, ...extra];
  return docker(
    ...['compose', '--env-file', envFile, '-p', project],
    ...files.flatMap((file) => ['-f', file]),
    ...args,
  );
}
const compose = (...args: string[]) => composeIn(name, [], ...args);
const inside = async (service: string, ...command: string[]) =>
  (await compose('exec', '-T', service, ...command)).stdout.trim();
const sql = (database: string, text: string) =>
  inside('postgres', 'psql', '-U', 'rentflo', '-d', database, '-Atc', text);
const containerOf = (service: string) => `${name}-${service}-1`;
const inspect = async (service: string, what: string) =>
  (await docker('inspect', '-f', `{{${what}}}`, containerOf(service))).stdout.trim();
// What a command that has to fail said, or null when it didn't fail.
const failure = (work: Promise<unknown>): Promise<string | null> =>
  work.then(
    () => null,
    (err: { stdout?: string; stderr?: string }) => `${err.stdout}${err.stderr}`,
  );

// ── What it checks ──

// A file like a forgotten .env, next to the real one: it mustn't get into the image.
const canary = secret();
const canaryFile = join(BACKEND, `.env.${name}`);

async function images(): Promise<void> {
  writeFileSync(canaryFile, `SECRET=${canary}\n`);
  await compose('build', '--quiet');

  const find = async (image: string, ...tests: string[]) =>
    (
      await docker(
        ...['run', '--rm', '--network', 'none', '--entrypoint', 'find', '-u', '0', image, '/'],
        ...['(', '-path', '/proc', '-o', '-path', '/sys', ')', '-prune', '-o'],
        ...tests,
        '-print',
      )
    ).stdout.trim();
  for (const image of [backendImage, `${name}-web`]) {
    const files = await find(image, '-name', '.env*');
    check(`no .env file in ${image.slice(name.length + 1)}`, files === '', files);
  }
  // Every layer, not only what's left at the top.
  const archive = join(folder, 'image.tar');
  await docker('save', '-o', archive, backendImage);
  const extracted = join(folder, 'layers');
  await run('mkdir', [extracted]);
  await run('tar', ['-xf', archive, '-C', extracted]);
  // Which of these files hold the text. Compressed or not, depending on how Docker stores images.
  const layersWith = async (text: string) =>
    (
      await run('bash', [
        '-c',
        `find "$0" -type f | while read -r f; do (gzip -dc "$f" 2>/dev/null || cat "$f") | grep -qa "$1" && echo "$f"; done; true`,
        extracted,
        text,
      ])
    ).stdout;
  const [stray, code] = await Promise.all([
    layersWith(canary),
    layersWith('RentFlo never uses live keys'), // in our own code: shows the search works
  ]);
  check('a stray .env beside the code is in no layer', stray === '' && code !== '', {
    stray,
    code,
  });
  const extras = await find(
    backendImage,
    ...['-path', '/app/dist/*', '(', '-name', '*.test.*', '-o', '-name', 'smoke', '-o'],
    ...['-name', 'demo', ')'],
  );
  check('no tests, smoke scripts or demo data in the image', extras === '', extras);
  const { stdout: baked } = await docker(
    ...['inspect', '-f', '{{json .Config.Env}}', backendImage],
  );
  check('no setting baked in but NODE_ENV', !/SECRET|KEY|PASSWORD|URL/.test(baked), baked);
}

async function start(): Promise<void> {
  // Its own copy, whose migration fails.
  const other = `${name}-broken`;
  try {
    const said = await failure(composeIn(other, [brokenMigration], 'up', '-d', 'api', 'worker'));
    const { stdout } = await composeIn(other, [brokenMigration], 'ps', '-q', ...APP);
    check('a failed migration: neither the API nor the worker starts', said !== null && !stdout, {
      said,
      stdout,
    });
  } finally {
    await composeIn(other, [brokenMigration], 'down', '-v', '-t', '1');
  }

  await compose('up', '-d', '--wait');
  check('everything starts, and is healthy', true);
  const finished = Date.parse(await inspect('migrate', '.State.FinishedAt'));
  for (const service of APP) {
    const started = Date.parse(await inspect(service, '.State.StartedAt'));
    check(`the migrations were finished before the ${service} started`, finished <= started);
  }
  for (const service of ALL) {
    const uid = await inside(service, 'id', '-u');
    check(`${service} doesn't run as root`, uid !== '0', uid);
  }
  const cannotWrite = await failure(inside('api', 'touch', '/app/dist/changed'));
  check("the API can't change its own code", cannotWrite !== null);
  for (const service of ['postgres', 'redis']) {
    const ports = await inspect(service, 'json .HostConfig.PortBindings');
    check(`${service} can't be reached from outside`, ports === '{}' || ports === 'null', ports);
  }
  const workerEnv = await inspect('worker', 'json .Config.Env');
  check(
    'the worker is never told what signs logins or webhooks',
    !workerEnv.includes('JWT_ACCESS_SECRET') && !workerEnv.includes('WEBHOOK_SECRET'),
  );
}

async function liveKeys(): Promise<void> {
  const live = ['run', '--rm', '-T', '--no-deps', '-e', 'RAZORPAY_KEY_ID=rzp_live_smoke'];
  await Promise.all(
    APP.map(async (service) => {
      const said = await failure(compose(...live, service));
      check(
        `the ${service} refuses to start with a live Razorpay key`,
        said?.includes('RentFlo never uses live keys') ?? false,
        said,
      );
    }),
  );
}

async function useIt(): Promise<void> {
  await compose(
    ...['run', '--rm', '-T', '--no-deps', '-e', `OWNER_EMAIL=${OWNER.email}`],
    ...['-e', 'OWNER_NAME=Smoke Owner', '-e', `OWNER_PASSWORD=${OWNER.password}`],
    ...['-e', 'BUSINESS_NAME=Smoke Properties', '-e', 'BUSINESS_ADDRESS=1 Test Road, Pune'],
    ...['api', 'node', 'dist/prisma/seed.js'],
  );
  const site = `https://localhost:${httpsPort}`;
  const person = () => new Person(site, undefined, 'https://localhost');
  const owner = person();
  const login = await owner.logIn('/auth/login', OWNER);
  must('the first Owner, made from the image, logs in over HTTPS', login, 200);
  const cookie = login.headers.getSetCookie()[0] ?? '';
  check(
    'the login cookie is Secure, HttpOnly and SameSite=Strict',
    /; Secure/i.test(cookie) && /; HttpOnly/i.test(cookie) && /; SameSite=Strict/i.test(cookie),
  );
  const plain = await fetch(`http://localhost:${httpPort}/`, { redirect: 'manual' });
  const location = plain.headers.get('location') ?? '';
  check('http:// is sent on to https://', plain.status === 308 && location.startsWith('https://'));
  const page = await fetch(`${site}/leases/any-screen`);
  check(
    'any other address is the app, asked for again each time, in nobody else`s frame',
    (await page.text()).includes('<div id="root">') &&
      page.headers.get('cache-control') === 'no-cache' &&
      page.headers.get('x-frame-options') === 'DENY',
    [...page.headers],
  );

  // Two households, so one can be refused the other's invoice.
  const address = { addressLine1: '1 MG Road', city: 'Pune', state: 'MH', pincode: '411001' };
  const building = await owner.post('/buildings', { name: 'Sunrise', ...address });
  const buildingId = must('adds a building', building, 201).building.id as string;
  const floor = await owner.post(`/buildings/${buildingId}/floors`, { number: 1 });
  const floorId = must('adds a floor', floor, 201).floor.id as string;
  const month = new Date().toISOString().slice(0, 7);
  const household = async (number: string, who: string, email: string) => {
    const flat = await owner.post(`/floors/${floorId}/flats`, { number });
    const tenant = await owner.post('/tenants', { name: who, email, sendInvite: false });
    // No inbox to open an invite from: the Owner's password, for the smoke run only.
    await sql(
      'rentflo',
      `UPDATE "User" SET "passwordHash" = (SELECT "passwordHash" FROM "User" WHERE role = 'OWNER')
       WHERE email = '${email}'`,
    );
    const lease = await owner.post('/leases', {
      flatId: must(`adds flat ${number}`, flat, 201).flat.id,
      primaryTenantId: must(`adds ${who}`, tenant, 201).tenant.id,
      startDate: `${month}-01`,
      endDate: `${Number(month.slice(0, 4)) + 1}-12-31`,
      monthlyRentPaise: 1_500_000,
      depositPaise: 3_000_000,
    });
    const leaseId = must('drafts a lease', lease, 201).lease.id as string;
    must('activates it', await owner.post(`/leases/${leaseId}/activate`), 200);
    const invoices = await owner.get(`/invoices?leaseId=${leaseId}&type=DEPOSIT`);
    const me = person();
    must(`${who} logs in`, await me.logIn('/auth/login', { ...OWNER, email }), 200);
    return { me, invoiceId: invoices.body.items[0].id as string };
  };
  const asha = await household('101', 'आशा Rao', 'asha@example.com');
  const dev = await household('102', 'Dev Shah', 'dev@example.com');
  const isPdf = ({ status, body }: Answer) =>
    status === 200 && Buffer.isBuffer(body) && body.subarray(0, 5).toString() === '%PDF-';
  const mine = `/me/invoices/${asha.invoiceId}/pdf`;
  check(
    'the Owner downloads an invoice, with a Hindi name in it',
    isPdf(await owner.get(`/invoices/${asha.invoiceId}/pdf`)),
  );
  check('so does the tenant it belongs to', isPdf(await asha.me.get(mine)));
  check('the other household is refused it', (await dev.me.get(mine)).status === 404);
  const asOwner = await dev.me.get(`/invoices/${asha.invoiceId}/pdf`);
  check("and the Owner's address for it", asOwner.status === 403, asOwner.status);

  // Caddy reports the real visitor, whatever address they claim: the claimed ones would each
  // get tries of their own.
  const guesses: number[] = [];
  for (let i = 0; i < 25 && guesses.at(-1) !== 429; i += 1) {
    const wrong = { email: `nobody${i}@example.com`, password: 'a wrong password' };
    guesses.push((await person().post('/auth/login', wrong)).status);
  }
  check('a new made-up IP address each time earns no new tries', guesses.at(-1) === 429, guesses);
}

async function crashes(): Promise<void> {
  await Promise.all(
    APP.map(async (service) => {
      // The app itself, as a crash would end it. `docker kill` counts as somebody stopping it.
      await inside(service, 'node', '-e', KILL_APP);
      const back = await until(`the ${service} to come back`, async () => {
        const restarts = await inspect(service, '.RestartCount');
        const health = await inspect(service, '.State.Health.Status');
        return restarts === '1' && health === 'healthy' ? true : undefined;
      });
      check(`the ${service} comes back by itself after a crash`, back);
    }),
  );
}
// Finds the node process that runs the app (the image has no ps) and kills it outright.
const KILL_APP = `
  for (const pid of fs.readdirSync('/proc').filter((entry) => /^[0-9]+$/.test(entry))) {
    const command = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0');
    if (command[0] === 'node' && command.some((part) => part.startsWith('dist/src/'))) {
      process.kill(Number(pid), 'SIGKILL');
    }
  }`;

async function backups(): Promise<void> {
  // No writes meanwhile, so the copy and the original can be compared.
  await compose('stop', ...APP);
  await inside('backup', 'bash', '/scripts/backup.sh', 'now');
  const list = await inside('backup', 'bash', '/scripts/restore.sh');
  const newest = list.split('\n').at(-1)?.split(' ').at(-1) ?? '';
  check('makes a backup', /^rentflo-\d{8}T\d{6}Z\.dump$/.test(newest), list);
  const restore = (database: string) =>
    inside('backup', 'bash', '/scripts/restore.sh', newest, database);

  await restore('restored');
  // Every table, row by row.
  const tables = (
    await sql('rentflo', `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)
  ).split('\n');
  const contents = async (database: string) =>
    (
      await sql(
        database,
        tables
          .map(
            (table) =>
              `SELECT '${table}', count(*), md5(string_agg(t::text, E'\\n' ORDER BY t::text)) FROM "${table}" t`,
          )
          .join(' UNION ALL ') + ' ORDER BY 1',
      )
    ).split('\n');
  const [live, copy] = [await contents('rentflo'), await contents('restored')];
  check(
    `restored into an empty database, all ${tables.length} tables are the same, row by row`,
    tables.length > 20 && live.join() === copy.join(),
    live.filter((line, i) => line !== copy[i]),
  );
  const rows = live.filter((line) => /^(User|Lease|Invoice)\|[1-9]/.test(line)).length;
  check('and there was something in them', rows === 3, live);
  const structure = async (database: string) =>
    (await inside('postgres', 'pg_dump', '-U', 'rentflo', '-s', database))
      // A random word pg_dump writes at the top and bottom since 17.6.
      .replace(/^\\(un)?restrict .*$/gm, '')
      // Postgres reads "(a AND b) AND c" back as "a AND b AND c", which means the same.
      .replace(/[()]/g, '');
  check(
    'so are the constraints, indexes and everything else',
    (await structure('rentflo')) === (await structure('restored')),
  );
  const url = `postgresql://rentflo:${settings.POSTGRES_PASSWORD}@postgres:5432/restored`;
  const { stdout } = await compose(
    ...['run', '--rm', '-T', '--no-deps', '-e', `DATABASE_URL=${url}`, 'migrate'],
  );
  check('the app`s migrations see it as up to date', stdout.includes('No pending migrations'));

  const again = await failure(restore('restored'));
  check('a second restore into it is refused', again?.includes('already has') ?? false, again);
  const overLive = await failure(restore('rentflo'));
  check('and so is one over the live database', overLive?.includes('already has') ?? false);
}

// deploy/README.md, "Restoring": off the machine, onto another one, and swapped with the live one.
async function restoreForReal(): Promise<void> {
  await compose('cp', 'backup:/var/lib/postgresql/data/dumps', folder);
  const file = readdirSync(join(folder, 'dumps')).at(-1) ?? '';
  const onOtherMachine = compose(
    ...['exec', '-T', 'backup', 'bash', '-c', 'mkdir -p "$1" && cat > "$1/$2"', '-'],
    ...['/var/lib/postgresql/data/other', file],
  );
  onOtherMachine.child.stdin?.end(readFileSync(join(folder, 'dumps', file)));
  await onOtherMachine;
  const compare = 'cd /var/lib/postgresql/data && cmp dumps/"$1" other/"$1"';
  const same = await inside('backup', 'bash', '-c', compare, '-', file);
  check('a copy taken off the machine and put on another is the same file', same === '');
  const other = `/var/lib/postgresql/data/other/${file}`;
  await inside('backup', 'bash', '/scripts/restore.sh', other, 'rentflo_restored');

  // Something wrong since the copy was made.
  await sql('rentflo', `UPDATE "AppSettings" SET "businessName" = 'Spoiled'`);
  await compose('stop', ...APP, 'backup');
  await sql('postgres', 'ALTER DATABASE rentflo RENAME TO rentflo_before_restore');
  await sql('postgres', 'ALTER DATABASE rentflo_restored RENAME TO rentflo');
  await compose('up', '-d', '--wait', ...ALL);
  const business = await sql('rentflo', 'SELECT "businessName" FROM "AppSettings"');
  const health = await fetch(`https://localhost:${httpsPort}/health`);
  check(
    'swapped with the live one, and the app is well on it',
    business === 'Smoke Properties' && health.status === 200,
    { business, health: health.status },
  );
}

// ── Running it ──

const started = Date.now();
let cleaned: Promise<void> | null = null;
const cleanUp = () =>
  (cleaned ??= (async () => {
    rmSync(canaryFile, { force: true });
    for (const undo of [
      () => compose('down', '-v', '-t', '1', '--remove-orphans'),
      () => docker('image', 'rm', backendImage, `${name}-web`),
    ]) {
      await undo().catch((err: Error) => console.error('Clean-up:', err.message));
    }
    rmSync(folder, { recursive: true, force: true });
  })());
process.once('SIGINT', () => void cleanUp().then(() => process.exit(130)));
// Caddy signs the certificate for "localhost" itself. Only this script talks to it.
process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
process.removeAllListeners('warning'); // Node's warning about the line above

try {
  for (const part of [images, start, liveKeys, useIt, crashes, backups, restoreForReal]) {
    await part();
  }
} catch (err) {
  check('the script reached its end', false, err instanceof Error ? err.message : err);
  const logs = await compose('logs', '--tail', '25', ...APP, 'web').catch(() => null);
  if (logs !== null) console.log(logs.stdout);
} finally {
  await cleanUp();
}
const seconds = Math.round((Date.now() - started) / 1000);
console.log(`\nSmoke I: ${passed} passed, ${failed} failed (${seconds} s)`);
process.exitCode = failed > 0 ? 1 : 0;
