ALTER TABLE "api_key" ADD COLUMN "key_hash" text;--> statement-breakpoint
ALTER TABLE "call" ADD COLUMN "litellm_user_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "api_key_hash" ON "api_key" USING btree ("org_id","key_hash");