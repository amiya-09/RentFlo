import { AppError } from '../../lib/AppError.js';

// Archived property is read-only until it's unarchived (piece 10).
export function archivedError(what: string): AppError {
  return new AppError(409, `This ${what} is archived. Unarchive it first.`, 'ARCHIVED');
}

// Archiving something already archived, or unarchiving something live, is refused rather
// than a silent 200: the state may have come from elsewhere (a cascade, another tab), and
// a no-op must not write an audit row. A client retrying after a lost response can treat
// "already archived" as done.
export function alreadyArchivedError(what: string): AppError {
  return new AppError(409, `This ${what} is already archived.`, 'ARCHIVED');
}

export function notArchivedError(what: string): AppError {
  return new AppError(409, `This ${what} isn't archived.`, 'NOT_ARCHIVED');
}

// The archive guard (SPEC rule 6). The message names the blocking flats.
export function archiveBlockedError(message: string): AppError {
  return new AppError(409, message, 'ARCHIVE_BLOCKED');
}

// Hard delete refused because other records refer to the row (FK Restrict, P2003).
// `history` names them ("leases") when the constraint is known.
export function deleteBlockedError(what: string, history: string | undefined): AppError {
  const why = history === undefined ? 'other records refer to it' : `it has history (${history})`;
  return new AppError(
    409,
    `Can't delete this ${what}: ${why}. Archive it instead.`,
    'DELETE_BLOCKED',
  );
}
