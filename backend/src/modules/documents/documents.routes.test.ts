import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayError } from '../../lib/AppError.js';
import { createCloudinaryStore, fileStore, signParams } from '../../lib/cloudinary.js';
import { prisma } from '../../lib/prisma.js';
import {
  addDocument,
  addPhoto,
  fakeCloudinary,
  type FakeCloudinary,
} from '../../test/fakeFiles.js';
import { raiseAs } from '../../test/maintenanceHelpers.js';
import { portalWorld, tokenOf, type PortalWorld } from '../../test/portalHelpers.js';
import { api, archiveBuilding } from '../../test/propertyHelpers.js';
import { folderOf } from './documents.uploads.js';

// The Owner's documents: signing an upload, registering it, the list, links, editing, archiving.

let world: PortalWorld;
let cloud: FakeCloudinary;
let places: { buildingId: string; flatId: string };
beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  cloud = fakeCloudinary();
  world = await portalWorld();
  const { flatId, flat } = await prisma.lease.findUniqueOrThrow({
    where: { id: world.home },
    select: { flatId: true, flat: { select: { floor: { select: { buildingId: true } } } } },
  });
  places = { flatId, buildingId: flat.floor.buildingId };
});

const sign = (body: object) => api(world.owner).post('/documents/upload-signature', body);
const register = (body: object) =>
  api(world.owner).post('/documents', { originalFilename: 'id.pdf', ...body });
const ownerUserId = async () =>
  (await prisma.user.findFirstOrThrow({ where: { role: 'OWNER' } })).id;

