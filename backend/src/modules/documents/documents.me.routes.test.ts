import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fileStore } from '../../lib/cloudinary.js';
import { prisma } from '../../lib/prisma.js';
import {
  addDocument,
  addPhoto,
  attach,
  fakeCloudinary,
  uploadedPhoto,
  type FakeCloudinary,
} from '../../test/fakeFiles.js';
import { ownerDoes, raiseAs } from '../../test/maintenanceHelpers.js';
import {
  me,
  mePost,
  portalWorld,
  privateValues,
  tokenOf,
  type PortalWorld,
} from '../../test/portalHelpers.js';
import { api } from '../../test/propertyHelpers.js';
import { folderOf } from './documents.uploads.js';
import { UPLOAD_LIMIT } from './uploadRateLimit.js';

// The tenants' documents and photos, and everything they're refused.
//
// The world (portalHelpers): Priya and Arjun live in 101 (`home`), which renewed `old`, where Arjun
// lived with Asha. Asha has moved out. Meera lives in 102 (`other`).

let world: PortalWorld;
let cloud: FakeCloudinary;
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  cloud = fakeCloudinary();
  world = await portalWorld();
});

const get = async (tenantId: string, path: string) => me(await tokenOf(tenantId), path);
const sign = async (tenantId: string, maintenanceRequestId: string) =>
  mePost(await tokenOf(tenantId), '/documents/upload-signature', { maintenanceRequestId });
const openStatus = async (tenantId: string, id: string) =>
  (await get(tenantId, `/documents/${id}/url`)).status;

async function listed(tenantId: string): Promise<string[]> {
  const res = await get(tenantId, '/documents');
  expect(res.status).toBe(200);
  return res.body.items.map(({ id }: { id: string }) => id);
}
async function photosOn(tenantId: string, requestId: string): Promise<string[]> {
  const res = await get(tenantId, `/maintenance/${requestId}`);
  expect(res.status).toBe(200);
  return res.body.request.attachments.map(({ id }: { id: string }) => id);
}

describe("another household's photos", () => {
  it('are refused for listing, opening and adding, as if they did not exist', async () => {
    const { id: requestId } = await raiseAs(world.priya, world.home);
    const photo = await addPhoto(cloud, world.priya, requestId);
    const publicId = await uploadedPhoto(cloud, world.priya, requestId);
    const link = vi.spyOn(fileStore, 'downloadLink');
    const signing = vi.spyOn(fileStore, 'signUpload');
    cloud.asked.length = 0;

    const refusals = async (request: string, document: string) => [
      await get(world.meera, `/maintenance/${request}`),
      await get(world.meera, `/documents/${document}/url`),
      await sign(world.meera, request),
      await attach(world.meera, request, publicId),
    ];
    const theirs = await refusals(requestId, photo);
    const unknown = await refusals(randomUUID(), randomUUID());
    for (const [i, res] of theirs.entries()) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual(unknown[i]!.body);
    }
    expect(await listed(world.meera)).toEqual([]);
    // No link, no signature, and no question to Cloudinary.
    expect(link).not.toHaveBeenCalled();
    expect(signing).not.toHaveBeenCalled();
    expect(cloud.asked).toEqual([]);
    expect(await prisma.document.count()).toBe(1);
  });

  it("a file uploaded for somebody else's request can't be registered on one's own", async () => {
    const { id: priyas } = await raiseAs(world.priya, world.home);
    const { id: meeras } = await raiseAs(world.meera, world.other);
    const { id: second } = await raiseAs(world.priya, world.home);
    const publicId = await uploadedPhoto(cloud, world.priya, priyas);
    cloud.asked.length = 0;
    for (const res of [
      await attach(world.meera, meeras, publicId), // another household's
      await attach(world.arjun, priyas, publicId), // a roommate's, on the same request
      await attach(world.priya, second, publicId), // her own, for another request
    ]) {
      expect([res.status, res.body.error.code]).toEqual([400, 'UPLOAD_REFUSED']);
    }
    expect(cloud.asked).toEqual([]);
    expect((await attach(world.priya, priyas, publicId)).status).toBe(201);
  });
});

