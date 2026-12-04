\echo '--- settings ---'
SELECT key, value FROM chaser.settings ORDER BY key;

\echo '--- seed ---'
\i /seed/seed-demo.sql

\echo '--- due invoices (only these should appear) ---'
SELECT external_ref, customer_name, days_overdue, stage, days_since_last
  FROM chaser.v_due_invoices;

\echo '--- healthcheck ---'
SELECT jsonb_pretty(chaser.healthcheck());

\echo '--- claim test: first true, second false ---'
SELECT chaser.claim_reminder((SELECT id FROM chaser.invoices WHERE external_ref = 'INV-2001'), 1::smallint, 60) AS first_claim;
SELECT chaser.claim_reminder((SELECT id FROM chaser.invoices WHERE external_ref = 'INV-2001'), 1::smallint, 60) AS second_claim;

\echo '--- record a dry run ---'
SELECT chaser.record_reminder(
  (SELECT id FROM chaser.invoices WHERE external_ref = 'INV-2001'),
  1::smallint, 'dry_run', 'aoife@byrnedesign.ie', 'test subject', '<p>test</p>', NULL, NULL);

SELECT stage, last_stage_sent, next_action_on
  FROM chaser.reminder_state s
  JOIN chaser.invoices i ON i.id = s.invoice_id
 WHERE i.external_ref = 'INV-2001';

\echo '--- duplicate record: must not duplicate or advance ---'
SELECT chaser.record_reminder(
  (SELECT id FROM chaser.invoices WHERE external_ref = 'INV-2001'),
  1::smallint, 'dry_run', 'aoife@byrnedesign.ie', 'test subject', '<p>test</p>', NULL, NULL);

SELECT count(*) AS log_rows
  FROM chaser.reminder_log l
  JOIN chaser.invoices i ON i.id = l.invoice_id
 WHERE i.external_ref = 'INV-2001';

\echo '--- reset INV-2001 so the real workflow run can send stage 1 ---'
DELETE FROM chaser.reminder_log
 WHERE invoice_id = (SELECT id FROM chaser.invoices WHERE external_ref = 'INV-2001');
UPDATE chaser.reminder_state
   SET stage = 0, last_stage_sent = 0, last_sent_at = NULL, next_action_on = NULL
 WHERE invoice_id = (SELECT id FROM chaser.invoices WHERE external_ref = 'INV-2001');

\echo '--- done ---'
