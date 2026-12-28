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
  | 'UNTRUSTED_ORIGIN' // state-changing request from a site not in CORS_ORIGIN
  | 'RATE_LIMITED' // too many attempts → wait Retry-After seconds
  | 'SESSION_EXPIRED' // refresh cookie missing, unknown, revoked or replayed → log in
  | 'REFRESH_CONFLICT' // another tab refreshed with the same cookie a moment ago → retry once
  | 'NOT_FOUND' // no such record (or a malformed id, which can't match one)
  | 'EMAIL_TAKEN' // another user (tenant or Owner) already has this email
  | 'INVITE_NOT_ALLOWED' // tenant archived, login disabled, or already set a password (see message)
  | 'GATEWAY_ERROR' // Razorpay (or the file storage) didn't answer, or is having trouble → try again
  | 'GATEWAY_BUSY' // Razorpay (or the file storage) is rate-limiting us; nothing changed → wait Retry-After seconds, then try again (piece 38d)
  | 'SERVER_BUSY' // our own database or Redis didn't answer, and nothing was saved → wait Retry-After seconds, then try again
  | 'OUTCOME_UNKNOWN' // it didn't answer after something may have been saved → look first; never send it again blindly
  | 'FILES_NOT_SET_UP' // no Cloudinary account in the API's settings yet, so files can't be uploaded or opened
  | 'UPLOAD_REFUSED' // the uploaded file isn't there, is the wrong type, too big, or was uploaded for something else → upload it again
  | 'ALREADY_REGISTERED' // this upload was saved before → reload
  | 'PHOTO_LIMIT' // the household already has 5 photos on this request
  | 'PAYMENT_REFUSED' // Razorpay won't create an order for this payment (e.g. above our account's maximum) → a smaller amount, or ask the Owner
  | 'EMAIL_SEND_FAILED' // the change was saved but the email provider failed → retry
  | 'INVALID_RESET_LINK' // password-reset link unknown, expired or used → ask for a new one
  | 'INVALID_EMAIL_LINK' // email-confirm link unknown, expired, used or replaced → ask the Owner to change the email again
  | 'WRONG_PASSWORD' // change password: the current one is wrong (400, not 401: they are logged in)
  | 'ALREADY_REMINDED' // a manual reminder for this invoice went out today → tomorrow
  | 'INVALID_INVITE' // invite token unknown, expired, used or replaced → ask for a new invite
  | 'ARCHIVED' // the record (or its parent) is archived, so it's read-only → unarchive first
  | 'FLOOR_NUMBER_TAKEN' // that floor number exists in this building (maybe archived)
  | 'FLAT_NUMBER_TAKEN' // that flat number exists on this floor (maybe archived)
  | 'NOT_ARCHIVED' // unarchive called on a record that isn't archived
  | 'ARCHIVE_BLOCKED' // a flat underneath has an ACTIVE, NOTICE or DRAFT lease (message lists them)
  | 'DELETE_BLOCKED' // history (a lease, expense, ...) refers to it, so it can only be archived
  | 'LOGIN_ALREADY_DISABLED' // disable-login on a tenant whose login is already disabled
  | 'LOGIN_ALREADY_ENABLED' // enable-login on a tenant whose login is already enabled
  | 'INVALID_STATUS' // the record's status doesn't allow this action (the message names it) → refresh
  | 'MOVE_OUT_PASSED' // withdraw-notice after the move-out date: the tenant has left, the notice stands
  | 'ALREADY_RENEWED' // renew on a lease that already has a renewal that isn't cancelled → edit or cancel that one
  | 'RENEWAL_DRAFT_EXISTS' // end a lease whose renewal draft is waiting → cancel the draft first
  | 'FLAT_OCCUPIED' // activate while the flat has another ACTIVE or NOTICE lease (the message names it)
  | 'TERM_ENDED' // activate a draft whose endDate is already past → change the end date or cancel
  | 'RENEWAL_NOT_DUE' // activate a renewal before the month of the current lease's last day (the message says from when)
  | 'VOID_BLOCKED' // void on an invoice with money paid, a payment pending or a credit note → credit note instead
  | 'PAYMENT_IN_PROGRESS' // end, back out, activate a renewal or change the deposit while the deposit invoice it stops is being paid online → check that payment, then retry. For a tenant: their own earlier payment on the invoice isn't finished → wait
  | 'PAYMENT_ARRIVED' // pay: their earlier payment on this invoice turned out to have arrived, so nothing new was started → reload the invoice
  | 'PAYMENT_NEEDS_CHECK' // pay while the Owner still has to check an earlier payment on this invoice → ask the tenant, then send confirmNeedsCheck: true
  | 'NOT_REVERSIBLE' // reverse on an online payment (the money arrived, so it's refunded instead), or on a refund through Razorpay (undone only when Razorpay reports it failed)
  | 'REFUND_IN_PROGRESS' // a refund through Razorpay isn't finished: settle its deposit, resolve or refund its capture problem again → check it, or wait (piece 38c)
  | 'RECORDED_BY_HAND' // refund a capture problem whose money an offline payment records by hand → reverse that payment first, or resolve the problem (piece 38c)
  | 'CREDIT_SPENT' // reverse a payment whose excess has been used as credit (the message says what to reverse first)
  | 'DEPOSIT_INVOICE' // credit note or void on a DEPOSIT invoice, which follows the deposit's own rules
  | 'DEPOSIT_SPENT' // reverse a payment whose money has left the deposit being settled (the message says what to reverse first)
  | 'DEPOSIT_NOT_EMPTY' // settle a deposit that still holds money (or would, once waiting credit is swept in) → deduct or refund it first
  | 'NO_PRIMARY_TENANT'; // activate a lease with no PRIMARY member (not reachable through the API)

