import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { fileStore, type StoredUpload } from '../lib/cloudinary.js';
import { api } from './propertyHelpers.js';
import { mePost, tokenOf } from './portalHelpers.js';

// Cloudinary for tests. Signing and links are the real code (they never leave the machine); only
// the question "what arrived?" is answered from memory. Call it in beforeEach.
export function fakeCloudinary() {
  const files = new Map<string, StoredUpload>();
  const asked: string[] = [];
  const findUpload = vi.spyOn(fileStore, 'findUpload').mockImplementation(async (publicId) => {
    asked.push(publicId);
    return files.get(publicId) ?? null;
  });
  return {
    asked,
    findUpload,
    // What the browser does with the signature we gave it.
    upload(publicId: string, file: Partial<StoredUpload> = {}): string {
      files.set(publicId, { format: 'jpg', bytes: 250_000, ...file });
      return publicId;
    },
  };
}

export type FakeCloudinary = ReturnType<typeof fakeCloudinary>;

// A photo of `requestId` in Cloudinary, uploaded by this tenant and not registered yet.
export async function uploadedPhoto(
  cloud: FakeCloudinary,
  tenantId: string,
  requestId: string,
  file: Partial<StoredUpload> = {},
): Promise<string> {
  const res = await mePost(await tokenOf(tenantId), '/documents/upload-signature', {
    maintenanceRequestId: requestId,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return cloud.upload(res.body.upload.publicId, file);
}

export async function attach(tenantId: string, requestId: string, publicId: string) {
  return mePost(await tokenOf(tenantId), `/maintenance/${requestId}/attachments`, {
    publicId,
    originalFilename: 'tap.jpg',
  });
}

// Signed, uploaded and registered. Returns the document's id.
export async function addPhoto(
  cloud: FakeCloudinary,
  tenantId: string,
  requestId: string,
): Promise<string> {
  const res = await attach(tenantId, requestId, await uploadedPhoto(cloud, tenantId, requestId));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.request.attachments.at(-1).id;
}

// A document the Owner uploads, through both real endpoints. `parent` is { leaseId } and so on.
export async function addDocument(
  cloud: FakeCloudinary,
  owner: string,
  parent: object,
  extra: object = {},
): Promise<string> {
  const details = { category: 'OTHER', ...extra };
  const { category } = details;
  const signed = await api(owner).post('/documents/upload-signature', { ...parent, category });
  expect(signed.status, JSON.stringify(signed.body)).toBe(200);
  const res = await api(owner).post('/documents', {
    ...parent,
    ...details,
    publicId: cloud.upload(signed.body.upload.publicId, { format: 'pdf' }),
    originalFilename: `paper-${randomUUID().slice(0, 4)}.pdf`,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.document.id;
}