async function signed(body: object): Promise<string> {
  const res = await sign(body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.upload.publicId;
}

describe('signing an upload', () => {
  it('fixes the folder, the name and the file types', async () => {
    const res = await sign({ leaseId: world.home, category: 'SIGNED_AGREEMENT' });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const { url, fields, publicId, maxBytes } = res.body.upload;
    expect(url).toBe('https://api.cloudinary.com/v1_1/made-up-cloud/image/upload');
    expect(maxBytes).toBe(10_485_760);
    const userId = await ownerUserId();
    const folder = folderOf({ field: 'leaseId', id: world.home }, userId);
    expect(folder).toMatch(new RegExp(`^rentflo/lease/${world.home}/[0-9a-f]{16}/$`));
    expect(publicId).not.toContain(userId);
    expect(publicId).toMatch(new RegExp(`^${folder}[0-9a-f-]{36}$`));
    const { signature, api_key, ...params } = fields;
    expect(params).toEqual({
      public_id: publicId,
      allowed_formats: 'jpg,png,webp,pdf',
      type: 'authenticated',
      overwrite: 'false',
      timestamp: expect.stringMatching(/^\d+$/),
    });
    expect(api_key).toBe('made-up-cloudinary-key');
    expect(signature).toBe(signParams(params, 'made-up-cloudinary-secret'));
    // Another folder or another type needs another signature.
    for (const change of [{ public_id: 'elsewhere' }, { allowed_formats: 'exe' }]) {
      expect(signParams({ ...params, ...change }, 'made-up-cloudinary-secret')).not.toBe(signature);
    }
    expect(JSON.stringify(res.body)).not.toContain('made-up-cloudinary-secret');
  });

  it('a photo is an image, never a PDF; two signatures never share a name', async () => {
    const { id } = await raiseAs(world.priya, world.home);
    const body = { maintenanceRequestId: id, category: 'MAINTENANCE_PHOTO' };
    const [one, two] = [await sign(body), await sign(body)];
    expect(one.body.upload.fields.allowed_formats).toBe('jpg,png,webp');
    expect(one.body.upload.publicId).not.toBe(two.body.upload.publicId);
  });

  it('refuses a paper in the wrong place, none, two places, and one that is not there', async () => {
    const wrong = await sign({ leaseId: world.home, category: 'ID_PROOF' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.details).toEqual([
      { path: ['category'], message: 'This kind of document belongs to a tenant.' },
    ]);
    const agreement = await sign({ leaseId: world.home, category: 'LEASE_AGREEMENT' });
    expect(agreement.body.error.details[0].message).toContain('Upload the signed copy instead');
    for (const parents of [{}, { leaseId: world.home, tenantId: world.priya }]) {
      const res = await sign({ ...parents, category: 'OTHER' });
      expect(res.status).toBe(400);
      expect(res.body.error.details[0].message).toContain('exactly one of');
    }
    const gone = await sign({ expenseId: randomUUID(), category: 'OTHER' });
    expect(gone.status).toBe(404);
    expect(gone.body.error).toEqual({
      message: 'Expense not found',
      code: 'NOT_FOUND',
      details: [{ path: ['expenseId'], message: 'Expense not found' }],
    });
  });

  it('without a Cloudinary account it says so', async () => {
    const none = createCloudinaryStore(null);
    vi.spyOn(fileStore, 'signUpload').mockImplementationOnce(none.signUpload);
    const res = await sign({ leaseId: world.home, category: 'OTHER' });
    expect([res.status, res.body.error.code]).toEqual([503, 'FILES_NOT_SET_UP']);
  });
});

describe('registering a file', () => {
  it('stores what Cloudinary says about it, not what the browser says', async () => {
    const parent = { tenantId: world.priya };
    const publicId = await signed({ ...parent, category: 'ID_PROOF' });
    cloud.upload(publicId, { format: 'png', bytes: 4321 });
    const res = await register({
      ...parent,
      publicId,
      category: 'ID_PROOF',
      originalFilename: '  आधार.pdf ', // says PDF, is a PNG
    });
    expect(res.status).toBe(201);
    const { document } = res.body;
    expect(document).toEqual({
      id: expect.any(String),
      originalFilename: 'आधार.pdf',
      mimeType: 'image/png',
      sizeBytes: 4321,
      category: 'ID_PROOF',
      visibleToTenant: false,
      parent: { field: 'tenantId', id: world.priya, name: 'Priya Sharma' },
      uploadedBy: { name: expect.any(String), role: 'OWNER' },
      archivedAt: null,
      createdAt: expect.any(String),
      allowedActions: ['EDIT', 'ARCHIVE'],
    });
    // A mime type in the body isn't even accepted.
    const lying = await register({ ...parent, publicId, category: 'OTHER', mimeType: 'image/png' });
    expect(lying.status).toBe(400);
    const row = await prisma.document.findUniqueOrThrow({ where: { id: document.id } });
    expect(row).toMatchObject({ cloudinaryPublicId: publicId, resourceType: 'IMAGE' });
  });

  it.each([
    ['another type', { format: 'svg' }, "can't be used here"],
    ['more than 10 MB', { bytes: 10_485_761 }, 'at most 10 MB'],
    ['nothing in it', { bytes: 0 }, 'at most 10 MB'],
  ])('refuses a file with %s', async (_what, file, message) => {
    const publicId = await signed({ leaseId: world.home, category: 'OTHER' });
    cloud.upload(publicId, file);
    const res = await register({ leaseId: world.home, publicId, category: 'OTHER' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('UPLOAD_REFUSED');
    expect(res.body.error.message).toContain(message);
    expect(res.body.error.details[0].path).toEqual(['publicId']);
    expect(await prisma.document.count()).toBe(0);
  });

  it('exactly 10 MB is fine', async () => {
    const publicId = await signed({ leaseId: world.home, category: 'OTHER' });
    cloud.upload(publicId, { bytes: 10_485_760 });
    const res = await register({ leaseId: world.home, publicId, category: 'OTHER' });
    expect(res.status).toBe(201);
  });

  it('refuses a PDF as a photo, though it was signed for another kind of paper', async () => {
    const { id } = await raiseAs(world.priya, world.home);
    const parent = { maintenanceRequestId: id };
    const publicId = await signed({ ...parent, category: 'OTHER' });
    cloud.upload(publicId, { format: 'pdf' });
    const res = await register({ ...parent, publicId, category: 'MAINTENANCE_PHOTO' });
    expect([res.status, res.body.error.code]).toEqual([400, 'UPLOAD_REFUSED']);
    expect((await register({ ...parent, publicId, category: 'OTHER' })).status).toBe(201);
  });

  it('refuses one that never arrived, one for something else, and one of a tenant', async () => {
    const publicId = await signed({ leaseId: world.home, category: 'OTHER' });
    const missing = await register({ leaseId: world.home, publicId, category: 'OTHER' });
    expect(missing.body.error).toMatchObject({
      code: 'UPLOAD_REFUSED',
      message: "The file didn't arrive. Upload it again.",
    });
    cloud.upload(publicId);
    cloud.asked.length = 0;
    const { id: requestId } = await raiseAs(world.priya, world.home);
    const { userId } = await prisma.tenant.findUniqueOrThrow({ where: { id: world.priya } });
    for (const body of [
      { leaseId: world.other, publicId },
      { tenantId: world.priya, publicId },
      { leaseId: world.home, publicId: 'something/else' },
      { leaseId: world.home, publicId: `x/${publicId}` },
      {
        maintenanceRequestId: requestId,
        publicId: `${folderOf({ field: 'maintenanceRequestId', id: requestId }, userId)}${randomUUID()}`,
      },
    ]) {
      const res = await register({ ...body, category: 'OTHER' });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('uploaded for something else');
    }
    expect(cloud.asked).toEqual([]); // refused before asking Cloudinary
  });

  it('refuses a file that is already registered, without asking again', async () => {
    const publicId = await signed({ leaseId: world.home, category: 'OTHER' });
    cloud.upload(publicId);
    const body = { leaseId: world.home, publicId, category: 'OTHER' };
    expect((await register(body)).status).toBe(201);
    const again = await register(body);
    expect([again.status, again.body.error.code]).toEqual([409, 'ALREADY_REGISTERED']);
    expect(cloud.asked).toHaveLength(1);
    expect(await prisma.document.count()).toBe(1);
  });

  it('when Cloudinary does not answer, nothing is saved and it can be sent again', async () => {
    const publicId = await signed({ leaseId: world.home, category: 'OTHER' });
    cloud.upload(publicId);
    cloud.findUpload.mockRejectedValueOnce(new GatewayError("The file storage didn't answer."));
    const body = { leaseId: world.home, publicId, category: 'OTHER' };
    expect((await register(body)).status).toBe(502);
    expect((await register(body)).status).toBe(201);
  });

  it("only a tenant's, a lease's or a request's papers can be shown to tenants", async () => {
    const res = await register({
      ...{ buildingId: places.buildingId, publicId: 'x', category: 'OTHER' },
      visibleToTenant: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toEqual(['visibleToTenant']);
  });

  it('a name with a character that cannot be stored is a 400', async () => {
    const res = await register({
      leaseId: world.home,
      publicId: 'x',
      category: 'OTHER',
      originalFilename: 'a\u0000b.pdf',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.details[0].path).toEqual(['originalFilename']);
  });
});

describe('the list', () => {
  it('names what each document belongs to, filters, and pages', async () => {
    const { id: requestId, number } = await raiseAs(world.priya, world.home);
    const expense = await api(world.owner).post('/expenses', {
      requestId: randomUUID(),
      category: 'REPAIRS',
      amountPaise: 100,
      incurredOn: '2026-01-01',
      description: 'New tap',
      paymentMethod: 'CASH',
    });
    expect(expense.status, JSON.stringify(expense.body)).toBe(201);
    const parents = [
      [{ buildingId: places.buildingId }, 'Sunrise Apartments'],
      [{ flatId: places.flatId }, '101, Sunrise Apartments'],
      [{ tenantId: world.priya }, 'Priya Sharma'],
      [{ leaseId: world.home }, '101, Sunrise Apartments'],
      [{ maintenanceRequestId: requestId }, `#${number} Leaking tap`],
      [{ expenseId: expense.body.expense.id as string }, 'New tap'],
    ] as const;
    const ids: string[] = [];
    for (const [parent, name] of parents) {
      const id = await addDocument(cloud, world.owner, parent);
      ids.unshift(id);
      const [[field, value]] = Object.entries(parent) as [[string, string]];
      const res = await api(world.owner).get(`/documents?${field}=${value}`);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0]).toMatchObject({ id, parent: { field, id: value, name } });
    }
    const first = await api(world.owner).get('/documents?limit=4');
    const second = await api(world.owner).get(`/documents?limit=4&cursor=${first.body.nextCursor}`);
    const seen = [...first.body.items, ...second.body.items].map(({ id }) => id);
    expect(seen).toEqual(ids);
    expect(second.body.nextCursor).toBeNull();
    expect((await api(world.owner).get('/documents?category=ID_PROOF')).body.items).toEqual([]);
    expect((await api(world.owner).get('/documents?colour=red')).status).toBe(400);
  });

  it('archived ones are a list of their own', async () => {
    const live = await addDocument(cloud, world.owner, { leaseId: world.home });
    const old = await addDocument(cloud, world.owner, { leaseId: world.home });
    expect((await api(world.owner).post(`/documents/${old}/archive`, {})).status).toBe(200);
    const idsIn = async (query: string) =>
      (await api(world.owner).get(`/documents${query}`)).body.items.map(
        ({ id }: { id: string }) => id,
      );
    expect(await idsIn('')).toEqual([live]);
    expect(await idsIn('?archived=true')).toEqual([old]);
  });
});

describe('one document', () => {
  it('opens for five minutes, archived or not', async () => {
    const id = await addDocument(cloud, world.owner, { leaseId: world.home });
    const { cloudinaryPublicId } = await prisma.document.findUniqueOrThrow({ where: { id } });
    await api(world.owner).post(`/documents/${id}/archive`, {});
    const asked = Date.now();
    const res = await api(world.owner).get(`/documents/${id}/url`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const expires = Date.parse(res.body.expiresAt) - asked;
    expect(expires).toBeGreaterThan(299_000);
    expect(expires).toBeLessThan(310_000);
    const { searchParams } = new URL(res.body.url);
    expect(searchParams.get('public_id')).toBe(cloudinaryPublicId);
    expect(searchParams.get('format')).toBe('pdf');
    expect(searchParams.get('expires_at')).toBe(
      String(Math.floor(Date.parse(res.body.expiresAt) / 1000)),
    );
  });

  it('can be renamed, moved to another kind and shown, within the rules', async () => {
    const id = await addDocument(cloud, world.owner, { leaseId: world.home });
    const patch = (body: object) => api(world.owner).patch(`/documents/${id}`, body);
    const res = await patch({
      originalFilename: 'signed.pdf',
      category: 'SIGNED_AGREEMENT',
      visibleToTenant: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.document).toMatchObject({
      originalFilename: 'signed.pdf',
      category: 'SIGNED_AGREEMENT',
      visibleToTenant: true,
    });
    expect((await patch({ category: 'ID_PROOF' })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    const building = await addDocument(cloud, world.owner, { buildingId: places.buildingId });
    const shown = await api(world.owner).patch(`/documents/${building}`, { visibleToTenant: true });
    expect(shown.body.error.details[0].path).toEqual(['visibleToTenant']);
    const { id: requestId } = await raiseAs(world.priya, world.home);
    const pdf = await addDocument(cloud, world.owner, { maintenanceRequestId: requestId });
    const photo = await api(world.owner).patch(`/documents/${pdf}`, {
      category: 'MAINTENANCE_PHOTO',
    });
    expect(photo.body.error.details).toEqual([
      { path: ['category'], message: "A PDF isn't a photo." },
    ]);
  });

  it('once archived it stays as it is', async () => {
    const id = await addDocument(cloud, world.owner, { leaseId: world.home });
    const archived = await api(world.owner).post(`/documents/${id}/archive`, {});
    expect(archived.body.document).toMatchObject({
      archivedAt: expect.any(String),
      allowedActions: [],
    });
    for (const res of [
      await api(world.owner).post(`/documents/${id}/archive`, {}),
      await api(world.owner).patch(`/documents/${id}`, { visibleToTenant: true }),
    ]) {
      expect([res.status, res.body.error.code]).toEqual([409, 'ARCHIVED']);
    }
    expect(await prisma.document.count({ where: { id } })).toBe(1);
  });

  it('an archived building still takes its papers', async () => {
    await prisma.lease.updateMany({ data: { status: 'CANCELLED' }, where: { status: 'DRAFT' } });
    await archiveBuilding(places.buildingId);
    await addDocument(cloud, world.owner, { buildingId: places.buildingId });
  });

  it('unknown is a 404', async () => {
    const path = `/documents/${randomUUID()}`;
    const { owner } = world;
    for (const res of [
      await api(owner).get(`${path}/url`),
      await api(owner).patch(path, { visibleToTenant: true }),
      await api(owner).post(`${path}/archive`, {}),
      await api(owner).get('/documents/nonsense/url'),
    ]) {
      expect([res.status, res.body.error.code]).toEqual([404, 'NOT_FOUND']);
    }
  });
});

it("the Owner's request page has the photos, with links, and one they add themselves", async () => {
  const { id: requestId } = await raiseAs(world.priya, world.home);
  const photo = await addPhoto(cloud, world.priya, requestId);
  const paper = await addDocument(cloud, world.owner, { maintenanceRequestId: requestId });
  const { request } = (await api(world.owner).get(`/maintenance/${requestId}`)).body;
  expect(request.attachments).toEqual([
    {
      id: photo,
      originalFilename: 'tap.jpg',
      mimeType: 'image/jpeg',
      visibleToTenant: true,
      by: { type: 'TENANT', name: 'Priya Sharma' },
      link: { url: expect.stringContaining('/image/download?'), expiresAt: expect.any(String) },
      createdAt: expect.any(String),
    },
    expect.objectContaining({
      id: paper,
      visibleToTenant: false,
      by: { type: 'OWNER', name: null },
    }),
  ]);
});

it('a request page still opens when the file storage was switched off later', async () => {
  const { id: requestId } = await raiseAs(world.priya, world.home);
  await addPhoto(cloud, world.priya, requestId);
  const wasReady = fileStore.ready;
  fileStore.ready = false;
  try {
    const res = await api(world.owner).get(`/maintenance/${requestId}`);
    expect(res.body.request.attachments[0].link).toBeNull();
  } finally {
    fileStore.ready = wasReady;
  }
});

it('a tenant is refused on every Owner route', async () => {
  const id = await addDocument(cloud, world.owner, { tenantId: world.priya });
  const tenant = api(await tokenOf(world.priya));
  for (const res of [
    await tenant.get('/documents'),
    await tenant.post('/documents', {}),
    await tenant.post('/documents/upload-signature', {}),
    await tenant.get(`/documents/${id}/url`),
    await tenant.patch(`/documents/${id}`, { visibleToTenant: true }),
    await tenant.post(`/documents/${id}/archive`, {}),
  ]) {
    expect([res.status, res.body.error.code]).toEqual([403, 'FORBIDDEN']);
  }
});
