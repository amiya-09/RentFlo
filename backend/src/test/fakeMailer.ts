import type { EmailMessage, InviteEmail, Mailer } from '../lib/mailer.js';

// A third mailer strategy, for tests. `implements Mailer` makes the compiler check this
// class has every method the interface requires, with the right types, so the fake can't
// drift from the real contract. Test files swap it in with vi.mock('.../lib/mailer.js').
export class FakeMailer implements Mailer {
  // Every email the code tried to send, including ones made to fail.
  readonly attempts: InviteEmail[] = [];
  // Only the ones that "went out".
  readonly sent: InviteEmail[] = [];
  // What the worker sent (reminders, receipts, reset links), and errors to throw instead, in order.
  readonly messages: EmailMessage[] = [];
  readonly messageAttempts: EmailMessage[] = [];
  private failures: Error[] = [];
  // `private`: only this class can read or change it; tests call failNextSend() instead.
  private failNext = false;

  // The next send throws, with the link in the message: some providers echo the request
  // back in their errors, so this checks our logging never passes that on.
  failNextSend(): void {
    this.failNext = true;
  }

  async sendInvite(email: InviteEmail): Promise<void> {
    this.attempts.push(email);
    if (this.failNext) {
      this.failNext = false;
      throw new Error(`Email provider rejected the message for ${email.link}`);
    }
    this.sent.push(email);
  }

  // The next emails the worker sends throw these, one each.
  failMessages(...errors: Error[]): void {
    this.failures.push(...errors);
  }

  async send(message: EmailMessage): Promise<{ providerMessageId: string | null }> {
    this.messageAttempts.push(message);
    const failure = this.failures.shift();
    if (failure !== undefined) {
      throw failure;
    }
    this.messages.push(message);
    return { providerMessageId: `fake-${this.messages.length}` };
  }

  reset(): void {
    this.messages.length = 0;
    this.messageAttempts.length = 0;
    this.failures = [];
    this.attempts.length = 0;
    this.sent.length = 0;
    this.failNext = false;
  }
}

export const fakeMailer = new FakeMailer();
