import type { InviteEmail, Mailer } from '../lib/mailer.js';

// A third mailer strategy, for tests. `implements Mailer` makes the compiler check this
// class has every method the interface requires, with the right types, so the fake can't
// drift from the real contract. Test files swap it in with vi.mock('.../lib/mailer.js').
export class FakeMailer implements Mailer {
  // Every email the code tried to send, including ones made to fail.
  readonly attempts: InviteEmail[] = [];
  // Only the ones that "went out".
  readonly sent: InviteEmail[] = [];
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

  reset(): void {
    this.attempts.length = 0;
    this.sent.length = 0;
    this.failNext = false;
  }
}

export const fakeMailer = new FakeMailer();