describe('adding a photo', () => {
  it('shows it on the request, to the whole household', async () => {
    const { id: requestId } = await raiseAs(world.priya, world.home);
    const publicId = await uploadedPhoto(cloud, world.priya, requestId);
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
    const parent = { field: 'maintenanceRequestId', id: requestId } as const;
    expect(publicId.startsWith(folderOf(parent, userId))).toBe(true);
    const res = await attach(world.priya, requestId, publicId);
    expect(res.status).toBe(201);
    expect(res.body.request.attachments).toEqual([
      {
        id: expect.any(String),
        originalFilename: 'tap.jpg',
        mimeType: 'image/jpeg',
        by: { type: 'TENANT', name: 'Priya Sharma', isMe: true },
        link: { url: expect.stringContaining('/image/download?'), expiresAt: expect.any(String) },
        createdAt: expect.any(String),
      },
    ]);
    const seen = await get(world.arjun, `/maintenance/${requestId}`);
    const [photo] = seen.body.request.attachments;
    expect(photo.by).toEqual({ type: 'TENANT', name: 'Priya Sharma', isMe: false });
    expect(await openStatus(world.arjun, photo.id)).toBe(200);
    // Arjun may look at it, and learns no id of hers, not even from the link.
    for (const secret of await privateValues([world.priya])) {
      expect(JSON.stringify(photo)).not.toContain(secret);
    }
  });

  it('only images, checked with Cloudinary', async () => {
    const { id: requestId } = await raiseAs(world.priya, world.home);
    const res = await sign(world.priya, requestId);
    expect(res.body.upload.fields.allowed_formats).toBe('jpg,png,webp');
    for (const file of [{ format: 'pdf' }, { format: 'gif' }, { bytes: 10_485_761 }]) {
      const publicId = await uploadedPhoto(cloud, world.priya, requestId, file);
      const refused = await attach(world.priya, requestId, publicId);
      expect([refused.status, refused.body.error.code]).toEqual([400, 'UPLOAD_REFUSED']);
    }
    expect(await prisma.document.count()).toBe(0);
  });

  it('the same photo is saved once', async () => {
    const { id: requestId } = await raiseAs(world.priya, world.home);
    const publicId = await uploadedPhoto(cloud, world.priya, requestId);
    expect((await attach(world.priya, requestId, publicId)).status).toBe(201);
    const again = await attach(world.priya, requestId, publicId);
    expect([again.status, again.body.error.code]).toEqual([409, 'ALREADY_REGISTERED']);
  });

  it("at most five from the household together; the Owner's and archived ones don't count", async () => {
    const { id: requestId } = await raiseAs(world.priya, world.home);
    await addDocument(
      cloud,
      world.owner,
      { maintenanceRequestId: requestId },
      { visibleToTenant: true },
    );
    const waiting = await uploadedPhoto(cloud, world.priya, requestId);
    const photos: string[] = [];
    for (const tenant of [world.priya, world.arjun, world.priya, world.arjun, world.priya]) {
      photos.push(await addPhoto(cloud, tenant, requestId));
    }
    cloud.asked.length = 0;
    for (const res of [
      await sign(world.arjun, requestId),
      await attach(world.priya, requestId, waiting),
    ]) {
      expect([res.status, res.body.error.code]).toEqual([409, 'PHOTO_LIMIT']);
    }
    expect(cloud.asked).toEqual([]);
    await api(world.owner).post(`/documents/${photos[0]}/archive`, {});
    expect((await attach(world.priya, requestId, waiting)).status).toBe(201);
  });

  it('not on a closed request, and not after moving out', async () => {
    const { id: closed } = await raiseAs(world.priya, world.home);
    const waiting = await uploadedPhoto(cloud, world.priya, closed);
    await ownerDoes(world.owner, closed, 'cancel', { reason: 'Twice' });
    for (const res of [
      await sign(world.priya, closed),
      await attach(world.priya, closed, waiting),
    ]) {
      expect([res.status, res.body.error.code]).toEqual([409, 'INVALID_STATUS']);
    }
    const { id: open } = await raiseAs(world.meera, world.other);
    const photo = await addPhoto(cloud, world.meera, open);
    await prisma.lease.update({
      where: { id: world.other },
      data: {
        status: 'ENDED',
        moveOutDate: new Date('2026-12-01'),
        endedAt: new Date(),
        endReason: 'MOVED_OUT',
      },
    });
    expect((await sign(world.meera, open)).status).toBe(409);
    expect(await openStatus(world.meera, photo)).toBe(200); // still hers to look at
  });

  it(`at most ${UPLOAD_LIMIT} signatures an hour, each tenant for themselves`, async () => {
    const { id: requestId } = await raiseAs(world.priya, world.home);
    for (let i = 0; i < UPLOAD_LIMIT; i += 1) {
      expect((await sign(world.priya, requestId)).status).toBe(200);
    }
    const res = await sign(world.priya, requestId);
    expect([res.status, res.body.error.code]).toEqual([429, 'RATE_LIMITED']);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect((await sign(world.arjun, requestId)).status).toBe(200);
  });
});

