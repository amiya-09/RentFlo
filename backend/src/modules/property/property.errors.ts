import { AppError } from '../../lib/AppError.js';

// Archived property is read-only until it's unarchived (piece 10).
export function archivedError(what: string): AppError {
  return new AppError(409, `This ${what} is archived. Unarchive it first.`, 'ARCHIVED');
}
