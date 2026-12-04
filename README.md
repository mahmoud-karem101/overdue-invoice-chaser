# Overdue Invoice Chaser

A production-ready, self-hosted **late-payment chasing system** built on n8n + PostgreSQL.

Every weekday at **08:00 (Europe/Dublin)** it scans your open invoices, works out which are
overdue past the 7 / 14 / 30 day thresholds, and emails the customer — one stage per day, in
a polite → firm → final-notice escalation. The stage-3 final notice carries a statutory
interest/compensation paragraph (S.I. No. 580/2012) when the invoice's customer type is
business (B2B) — consumer invoices get the same escalation without the statutory wording.
When the stage-3 final notice goes out, the owner gets an internal alert so the file can be
followed up by phone.

Everything stateful lives in Postgres (`chaser` schema), so the workflow is **idempotent**:
re-runs never double-mail, concurrent runs can't claim the same invoice twice, and a failed
send is retried on the next run. One honest caveat: in the live path the email is sent
**before** the result is recorded (send → capture → `record_reminder`). If n8n dies in
that window the email may have been delivered but the ledger not advanced — the next run
will then send once more, which is a rare duplicate rather than a missed reminder. The
window is a few seconds and the duplicate is identical in content.

```
 ┌────────────────────────────────────────────────────────────────────────┐
 │  ChaserMain000001  (daily 08:00, MON-FRI, Europe/Dublin)               │
 │                                                                        │
 │  Load Settings ── Config ── Fetch Due Invoices ── Plan Reminders       │
 │                                                     │                  │
 │                                        ┌───────────┴───────────┐      │
 │                                     no              yes               │
 │                                   Log Run ──────────► Explode Items   │
 │                                       ▲                             │      │
 │                                       │                  Loop (×1)  │
 │                                       │        Throttle ── Claim     │
 │                                       │          │         Reminder │
 │                                       │          │            │      │
 │                                       │     Compose      Claimed? │
 │                                       │      Email         │ true   │
 │                                       │          │         │ false→next│
 │                                       │     Send Live?    │        │
 │                                       │      │ dry │ live│        │
 │                                       │   Record │  Send Reminder   │
 │                                       │  Result  │  Email─Capture    │
 │                                       │     ▲    │        Result   │
 │                                       │     └────┴────────────────►   │
 │                                       │  Escalate? (stage 3 + live) │
 │                                       │     │ yes                       │
 │                                       └ Send Owner Alert        │     │
 └────────────────────────────────────────────────────────────────────────┘
  ChaserErr0000001  Error handler: every failure → chaser.incidents
                    + optional Slack/Teams webhook (settings: alert_webhook_url)
  ChaserSync000001  (every 30 min) Google Sheets → chaser.invoices upsert
```

## Components

| Piece | What |
|---|---|
| `docker-compose.yml` | Postgres 16 container `chaser-db`, attached to the n8n `n8n_default` network so n8n reaches it as host `chaser-db` |
| `db/01-schema.sql` | 6 tables + settings + view `chaser.v_due_invoices` |
| `db/02-functions.sql` | `claim_reminder` (row-lock claim), `record_reminder` (atomic audit + stage advance), `log_run`, `upsert_invoice`, `mark_paid`, `snooze`, `healthcheck` |
| `db/seed/seed-demo.sql` | 8 realistic demo invoices (INV-2001…2008) covering every state |
| `workflows/` | The n8n imports: main chaser, error handler, Sheets sync |
| `credentials/` | Postgres credential, Gmail SMTP (app password), Google Sheets OAuth |
| `scripts/` | Regenerators (`build-workflows.js`, `validate-code-nodes.js`) and `verify.sql` end-to-end SQL check |

Already imported on your n8n instance and active:

* **Overdue Invoice Chaser** (`ChaserMain000001`) — the daily chaser
* **Overdue Invoice Chaser — Error Handler** (`ChaserErr0000001`) — incident capture
* **Overdue Invoice Chaser — Invoice Sync (Google Sheets)** (`ChaserSync000001`) — active, runs every 30 min, mapped to your real sheet

