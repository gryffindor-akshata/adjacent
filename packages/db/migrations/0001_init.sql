CREATE TYPE "public"."card_status" AS ENUM('pending', 'active', 'paused', 'expired', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."intro_status" AS ENUM('pending', 'accepted', 'declined', 'expired');--> statement-breakpoint
CREATE TABLE "blocks" (
	"blocker_id" uuid NOT NULL,
	"blocked_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "blocks_blocker_id_blocked_id_pk" PRIMARY KEY("blocker_id","blocked_id")
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"exploring" text NOT NULL,
	"looking_for" text NOT NULL,
	"offering" text NOT NULL,
	"emb_exploring" vector(1024),
	"emb_looking_for" vector(1024),
	"emb_offering" vector(1024),
	"embed_model" text,
	"version" integer DEFAULT 1 NOT NULL,
	"status" "card_status" DEFAULT 'pending' NOT NULL,
	"rejected_reason" text,
	"notify_on_match" boolean DEFAULT false NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cards_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "cards_exploring_len" CHECK (char_length("cards"."exploring") between 20 and 280),
	CONSTRAINT "cards_looking_for_len" CHECK (char_length("cards"."looking_for") between 20 and 280),
	CONSTRAINT "cards_offering_len" CHECK (char_length("cards"."offering") between 20 and 280)
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"user_id" uuid,
	"type" text NOT NULL,
	"props" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "impressions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"viewer_id" uuid NOT NULL,
	"card_id" uuid NOT NULL,
	"card_version" integer NOT NULL,
	"shown_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "intros" (
	"id" uuid PRIMARY KEY NOT NULL,
	"from_user" uuid NOT NULL,
	"to_user" uuid NOT NULL,
	"from_card_snapshot" jsonb NOT NULL,
	"to_card_snapshot" jsonb NOT NULL,
	"note" text NOT NULL,
	"status" "intro_status" DEFAULT 'pending' NOT NULL,
	"link_nonce_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"responded_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"feedback_useful" boolean,
	CONSTRAINT "intros_note_len" CHECK (char_length("intros"."note") between 20 and 500),
	CONSTRAINT "intros_distinct_users" CHECK ("intros"."from_user" <> "intros"."to_user")
);
--> statement-breakpoint
CREATE TABLE "reports" (
	"id" uuid PRIMARY KEY NOT NULL,
	"reporter_id" uuid,
	"card_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"details" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "rerank_cache" (
	"card_a" uuid NOT NULL,
	"version_a" integer NOT NULL,
	"card_b" uuid NOT NULL,
	"version_b" integer NOT NULL,
	"score" real NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rerank_cache_card_a_version_a_card_b_version_b_pk" PRIMARY KEY("card_a","version_a","card_b","version_b")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"google_sub" text NOT NULL,
	"email" text NOT NULL,
	"first_name" text NOT NULL,
	"full_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_google_sub_unique" UNIQUE("google_sub"),
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
ALTER TABLE "blocks" ADD CONSTRAINT "blocks_blocker_id_users_id_fk" FOREIGN KEY ("blocker_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blocks" ADD CONSTRAINT "blocks_blocked_id_users_id_fk" FOREIGN KEY ("blocked_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cards" ADD CONSTRAINT "cards_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impressions" ADD CONSTRAINT "impressions_viewer_id_users_id_fk" FOREIGN KEY ("viewer_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "impressions" ADD CONSTRAINT "impressions_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intros" ADD CONSTRAINT "intros_from_user_users_id_fk" FOREIGN KEY ("from_user") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intros" ADD CONSTRAINT "intros_to_user_users_id_fk" FOREIGN KEY ("to_user") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_reporter_id_users_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_card_id_cards_id_fk" FOREIGN KEY ("card_id") REFERENCES "public"."cards"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "cards_active" ON "cards" USING btree ("status","expires_at") WHERE "cards"."status" = 'active';--> statement-breakpoint
CREATE INDEX "events_type_time" ON "events" USING btree ("type","created_at");--> statement-breakpoint
CREATE INDEX "events_user" ON "events" USING btree ("user_id","type","created_at");--> statement-breakpoint
CREATE INDEX "impressions_viewer" ON "impressions" USING btree ("viewer_id","shown_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "intros_open_pair" ON "intros" USING btree (least("from_user", "to_user"),greatest("from_user", "to_user")) WHERE "intros"."status" in ('pending', 'accepted');--> statement-breakpoint
CREATE INDEX "intros_to" ON "intros" USING btree ("to_user","status");--> statement-breakpoint
CREATE INDEX "intros_from" ON "intros" USING btree ("from_user","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "reports_card" ON "reports" USING btree ("card_id");