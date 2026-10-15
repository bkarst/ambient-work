ALTER TABLE "pms_connection" ADD COLUMN "settings" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pms_container" ADD COLUMN "created_for_repo" text;