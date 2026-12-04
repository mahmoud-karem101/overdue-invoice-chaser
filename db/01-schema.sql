-- =============================================================================
-- Overdue Invoice Chaser — schema
-- Runs once, automatically, when the Postgres volume is first created.
-- Safe to re-run by hand: every object is created idempotently.
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS chaser;

-- -----------------------------------------------------------------------------
-- Invoices: the ledger. One row per invoice, upserted by external_ref.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chaser.invoices (
  id                bigserial PRIMARY KEY,
  external_ref      text        NOT NULL UNIQUE,          -- invoice number from the accounting system
  customer_name     text        NOT NULL,
  customer_email    text        NOT NULL,
  company_name      text,
  amount_cents      bigint      NOT NULL CHECK (amount_cents >= 0),
  currency          text        NOT NULL DEFAULT 'EUR' CHECK (char_length(currency) = 3),
  issued_on         date        NOT NULL,
  due_on            date        NOT NULL,
  status            text        NOT NULL DEFAULT 'open'
                                CHECK (status IN ('open', 'paid', 'void', 'paused', 'disputed')),
  paid_on           date,
  reply_received_at timestamptz,                           -- set when the customer replies -> reminders stop
  paused_until      date,                                  -- promise-to-pay / agreed hold
  promised_on       date,
  owner_email       text,
  notes             text,
  source            text        NOT NULL DEFAULT 'manual',
  metadata          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS invoices_status_due_idx
  ON chaser.invoices (status, due_on);
CREATE INDEX IF NOT EXISTS invoices_customer_email_idx
  ON chaser.invoices (lower(customer_email));

-- Re-applied on every run so databases created by earlier versions of this
-- file (no 'disputed') pick the wider whitelist.
ALTER TABLE chaser.invoices DROP CONSTRAINT IF EXISTS invoices_status_check;
ALTER TABLE chaser.invoices
  ADD CONSTRAINT invoices_status_check
  CHECK (status IN ('open', 'paid', 'void', 'paused', 'disputed'));

-- -----------------------------------------------------------------------------
-- Per-invoice dunning state. Created automatically for every invoice.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chaser.reminder_state (
  invoice_id      bigint      PRIMARY KEY REFERENCES chaser.invoices(id) ON DELETE CASCADE,
  stage           smallint    NOT NULL DEFAULT 0 CHECK (stage BETWEEN 0 AND 3),
  last_stage_sent smallint    NOT NULL DEFAULT 0 CHECK (last_stage_sent BETWEEN 0 AND 3),
  last_sent_at    timestamptz,
  next_action_on  date,                                    -- never chase before this date
  locked_until    timestamptz,                             -- prevents two concurrent runs double-sending
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- Immutable audit trail of everything the workflow tried to do.
-- The partial unique index is the hard idempotency guarantee: an invoice can
-- never receive the same reminder stage TWICE in real life, even if two runs
-- race. dry_run rows are rehearsal only and do NOT consume a stage, so any
-- stage can always be sent for real after go-live.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chaser.reminder_log (
  id                  bigserial PRIMARY KEY,
  invoice_id          bigint      NOT NULL REFERENCES chaser.invoices(id) ON DELETE CASCADE,
  stage               smallint    NOT NULL CHECK (stage BETWEEN 1 AND 3),
  channel             text        NOT NULL DEFAULT 'email',
  status              text        NOT NULL CHECK (status IN ('sent', 'dry_run', 'failed', 'skipped')),
  recipient           text,
  subject             text,
  body                text,
  provider_message_id text,
  error               text,
  created_at          timestamptz NOT NULL DEFAULT now()
);

-- Redefined 2026-12: dry_run no longer consumes a stage, so this index must
-- be rebuilt (DROP first) on databases that carry the old definition.
DROP INDEX IF EXISTS chaser.reminder_log_stage_once_idx;
CREATE UNIQUE INDEX reminder_log_stage_once_idx
  ON chaser.reminder_log (invoice_id, stage)
  WHERE status = 'sent';

CREATE INDEX IF NOT EXISTS reminder_log_created_idx
  ON chaser.reminder_log (created_at DESC);

-- -----------------------------------------------------------------------------
-- Do-not-contact list. Checked by the due-invoice view.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chaser.suppressions (
  email      text PRIMARY KEY,
  reason     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- Business configuration. Edit these rows, not the workflow.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chaser.settings (
  key         text PRIMARY KEY,
  value       text NOT NULL,
  description text,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- One row per workflow run, for dashboards and "did it run?" checks.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chaser.run_log (
  id          bigserial PRIMARY KEY,
  started_at  timestamptz NOT NULL,
  finished_at timestamptz,
  scanned     integer NOT NULL DEFAULT 0,
  attempted   integer NOT NULL DEFAULT 0,
  sent        integer NOT NULL DEFAULT 0,
  dry_run     integer NOT NULL DEFAULT 0,
  failed      integer NOT NULL DEFAULT 0,
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- Failures raised by the error workflow.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS chaser.incidents (
  id            bigserial PRIMARY KEY,
  workflow_name text,
  workflow_id   text,
  execution_id  text,
  node_name     text,
  message       text,
  stack         text,
  execution_url text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- The query the workflow reads. Encapsulates every "should we chase?" rule so
-- the n8n side stays dumb and the rules are testable in SQL.
-- -----------------------------------------------------------------------------
-- The view's column list changes between versions, and CREATE OR REPLACE
-- cannot add columns - so it is dropped and rebuilt (it is fully defined here).
DROP VIEW IF EXISTS chaser.v_due_invoices;
CREATE OR REPLACE VIEW chaser.v_due_invoices AS
SELECT
  i.id                                        AS invoice_id,
  i.external_ref,
  i.customer_name,
  i.customer_email,
  COALESCE(NULLIF(i.company_name, ''), i.customer_name) AS company_name,
  i.amount_cents,
  COALESCE((i.metadata->>'balance_cents')::bigint, i.amount_cents) AS balance_cents,
  i.currency,
  i.issued_on,
  i.due_on,
  (i.metadata->>'statutory_interest_applies')::boolean AS statutory_interest_applies,
  (CURRENT_DATE - i.due_on)                   AS days_overdue,
  s.stage,
  s.last_sent_at,
  CASE WHEN s.last_sent_at IS NULL THEN NULL
       ELSE (CURRENT_DATE - s.last_sent_at::date) END AS days_since_last,
  COALESCE(NULLIF(i.owner_email, ''), '')     AS owner_email,
  i.promised_on
FROM chaser.invoices i
JOIN chaser.reminder_state s ON s.invoice_id = i.id
WHERE i.status = 'open'
  AND i.due_on < CURRENT_DATE
  AND COALESCE((i.metadata->>'balance_cents')::bigint, i.amount_cents) > 0
  AND (i.paused_until IS NULL OR i.paused_until < CURRENT_DATE)
  AND i.reply_received_at IS NULL
  AND s.stage < 3
  AND (s.next_action_on IS NULL OR s.next_action_on <= CURRENT_DATE)
  AND NOT EXISTS (
        SELECT 1 FROM chaser.suppressions sp
        WHERE lower(sp.email) = lower(i.customer_email)
      )
ORDER BY i.due_on ASC, i.id ASC;

-- -----------------------------------------------------------------------------
-- Keep updated_at honest.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION chaser.tg_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS invoices_touch ON chaser.invoices;
CREATE TRIGGER invoices_touch
  BEFORE UPDATE ON chaser.invoices
  FOR EACH ROW EXECUTE FUNCTION chaser.tg_touch_updated_at();

DROP TRIGGER IF EXISTS settings_touch ON chaser.settings;
CREATE TRIGGER settings_touch
  BEFORE UPDATE ON chaser.settings
  FOR EACH ROW EXECUTE FUNCTION chaser.tg_touch_updated_at();

-- -----------------------------------------------------------------------------
-- Every new invoice gets a state row automatically.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION chaser.tg_init_reminder_state()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO chaser.reminder_state (invoice_id)
  VALUES (NEW.id)
  ON CONFLICT (invoice_id) DO NOTHING;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS invoices_init_state ON chaser.invoices;
CREATE TRIGGER invoices_init_state
  AFTER INSERT ON chaser.invoices
  FOR EACH ROW EXECUTE FUNCTION chaser.tg_init_reminder_state();

-- -----------------------------------------------------------------------------
-- Defaults for the business configuration.
-- -----------------------------------------------------------------------------
INSERT INTO chaser.settings (key, value, description) VALUES
  ('dry_run',           'true',                    'When true no email is sent; reminders are only logged'),
  ('business_name',     'Your Business Ltd',       'Shown in the email footer'),
  ('from_name',         'Accounts',                'Display name on outgoing email'),
  ('from_email',        'billing@example.com',     'From address; must match the SMTP account'),
  ('reply_to',          'billing@example.com',     'Reply-To address'),
  ('owner_email',       'billing@yourbusiness.com', 'Stage-3 escalation alerts go here; must be real - the chaser refuses live mode on an empty or placeholder value'),
  ('payment_link',      '',                        'Optional payment link added to every reminder'),
  ('privacy_notice_url','',                        'Optional link shown in the GDPR footer of every reminder; empty = no link line'),
  ('interest_rate',     '10.4',                    'Informational only (ECB + 8%, resets ~1 Jan and 1 Jul). Emails do NOT quote a figure - verify before mentioning a rate in writing'),
  ('stage1_days',       '7',                       'Days overdue before reminder 1'),
  ('stage2_days',       '14',                      'Days overdue before reminder 2'),
  ('stage3_days',       '30',                      'Days overdue before the final notice'),
  ('min_gap_days',      '5',                       'Minimum days between two reminders for one invoice'),
  ('max_per_run',       '50',                      'Hard cap on reminders per run'),
  ('alert_webhook_url', '',                        'Optional Slack/Teams webhook for failures'),
  ('invoice_sheet_id',  '',                        'Google Sheet ID used by the sync workflow'),
  ('invoice_sheet_tab', 'Invoices',                'Sheet tab that holds the invoice table')
ON CONFLICT (key) DO NOTHING;

-- Make date arithmetic and CURRENT_DATE follow Irish time.
ALTER DATABASE chaser SET timezone TO 'Europe/Dublin';