## Verified end-to-end

Verified on the live instance across several passes (all test rows cleaned up after):

* **Dry-run is non-destructive (F6, proven in Postgres)** — with `dry_run = true` a run
  *plans* and *composes* everything and records a `dry_run` audit row, but `record_reminder`
  does **not** advance the stage and releases the row lock — the same invoice is claimable
  again on the next run. No stage moves, no gaps start, until a **real** send happens.
  This is the safe-to-rehearse mode: dry runs never "spend" an escalation stage
  (of course a real send, if one happens, advances exactly one stage).
* **A real send advances** — the same function called with `dry_run = false` logged
  `sent` **and** moved the stage exactly once; a duplicate claim after a real send
  returns a no-op (the partial unique index on
  `(invoice_id, stage) WHERE status IN ('sent','dry_run')` still holds).
* **Sheet-sync hardening (F2/F7, proven in Postgres)** — `disputed` and `paused` are
  first-class statuses (accepted, stored, and sticky across re-syncs, even when a
  re-sync omits the column); `paid`/`void` are sticky and never downgraded. A row with
  a missing `due_on` is rejected with a clean `RAISE EXCEPTION` (row skipped, sync
  continues); a placeholder email is rejected the same way. No partial state is left
  behind in either case.
* **Balance-aware copy (F4)** — part-paid invoices show the **remaining balance** in
  the subject line ("…(balance €X)" plus "Paid so far" / "Balance due" rows in the
  summary table); fully-unpaid invoices read exactly as before.
* **Statutory wording is B2B-gated and fail-closed (F5)** — only stage-3 letters for
  customers whose `Customer type` is a business (whitelist: business / b2b / company /
  trade / corporate, set at sync time into `metadata.statutory_interest_applies`) get
  the S.I. No. 580/2012 paragraph: the regulation name, "the ECB reference rate plus
  8 percentage points" (no hard-coded % figure), and the €40/€70/€100 fixed
  compensation. A missing or non-business flag yields the softer consumer wording —
  the flag can never *create* statutory text by accident.
* **Per-row sync isolation (F7)** — one bad sheet row logs a warning and is skipped;
  the rest of the tab still upserts.
* **Live-mode guard (F8)** — with `dry_run = false` the Config node refuses to run at
  all while `from_email`/`owner_email` are still placeholder values, so the system
  cannot go live half-configured.
* **SMTP (Gmail + app password)** — a real test email was sent from
  `your.email@gmail.com` to itself and delivered (message id present, `250 2.0.0 OK`).
  Live credential: `ChaserSmtpCred01`.
* **Google Sheets sync** — `ChaserSync000001` has fired the full read → map → upsert
  chain against the real `Invoices` tab (20-column template, dd/mm/yyyy): EUR-to-cents
  conversion, ISO dates, `paid` honoured, `@example.com` template rows and no-email
  rows skipped (in `Map Rows` **and** by the `upsert_invoice` backstop).
* **Credentials** — all three (SMTP, Postgres, Google Sheets OAuth) decrypt cleanly
  under n8n's own scheme after a container restart.
* **Code nodes** — every Code node (Config, Plan, Sheet-map, Capture, Compose, Error
  format) is exercised by a test harness (`scripts/`) that runs the *generated* code,
  not a copy of it. A post-import defect found this way — `const owner_lines` that
  should have been `let`, crashing every stage-3 owner alert — was caught before any
  live send and fixed in the generator.

Email copy is GDPR/ePrivacy-safe: plain-text service message, explicit "not marketing"
footer, an honest reply footer (it only promises to stop sending if you reply with the
remittance advice — the system does not read the mailbox), and a GDPR footer naming
the business as data controller for debt recovery. Full compliance notes:
`../ireland-late-payments-research.md`.

## Going live (checklist)

It is currently in **dry-run** mode (`chaser.settings.dry_run = true`) — nothing is emailed.

1. **SMTP** — done: `ChaserSmtpCred01` is Gmail (`smtp.gmail.com:465`) with an
   app password, proven by a real delivery to the same inbox. Sender identity is
   set (`from_email` / `from_name` = `your.email@gmail.com` / `Your Name`).