// Which request field an error is about, so a form can show the message next to it.
// `path` is the field's location in the body: ['endDate'], ['coTenantIds', 2]. Zod's 400s
// use the same shape (errorHandler), so one renderer handles both.
export interface ErrorDetail {
  path: (string | number)[];
  message: string;
}

// An error we throw on purpose, carrying the HTTP status to reply with.
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly code?: ErrorCode,
    public readonly details?: ErrorDetail[],
  ) {
    super(message);
    this.name = 'AppError';
  }
}

// 404 for a record that doesn't exist (or a malformed id, which can't match one).
// `what` is the entity's display name: notFound('Tenant') → "Tenant not found".
export function notFound(what: string): AppError {
  return new AppError(404, `${what} not found`, 'NOT_FOUND');
}

// The same error, pointed at one request field: `throw atField(notFound('Flat'), ['flatId'])`.
// `ErrorDetail['path']` is an indexed access type: the type of that one property.
export function atField(err: AppError, path: ErrorDetail['path']): AppError {
  return new AppError(err.statusCode, err.message, err.code, [{ path, message: err.message }]);
}

// A subclass: a RateLimitedError *is* an AppError (same status/message/code handling),
// plus one extra field. `super(...)` runs AppError's constructor first. In errorHandler,
// `err instanceof RateLimitedError` narrows `err` to this class, so TypeScript knows
// `retryAfterSeconds` exists and the handler can send it as the Retry-After header.
export class RateLimitedError extends AppError {
  constructor(
    public readonly retryAfterSeconds: number,
    message = 'Too many attempts. Please try again later.',
  ) {
    super(429, message, 'RATE_LIMITED');
    this.name = 'RateLimitedError';
  }
}

// Razorpay (or Cloudinary, with its own message) didn't answer properly, and trying again may
// help (lib/razorpay.ts). 502 Bad
// Gateway: we're fine, a server we depend on isn't. A class of its own so a caller can tell it
// from a bug with `instanceof`. The message says nothing about money: only the caller knows
// whether any could have moved.
export class GatewayError extends AppError {
  // The status and code are for GatewayBusyError below; everyone else leaves them out.
  constructor(
    message = "Razorpay didn't answer. Try again in a minute.",
    statusCode = 502,
    code: ErrorCode = 'GATEWAY_ERROR',
  ) {
    super(statusCode, message, code);
    this.name = 'GatewayError';
  }
}

