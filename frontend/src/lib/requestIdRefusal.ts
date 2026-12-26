import { ApiError } from './api';

// The 400 at `requestId`: this id was used before, with something else in the body. So an earlier
// try, whose answer was lost, was recorded after all (useRequestId).
export function refusedRequestId(err: unknown): boolean {
  return err instanceof ApiError && err.details.some(({ path }) => path[0] === 'requestId');
}
