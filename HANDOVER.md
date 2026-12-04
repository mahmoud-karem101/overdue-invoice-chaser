# Overdue Invoice Chaser — Handover Document

Everything needed to take ownership of this system: what it is, how it was built,
how to reconstruct it from scratch on a fresh machine, and how to operate it day to day.

Read `README.md` first for the short version; this file is the deep one.

## 1. What the system does

Daily, at 08:00 on weekdays, it emails overdue invoices to customers as a
3-stage escalation:

| Stage | Trigger (days overdue) | Purpose |
|---|---|---|
| 1 | 7  | Friendly reminder |
| 2 | 14 | Firm notice, ask for a firm payment date |
| 3 | 30 | Final notice + owner alert; for B2B invoices a statutory paragraph (S.I. No. 580/2012: "ECB reference rate plus 8 percentage points" + €40/€70/€100 fixed compensation) |

The statutory paragraph is **B2B-gated and fail-closed**: the Sheets sync classifies
the row from the `Customer type` column (whitelist: business / b2b / company / trade /
corporate — anything else, including blank or a typo, is treated as consumer) and stores
`metadata.statutory_interest_applies`. Only stage-3 letters with that flag true carry
the Regulations wording; a missing flag yields the softer consumer sentence. No numeric
interest rate is ever quoted — the letter describes the rate exactly as the Regulations
define it, so it cannot go stale between ECB updates.

After a stage-3 final notice on a **real** (non-dry-run) send, the invoice owner gets
an internal alert email. Rules that are enforced in the database, not in code:

* at most **one stage advance per invoice per run** (so a backlog can never burst-send)
* minimum gap `min_gap_days` (default 5) between two reminders to the same customer
* a per-run cap (`max_per_run`, default 50)
* failed sends do **not** advance the stage — the next run retries
* a row-level lock (`locked_until`) makes concurrent runs safe
* **dry runs are non-destructive**: `record_reminder` called with `dry_run = true`
  writes a `dry_run` audit row, does **not** advance the stage, and releases the lock —
  the same invoice is claimable again next run. Rehearsing in dry mode never "spends"
  an escalation stage; only a real `sent` advances.
* an immutable audit log (`chaser.reminder_log`) records every attempt incl. dry runs
  and failures, plus a `run_log` counter row per scheduled run

Compliance: Irish Late Payment of Commercial Debts (Interest) Act 1992 (S.I. No. 580/2012).
The `interest_rate` setting (default `10.4`, ECB 2.60% + 8% since 1 Jul 2025) is
**informational only** — the emails deliberately quote the rate as "the ECB reference
rate plus 8 percentage points" and never a figure, so the copy cannot outlive the next
ECB revision. Email copy is GDPR/ePrivacy-safe: plain-text service message, explicit
"not marketing" footer, an honest reply footer (it only promises to stop sending on a
reply with remittance advice — the system does **not** read the mailbox, so it never
claims to), and a GDPR footer naming the business as the controller processing the
customer's name/email/billing details for debt recovery. See `db/` comments and the
`Compose Email` node for the copy.

## 2. Components

| Piece | Where | Role |
|---|---|---|
| n8n | Docker container `n8n` (v2.49.6), port 5678 | Workflow orchestration, email sending, Sheets sync |
| Postgres 16 | Docker container `chaser-db` | The **single source of state** — ledger, stages, audit, settings |
| Google Sheets | Tab `Invoices` (20-column template) | Invoice intake: 30-minute auto-sync, not an API of record |
| Gmail | `smtp.gmail.com:465` + app password | Sending (SMTP credential `ChaserSmtpCred01`) |
| ngrok | static domain → 5678 | Public webhook URL (only needed if you use webhooks) |

**Design rule: all business state lives in Postgres.** The n8n workflows are thin
readers/writers. If n8n dies, rebuild the workflows from `scripts/build-workflows.js`;
the ledger, stages, audit trail and settings survive intact.

### Workflows (3, all active in a finished build)

