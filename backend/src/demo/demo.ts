import { prisma } from '../lib/prisma.js';
import { hashPassword } from '../lib/password.js';
import { announcements, expenses, files, razorpayMessages, repairs } from './everyday.js';
import {
  flat101,
  flat102,
  flat201,
  flat202,
  flatA101,
  flatA102,
  flatA201,
  flatG01,
  type World,
} from './households.js';
import {
  addPerson,
  addPlaces,
  BUSINESS,
  OWNER,
  PEOPLE,
  type People,
  type PersonKey,
} from './people.js';
import { Story, TIME_ZONE } from './story.js';

// Demo data (Phase 10): eight months of a small landlord's life, with made-up people, up to the
// moment it's run. See run.ts for how to run it, and story.ts for how it works.

// Why this script won't run here, or null.
//
// "Not production" isn't enough: with NODE_ENV forgotten, a server would count as development.
// So it must say development (or test) itself.
export async function whyNot(nodeEnv: string | undefined): Promise<string | null> {
  if (nodeEnv !== 'development' && nodeEnv !== 'test') {
    return `NODE_ENV is ${nodeEnv ?? 'not set'}. Demo data is only for development.`;
  }
  // Every table, read from Postgres rather than listed here, so a new one can't be forgotten.
  const tables = await prisma.$queryRaw<{ name: string }[]>`
    SELECT tablename AS name FROM pg_tables
    WHERE schemaname = current_schema() AND tablename <> '_prisma_migrations'
    ORDER BY tablename`;
  if (tables.length === 0) {
    return 'The database has no tables yet. Run: npx prisma migrate deploy';
  }
  for (const { name } of tables) {
    // A table's name can't be a query parameter. These come from Postgres itself.
    const [row] = await prisma.$queryRawUnsafe<{ used: boolean }[]>(
      `SELECT EXISTS (SELECT 1 FROM "${name}") AS used`,
    );
    if (row?.used !== false) {
      return `The database already has data (in "${name}"). Demo data needs an empty one.`;
    }
  }
  return null;
}

export interface DemoOptions {
  nodeEnv: string | undefined;
  password: string; // everybody's
  now: Date;
}

// Throws, having written nothing, when whyNot has a reason.
export async function writeDemo({ nodeEnv, password, now }: DemoOptions): Promise<void> {
  const reason = await whyNot(nodeEnv);
  if (reason !== null) {
    throw new Error(reason);
  }
  const passwordHash = await hashPassword(password);
  const s = new Story(now);
  const world = {} as World; // filled by the first steps, below

  s.on(s.month(8, 20), 10, async () => {
    const owner = { ...OWNER, role: 'OWNER', passwordHash } as const;
    const { id } = await prisma.user.create({ data: owner });
    s.owner = { userId: id, role: 'OWNER' };
    await prisma.appSettings.create({ data: { ...BUSINESS, timezone: TIME_ZONE } });
    world.places = await addPlaces(s);

    const people: Partial<People> = {};
    for (const key of Object.keys(PEOPLE) as PersonKey[]) {
      if (key !== 'meera') {
        people[key] = await addPerson(s, key, passwordHash);
      }
    }
    world.people = people as People;
  });
  s.on(s.daysAgo(3), 11, async () => {
    world.people.meera = await addPerson(s, 'meera', null);
  });

  for (const household of [
    flat101,
    flat102,
    flat201,
    flat202,
    flatA101,
    flatA102,
    flatA201,
    flatG01,
    repairs,
    expenses,
    announcements,
    files,
  ]) {
    household(s, world);
  }
  razorpayMessages(s);
  await s.tell();
}