2. **Test one real send** — set `dry_run` false, let one run fire, then flip it back
   if you are not happy with what you receive. Each customer moves at most one stage
   per run, so the first live run is capped.
3. **Real invoices** — the Sheets sync is already feeding your real invoices into
   `chaser.invoices`; template demo rows are auto-skipped.
4. *(optional)* **Owner alert** is already wired to the stage-3 final notice on live sends
   (`Escalate?` → `Send Owner Alert` → `owner_email` in settings).
5. *(optional)* **Incident webhook** — put a Slack/Teams incoming webhook URL in
   `alert_webhook_url` and the error handler posts there:
   ```sql
   UPDATE chaser.settings SET value = 'https://hooks.slack.com/…' WHERE key = 'alert_webhook_url';
   ```

### Settings (all in one table — no code edits ever needed)

```sql
SELECT * FROM chaser.settings ORDER BY key;
```

| key | meaning | current |
|---|---|---|
| `dry_run` | `true` = compose + log, don't send | `true` |
| `stage1_days` / `stage2_days` / `stage3_days` | escalation thresholds | 7 / 14 / 30 |
| `min_gap_days` | min days between two sends to the same customer | 5 |
| `max_per_run` | per-run cap | 50 |
| `from_email`, `from_name`, `reply_to`, `business_name` | sender identity | `your.email@gmail.com` / `Your Name` / `Your Business Ltd` |
| `owner_email` | recipient of stage-3 alerts | `your.email@gmail.com` |
| `payment_link` | optional "Pay now" button URL | empty |
| `interest_rate` | **informational only** — kept for your records; the emails deliberately quote no numeric rate (the stage-3 letter says "the ECB reference rate plus 8 percentage points", per the Regulations) | `10.4` (recorded rate, from 1 Jul 2025) |
| `alert_webhook_url` | error-handler Slack/Teams webhook | empty |
| `invoice_sheet_id` / `invoice_sheet_tab` | Sheets sync target | wired (real sheet, tab `Invoices`) |

```sql
UPDATE chaser.settings SET value = 'false' WHERE key = 'dry_run';   -- GO LIVE
```

## Feeding invoices in

**Google Sheets** (recommended, already live and feeding the ledger): the `Invoices`
tab uses your 20-column template (dd/mm/yyyy, EUR amounts). `invoice_sheet_id` is
already set in `chaser.settings`. Re-import `03-google-sheets-sync.json` from scratch
if needed, then activate it (its Schedule trigger runs every 30 minutes, ahead of the
08:00 chaser). The sync upserts by `external_ref` and never downgrades state.

**Manual / other sources**: call the same function the sync uses:

```sql
SELECT chaser.upsert_invoice('{ "external_ref":"INV-9001", "customer_name":"Jane",
  "customer_email":"jane@corp.ie", "amount_cents":125000, "due_on":"2026-11-01" }'::jsonb);
```

`customer_email` is required to be a real address — the function rejects blank,
`@example.com` and `unknown@example.com` values with an explanatory error (the same
rule the Sheets sync applies before it ever reaches Postgres).

Operations:

```sql
SELECT chaser.mark_paid('INV-2003');          -- paid, stops chasing
SELECT chaser.record_reply('INV-2003');       -- customer replied → view stops offering
SELECT chaser.snooze('INV-2003', '2026-12-31'); -- agreed payment date
SELECT * FROM chaser.healthcheck();           -- one-row status
```

## Operations SQL

```sql
-- What will the next run do?
SELECT * FROM chaser.v_due_invoices;

-- Full audit trail
SELECT l.invoice_id, i.external_ref, l.stage, l.status, l.recipient, l.subject, l.created_at
  FROM chaser.reminder_log l LEFT JOIN chaser.invoices i USING (id)
 ORDER BY l.created_at DESC LIMIT 50;

-- Every run with counters
SELECT * FROM chaser.run_log ORDER BY id DESC LIMIT 20;

-- Incidents (from the error handler)
SELECT * FROM chaser.incidents ORDER BY id DESC LIMIT 20;
```

