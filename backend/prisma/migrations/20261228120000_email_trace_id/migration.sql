-- Which request or background run caused an email (piece 80). Null for the ones already there.
-- A nullable column without a default changes no row, so this takes no time however many there are.
ALTER TABLE "NotificationLog" ADD COLUMN "traceId" UUID;