1. **Overdue Invoice Chaser** (`ChaserMain000001`) — cron `0 8 * * 1-5`, 22 nodes.
   Pipeline: `Load Settings` → `Plan Reminders` (SQL: joins `v_due_invoices` with
   `reminder_state`, applies thresholds/lock/gaps/cap, returns the day's plan) →
   `Explode Items` → `Compose Email` (stage copy, balance-aware figures, B2B-gated statutory paragraph, plain-text +
   HTML) → `Escalate?` → `SMTP` → `Capture Send Result` (calls
   `chaser.record_reminder(...)` in one query → 'recorded'/'duplicate') →
   `Send Owner Alert` (stage 3 only, real sends only).
2. **Invoice Sync** (`ChaserSync000001`) — every 30 min, 9 nodes. Reads the
   `Invoices` tab (range `A1:T`), `Map Rows` normalises (dd/mm/yyyy → ISO, EUR
   comma/€ amounts → cents, status normalisation, skips `@example.com` template
   rows and rows with no deliverable email), then `Upsert Invoices` calls
   `chaser.upsert_invoice($1::jsonb)` per row. Upsert-by-`external_ref`, never
   downgrades stage/audit state, never deletes.
3. **Error Handler** (`ChaserErr0000001`) — `errorTrigger`, 8 nodes. Every failure
   anywhere → `chaser.incidents` row; if `alert_webhook_url` is set in
   `chaser.settings` (read live via Postgres — **not** env vars, which are blocked
   on this instance by `N8N_BLOCK_ENV_ACCESS_IN_NODE`) a Slack/Teams message is
   posted.

All three workflows are defined **once** in `scripts/build-workflows.js`, which
writes `workflows/01…03*.json`. Import those JSONs into n8n (Files → Import from File)
and activate them. Regenerating after any edit must keep the generator and the
exported JSON in lockstep — `scripts/validate-code-nodes.js` compiles every Code
node to catch template errors before import.

### Database (Postgres schema `chaser`)

| Object | Purpose |
|---|---|
| `invoices` | The ledger (one row per `external_ref`); `metadata jsonb` carries extras from the sheet |
| `reminder_state` | Current stage, last sent, next action date, per-run lock |
| `reminder_log` | Immutable audit: every attempt, dry or real, with full subject+body |
| `run_log` | One row per scheduled run with sent/dry_run/failed counters |
| `incidents` | Error-handler payload (workflow/node/message/stack/execution url) |
| `settings` | Key/value: `dry_run`, thresholds, sender identity, sheet id, webhook… |
| `v_due_invoices` | View driving the planner |
| functions | `claim_reminder`, `record_reminder`, `log_run`, `upsert_invoice` (with the no-placeholder-email guard), `mark_paid`, `snooze`, `record_reply`, `healthcheck` |

Build order: `db/01-schema.sql` → `db/02-functions.sql` → optionally
`db/seed/seed-demo.sql` (8 demo invoices INV-2001…2008). `scripts/verify.sql`
runs a full self-check and prints `ALL CHECKS PASSED`.

## 3. Reconstructing on a fresh machine (step by step)

Prereqs: Docker Desktop, a Gmail account with 2FA + an **app password**, a Google
Spreadsheet using the 20-column `Invoices` template (dd/mm/yyyy, EUR), ngrok
(optional).

1. **Database**
   ```powershell
   cd overdue-invoice-chaser
   $env:POSTGRES_PASSWORD = '<long random string>'   # then write it into .env
   docker compose -f docker-compose.yml up -d
   docker cp db\01-schema.sql chaser-db:/tmp/01.sql
   docker exec chaser-db sh -c "psql -U chaser -d chaser -v ON_ERROR_STOP=1 -f /tmp/01.sql"
   # repeat for 02-functions.sql, then seed/seed-demo.sql (optional)
   docker exec chaser-db psql -U chaser -d chaser -f - < scripts\verify.sql
   ```
2. **n8n**: `docker run -d --name n8n -p 5678:5678 -v n8n_data:/home/node/.n8n
   docker.n8n.io/n8nio/n8n:2.49.6` (same Docker network as `chaser-db`).
3. **Credentials** (n8n UI → Credentials):
   * **Smtp** — host `smtp.gmail.com`, port `465`, secure on, user = gmail,
     password = **app password** (Google Account → Security → 2-Step → App passwords).
   * **Postgres** — host `chaser-db`, db `chaser`, user `chaser`, ssl `disable`,
     password from `.env`.
   * **Google Sheets OAuth2** — Google Cloud project with Sheets API enabled, a
     desktop OAuth client id/secret, grant the account scope to the sheet.
4. **Settings** (one-time, in Postgres):
   ```sql
   UPDATE chaser.settings SET value='true'           WHERE key='dry_run';  -- stay dry!
   UPDATE chaser.settings SET value='you@yourdomain.ie' WHERE key IN ('from_email','reply_to');
   UPDATE chaser.settings SET value='Your Name'      WHERE key IN ('from_name','owner_email');
   UPDATE chaser.settings SET value='your-business-ltd' WHERE key='business_name';
   UPDATE chaser.settings SET value='<spreadsheets.google.com/ID>' WHERE key='invoice_sheet_id';
   ```
5. **Workflows**: run `node scripts/build-workflows.js` (writes `workflows/*.json`),
   import the 3 files, activate all three (see the import/re-publish note below).
6. **Verify** before trusting it:
   * `docker exec chaser-db psql -U chaser -d chaser -c "SELECT chaser.healthcheck()"`
   * run the chaser once manually (n8n UI → Execute workflow) — dry-run rows appear
     in `chaser.reminder_log` (status `dry_run`), nothing is emailed, and no stage advances (dry runs are non-destructive)
   * check the `Invoices` tab is read: next 30-min sync (or fire via a temporary
     webhook) upserts real rows into `chaser.invoices`
   * send **one real test email to yourself** with `dry_run=false`, confirm it
     arrives, then flip back to `true` — note that this one test send advanced the stage
for real (only real sends advance stages), so the test invoice will start at stage 1
in any subsequent exercise.
7. **Go live**: `UPDATE chaser.settings SET value='false' WHERE key='dry_run';`

## 4. Operational SQL (day to day)

```sql
-- one-line status
SELECT chaser.healthcheck();

-- what will the next run send?
SELECT * FROM chaser.v_due_invoices;

-- full audit trail (incl. dry runs and failures)
SELECT l.created_at, i.external_ref, l.stage, l.status, l.recipient, l.subject
FROM chaser.reminder_log l LEFT JOIN chaser.invoices i USING (id)
ORDER BY l.created_at DESC LIMIT 50;

-- runs with counters
SELECT * FROM chaser.run_log ORDER BY id DESC LIMIT 20;

-- incidents (errors)
SELECT * FROM chaser.incidents ORDER BY id DESC LIMIT 20;

-- mark paid / snooze / customer replied
SELECT chaser.mark_paid('INV-2003');
SELECT chaser.snooze('INV-2003', CURRENT_DATE + 14);
SELECT chaser.record_reply('INV-2003');
```

## 5. What was verified before handover (live, end-to-end)

* SMTP send **delivered** for real (message-id present, `250 2.0.0 OK`).
* Sheets sync fired the full read → map → upsert chain against the real 20-column
  tab: EUR→cents, dd/mm/yyyy→ISO dates, `paid` honoured, placeholder rows skipped,
  no-email rows blocked (both in `Map Rows` and by the `upsert_invoice` guard).
* **Dry runs are non-destructive** (proven directly in Postgres, then the live
  ledger left clean): `record_reminder` with `dry_run = true` logs `dry_run`, keeps
  the stage at its current value and releases the row lock, so the same invoice is
  claimable again next run. A real (non-dry) record **does** advance the stage, and
  a duplicate claim after a real send returns a no-op. No stage ever moves because of
  a rehearsal.
* **Sync hardening proven live**: `disputed` and `paused` are real statuses (stored,
  and sticky across re-syncs even when the re-sync omits the column — `paid`/`void`
  likewise); a row missing `due_on` fails with a clean `RAISE EXCEPTION` and is
  skipped, leaving no partial state; `@example.com` / unknown emails are rejected.
* **Balance-aware copy**: a part-paid invoice emails the balance (subject and the
  "Paid so far / Balance due" rows); a fully-unpaid one emails the total, as before.
* **Statutory copy is B2B-gated and fail-closed**: stage-3 with `Customer type` in
  the business whitelist cites S.I. No. 580/2012 (ECB reference rate + 8 pp,
  €40/€70/€100); consumer / blank / missing flag gets the softer sentence. The flag
  is computed at sync time from `Customer type`.
* Dry-run E2E: plan → compose → record with zero emails sent; `reminder_log`
  shows `dry_run` rows; `log_run` counters match.
* All 8 SQL functions unit-exercised (claim/record idempotency proved, including
  the duplicate → 'duplicate' path).
* Credentials survive container restart (verified by decrypting each via n8n's own
  scheme after a restart).
* Generator ↔ exported workflows held byte-identical (deep-diff, ignoring timestamps)
  including Code-node compilation via `validate-code-nodes.js`.
* The Compose stage-3 owner alert had a latent `const owner_lines` crash (assigning a
  `const` later in the same scope) that would have thrown on every stage-3 owner
  email. Caught by the Code-node harness before it shipped; fixed to `let` and
  re-verified. Worth knowing: the harness is the safety net that catches exactly this
  class of typo, so run it after any edit to the generator.

## 6. Known quirks & limitations (be aware)

* **Re-importing an updated workflow** (n8n 2.49.6): `n8n import:workflow
  --input=file.json` matches the existing workflow by the JSON file's `id` and
  **deactivates** it as part of the update. Re-activate with `n8n publish:workflow
  --id=X` (the older `n8n update:workflow --id=X --active=true` is deprecated but
  still works). Verify with `SELECT id, name, active FROM workflow_entity` in
  `/home/node/.n8n/database.sqlite` — all three must show `active = 1`.
* **Manual execution**: `n8n execute:workflow` CLI fails on schedule-trigger
  workflows ("Missing node to start execution… contains an Execute Workflow
  Trigger node"). Fire from the UI (Execute workflow) or a webhook instead.
  Schedule/webhook runs leave no rows in `execution_entity`, so verify via the
  ledger + `docker logs n8n`. (A broker-port override —
  `N8N_RUNNERS_BROKER_PORT=5691` — gets the CLI task broker started, but the
  missing-trigger error remains for schedule-only workflows.)
* **No `delete:workflow` CLI** in 2.49.6 — deleting a workflow means an FK-chain
  purge in `database.sqlite`, or the UI.
* **No sheet write-back**: the Sheets sync is read-only against Google Sheets.
  Stage, last-sent, balance, and alert status live only in Postgres; nothing is
  ever written back to the `Invoices` tab. Treat the sheet strictly as intake.
* **Send-then-record (N8)**: on live sends, capture happens after SMTP, and the
  `record_reminder` call follows the capture. If the instance dies in that small
  window the email may have gone out but the ledger not advanced — the next run
  would send once more (identical content). Accepted as a rare duplicate over a
  missed reminder; atomic send-then-record would need transactional outbox
  (see suggested next steps).
* **`$env` is blocked in nodes** (`N8N_BLOCK_ENV_ACCESS_IN_NODE`) — any value a
  node needs must come from `chaser.settings` or a node parameter.
* **Google Sheets quirk**: `USER_ENTERED` auto-converts dates per your Google
  locale — write dates as strings you control (the template uses dd/mm/yyyy text).
* **The sync is upsert-only**: deleting a sheet row does **not** delete the ledger
  row. Use `mark_paid` / `snooze`, or delete explicitly in SQL.
* **One stage per run**: if you flip dry_run→false after a long gap, customers still
  receive at most one stage that day. That's a feature, not a bug.
* **ngrok free tier**: the static domain can be re-issued; only matters if you rely
  on webhook URLs (error-handler alert, external triggers).
* **Interest rate** (`interest_rate` setting, default `10.4` — ECB 2.60% + 8% as of
  1 Jul 2025) is **informational only**: the stage-3 letter never prints a number; it
  says "the ECB reference rate plus 8 percentage points", so the copy cannot go stale
  between ECB updates. Keep the setting updated for your own records (legal basis,
  demand letters you write by hand).
* The 20-column sheet template is the intake contract; if you change column
  headers, update `Map Rows` in `scripts/build-workflows.js` (and re-import 03).

## 7. File map

```
overdue-invoice-chaser/
├── README.md                  # short version: what, verified, go-live, settings
├── HANDOVER.md                # this file
├── docker-compose.yml         # Postgres 16 (chaser-db)
├── .env / .env.example        # DB password etc. (.env is git-ignored locally)
├── db/
│   ├── 01-schema.sql         # schema + settings seed
│   ├── 02-functions.sql      # claim/record/upsert/ops functions
│   ├── seed/seed-demo.sql    # 8 demo invoices INV-2001…2008
│   └── …
├── scripts/
│   ├── build-workflows.js    # source of truth → generates workflows/*.json
│   ├── validate-code-nodes.js# compiles all Code nodes after a build
│   └── verify.sql            # DB self-check, ends ALL CHECKS PASSED
├── workflows/                 # import-ready n8n JSON (01 main / 02 error / 03 sync)
└── credentials/               # LOCAL-ONLY plaintext references (git-ignored);
                               # keep your real credential JSONs here, never in git
```

## 8. Suggested next steps (if improving)

* Reply handling: a Gmail-inbox webhook that calls `chaser.record_reply` on
  customer replies (the DB side already exists).
* Payment links per invoice (setting `payment_link` exists globally; per-item
  would be a `metadata` field + template tweak).
* Multi-currency: schema supports a `currency` column; the sheet pipeline hardcodes EUR.
* A monthly "aging report" node writing a summary sheet/tab for the owner.

— End of handover. Questions of the "why did we do it this way" kind are answered in
the SQL comments (`db/`) and the sticky notes inside each workflow.