## Database

* Container: `chaser-db` (Postgres 16), compose project in this folder, on external network
  `n8n_default` → inside n8n the host is just `chaser-db`.
* Connection: user `chaser`, password in `.env` (`DB_PASSWORD`).
* Rebuild from scratch:
  ```powershell
  docker compose -f overdue-invoice-chaser\docker-compose.yml down
  docker compose -f overdue-invoice-chaser\docker-compose.yml up -d
  docker exec -e PGPASSWORD=$(Get-Content overdue-invoice-chaser\.env | Select-String DB_PASSWORD).ToString().Trim() `
    chaser-db psql -U chaser -d chaser -f /docker-entrypoint-initdb.d/...   # or copy the .sql files in
  ```
  (The init scripts run automatically on first container start: `01-schema.sql`,
  `02-functions.sql`, `seed/seed-demo.sql`, plus `scripts/verify.sql` is a standalone check
  that finishes with `ALL CHECKS PASSED`.)

## External access (ngrok)

The n8n UI + webhooks are exposed on your static ngrok domain
`https://your-subdomain.ngrok-free.dev` (already in n8n's `WEBHOOK_URL`):

```powershell
& "C:\…\ngrok.exe" http --url=https://your-subdomain.ngrok-free.dev 5678
```

n8n uses that URL for all public-facing webhook paths. Keep ngrok running for scheduled
webhook-triggered flows; schedule-triggered flows like this chaser don't need it.

## Regenerating workflows

`scripts/build-workflows.js` is the single source of truth for the workflow JSON (all Code
nodes are string templates in that file). After editing it:

```powershell
# inside the n8n container (Node 26 has all required modules)
docker cp overdue-invoice-chaser\scripts\build-workflows.js n8n:/tmp/build/
docker exec n8n node /tmp/build/build-workflows.js /tmp/build/out
docker exec n8n node /tmp/build/validate-code-nodes.js /tmp/build/out   # compiles every Code node
docker cp n8n:/tmp/build/out/01-overdue-invoice-chaser.json overdue-invoice-chaser\workflows\
# re-import (matches by the JSON file id, DEACTIVATES the workflow, then re-publish)
docker cp overdue-invoice-chaser\workflows\01-overdue-invoice-chaser.json n8n:/tmp/
docker exec n8n n8n import:workflow --input=/tmp/01-overdue-invoice-chaser.json
docker exec n8n n8n publish:workflow --id=ChaserMain000001
```

`n8n import:workflow` matches the existing workflow by the `id` field in the JSON and
**deactivates** it as part of the update — always follow it with
`n8n publish:workflow --id=<id>` (the older `update:workflow --active=true` is deprecated).
Repeat per workflow (01 = `ChaserMain000001`, 02 = `ChaserErr0000001`,
03 = `ChaserSync000001`), then confirm `active = 1` for each in
`/home/node/.n8n/database.sqlite` (`workflow_entity` table).

## Known quirks (documented so they're never "discovered" again)

* **Postgres credential `ssl` must be the string `"disable"`** — the node treats any value
  other than `disable`/undefined as SSL ON, and `chaser-db` has no SSL.
* The Postgres credential field is **`database`**, not `db` (a `db` key connects you
  somewhere unexpected).
* `N8N_BLOCK_ENV_ACCESS_IN_NODE` is ON, so workflow Code nodes can **not** read `$env` —
  the error handler therefore reads `alert_webhook_url` from `chaser.settings` instead.
* Dates come back from the Postgres node as JS `Date` objects — always go through
  `toISO()` in the Compose node, never `String(date).slice(0,10)`.
* Inside the loop, nodes after the Postgres `Claim Reminder` node receive **the claim
  result** as `$json`; the invoice itself comes from `$('Throttle').first().json`.
* `n8n export:credentials` outputs still-encrypted data; decrypt manually if you need a
  plaintext snapshot (Salted__ aes-256-cbc, key in `/home/node/.n8n/config`).