// Razorpay answered, with HTTP 429: too many requests from our account (piece 38d). Not "didn't
// answer": it's there and asking us to slow down, so the polls back off instead of carrying on.
//
// A GatewayError too, so every place that already treats "no clear answer" correctly (a refund
// stays REQUESTED, checkout's "you haven't been charged") stays correct without a change. Where
// the difference matters, check this class first: `instanceof GatewayError` is true for both.
//
// 503 and not 429: a 429 would tell the Owner's screen that *they* sent too many requests.
// errorHandler sends `retryAfterSeconds` as Retry-After.
export class GatewayBusyError extends GatewayError {
  constructor(
    public readonly retryAfterSeconds: number,
    message = 'Razorpay is getting too many requests from us right now. Nothing changed. Try again in a minute.',
  ) {
    super(message, 503, 'GATEWAY_BUSY');
    this.name = 'GatewayBusyError';
  }
}

// Razorpay (or Cloudinary) wasn't asked at all: it didn't answer the last few times, so our circuit
// breaker is open for a moment (piece 81, lib/circuitBreaker.ts). For a caller it's a
// GatewayBusyError, "wait, then try again", and nothing can have happened over there. But nobody
// asked, so it must never be taken for an answer, or for Razorpay staying silent about a payment.
export class GatewayPausedError extends GatewayBusyError {
  constructor(
    retryAfterSeconds: number,
    message = "Razorpay isn't answering right now, so we didn't ask it. Nothing changed. Try again in a minute.",
  ) {
    super(retryAfterSeconds, message);
    this.name = 'GatewayPausedError';
  }
}

// Our own Postgres or Redis didn't answer (piece 79). Two answers, and the difference is the whole
// point: only the first may invite another try. errorHandler decides which.
//
// This one is for when it's certain nothing was saved: no connection, or no write was ever sent.
// Also when too many reports are asked for at once (piece 84), with a message of its own.
export class ServerBusyError extends AppError {
  readonly retryAfterSeconds = 5;

  constructor(
    message = 'The server is busy right now. Nothing was changed. Try again in a few seconds.',
  ) {
    super(503, message, 'SERVER_BUSY');
    this.name = 'ServerBusyError';
  }
}

// And this one for everything after a write was sent. A commit can succeed and its answer get lost
// on the way, so neither "saved" nor "not saved" would be honest. A 500 without a Retry-After: a
// client that sends again by itself after a 503 must not do it here.
export class OutcomeUnknownError extends AppError {
  constructor() {
    super(
      500,
      "We can't tell whether that was saved. Look first: it may have gone through.",
      'OUTCOME_UNKNOWN',
    );
    this.name = 'OutcomeUnknownError';
  }
}

// Razorpay answered, and won't create this order: above our account's maximum, for example.
// Asking again won't help, but another amount may, so it's a 400 and not a 502 or a 500. Its own
// words are for our log (lib/razorpay.ts), not for the tenant.
export class PaymentRefusedError extends AppError {
  constructor() {
    super(
      400,
      'Razorpay refused this payment. Try a smaller amount or ask the Owner.',
      'PAYMENT_REFUSED',
    );
    this.name = 'PaymentRefusedError';
  }
}

// The email belongs to somebody else. Tells the Owner which tenant, so the screen can link to
// them, or offer to unarchive them or change that address. Only for Owner-only routes: a tenant
// must never learn that another account exists.
export class EmailTakenError extends AppError {
  constructor(
    // null when it's the Owner's own email
    public readonly tenant: { id: string; archived: boolean } | null,
  ) {
    super(
      409,
      tenant?.archived
        ? 'This email belongs to an archived tenant. Unarchive them instead.'
        : 'A user with this email already exists',
      'EMAIL_TAKEN',
    );
    this.name = 'EmailTakenError';
  }
}

// A 400 in exactly the shape of a Zod failure ({ message: 'Validation failed', details },
// no code), for a rule the service checks against stored values, e.g. a PATCH that sends
// only startDate, which must not pass the stored endDate. One form renderer handles both.
export function validationFailed(details: ErrorDetail[]): AppError {
  return new AppError(400, 'Validation failed', undefined, details);
}
