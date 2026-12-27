import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { redis } from '../lib/redis.js';
import { writeDemo } from './demo.js';
import { OWNER, PEOPLE } from './people.js';

// npm run db:demo
//
// Fills an EMPTY database with demo data. Use one of its own, and its own Redis number, so your
// development data stays as it is (README, "Demo data"). Refuses anything else.

const password = process.env['DEMO_PASSWORD'] || randomBytes(9).toString('base64url');

// The app logs what its jobs do; eight months of that would bury the one thing to read here. The
// last lines are kept, in case something goes wrong.
const { log, info, warn, error } = console;
const said: string[] = [];
const keep = (...parts: unknown[]) => {
  said.push(
    parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '),
  );
};
Object.assign(console, { log: keep, info: keep, warn: keep, error: keep });

let failure: unknown = null;
const started = Date.now();
try {
  await writeDemo({ nodeEnv: process.env['NODE_ENV'], password, now: new Date() });
} catch (err) {
  failure = err;
} finally {
  Object.assign(console, { log, info, warn, error });
  await prisma.$disconnect();
  redis.disconnect();
}

if (failure === null) {
  console.log(`Demo data written in ${Math.round((Date.now() - started) / 1000)} s.\n`);
  console.log(`Owner:   ${OWNER.email}`);
  console.log(`Tenants: ${PEOPLE.priya.email}, ${PEOPLE.anita.email}, ${PEOPLE.kabir.email}, …`);
  console.log(`Password, for all of them: ${password}`);
} else {
  if (said.length > 0) console.error(`${said.slice(-20).join('\n')}\n`);
  console.error(failure instanceof Error ? failure.message : failure);
  process.exitCode = 1;
}
