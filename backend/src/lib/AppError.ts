// Machine-readable codes the frontend can branch on, instead of parsing messages.
// A union type: `code` can only be one of these strings, so a typo fails to compile.
// Add new codes here as features need them (documented in ARCHITECTURE.md §5).
export type ErrorCode =
  | 'UNAUTHENTICATED' // no access token sent → log in
  | 'TOKEN_EXPIRED' // access token too old → call /auth/refresh, then retry
  | 'INVALID_TOKEN' // forged, malformed or wrong-audience token → log in
  | 'FORBIDDEN' // logged in, but this role may not do this
  | 'INVALID_CREDENTIALS' // wrong email or password (deliberately doesn't say which)
  | 'LOGIN_DISABLED' // right password, but the Owner has disabled this account
  | 'UNTRUSTED_ORIGIN'; // state-changing request from a site not in CORS_ORIGIN

// An error we throw on purpose, carrying the HTTP status to reply with.
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: ErrorCode,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
