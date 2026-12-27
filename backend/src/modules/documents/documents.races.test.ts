import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import {
  addPhoto,
  attach,
  fakeCloudinary,
  uploadedPhoto,
  type FakeCloudinary,
} from '../../test/fakeFiles.js';
import { raiseAs } from '../../test/maintenanceHelpers.js';
import { portalWorld, type PortalWorld } from '../../test/portalHelpers.js';
import { api, wait } from '../../test/propertyHelpers.js';
import { track } from '../../test/raceHelpers.js';
import { lockRequest } from '../maintenance/maintenance.write.js';

// Two photos at the same moment, and a request that closes while a photo is being checked.

let world: PortalWorld;
let cloud: FakeCloudinary;
let requestId: string;
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  cloud = fakeCloudinary();
  world = await portalWorld();
  requestId = (await raiseAs(world.priya, world.home)).id;
});

it('the fifth and the sixth photo at once: the second waits, and is refused', async () => {
  for (let i = 0; i < 4; i += 1) {
    await addPhoto(cloud, world.priya, requestId);
  }
  const publicId = await uploadedPhoto(cloud, world.arjun, requestId);
  const fourth = await prisma.document.findFirstOrThrow({ orderBy: { id: 'desc' } });
  let reachedCloudinary!: () => void;
  const reached = new Promise<void>((resolve) => (reachedCloudinary = resolve));
  let priyaHasLock!: () => void;
  const saving = new Promise<void>((resolve) => (priyaHasLock = resolve));
  cloud.findUpload.mockImplementation(async () => {
    // Arjun has passed the first check, at four photos. Priya's fifth is being saved right now.
    reachedCloudinary();
    await saving;
    return { format: 'jpg', bytes: 1000 };
  });
  const arjun = track(attach(world.arjun, requestId, publicId));
  await reached;
  await prisma.$transaction(async (tx) => {
    await lockRequest(tx, requestId);
    await tx.document.create({
      data: { ...fourth, id: randomUUID(), cloudinaryPublicId: 'the fifth' },
    });
    priyaHasLock();
    await wait(400);
    expect(arjun.isDone()).toBe(false);
  });
  const res = await arjun.promise;
  expect([res.status, res.body.error?.code]).toEqual([409, 'PHOTO_LIMIT']);
  expect(await prisma.document.count()).toBe(5);
});

it('the same file twice at once is saved once', async () => {
  const publicId = await uploadedPhoto(cloud, world.priya, requestId);
  let waiting = 0;
  let release!: () => void;
  const both = new Promise<void>((resolve) => (release = resolve));
  cloud.findUpload.mockImplementation(async () => {
    waiting += 1;
    if (waiting === 2) release();
    await both;
    return { format: 'jpg', bytes: 1000 };
  });
  const answers = await Promise.all([
    attach(world.priya, requestId, publicId),
    attach(world.priya, requestId, publicId),
  ]);
  expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
  expect(answers.find(({ status }) => status === 409)!.body.error.code).toBe('ALREADY_REGISTERED');
  expect(await prisma.document.count()).toBe(1);
});

it('a request cancelled while Cloudinary is being asked takes no photo', async () => {
  const publicId = await uploadedPhoto(cloud, world.priya, requestId);
  cloud.findUpload.mockImplementation(async () => {
    // No lock is held while we wait for Cloudinary, so the Owner isn't kept waiting.
    const cancel = track(
      api(world.owner).post(`/maintenance/${requestId}/cancel`, { reason: 'Twice' }),
    );
    expect((await cancel.promise).status).toBe(200);
    return { format: 'jpg', bytes: 1000 };
  });
  const res = await attach(world.priya, requestId, publicId);
  expect([res.status, res.body.error.code]).toEqual([409, 'INVALID_STATUS']);
  expect(await prisma.document.count()).toBe(0);
});