describe('documents the Owner shows', () => {
  it('their own and their leases, newest first; never a roommate or a former one', async () => {
    const show = { visibleToTenant: true };
    const { owner } = world;
    const lease = await addDocument(cloud, owner, { leaseId: world.home }, show);
    const idProof = { category: 'ID_PROOF', ...show };
    const priyas = await addDocument(cloud, owner, { tenantId: world.priya }, idProof);
    const old = await addDocument(cloud, owner, { leaseId: world.old }, show);
    const hidden = await addDocument(cloud, owner, { leaseId: world.home });

    expect(await listed(world.priya)).toEqual([priyas, lease]);
    expect(await listed(world.arjun)).toEqual([old, lease]);
    expect(await listed(world.asha)).toEqual([old]);
    expect(await listed(world.meera)).toEqual([]);

    const allowed: [string, string[]][] = [
      [world.priya, [lease, priyas]],
      [world.arjun, [lease, old]],
      [world.asha, [old]],
      [world.meera, []],
    ];
    const link = vi.spyOn(fileStore, 'downloadLink');
    for (const [tenant, may] of allowed) {
      for (const id of [lease, priyas, old, hidden]) {
        link.mockClear();
        expect(await openStatus(tenant, id)).toBe(may.includes(id) ? 200 : 404);
        expect(link).toHaveBeenCalledTimes(may.includes(id) ? 1 : 0); // after the check, or never
      }
    }
    const [mine, theLease] = (await get(world.priya, '/documents')).body.items;
    expect(mine).toMatchObject({ category: 'ID_PROOF', about: null });
    expect(theLease.about).toMatchObject({
      lease: { id: world.home, status: 'ACTIVE' },
      flat: { number: '101' },
    });
    expect(Object.keys(mine).sort()).toEqual(
      ['about', 'category', 'createdAt', 'id', 'mimeType', 'originalFilename', 'sizeBytes'].sort(),
    );
  });

  it('pages', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const show = { visibleToTenant: true };
      ids.unshift(await addDocument(cloud, world.owner, { leaseId: world.home }, show));
    }
    const first = await get(world.priya, '/documents?limit=2');
    const second = await get(world.priya, `/documents?limit=2&cursor=${first.body.nextCursor}`);
    expect([...first.body.items, ...second.body.items].map(({ id }) => id)).toEqual(ids);
    expect((await get(world.priya, `/documents?tenantId=${world.arjun}`)).status).toBe(400);
  });

  it.each([
    ['archiving it', (id: string) => api(world.owner).post(`/documents/${id}/archive`, {})],
    [
      'turning visibleToTenant off',
      (id: string) => api(world.owner).patch(`/documents/${id}`, { visibleToTenant: false }),
    ],
  ])('%s takes it away at once: a paper, an ID proof and a photo', async (_how, takeAway) => {
    const show = { visibleToTenant: true };
    const { id: requestId } = await raiseAs(world.priya, world.home);
    const paper = await addDocument(cloud, world.owner, { leaseId: world.home }, show);
    const idProof = await addDocument(cloud, world.owner, { tenantId: world.priya }, show);
    const photo = await addPhoto(cloud, world.priya, requestId);
    expect(await listed(world.priya)).toEqual([idProof, paper]);
    expect(await photosOn(world.priya, requestId)).toEqual([photo]);
    for (const id of [paper, idProof, photo]) {
      expect(await openStatus(world.priya, id)).toBe(200);
      expect((await takeAway(id)).status).toBe(200);
      expect(await openStatus(world.priya, id)).toBe(404);
    }
    expect(await listed(world.priya)).toEqual([]);
    expect(await photosOn(world.priya, requestId)).toEqual([]);
  });

  it('a photo from before the renewal stays with the household, not with who joined another', async () => {
    const request = await prisma.maintenanceRequest.create({
      data: {
        leaseId: world.old,
        flatId: (await prisma.lease.findUniqueOrThrow({ where: { id: world.old } })).flatId,
        buildingId: (await prisma.building.findFirstOrThrow()).id,
        title: 'Old leak',
        description: 'x',
        category: 'PLUMBING',
      },
    });
    const photo = await addDocument(
      cloud,
      world.owner,
      { maintenanceRequestId: request.id },
      { visibleToTenant: true },
    );
    const answers = [world.asha, world.arjun, world.priya, world.meera].map((tenant) =>
      openStatus(tenant, photo),
    );
    expect(await Promise.all(answers)).toEqual([200, 200, 200, 404]);
  });
});

it('the Owner, and nobody at all, are refused on the /me routes', async () => {
  const id = randomUUID();
  for (const [token, status] of [
    [world.owner, 403],
    ['nonsense', 401],
  ] as const) {
    for (const res of [
      await me(token, '/documents'),
      await me(token, `/documents/${id}/url`),
      await mePost(token, '/documents/upload-signature', {}),
      await mePost(token, `/maintenance/${id}/attachments`, {}),
    ]) {
      expect(res.status).toBe(status);
    }
  }
});
