import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Smoke } from './harness.js';

// The built app behind the real Caddy with deploy/Caddyfile, as it is, so a browser gets the same
// headers and the same /api as when it's deployed. The API stays the smoke's own, on this machine:
// that file passes /api on to a computer called "api", so a second Caddy plays it and forwards.

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '../../..');
const CADDY = 'caddy:2-alpine'; // as in frontend/Dockerfile

export async function startWeb(s: Smoke, port: number): Promise<void> {
  const dist = await mkdtemp(join(tmpdir(), 'rentflo-web-'));
  s.atTheEnd(() => rm(dist, { recursive: true, force: true }));
  await run('npx', ['--no-install', 'vite', 'build', '--outDir', dist, '--emptyOutDir'], {
    cwd: join(ROOT, 'frontend'),
  });

  const name = `rentflo_smoke_web_${port}`;
  await run('docker', ['network', 'create', name]);
  s.atTheEnd(() => run('docker', ['network', 'rm', name]));
  const start = async (container: string, args: string[]) => {
    await run('docker', ['run', '-d', '--rm', '--network', name, '--name', container, ...args]);
    s.atTheEnd(() => run('docker', ['stop', '-t', '1', container]));
  };
  await start(`${name}_api`, [
    ...['--network-alias', 'api', '--add-host', 'host.docker.internal:host-gateway', CADDY],
    ...['caddy', 'reverse-proxy', '--from', ':4000', '--to', `host.docker.internal:${s.apiPort}`],
  ]);
  await start(name, [
    ...['-p', `127.0.0.1:${port}:${port}`, '-e', `DOMAIN=http://localhost:${port}`],
    ...['-v', `${join(ROOT, 'deploy/Caddyfile')}:/etc/caddy/Caddyfile:ro`],
    ...['-v', `${dist}:/srv:ro`, CADDY],
  ]);
}
