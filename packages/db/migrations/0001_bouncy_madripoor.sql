DROP INDEX "call_unattributed";--> statement-breakpoint
ALTER TABLE "call" ADD COLUMN "overhead" text;--> statement-breakpoint
CREATE INDEX "call_overhead" ON "call" USING btree ("org_id","started_at") WHERE "call"."overhead" is not null;--> statement-breakpoint
CREATE INDEX "call_unattributed" ON "call" USING btree ("org_id","started_at") WHERE "call"."user_id" is null and "call"."overhead" is null;