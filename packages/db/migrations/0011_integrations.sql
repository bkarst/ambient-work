CREATE TABLE "github_account" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"github_user_id" bigint NOT NULL,
	"login" text NOT NULL,
	"emails" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "link_block" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"repo" text NOT NULL,
	"branch" text NOT NULL,
	"work_item_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pms_connection" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"tenant_id" text NOT NULL,
	"name" text NOT NULL,
	"credential" text,
	"webhook_secret" text,
	"previous_webhook_secret" text,
	"previous_secret_until" timestamp with time zone,
	"api_version" text,
	"state" text DEFAULT 'waiting_for_webhook' NOT NULL,
	"last_error" text,
	"last_event_at" timestamp with time zone,
	"poll_cursor" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"connected_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pms_container" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"key" text,
	"name" text NOT NULL,
	"status_field" text,
	"assignee_field" text,
	"link_field" text,
	"state" text DEFAULT 'ok' NOT NULL,
	"mode" text DEFAULT 'pull' NOT NULL,
	"push_settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pms_event" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"delivery_id" text NOT NULL,
	"kind" text NOT NULL,
	"data" jsonb NOT NULL,
	"origin" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_container" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"repo" text NOT NULL,
	"container_id" uuid NOT NULL,
	"source" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"push_target" boolean DEFAULT false NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pull_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"repo" text NOT NULL,
	"number" integer NOT NULL,
	"node_id" text,
	"title" text NOT NULL,
	"state" text NOT NULL,
	"draft" boolean DEFAULT false NOT NULL,
	"head_repo" text,
	"head_ref" text,
	"head_sha" text,
	"base_ref" text,
	"merge_commit_sha" text,
	"author_github_user_id" bigint,
	"opened_at" timestamp with time zone,
	"merged_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"external_updated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_commit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"repo" text,
	"sha_seen" text NOT NULL,
	"sha" text,
	"signal_id" uuid,
	"pull_request_id" uuid,
	"state" text DEFAULT 'seen' NOT NULL,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "task_pull_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"pull_request_id" uuid NOT NULL,
	"state" text NOT NULL,
	"method" text NOT NULL,
	"linked_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_by" uuid,
	"removed_at" timestamp with time zone,
	"reason" text
);
--> statement-breakpoint
CREATE TABLE "task_work_item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"state" text NOT NULL,
	"method" text NOT NULL,
	"evidence" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"confidence" numeric(4, 3),
	"linked_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_by" uuid,
	"resolved_at" timestamp with time zone,
	"reason" text
);
--> statement-breakpoint
CREATE TABLE "work_item" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"org_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"container_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"reference" text NOT NULL,
	"url" text NOT NULL,
	"title" text NOT NULL,
	"status_category" text DEFAULT 'open' NOT NULL,
	"status_label" text,
	"assignees" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"external_updated_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"last_write" jsonb,
	"last_written_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"link_due_at" timestamp with time zone,
	"created_for_task_id" uuid,
	"locked_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "task" ADD COLUMN "association_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "github_account" ADD CONSTRAINT "github_account_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_account" ADD CONSTRAINT "github_account_user_id_app_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_block" ADD CONSTRAINT "link_block_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_block" ADD CONSTRAINT "link_block_work_item_id_work_item_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "link_block" ADD CONSTRAINT "link_block_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pms_connection" ADD CONSTRAINT "pms_connection_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pms_connection" ADD CONSTRAINT "pms_connection_connected_by_app_user_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pms_container" ADD CONSTRAINT "pms_container_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pms_container" ADD CONSTRAINT "pms_container_connection_id_pms_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."pms_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pms_event" ADD CONSTRAINT "pms_event_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pms_event" ADD CONSTRAINT "pms_event_connection_id_pms_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."pms_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_container" ADD CONSTRAINT "project_container_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_container" ADD CONSTRAINT "project_container_container_id_pms_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."pms_container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_container" ADD CONSTRAINT "project_container_created_by_app_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_container" ADD CONSTRAINT "project_container_org_id_repo_team_repo_org_id_repo_fk" FOREIGN KEY ("org_id","repo") REFERENCES "public"."team_repo"("org_id","repo") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "pull_request" ADD CONSTRAINT "pull_request_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request" ADD CONSTRAINT "pull_request_connection_id_pms_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."pms_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_commit" ADD CONSTRAINT "task_commit_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_commit" ADD CONSTRAINT "task_commit_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_commit" ADD CONSTRAINT "task_commit_signal_id_signal_id_fk" FOREIGN KEY ("signal_id") REFERENCES "public"."signal"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_commit" ADD CONSTRAINT "task_commit_pull_request_id_pull_request_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."pull_request"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD CONSTRAINT "task_pull_request_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD CONSTRAINT "task_pull_request_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD CONSTRAINT "task_pull_request_pull_request_id_pull_request_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."pull_request"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD CONSTRAINT "task_pull_request_linked_by_app_user_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_pull_request" ADD CONSTRAINT "task_pull_request_removed_by_app_user_id_fk" FOREIGN KEY ("removed_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_work_item" ADD CONSTRAINT "task_work_item_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_work_item" ADD CONSTRAINT "task_work_item_task_id_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_work_item" ADD CONSTRAINT "task_work_item_work_item_id_work_item_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_item"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_work_item" ADD CONSTRAINT "task_work_item_linked_by_app_user_id_fk" FOREIGN KEY ("linked_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_work_item" ADD CONSTRAINT "task_work_item_resolved_by_app_user_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_org_id_org_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."org"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_connection_id_pms_connection_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."pms_connection"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_container_id_pms_container_id_fk" FOREIGN KEY ("container_id") REFERENCES "public"."pms_container"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_item" ADD CONSTRAINT "work_item_created_for_task_id_task_id_fk" FOREIGN KEY ("created_for_task_id") REFERENCES "public"."task"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "github_account_id" ON "github_account" USING btree ("org_id","github_user_id");--> statement-breakpoint
CREATE INDEX "github_account_user" ON "github_account" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "link_block_pair" ON "link_block" USING btree ("org_id","repo","branch","work_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pms_connection_tenant" ON "pms_connection" USING btree ("org_id","tool","tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pms_container_external" ON "pms_container" USING btree ("connection_id","external_id");--> statement-breakpoint
CREATE INDEX "pms_container_org" ON "pms_container" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "pms_event_delivery" ON "pms_event" USING btree ("connection_id","delivery_id");--> statement-breakpoint
CREATE INDEX "pms_event_org" ON "pms_event" USING btree ("org_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "project_container_pair" ON "project_container" USING btree ("org_id","repo","container_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_container_push_target" ON "project_container" USING btree ("org_id","repo") WHERE "project_container"."push_target";--> statement-breakpoint
CREATE UNIQUE INDEX "pull_request_number" ON "pull_request" USING btree ("connection_id","repo","number");--> statement-breakpoint
CREATE INDEX "pull_request_merge_sha" ON "pull_request" USING btree ("merge_commit_sha");--> statement-breakpoint
CREATE UNIQUE INDEX "task_commit_pair" ON "task_commit" USING btree ("task_id","sha_seen");--> statement-breakpoint
CREATE INDEX "task_commit_sha" ON "task_commit" USING btree ("sha");--> statement-breakpoint
CREATE UNIQUE INDEX "task_pull_request_pair" ON "task_pull_request" USING btree ("task_id","pull_request_id");--> statement-breakpoint
CREATE INDEX "task_pull_request_pr" ON "task_pull_request" USING btree ("pull_request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_work_item_pair" ON "task_work_item" USING btree ("task_id","work_item_id");--> statement-breakpoint
CREATE INDEX "task_work_item_item" ON "task_work_item" USING btree ("work_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_external" ON "work_item" USING btree ("connection_id","external_id");--> statement-breakpoint
CREATE INDEX "work_item_container" ON "work_item" USING btree ("container_id");--> statement-breakpoint
CREATE INDEX "work_item_link_due" ON "work_item" USING btree ("link_due_at");--> statement-breakpoint
CREATE INDEX "task_association_due" ON "task" USING btree ("association_due_at");