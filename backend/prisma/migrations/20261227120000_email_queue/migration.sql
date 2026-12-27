-- The email queue, reset links and tenant email changes (group E). One file: Postgres won't use
-- a new enum value in the transaction that adds it, so the CHECKs below compare values as text.

ALTER TYPE "AuthTokenType" ADD VALUE 'EMAIL_CHANGE';

ALTER TYPE "NotificationStatus" ADD VALUE 'SKIPPED';

ALTER TYPE "NotificationType" ADD VALUE 'EMAIL_CHANGE_CONFIRM';
ALTER TYPE "NotificationType" ADD VALUE 'EMAIL_CHANGED';
ALTER TYPE "NotificationType" ADD VALUE 'MOVE_OUT_PASSED';
ALTER TYPE "NotificationType" ADD VALUE 'PAYMENT_NEEDS_ATTENTION';

ALTER TYPE "AuditAction" ADD VALUE 'PASSWORD_CHANGED';
ALTER TYPE "AuditAction" ADD VALUE 'TENANT_EMAIL_CHANGE_REQUESTED';
ALTER TYPE "AuditAction" ADD VALUE 'TENANT_EMAIL_CHANGED';

-- What a queued email needs: how often it was tried, when it may be tried next, where it goes
-- when that isn't the account's own address, and the ids its text is written from.
ALTER TABLE "NotificationLog" ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "NotificationLog" ADD COLUMN "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "NotificationLog" ADD COLUMN "toEmail" TEXT;
ALTER TABLE "NotificationLog" ADD COLUMN "data" JSONB;

-- "Which emails are due now?", asked every 10 seconds.
CREATE INDEX "NotificationLog_status_nextAttemptAt_idx" ON "NotificationLog"("status", "nextAttemptAt");

-- Sent means it has a time; failed or skipped means it says why.
ALTER TABLE "NotificationLog" ADD CONSTRAINT "NotificationLog_state" CHECK (
  ("status"::text = 'SENT') = ("sentAt" IS NOT NULL)
  AND ("status"::text NOT IN ('FAILED', 'SKIPPED') OR "error" IS NOT NULL)
  AND "attempts" >= 0
);

-- The address an EMAIL_CHANGE link confirms. No other link has one.
ALTER TABLE "AuthToken" ADD COLUMN "newEmail" TEXT;
ALTER TABLE "AuthToken" ADD CONSTRAINT "AuthToken_new_email" CHECK (
  ("type"::text = 'EMAIL_CHANGE') = ("newEmail" IS NOT NULL)
);
