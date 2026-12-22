ALTER TABLE "cards" ADD COLUMN "counterpart" text;--> statement-breakpoint
ALTER TABLE "cards" ADD COLUMN "search_tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('english', exploring || ' ' || offering)) STORED;--> statement-breakpoint
CREATE INDEX "cards_search_tsv" ON "cards" USING gin ("search_tsv");