// Why an email didn't go out, so the worker knows what to do next:
//   REFUSED     this message will never be accepted (a malformed address) → give up on it
//   QUOTA       today's or this month's allowance is used up → wait for tomorrow
//   RATE_LIMIT  too many requests at once → wait a little
//   PAUSED      it didn't answer the last few times, so it wasn't asked (piece 81) → wait a little
//   NOT_ALLOWED a wrong key or an unverified domain → every email would fail, so stop this run
//   UNCLEAR     no answer, or trouble at their end → try again later
export type MailErrorKind =
  'REFUSED' | 'QUOTA' | 'RATE_LIMIT' | 'PAUSED' | 'NOT_ALLOWED' | 'UNCLEAR';

export class MailError extends Error {
  constructor(
    readonly kind: MailErrorKind,
    message: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = 'MailError';
  }
}
