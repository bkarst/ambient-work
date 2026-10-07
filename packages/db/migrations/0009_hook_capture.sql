CREATE TABLE "hook_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"harness" text NOT NULL,
	"external_session_id" text NOT NULL,
	"kind" text NOT NULL,
	"event_id" text NOT NULL,
	"data" jsonb NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "hook_token" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"label" text NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "captured_by" text DEFAULT 'router' NOT NULL;--> statement-breakpoint
ALTER TABLE "hook_event" ADD CONSTRAINT "hook_event_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hook_event" ADD CONSTRAINT "hook_event_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hook_token" ADD CONSTRAINT "hook_token_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hook_token" ADD CONSTRAINT "hook_token_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hook_event_id" ON "hook_event" USING btree ("org_id","event_id");--> statement-breakpoint
CREATE INDEX "hook_event_session" ON "hook_event" USING btree ("org_id","harness","external_session_id","at");--> statement-breakpoint
CREATE UNIQUE INDEX "hook_token_hash" ON "hook_token" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "hook_token_user" ON "hook_token" USING btree ("user_id");