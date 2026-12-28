import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { promisify } from 'node:util';

// A Postgres and a Redis for one test file, which it may freeze. `docker pause` stops every
// process in a container where it is: connections stay open and nothing answers, like a machine
// that hangs. On unpausing it carries on, and works through what was sent to it meanwhile.

const run = promisify(execFile);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface Service {
  port: number;
  freeze: () => Promise<unknown>;
  thaw: () => Promise<unknown>;
  stop: () => Promise<unknown>;
}

async function container(what: string, port: number, ...args: string[]): Promise<Service> {
  const name = `rentflo-frozen-${what}-${randomBytes(4).toString('hex')}`;
  const publish = ['-p', `127.0.0.1::${port}`];
  await run('docker', ['run', '-d', '--rm', '--name', name, ...publish, ...args]);
  const { stdout } = await run('docker', ['port', name, `${port}/tcp`]);
  let frozen = false;
  let stopped = false;
  const service: Service = {
    port: Number(stdout.trim().split(':').at(-1)),
    freeze: async () => {
      await run('docker', ['pause', name]);
      frozen = true;
    },
    thaw: async () => {
      if (frozen) await run('docker', ['unpause', name]);
      frozen = false;
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await service.thaw();
      await run('docker', ['stop', '-t', '1', name]);
    },
  };
  return service;
}

export async function startServices() {
  const [postgres, redis] = await Promise.all([
    container('postgres', 5432, '-e', 'POSTGRES_PASSWORD=frozen', 'postgres:17'),
    container('redis', 6379, 'redis:7'),
  ]);
  const [toPostgres, toRedis] = [await lossyProxy(postgres.port), await lossyProxy(redis.port)];
  const url = (port: number) => `postgresql://postgres:frozen@127.0.0.1:${port}/frozen_test`;
  // Retried until Postgres is up. Straight to it, not through the proxy.
  const env = {
    PATH: process.env['PATH'],
    HOME: process.env['HOME'],
    DOTENV_CONFIG_PATH: '/dev/null',
    DATABASE_URL: url(postgres.port),
  };
  for (let tries = 1; ; tries += 1) {
    try {
      await run('npx', ['--no-install', 'prisma', 'migrate', 'deploy'], { env });
      break;
    } catch (err) {
      if (tries === 20) throw err;
      await pause(500);
    }
  }
  return {
    postgres,
    redis,
    toPostgres,
    toRedis,
    databaseUrl: url(toPostgres.port),
    redisUrl: `redis://127.0.0.1:${toRedis.port}/1`,
  };
}

// Sits between the app and a service, and can lose one statement or its answer.
//   'dropped': the statement never arrives, and nothing arrives any more. The connection stays open.
//   'silent':  the statement is carried out, and the app never hears. Again it stays open.
//   'cut':     carried out too, and then the connection is closed instead of the answer.
// The last two are what a broken network does to a COMMIT.
export type Loss = 'dropped' | 'silent' | 'cut';

export interface LossyProxy {
  port: number;
  // The next message that contains `statement`.
  lose: (statement: string, how: Loss) => void;
  // The next message that contains `statement` waits until `work` is done.
  before: (statement: string, work: () => Promise<unknown>) => void;
  close: () => void;
}

async function lossyProxy(target: number): Promise<LossyProxy> {
  let losing: { statement: string; how: Loss } | null = null;
  let waiting: { statement: string; work: () => Promise<unknown> } | null = null;
  const sockets = new Set<Socket>();
  const server = createServer((app) => {
    const service = connect(target, '127.0.0.1');
    let lost: Loss | null = null; // this connection's
    sockets.add(app).add(service);
    const pass = (chunk: Buffer) => {
      if (losing !== null && chunk.includes(losing.statement)) {
        lost = losing.how;
        losing = null;
      }
      if (lost !== 'dropped') service.write(chunk);
    };
    app.on('data', (chunk: Buffer) => {
      if (waiting === null || !chunk.includes(waiting.statement)) {
        pass(chunk);
        return;
      }
      const { work } = waiting;
      waiting = null;
      app.pause();
      void work().then(() => {
        pass(chunk);
        app.resume();
      });
    });
    service.on('data', (chunk: Buffer) => {
      if (lost === null) app.write(chunk);
      // It has answered, so the statement is done. The app won't know.
      if (lost === 'cut') app.destroy();
    });
    const end = () => {
      app.destroy();
      service.destroy();
      sockets.delete(app);
      sockets.delete(service);
    };
    for (const socket of [app, service]) socket.on('error', end).on('close', end);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    lose: (statement, how) => void (losing = { statement, how }),
    before: (statement, work) => void (waiting = { statement, work }),
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}
