import type { AuthUser } from '@/lib/session';

// The body of a 200 from login, refresh or invite accept.
export function sessionReply(user: AuthUser, accessToken = 'access-token-1') {
  return { status: 200, body: { accessToken, expiresIn: 900, user } };
}

// A refusal in the API's shape.
export function refusal(status: number, code: string, message = `${code} message`) {
  return { status, body: { error: { message, code } } };
}
