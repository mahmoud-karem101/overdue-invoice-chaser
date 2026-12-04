-- =============================================================================
-- Overdue Invoice Chaser — functions
-- All state transitions live here so they are atomic and testable in SQL.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- Atomically reserve the right to send one reminder stage for one invoice.
-- Returns true only for the caller that won the race.
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS chaser.claim_reminder(bigint, smallint, integer);
CREATE OR REPLACE FUNCTION chaser.claim_reminder(
  p_invoice_id  bigint,
  p_stage       smallint,
  p_lock_seconds integer DEFAULT 300
) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  v_claimed boolean := false;
BEGIN
  UPDATE chaser.reminder_state s
     SET locked_until = now() + make_interval(secs => p_lock_seconds),
         updated_at   = now()
   WHERE s.invoice_id = p_invoice_id
     AND (s.locked_until IS NULL OR s.locked_until < now())
     AND s.stage < p_stage
     AND NOT EXISTS (
           SELECT 1
             FROM chaser.reminder_log l
            WHERE l.invoice_id = p_invoice_id
              AND l.stage      = p_stage
              AND l.status     = 'sent'
         )
  RETURNING true INTO v_claimed;

  RETURN COALESCE(v_claimed, false);
END $$;

-- -----------------------------------------------------------------------------
-- Write the audit row and advance the invoice's stage in one transaction.
-- Failed sends do NOT advance the stage, so the next run retries them.
-- Returns 'recorded' or 'duplicate' so the n8n Postgres node can serialize it.
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS chaser.record_reminder(bigint, smallint, text, text, text, text, text, text);
CREATE OR REPLACE FUNCTION chaser.record_reminder(
  p_invoice_id          bigint,
  p_stage               smallint,
  p_status              text,
  p_recipient           text,
  p_subject             text,
  p_body                text,
  p_provider_message_id text DEFAULT NULL,
  p_error               text DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
  v_rows integer := 0;
BEGIN
  IF p_status = 'sent' THEN
    INSERT INTO chaser.reminder_log
      (invoice_id, stage, status, recipient, subject, body, provider_message_id, error)
    VALUES
      (p_invoice_id, p_stage, p_status, p_recipient, p_subject, p_body,
       p_provider_message_id, p_error)
    ON CONFLICT (invoice_id, stage) WHERE status = 'sent'
    DO NOTHING;
  ELSE
    INSERT INTO chaser.reminder_log
      (invoice_id, stage, status, recipient, subject, body, provider_message_id, error)
    VALUES
      (p_invoice_id, p_stage, p_status, p_recipient, p_subject, p_body,
       p_provider_message_id, p_error);
  END IF;

  GET DIAGNOSTICS v_rows = ROW_COUNT;

  -- Someone else already recorded this stage: do not touch the state.
  IF v_rows = 0 THEN
    RETURN 'duplicate';
  END IF;

  IF p_status = 'sent' THEN
    UPDATE chaser.reminder_state s
       SET stage           = GREATEST(s.stage, p_stage),
           last_stage_sent = p_stage,
           last_sent_at    = now(),
           locked_until    = NULL,
           updated_at      = now()
     WHERE s.invoice_id = p_invoice_id;
  ELSE
    UPDATE chaser.reminder_state
       SET locked_until = NULL,
           updated_at   = now()
     WHERE invoice_id = p_invoice_id;
  END IF;

  RETURN 'recorded';
END $$;

-- -----------------------------------------------------------------------------
-- Close out a run with counters derived from the audit trail.
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS chaser.log_run(timestamptz, text);
CREATE OR REPLACE FUNCTION chaser.log_run(
  p_started_at timestamptz,
  p_notes      text DEFAULT NULL
) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  v_id bigint;
BEGIN
  INSERT INTO chaser.run_log
    (started_at, finished_at, scanned, attempted, sent, dry_run, failed, notes)
  SELECT
    p_started_at,
    now(),
    (SELECT count(*) FROM chaser.v_due_invoices),
    (SELECT count(*) FROM chaser.reminder_log WHERE created_at >= p_started_at),
    (SELECT count(*) FROM chaser.reminder_log WHERE created_at >= p_started_at AND status = 'sent'),
    (SELECT count(*) FROM chaser.reminder_log WHERE created_at >= p_started_at AND status = 'dry_run'),
    (SELECT count(*) FROM chaser.reminder_log WHERE created_at >= p_started_at AND status = 'failed'),
    p_notes
  RETURNING id INTO v_id;

  RETURN v_id;
END $$;

-- -----------------------------------------------------------------------------
-- Upsert one invoice from an external system (Google Sheets, Xero, QuickBooks).
-- p must contain: external_ref, customer_name, customer_email, amount_cents,
-- issued_on, due_on. Everything else is optional.
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS chaser.upsert_invoice(jsonb);
CREATE OR REPLACE FUNCTION chaser.upsert_invoice(p jsonb)
RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
  v_id         bigint;
  v_ref        text  := COALESCE(p->>'external_ref', '');
  v_new_status text  := COALESCE(NULLIF(trim(p->>'status'), ''), 'open');
  v_old_status text;
BEGIN
  IF v_ref = '' THEN
    RAISE EXCEPTION 'upsert_invoice: external_ref is required';
  END IF;
  -- No deliverable address or template placeholder: never chase these.
  IF COALESCE(lower(trim(p->>'customer_email')), '') IN ('', 'unknown@example.com')
     OR lower(COALESCE(p->>'customer_email', '')) LIKE '%@example.com' THEN
    RAISE EXCEPTION 'upsert_invoice: no deliverable customer_email for % (row skipped)', v_ref;
  END IF;
  IF COALESCE(trim(p->>'due_on'), '') = '' THEN
    RAISE EXCEPTION 'upsert_invoice: due_on is required for % (row skipped)', v_ref;
  END IF;
  BEGIN
    v_old_status := (SELECT status FROM chaser.invoices WHERE external_ref = v_ref);
  EXCEPTION WHEN NO_DATA_FOUND THEN
    v_old_status := NULL;
  END;

  -- money-settled states are sticky: a sheet row whose Status column is
  -- blank or 'open' must never resurrect a paid/void invoice. (A sheet
  -- 'paused' can still be released by putting the row back to 'open'.)
  -- Reopening a settled invoice is a deliberate SQL UPDATE.
  IF v_old_status IN ('paid', 'void') AND v_new_status = 'open' THEN
    v_new_status := v_old_status;
  END IF;

  INSERT INTO chaser.invoices (
    external_ref, customer_name, customer_email, company_name,
    amount_cents, currency, issued_on, due_on, status, paid_on,
    owner_email, notes, source, metadata
  ) VALUES (
    v_ref,
    COALESCE(NULLIF(trim(p->>'customer_name'), ''), v_ref),
    lower(COALESCE(NULLIF(trim(p->>'customer_email'), ''), 'unknown@example.com')),
    NULLIF(trim(p->>'company_name'), ''),
    COALESCE(NULLIF(p->>'amount_cents', '')::bigint, 0),
    upper(COALESCE(NULLIF(p->>'currency', ''), 'EUR')),
    COALESCE(NULLIF(p->>'issued_on', '')::date, CURRENT_DATE),
    (p->>'due_on')::date,
    v_new_status,
    NULLIF(p->>'paid_on', '')::date,
    NULLIF(p->>'owner_email', ''),
    NULLIF(p->>'notes', ''),
    COALESCE(NULLIF(p->>'source', ''), 'google_sheets'),
    COALESCE(p->'metadata', '{}'::jsonb)
  )
  ON CONFLICT (external_ref) DO UPDATE SET
    customer_name  = EXCLUDED.customer_name,
    customer_email = EXCLUDED.customer_email,
    company_name   = EXCLUDED.company_name,
    amount_cents   = EXCLUDED.amount_cents,
    currency       = EXCLUDED.currency,
    issued_on      = EXCLUDED.issued_on,
    due_on         = EXCLUDED.due_on,
    status         = EXCLUDED.status,
    paid_on        = EXCLUDED.paid_on,
    owner_email    = EXCLUDED.owner_email,
    notes          = EXCLUDED.notes,
    metadata       = chaser.invoices.metadata || EXCLUDED.metadata,
    updated_at     = now()
  RETURNING id INTO v_id;

  RETURN v_id;
END $$;

-- Convenience helpers for operations.
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS chaser.mark_paid(text);
CREATE OR REPLACE FUNCTION chaser.mark_paid(p_external_ref text)
RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE chaser.invoices
     SET status = 'paid',
         paid_on = COALESCE(paid_on, CURRENT_DATE)
   WHERE external_ref = p_external_ref;
  RETURN FOUND;
END $$;

DROP FUNCTION IF EXISTS chaser.record_reply(text);
CREATE OR REPLACE FUNCTION chaser.record_reply(p_external_ref text)
RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE chaser.invoices
     SET reply_received_at = now()
   WHERE external_ref = p_external_ref;
  RETURN FOUND;
END $$;

DROP FUNCTION IF EXISTS chaser.snooze(text, date);
CREATE OR REPLACE FUNCTION chaser.snooze(p_external_ref text, p_until date)
RETURNS boolean
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE chaser.invoices
     SET paused_until = p_until
   WHERE external_ref = p_external_ref;
  RETURN FOUND;
END $$;

-- -----------------------------------------------------------------------------
-- One-row health summary, used by the README / status script.
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS chaser.healthcheck();
CREATE OR REPLACE FUNCTION chaser.healthcheck()
RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object(
    'dry_run',          (SELECT value FROM chaser.settings WHERE key = 'dry_run'),
    'open_invoices',    (SELECT count(*) FROM chaser.invoices WHERE status = 'open'),
    'overdue',          (SELECT count(*) FROM chaser.invoices WHERE status = 'open' AND due_on < CURRENT_DATE),
    'due_today',        (SELECT count(*) FROM chaser.v_due_invoices),
    'last_run',         (SELECT jsonb_build_object('at', started_at, 'sent', sent, 'dry_run', dry_run, 'failed', failed)
                           FROM chaser.run_log ORDER BY id DESC LIMIT 1),
    'last_reminder',    (SELECT max(created_at) FROM chaser.reminder_log),
    'stage_counts',     (SELECT jsonb_object_agg(stage, n) FROM (
                           SELECT stage, count(*) n FROM chaser.reminder_state GROUP BY stage
                         ) t)
  );
$$;
