import { createHash, randomUUID } from 'node:crypto';
import type { DocumentCategory } from '../../../generated/prisma/enums.js';
import { AppError, atField, notFound } from '../../lib/AppError.js';
import { fileStore, type UploadTicket } from '../../lib/cloudinary.js';
import { prisma } from '../../lib/prisma.js';
import { foreignKeyViolation, uniqueViolationIndex } from '../../lib/prismaErrors.js';
import {
  formatsFor,
  MAX_FILE_BYTES,
  mimeTypeOf,
  PARENT_NAMES,
  type FileFormat,
  type Parent,
} from './documents.rules.js';

// The two halves of an upload, for the Owner and the tenants alike (ARCHITECTURE §5 "Documents"):
//
//   1. signUpload   we choose the name and sign it; the browser sends the file to Cloudinary
//   2. checkUpload  the browser says "it's there"; we ask Cloudinary what really arrived
//
// A file that's never registered stays in Cloudinary, out of everybody's reach.

export interface UploadPermission extends UploadTicket {
  publicId: string; // to send back when registering
  maxBytes: number; // for the form to check before uploading
}

// Whose upload it is, and for what, is part of its name. So a name says by itself whether this
// person may register it here, and nobody can register a file somebody else uploaded.
//
// The uploader's id is hashed, because the name shows in every link to the file, and a tenant
// must not learn a roommate's id.
export function folderOf(parent: Parent, uploaderUserId: string): string {
  const kind = parent.field.replace(/Id$/, '').toLowerCase();
  const uploader = createHash('sha256').update(uploaderUserId).digest('hex').slice(0, 16);
  return `rentflo/${kind}/${parent.id}/${uploader}/`;
}

export function signUpload(
  parent: Parent,
  uploaderUserId: string,
  category: DocumentCategory,
): UploadPermission {
  const publicId = `${folderOf(parent, uploaderUserId)}${randomUUID()}`;
  const ticket = fileStore.signUpload({ publicId, formats: formatsFor(category) });
  return { ...ticket, publicId, maxBytes: MAX_FILE_BYTES };
}

function refused(message: string): AppError {
  return atField(new AppError(400, message, 'UPLOAD_REFUSED'), ['publicId']);
}

const alreadyRegistered = () =>
  atField(new AppError(409, 'This file was already saved.', 'ALREADY_REGISTERED'), ['publicId']);

export interface CheckedFile {
  cloudinaryPublicId: string;
  resourceType: 'IMAGE';
  mimeType: string;
  sizeBytes: number;
}

// Asks Cloudinary, so it must stay outside any transaction. The caller has already checked that
// this person may add a document to `parent`.
export async function checkUpload(
  publicId: string,
  parent: Parent,
  uploaderUserId: string,
  category: DocumentCategory,
): Promise<CheckedFile> {
  if (!publicId.startsWith(folderOf(parent, uploaderUserId))) {
    throw refused('This file was uploaded for something else. Upload it again here.');
  }
  // Before asking, so a double click costs nothing. The unique index is the real guard.
  if ((await prisma.document.count({ where: { cloudinaryPublicId: publicId } })) > 0) {
    throw alreadyRegistered();
  }
  const file = await fileStore.findUpload(publicId);
  if (file === null) {
    throw refused("The file didn't arrive. Upload it again.");
  }
  const allowed = formatsFor(category);
  // A type guard written in place: past it, `format` is one of ours and not any string.
  const isAllowed = (format: string): format is FileFormat => allowed.some((one) => one === format);
  if (!isAllowed(file.format)) {
    const list = allowed.map((format) => format.toUpperCase()).join(', ');
    throw refused(`This kind of file can't be used here. Upload one of: ${list}.`);
  }
  if (file.bytes < 1 || file.bytes > MAX_FILE_BYTES) {
    throw refused('The file must be at most 10 MB.');
  }
  return {
    cloudinaryPublicId: publicId,
    resourceType: 'IMAGE',
    mimeType: mimeTypeOf(file.format),
    sizeBytes: file.bytes,
  };
}

// Runs the insert, and gives the two ways the database can refuse it their own answers: the same
// file registered twice at once, and a record deleted while its document was being uploaded.
export async function savingDocument<T>(parent: Parent, insert: () => Promise<T>): Promise<T> {
  try {
    return await insert();
  } catch (err) {
    if (uniqueViolationIndex(err) === 'Document_cloudinaryPublicId_key') {
      throw alreadyRegistered();
    }
    if (foreignKeyViolation(err) === `Document_${parent.field}_fkey`) {
      throw atField(notFound(PARENT_NAMES[parent.field]), [parent.field]);
    }
    throw err;
  }
}
