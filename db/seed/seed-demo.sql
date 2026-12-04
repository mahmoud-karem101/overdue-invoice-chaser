-- =============================================================================
-- Demo data. NOT loaded automatically — run it by hand once:
--   docker exec -i chaser-db psql -U chaser -d chaser -f /seed/seed-demo.sql
-- Dates are relative to CURRENT_DATE so the demo always looks fresh.
-- =============================================================================

INSERT INTO chaser.invoices
  (external_ref, customer_name, customer_email, company_name, amount_cents, currency,
   issued_on, due_on, status, paid_on, owner_email, notes, source)
VALUES
  -- Stage 1: 9 days overdue, never chased
  ('INV-2001', 'Aoife Byrne',   'aoife@byrnedesign.ie',   'Byrne Design Studio',
   145000, 'EUR', CURRENT_DATE - 39, CURRENT_DATE - 9,  'open', NULL, NULL, 'Brand refresh, phase 2', 'demo'),

  -- Stage 2: 18 days overdue, stage 1 already sent 7 days ago
  ('INV-2002', 'Cian Murphy',   'cian@murphyllp.ie',      'Murphy & Co Solicitors',
   320000, 'EUR', CURRENT_DATE - 48, CURRENT_DATE - 18, 'open', NULL, NULL, 'Contract review retainer', 'demo'),

  -- Stage 3: 34 days overdue, stage 2 sent 9 days ago -> final notice + owner alert
  ('INV-2003', 'Niamh Kelly',   'niamh@kellyfit.ie',      'Kelly Fitness Ltd',
   89500,  'EUR', CURRENT_DATE - 64, CURRENT_DATE - 34, 'open', NULL, NULL, 'Website build, final milestone', 'demo'),

  -- Already finished: excluded
  ('INV-2004', 'Sean Doyle',    'sean@doylebuild.ie',     'Doyle Construction',
   540000, 'EUR', CURRENT_DATE - 70, CURRENT_DATE - 40, 'open', NULL, NULL, 'Stage 3 already sent', 'demo'),

  -- Paid: excluded
  ('INV-2005', 'Orla Walsh',    'orla@walshmarketing.ie', 'Walsh Marketing',
   210000, 'EUR', CURRENT_DATE - 45, CURRENT_DATE - 15, 'paid', CURRENT_DATE - 2, NULL, 'Paid in full', 'demo'),

  -- Customer replied: excluded until a human decides
  ('INV-2006', 'Declan Ryan',   'declan@ryanphoto.ie',    'Ryan Photography',
   76000,  'EUR', CURRENT_DATE - 42, CURRENT_DATE - 12, 'open', NULL, NULL, 'Said he will pay Friday', 'demo'),

  -- Suppressed: excluded
  ('INV-2007', 'Sinead OConnor','sinead@oconnorcafe.ie',  'O''Connor Cafe',
   43000,  'EUR', CURRENT_DATE - 51, CURRENT_DATE - 21, 'open', NULL, NULL, 'Asked not to be chased', 'demo'),

  -- Backlog: 45 days overdue but never chased -> sends stage 1 only (no jumping)
  ('INV-2008', 'Patrick Lynch', 'patrick@lynchlegal.ie',  'Lynch Legal',
   980000, 'EUR', CURRENT_DATE - 75, CURRENT_DATE - 45, 'open', NULL, NULL, 'Migration backlog', 'demo')
ON CONFLICT (external_ref) DO NOTHING;

-- Existing dunning state for the demo rows.
-- Guarded: never overwrite state for an invoice that already has a real
-- reminder history - re-running this file must not reset it.
UPDATE chaser.reminder_state s
   SET stage = 1, last_stage_sent = 1, last_sent_at = now() - interval '7 days',
       next_action_on = CURRENT_DATE - 4
  FROM chaser.invoices i
 WHERE i.id = s.invoice_id AND i.external_ref = 'INV-2002'
   AND NOT EXISTS (SELECT 1 FROM chaser.reminder_log l WHERE l.invoice_id = i.id);

UPDATE chaser.reminder_state s
   SET stage = 2, last_stage_sent = 2, last_sent_at = now() - interval '9 days',
       next_action_on = CURRENT_DATE - 5
  FROM chaser.invoices i
 WHERE i.id = s.invoice_id AND i.external_ref = 'INV-2003'
   AND NOT EXISTS (SELECT 1 FROM chaser.reminder_log l WHERE l.invoice_id = i.id);

UPDATE chaser.reminder_state s
   SET stage = 3, last_stage_sent = 3, last_sent_at = now() - interval '20 days',
       next_action_on = NULL
  FROM chaser.invoices i
 WHERE i.id = s.invoice_id AND i.external_ref = 'INV-2004'
   AND NOT EXISTS (SELECT 1 FROM chaser.reminder_log l WHERE l.invoice_id = i.id);

-- Reply received -> reminders stop.
UPDATE chaser.invoices
   SET reply_received_at = now() - interval '1 day'
 WHERE external_ref = 'INV-2006';

-- Do-not-contact list.
INSERT INTO chaser.suppressions (email, reason)
VALUES ('sinead@oconnorcafe.ie', 'Customer asked to be contacted by phone only')
ON CONFLICT (email) DO NOTHING;
