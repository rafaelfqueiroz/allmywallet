-- SPEC-008 BR-008-19 / BR-008-21 (#271): per-business-date request counts, so
-- the provider's rolling-30-day quota is a SUM over a window. Purely additive
-- (AR-69): `quote_budget_usage` is untouched, so the previous image runs
-- unchanged on this schema. Shared table (AR-15) — counts only, no personal
-- data, no user_id, no RLS, like `quote_budget_usage`.
CREATE TABLE "quote_budget_daily" (
	"date" date NOT NULL,
	"kind" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quote_budget_daily_date_kind_pk" PRIMARY KEY("date","kind"),
	CONSTRAINT "quote_budget_daily_kind_check" CHECK ("quote_budget_daily"."kind" IN ('scheduled', 'ondemand'))
);
