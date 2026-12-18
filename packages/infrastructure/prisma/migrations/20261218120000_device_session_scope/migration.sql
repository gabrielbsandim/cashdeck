-- FULL is every device signed in so far; REQUEST may only ask for a Pix.
ALTER TABLE "device_sessions" ADD COLUMN "scope" TEXT NOT NULL DEFAULT 'FULL';
