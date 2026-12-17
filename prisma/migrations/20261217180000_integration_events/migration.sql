SET lock_timeout = '5s';

-- Events published to partners (FactorySuite and developer-portal accounts):
-- an outbox with a pull cursor and the partner's acknowledgement; developer
-- accounts with their API keys and request log; push subscriptions; one
-- delivery row per event per subscription and a log of every attempt.
-- Additive: seven new tables.
CREATE TABLE IF NOT EXISTS "developer_accounts" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "company" TEXT,
    "password_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "mode" TEXT NOT NULL DEFAULT 'api',
    "intended_use" TEXT,
    "organisation_ids" TEXT[],
    "approved_by_id" TEXT,
    "approved_at" TIMESTAMP(3),
    "status_note" TEXT,
    "last_login_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "developer_accounts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "developer_accounts_email_key" ON "developer_accounts"("email");
CREATE INDEX IF NOT EXISTS "developer_accounts_status_idx" ON "developer_accounts"("status");

CREATE TABLE IF NOT EXISTS "developer_api_keys" (
    "id" TEXT NOT NULL,
    "developer_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    CONSTRAINT "developer_api_keys_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "developer_api_keys_developer_id_fkey" FOREIGN KEY ("developer_id") REFERENCES "developer_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "developer_api_keys_key_hash_key" ON "developer_api_keys"("key_hash");
CREATE INDEX IF NOT EXISTS "developer_api_keys_developer_id_idx" ON "developer_api_keys"("developer_id");

CREATE TABLE IF NOT EXISTS "developer_requests" (
    "id" TEXT NOT NULL,
    "developer_id" TEXT NOT NULL,
    "key_id" TEXT,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "error" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "developer_requests_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "developer_requests_developer_id_fkey" FOREIGN KEY ("developer_id") REFERENCES "developer_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "developer_requests_developer_id_at_idx" ON "developer_requests"("developer_id", "at");
CREATE INDEX IF NOT EXISTS "developer_requests_at_idx" ON "developer_requests"("at");

CREATE TABLE IF NOT EXISTS "integration_events" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "organisation_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "repair_item_id" TEXT,
    "ticket_no" TEXT,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "first_pulled_at" TIMESTAMP(3),
    "acked_at" TIMESTAMP(3),
    "ack_card_number" TEXT,
    "ack_payload" JSONB,
    CONSTRAINT "integration_events_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "integration_events_seq_key" ON "integration_events"("seq");
CREATE INDEX IF NOT EXISTS "integration_events_ack_card_number_idx" ON "integration_events"("ack_card_number");
CREATE INDEX IF NOT EXISTS "integration_events_ticket_no_idx" ON "integration_events"("ticket_no");
CREATE INDEX IF NOT EXISTS "integration_events_repair_item_id_idx" ON "integration_events"("repair_item_id");
CREATE INDEX IF NOT EXISTS "integration_events_organisation_id_created_at_idx" ON "integration_events"("organisation_id", "created_at");

CREATE TABLE IF NOT EXISTS "event_subscriptions" (
    "id" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "name" TEXT,
    "url" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "events" TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),
    "developer_id" TEXT,
    CONSTRAINT "event_subscriptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "event_subscriptions_developer_id_fkey" FOREIGN KEY ("developer_id") REFERENCES "developer_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "event_subscriptions_active_idx" ON "event_subscriptions"("active");
CREATE INDEX IF NOT EXISTS "event_subscriptions_developer_id_idx" ON "event_subscriptions"("developer_id");

CREATE TABLE IF NOT EXISTS "event_deliveries" (
    "id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "status" INTEGER,
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "event_deliveries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "event_deliveries_event_id_fkey" FOREIGN KEY ("event_id") REFERENCES "integration_events"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "event_deliveries_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "event_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "event_deliveries_event_id_subscription_id_key" ON "event_deliveries"("event_id", "subscription_id");
CREATE INDEX IF NOT EXISTS "event_deliveries_next_attempt_at_idx" ON "event_deliveries"("next_attempt_at");
CREATE INDEX IF NOT EXISTS "event_deliveries_subscription_id_created_at_idx" ON "event_deliveries"("subscription_id", "created_at");

CREATE TABLE IF NOT EXISTS "delivery_attempts" (
    "id" TEXT NOT NULL,
    "delivery_id" TEXT NOT NULL,
    "subscription_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ok" BOOLEAN NOT NULL,
    "status" INTEGER,
    "duration_ms" INTEGER NOT NULL,
    "error" TEXT,
    "manual" BOOLEAN NOT NULL DEFAULT false,
    CONSTRAINT "delivery_attempts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "delivery_attempts_delivery_id_fkey" FOREIGN KEY ("delivery_id") REFERENCES "event_deliveries"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "delivery_attempts_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "event_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "delivery_attempts_subscription_id_at_idx" ON "delivery_attempts"("subscription_id", "at");
CREATE INDEX IF NOT EXISTS "delivery_attempts_delivery_id_idx" ON "delivery_attempts"("delivery_id");
CREATE INDEX IF NOT EXISTS "delivery_attempts_at_idx" ON "delivery_attempts"("at");
