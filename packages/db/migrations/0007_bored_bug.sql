CREATE TABLE "provider_account" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"account_id" text NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "call" ADD COLUMN "account_provider" text;--> statement-breakpoint
ALTER TABLE "call" ADD COLUMN "provider_account_id" text;--> statement-breakpoint
ALTER TABLE "provider_account" ADD CONSTRAINT "provider_account_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_account" ADD CONSTRAINT "provider_account_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "provider_account_id" ON "provider_account" USING btree ("org_id","provider","account_id");--> statement-breakpoint
CREATE INDEX "provider_account_user" ON "provider_account" USING btree ("user_id");