ALTER TYPE "public"."card_status" ADD VALUE 'flagged';--> statement-breakpoint
ALTER TABLE "intros" ADD COLUMN "feedback_requester_useful" boolean;--> statement-breakpoint
ALTER TABLE "intros" ADD COLUMN "feedback_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "digest_opt_out" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "alerts_opt_out" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_digest_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_alert_at" timestamp with time zone;