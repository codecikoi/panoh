ALTER TABLE "recurring_payments" ADD COLUMN "end_period" text;--> statement-breakpoint
ALTER TABLE "recurring_payments" ADD COLUMN "end_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "recurring_payments" ADD COLUMN "debt_left" numeric(18, 2);--> statement-breakpoint
ALTER TABLE "recurring_payments" ADD COLUMN "debt_set_at" timestamp with time zone;