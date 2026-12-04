/* Builds the n8n workflow JSON files.
 * Run inside the n8n container:  node /tmp/build/build-workflows.js
 * Output: /tmp/build/out/*.json
 */
const fs = require('fs');
const path = require('path');

const OUT = process.argv[2] || '/tmp/build/out';
fs.mkdirSync(OUT, { recursive: true });

const PG_CRED = { postgres: { id: 'ChaserPgCred0001', name: 'Chaser Postgres' } };
const SMTP_CRED = { smtp: { id: 'ChaserSmtpCred01', name: 'Chaser SMTP (Gmail + app password)' } };

const now = new Date().toISOString();

/* ------------------------------------------------------------------ code --- */

const CONFIG_CODE = [
  "const rows = $input.all().map(function (i) { return i.json; });",
  "const s = Object.fromEntries(rows.map(function (r) { return [r.key, r.value]; }));",
  "const num = function (k, d) {",
  "  const n = Number(s[k]);",
  "  return Number.isFinite(n) && n > 0 ? n : d;",
  "};",
  "const flag = function (k, d) {",
  "  const v = String(s[k] === undefined ? '' : s[k]).trim().toLowerCase();",
  "  if (v === '') return d;",
  "  return ['1', 'true', 'yes', 'on'].indexOf(v) !== -1;",
  "};",
  "",
  "const cfg = {",
  "  run_started_at: new Date().toISOString(),",
  "  dry_run: flag('dry_run', true),",
  "  business_name: s.business_name || 'Your Business',",
  "  from_name: s.from_name || 'Accounts',",
  "  from_email: String(s.from_email || '').trim(),",
  "  reply_to: String(s.reply_to || s.from_email || '').trim(),",
  "  owner_email: String(s.owner_email || '').trim(),",
  "  payment_link: String(s.payment_link || '').trim(),",
  "  interest_rate: s.interest_rate || '10.4',",
  "  stage1_days: num('stage1_days', 7),",
  "  stage2_days: num('stage2_days', 14),",
  "  stage3_days: num('stage3_days', 30),",
  "  min_gap_days: num('min_gap_days', 5),",
  "  max_per_run: num('max_per_run', 50),",
  "};",
  "",
  "if (!cfg.dry_run && cfg.from_email === '') {",
  "  throw new Error('dry_run is off but from_email is empty in chaser.settings');",
  "}",
  "// The stage-3 alert must have a real recipient or it silently vanishes.",
  "// Placeholder addresses (example.com / yourbusiness.com) count as empty.",
  "const oe = cfg.owner_email.toLowerCase();",
  "const badOwner = (['', 'yourbusiness@example.com', 'you@example.com', 'owner@example.com', 'you@yourbusiness.com'].indexOf(oe) !== -1) || oe.indexOf('@example.com') !== -1 || oe.indexOf('@yourbusiness') !== -1;",
  "if (!cfg.dry_run && badOwner) {",
  "  throw new Error('dry_run is off but owner_email is empty or a placeholder in chaser.settings - stage-3 alerts would be lost');",
  "}",
  "if (!(cfg.stage1_days < cfg.stage2_days && cfg.stage2_days < cfg.stage3_days)) {",
  "  throw new Error('Stage thresholds must increase: stage1_days < stage2_days < stage3_days');",
  "}",
  "return [{ json: cfg }];",
].join('\n');

const PLAN_CODE = [
  "const cfg = $('Config').first().json;",
  "const all = $input.all();",
  "const planned = [];",
  "let tooEarly = 0;",
  "let inGap = 0;",
  "",
  "for (const item of all) {",
  "  const inv = item.json;",
  "  const days = Number(inv.days_overdue);",
  "  const current = Number(inv.stage || 0);",
  "",
  "  let target = 0;",
  "  if (days >= cfg.stage3_days) target = 3;",
  "  else if (days >= cfg.stage2_days) target = 2;",
  "  else if (days >= cfg.stage1_days) target = 1;",
  "",
  "  if (target === 0 || target <= current) { tooEarly++; continue; }",
  "",
  "  const since = (inv.days_since_last === null || inv.days_since_last === undefined)",
  "    ? null : Number(inv.days_since_last);",
  "  if (since !== null && since < cfg.min_gap_days) { inGap++; continue; }",
  "",
  "  // One stage per run: escalation must read as a sequence to the customer,",
  "  // never a burst of catch-up emails.",
  "  const stage = Math.min(target, current + 1);",
  "  planned.push(Object.assign({}, inv, { stage: stage, lock_seconds: 300, config: cfg }));",
  "}",
  "",
  "planned.sort(function (a, b) { return Number(b.days_overdue) - Number(a.days_overdue); });",
  "const capped = planned.slice(0, cfg.max_per_run);",
  "",
  "return [{",
  "  json: {",
  "    planned: capped,",
  "    stats: {",
  "      candidates: all.length,",
  "      planned: capped.length,",
  "      dropped_by_cap: planned.length - capped.length,",
  "      skipped_too_early: tooEarly,",
  "      skipped_min_gap: inGap,",
  "    },",
  "  },",
  "}];",
].join('\n');

const EXPLODE_CODE = [
  "return $json.planned.map(function (row) { return { json: row }; });",
].join('\n');

const COMPOSE_CODE = [
  "// $json here is the Claim Reminder result ({claimed}); the loop's own item",
  "// (the full invoice + config) is the Throttle node's output.",
  "const inv = $('Throttle').first().json;",
  "const claimed = $json.claimed === true;",
  "if (!claimed) return { json: Object.assign({ status: 'skipped_duplicate' }, inv) };",
  "const cfg = inv.config;",
  "",
  "const esc = function (v) {",
  "  const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' };",
  "  return String(v === null || v === undefined ? '' : v).replace(/[&<>\"']/g, function (c) { return map[c]; });",
  "};",
  "const strip = function (s) { return String(s).replace(/<[^>]+>/g, ''); };",
  "",
  "const fmt = new Intl.NumberFormat('en-IE', { style: 'currency', currency: inv.currency || 'EUR' });",
  "const totalCents = Number(inv.amount_cents);",
  "const dueCents = (inv.balance_cents === undefined || inv.balance_cents === null) ? totalCents : Number(inv.balance_cents);",
  "// Headline figure = the amount still owed. Falls back to the invoice total when",
  "// no balance was provided, so fully-unpaid emails read as before.",
  "const hasBalance = dueCents >= 0 && dueCents < totalCents;",
  "const money = fmt.format((hasBalance ? dueCents : totalCents) / 100);",
  "const days = Number(inv.days_overdue);",
  "const stage = Number(inv.stage);",
  "const ref = String(inv.external_ref);",
  "const name = String(inv.customer_name);",
  "const company = String(inv.company_name || name);",
  "",
  "const toISO = function (v) {",
  "  if (!v) return '';",
  "  const d = (v instanceof Date) ? v : new Date(String(v).trim());",
  "  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);",
  "};",
  "const dueISO = toISO(inv.due_on);",
  "const parts = dueISO.split('-').map(Number);",
  "const dueLabel = isNaN(parts[0]) || isNaN(parts[1]) || isNaN(parts[2])",
  "  ? ''",
  "  : new Intl.DateTimeFormat('en-IE', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })",
  "      .format(new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])));",
  "",
  "const greeting = stage === 3 ? 'Dear ' + name + ',' : 'Hi ' + name + ',';",
  "// \"invoice ref for €X\" or \"invoice ref (balance €X)\" so part-paid invoices",
  "// are never described as being worth more than they are.",
  "const amtPhrase = hasBalance",
  "  ? '(balance <strong>' + money + '</strong>)'",
  "  : 'for <strong>' + money + '</strong>';",
  "// Fail-closed: the S.I. 580/2012 statutory wording (interest + EUR 40/70/100",
  "// compensation) is only lawful for commercial (business) transactions. The",
  "// flag is set from the sheet's Customer type at sync time; blank/unknown =",
  "// consumer wording, always. A missing flag must never produce statutory text.",
  "const statutory = (inv.statutory_interest_applies === true || String(inv.statutory_interest_applies) === 'true');",
  "",
  "let subject;",
  "let paras;",
  "let closing;",
  "",
  "if (stage === 1) {",
  "  subject = 'Friendly reminder: invoice ' + ref + ' (' + money + ')';",
  "  paras = [",
  "    'I hope you are well. This is a quick, friendly reminder that invoice <strong>' + esc(ref) + '</strong> ' + amtPhrase + ' was due on ' + dueLabel + ' and is now ' + days + ' days past due.',",
  "    'If it has already been paid, please ignore this message and accept our thanks. If it is still outstanding, could you let us know when we can expect payment?',",
  "  ];",
  "  closing = 'No action is needed beyond a quick reply. We are happy to help if anything is unclear.';",
  "} else if (stage === 2) {",
  "  subject = 'Overdue by ' + days + ' days: invoice ' + ref + ' (' + money + ')';",
  "  paras = [",
  "    'I am following up on invoice <strong>' + esc(ref) + '</strong> for <strong>' + money + '</strong>, which was due on ' + dueLabel + '. It is now <strong>' + days + ' days overdue</strong>' + (hasBalance ? ' and <strong>' + money + '</strong> is still outstanding.' : ' and remains unpaid.'),",
  "    'Could you confirm a specific payment date, or let us know if there is an issue we need to resolve first? If payment has already been made, please send the remittance advice so we can reconcile it.',",
  "  ];",
  "  closing = 'We would like to keep this simple and avoid any disruption to the account.';",
  "} else {",
  "  subject = 'Final notice before escalation: invoice ' + ref + ' (' + money + ')';",
  "  paras = [",
  "    'Invoice <strong>' + esc(ref) + '</strong> ' + amtPhrase + ', due on ' + dueLabel + ', is now <strong>' + days + ' days overdue</strong>. Despite previous reminders, we have not received payment or a payment date.',",
  "  ];",
  "  if (statutory) {",
  "    paras.push(",
  "      'Unless payment is received, or a written payment plan is agreed, within <strong>7 days</strong> of this notice, we will escalate the account. As this is a commercial transaction, we may also claim statutory late-payment interest under the European Communities (Late Payment in Commercial Transactions) Regulations 2012 (S.I. No. 580/2012) at the rate provided in those Regulations (the ECB reference rate plus 8 percentage points), and fixed compensation of EUR 40, EUR 70 or EUR 100 depending on the amount owed.'",
  "    );",
  "  } else {",
  "    paras.push(",
  "      'Unless payment is received, or a written payment plan is agreed, within <strong>7 days</strong> of this notice, we will escalate the account. If payment is late, we may also charge interest on the outstanding balance where permitted by law.',",
  "    );",
  "  }",
  "  paras.push('If there is a genuine reason for the delay, please contact us today so we can agree a way forward.');",
  "  closing = '';",
  "}",
  "",
  "const row = function (k, v) {",
  "  return '<tr><td style=\"padding:4px 18px 4px 0;color:#6b7280\">' + k + '</td><td style=\"padding:4px 0\"><strong>' + v + '</strong></td></tr>';",
  "};",
  "const summary = '<table style=\"border-collapse:collapse;margin:18px 0;font-size:14px\">'",
  "  + row('Invoice', esc(ref))",
  "  + row('Amount', fmt.format(totalCents / 100))",
  "  + (hasBalance ? row('Paid so far', fmt.format((totalCents - dueCents) / 100)) : '')",
  "  + (hasBalance ? row('Balance due', money) : '')",
  "  + row('Due date', dueLabel)",
  "  + row('Days overdue', String(days))",
  "  + '</table>';",
  "",
  "const payLine = cfg.payment_link",
  "  ? '<p style=\"margin:18px 0\"><a href=\"' + esc(cfg.payment_link) + '\" style=\"background:#1f6feb;color:#ffffff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block\">Pay ' + money + ' now</a></p>'",
  "  : '';",
  "",
  "// GDPR: who processes the data and why. We do not auto-stop on a reply -",
  "// we never read the mailbox - so the footer must promise only what is true.",
  "const gdprFoot = 'Your details (name, email address and billing information) are processed by ' + esc(cfg.business_name)",
  "  + ' for debt recovery in accordance with the GDPR'",
  "  + (cfg.privacy_notice_url ? ' - see our privacy notice: ' + esc(cfg.privacy_notice_url) : '')",
  "  + '. Questions about your data: reply to this email.';",
  "const replyFoot = ' If you have already paid, please reply with the remittance advice and we will not send any further reminders. If you believe this message is an error, reply and we will correct it.';",
  "const footerPlain = cfg.business_name + ' - ' + cfg.from_email",
  "  + '. This is a service message about invoice ' + ref + ', sent to you as the billing contact for this account. It is not marketing.'",
  "  + replyFoot.replace(/&amp;/g, '&')",
  "  + ' ' + gdprFoot.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '\"').replace(/&#39;/g, \"'\") + '.';",
  "const footerHtml = '<p style=\"font-size:12px;color:#6b7280;line-height:1.5\">'",
  "  + esc(cfg.business_name) + ' - ' + esc(cfg.from_email)",
  "  + '. This is a service message about invoice ' + esc(ref) + ', sent to you as the billing contact for this account. It is not marketing.'",
  "  + replyFoot",
  "  + ' ' + gdprFoot + '</p>';",
  "",
  "const html = '<!doctype html><html><body style=\"font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827;line-height:1.6;max-width:640px;margin:0 auto;padding:8px\">'",
  "  + '<p>' + esc(greeting) + '</p>'",
  "  + paras.map(function (p) { return '<p>' + p + '</p>'; }).join('')",
  "  + summary",
  "  + payLine",
  "  + (closing ? '<p>' + closing + '</p>' : '')",
  "  + '<p style=\"margin-top:24px\">Kind regards,<br>' + esc(cfg.from_name) + '<br>' + esc(cfg.business_name) + '</p>'",
  "  + '<hr style=\"border:none;border-top:1px solid #e5e7eb;margin:24px 0\">'",
  "  + footerHtml",
  "  + '</body></html>';",
  "",
  "const plainMeta = [",
  "  'Invoice: ' + ref,",
  "  'Amount: ' + (hasBalance ? fmt.format(totalCents / 100) + ' (balance ' + money + ')' : money),",
  "  'Due date: ' + dueLabel,",
  "  'Days overdue: ' + String(days)",
  "];",
  "const text = [greeting, '']",
  "  .concat(paras.map(strip))",
  "  .concat([''])",
  "  .concat(plainMeta)",
  "  .concat([''])",
  "  .concat(closing ? [strip(closing), ''] : [])",
  "  .concat(['Kind regards,', cfg.from_name, cfg.business_name, '', '---', footerPlain])",
  "  .join('\\n');",
  "",
  "const owner_subject = 'Action needed: final notice sent to ' + company + ' (' + ref + ')';",
  "let owner_lines = [",
  "  'The stage-3 final notice has just been ' + (cfg.dry_run ? 'dry-run (NOT sent) for ' : 'emailed to ') + name + ' <' + inv.customer_email + '>.',",
  "  '',",
  "  'Customer: ' + company,",
  "  'Invoice: ' + ref,",
  "];",
  "if (hasBalance) {",
  "  owner_lines.push('Total: ' + fmt.format(totalCents / 100), 'Paid: ' + fmt.format((totalCents - dueCents) / 100), 'Balance due: ' + money);",
  "} else {",
  "  owner_lines.push('Amount: ' + money);",
  "}",
  "owner_lines = owner_lines.concat([",
  "  'Due: ' + dueLabel + ' (' + days + ' days overdue)',",
  "  '',",
  "  'Suggested next step: call today. Ask for a specific payment date, confirm it in writing, and set paused_until if a plan is agreed.',",
  "]);",
  "const owner_text = owner_lines.join('\\n');",
  "",
  "return {",
  "  json: {",
  "    invoice_id: inv.invoice_id,",
  "    stage: stage,",
  "    external_ref: ref,",
  "    customer_name: name,",
  "    company_name: company,",
  "    customer_email: inv.customer_email,",
  "    amount_cents: inv.amount_cents,",
  "    currency: inv.currency,",
  "    days_overdue: days,",
  "    dry_run: cfg.dry_run,",
  "    from_name: cfg.from_name,",
  "    from_email: cfg.from_email,",
  "    reply_to: cfg.reply_to,",
  "    owner_email: cfg.owner_email,",
  "    subject: subject,",
  "    html: html,",
  "    text: text,",
  "    owner_subject: owner_subject,",
  "    owner_text: owner_text,",
  "    status: cfg.dry_run ? 'dry_run' : 'pending',",
  "    provider_message_id: null,",
  "    error: null,",
  "  },",
  "};",
].join('\n');

const CAPTURE_CODE = [
  "const composed = $('Compose Email').first().json;",
  "const result = $json;",
  "let errorText = null;",
  "if (result.error) {",
  "  errorText = typeof result.error === 'string' ? result.error : JSON.stringify(result.error);",
  "} else if (Array.isArray(result.rejected) && result.rejected.length > 0) {",
  "  errorText = 'Rejected by SMTP: ' + result.rejected.join(', ');",
  "}",
  "const failed = errorText !== null;",
  "return {",
  "  json: Object.assign({}, composed, {",
  "    status: failed ? 'failed' : 'sent',",
  "    provider_message_id: result.messageId || null,",
  "    error: errorText,",
  "  }),",
  "};",
].join('\n');

const ERROR_FORMAT_CODE = [
  "const t = (($node && $node['On Workflow Error'] || {}).json) || {};",
  "const exec = t.execution || {};",
  "const wf = t.workflow || {};",
  "const err = exec.error || {};",
  "let hook = '';",
  "try {",
  "  const rows = $input.all().map(function (r) { return r.json; });",
  "  if (rows.length) hook = String(rows[0].alert_webhook_url || '');",
  "} catch (e) {}",
  "return [{",
  "  json: {",
  "    workflow_name: wf.name || 'unknown',",
  "    workflow_id: String(wf.id || ''),",
  "    execution_id: String(exec.id || ''),",
  "    node_name: exec.lastNodeExecuted || '',",
  "    message: String(err.message || 'Unknown error').slice(0, 2000),",
  "    stack: String(err.stack || '').slice(0, 8000),",
  "    execution_url: exec.url || '',",
  "    alert_webhook_url: hook,",
  "  },",
  "}];",
].join('\n');

const SHEET_CONFIG_CODE = [
  "const rows = $input.all().map(function (i) { return i.json; });",
  "const s = Object.fromEntries(rows.map(function (r) { return [r.key, r.value]; }));",
  "return [{ json: {",
  "  invoice_sheet_id: String(s.invoice_sheet_id || '').trim(),",
  "  invoice_sheet_tab: String(s.invoice_sheet_tab || 'Invoices').trim(),",
  "} }];",
].join('\n');

const SHEET_MAP_CODE = [
  "// Map rows from the 'Invoice Chaser - Template' sheet layout (20 cols, dd/mm/yyyy).",
  "// Google Sheets node returns real column names as the keys (from the header row).",
  "const rows = $input.all().map(function (i) { return i.json; });",
  "const out = [];",
  "const iso = function (v) {",
  "  if (v === null || v === undefined || v === '') return '';",
  "  if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);",
  "  const s = String(v).trim();",
  "  const m = s.match(/^(\\d{4})-(\\d{2})-(\\d{2})/);",
  "  if (m) return m[1] + '-' + m[2] + '-' + m[3];",
  "  const dmy = s.match(/^(\\d{1,2})\\/(\\d{1,2})\\/(\\d{4})$/);",
  "  if (dmy) return dmy[3] + '-' + dmy[2].padStart(2, '0') + '-' + dmy[1].padStart(2, '0');",
  "  const d = new Date(s);",
  "  return isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);",
  "};",
  "const cents = function (v) {",
  "  if (v === null || v === undefined || v === '') return 0;",
  "  const n = Number(String(v).replace(/[^0-9.\\-]/g, ''));",
  "  return isNaN(n) ? 0 : Math.round(n * 100);",
  "};",
  "for (const r of rows) {",
  "  const ref = String(r['Invoice ID'] || r['External Ref'] || '').trim();",
  "  if (!ref) continue;",
  "  const email = String(r['Customer email'] || r['Customer Email'] || '').trim().toLowerCase();",
  "  // Rows without a deliverable address can't be chased - skip them.",
  "  if (email === '' || email.indexOf('@') === -1) continue;",
  "  // Built-in placeholder rows from the template are skipped (they use demo",
  "  // emails). Delete that check if your real invoices could ever look like these.",
  "  if (email.indexOf('@example.com') !== -1) continue;",
  "  const st = String(r['Status'] || 'open').trim().toLowerCase();",
  "  // Whitelist only. Disputed / waived / cancelled / typos must be PAUSED:",
  "  // the chaser should never invent a reason to chase an invoice it was",
  "  // told is not to be chased. Reappears automatically once the sheet",
  "  // gets a whitelisted status again.",
  "  let status = ['open', 'paid', 'void', 'paused'].indexOf(st) !== -1 ? st : 'paused';",
  "  const total = cents(r['Amount']);",
  "  const paid = cents(r['Amount paid']);",
  "  const sheetBalance = cents(r['Balance']);",
  "  // Prefer the Balance column when it says something; otherwise derive",
  "  // it. (Balance - Amount paid would double-subtract the paid amount.)",
  "  let balance = (r['Balance'] === undefined || r['Balance'] === null || String(r['Balance']).trim() === '')",
  "    ? total - paid : sheetBalance;",
  "  // A fully-settled invoice is paid even if the Status column was never updated.",
  "  if (status !== 'paid' && status !== 'void' && total > 0 && balance <= 0) status = 'paid';",
  "  // S.I. 580/2012 (statutory interest + EUR 40/70/100 compensation) applies only",
  "  // to commercial transactions. Fail-closed: only an explicit business marker",
  "  // gets the statutory wording; blank / consumer / typo never does.",
  "  const ctype = String(r['Customer type'] || '').trim();",
  "  const statutory = ['business', 'b2b', 'company', 'trade', 'corporate'].indexOf(ctype.toLowerCase()) !== -1;",
  "  const issued = iso(r['Invoice date']);",
  "  const due = iso(r['Due date']);",
  "  // Bad data must never take the whole sync run down: log and skip.",
  "  if (due === '') {",
  "    console.warn('sync: skipped ' + ref + ' - Due date missing or unparseable (check dd/mm/yyyy / yyyy-mm-dd)');",
  "    continue;",
  "  }",
  "  if (total <= 0) {",
  "    console.warn('sync: skipped ' + ref + ' - Amount missing, zero or negative');",
  "    continue;",
  "  }",
  "  out.push({ json: {",
  "    external_ref: ref,",
  "    customer_name: String(r['Customer name'] || '').trim(),",
  "    customer_email: email,",
  "    company_name: '',",
  "    amount_cents: total,",
  "    currency: 'EUR',",
  "    issued_on: issued,",
  "    due_on: due,",
  "    status: status,",
  "    paid_on: status === 'paid' ? due : '',",
  "    owner_email: '',",
  "    notes: String(r['Job description'] || '').trim(),",
  "    source: 'google_sheets',",
  "    metadata: {",
  "      'customer_phone': String(r['Customer phone'] || '').trim(),",
  "      'customer_type': ctype,",
  "      'statutory_interest_applies': statutory,",
  "      'balance_cents': balance,",
  "      'last_reminder_stage': Number(r['Last reminder stage'] || 0) || 0,",
  "      'last_reminder_date': iso(r['Last reminder date']),",
  "      'owner_alerted': String(r['Owner alerted'] || 'No').trim() === 'Yes',",
  "      'flag': String(r['Flag'] || '').trim(),",
  "      'sheet_notes': String(r['Notes'] || '').trim(),",
  "    },",
  "  } });",
  "}",
  "return out;",
].join('\n');

/* --------------------------------------------------------------- helpers --- */

const MAIN_ID = 'ChaserMain000001';
const ERR_ID = 'ChaserErr0000001';
const SYNC_ID = 'ChaserSync000001';

function code(name, position, jsCode, mode) {
  return {
    parameters: { mode: mode || 'runOnceForAllItems', jsCode },
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position,
    id: name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20) + 'Cd',
    name,
  };
}

function pg(name, position, query, replacements, extra) {
  const parameters = { operation: 'executeQuery', query, options: {} };
  if (replacements) parameters.options.queryReplacement = replacements;
  return Object.assign(
    {
      parameters,
      type: 'n8n-nodes-base.postgres',
      typeVersion: 2.8,
      position,
      id: name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20) + 'Pg',
      name,
      credentials: PG_CRED,
      retryOnFail: true,
      maxTries: 3,
      waitBetweenTries: 2000,
    },
    extra || {}
  );
}

function ifNode(name, position, conditions) {
  return {
    parameters: {
      conditions: {
        options: {
          caseSensitive: true,
          leftValue: '',
          typeValidation: 'loose',
          version: 2,
        },
        conditions,
        combinator: 'and',
      },
      options: {},
    },
    type: 'n8n-nodes-base.if',
    typeVersion: 2.2,
    position,
    id: name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 20) + 'If',
    name,
  };
}

function link(node, index) {
  return { node, type: 'main', index: index || 0 };
}

/* ------------------------------------------------------------ main flow --- */

const mainNodes = [
  {
    parameters: {
      rule: {
        interval: [{ field: 'cronExpression', expression: '0 8 * * 1-5' }],
      },
    },
    type: 'n8n-nodes-base.scheduleTrigger',
    typeVersion: 1.2,
    position: [-560, 320],
    id: 'ChaserSchedule01',
    name: 'Daily 08:00',
  },
  pg('Load Settings', [-340, 320], 'SELECT key, value FROM chaser.settings ORDER BY key'),
  code('Config', [-120, 320], CONFIG_CODE),
  pg('Fetch Due Invoices', [100, 320], 'SELECT * FROM chaser.v_due_invoices LIMIT 1000'),
  code('Plan Reminders', [320, 320], PLAN_CODE),
  ifNode('Any Due?', [540, 320], [
    {
      id: 'cond-any',
      leftValue: '={{ $json.planned.length }}',
      rightValue: 0,
      operator: { type: 'number', operation: 'gt' },
    },
  ]),
  code('Explode Items', [760, 220], EXPLODE_CODE),
  {
    parameters: { batchSize: 1, options: {} },
    type: 'n8n-nodes-base.splitInBatches',
    typeVersion: 3,
    position: [980, 220],
    id: 'ChaserLoop000001',
    name: 'Loop Over Invoices',
  },
  {
    parameters: { amount: 1.5, unit: 'seconds' },
    type: 'n8n-nodes-base.wait',
    typeVersion: 1.1,
    position: [1200, 220],
    id: 'ChaserWait000001',
    name: 'Throttle',
    webhookId: 'chaser-throttle',
  },
  pg(
    'Claim Reminder',
    [1420, 220],
    'SELECT chaser.claim_reminder($1::bigint, $2::smallint, $3::integer) AS claimed',
    '={{ [$json.invoice_id, $json.stage, $json.lock_seconds] }}'
  ),
  ifNode('Claimed?', [1640, 220], [
    {
      id: 'cond-claimed',
      leftValue: '={{ $json.claimed ? 1 : 0 }}',
      rightValue: 1,
      operator: { type: 'number', operation: 'equals' },
    },
  ]),
  code('Compose Email', [1860, 120], COMPOSE_CODE, 'runOnceForEachItem'),
  ifNode('Send Live?', [2080, 120], [
    {
      id: 'cond-live',
      leftValue: '={{ $json.dry_run ? 1 : 0 }}',
      rightValue: 0,
      operator: { type: 'number', operation: 'equals' },
    },
  ]),
  {
    parameters: {
      fromEmail: '={{ $json.from_name }} <{{ $json.from_email }}>',
      toEmail: '={{ $json.customer_email }}',
      subject: '={{ $json.subject }}',
      emailFormat: 'both',
      text: '={{ $json.text }}',
      html: '={{ $json.html }}',
      options: {
        replyTo: '={{ $json.reply_to }}',
        appendAttribution: false,
      },
    },
    type: 'n8n-nodes-base.emailSend',
    typeVersion: 2.1,
    position: [2300, 20],
    id: 'ChaserSendEmail01',
    name: 'Send Reminder Email',
    credentials: SMTP_CRED,
    retryOnFail: true,
    maxTries: 3,
    waitBetweenTries: 5000,
    onError: 'continueRegularOutput',
  },
  code('Capture Send Result', [2520, 20], CAPTURE_CODE, 'runOnceForEachItem'),
  pg(
    'Record Result',
    [2740, 120],
    [
      'SELECT',
      '  $2::smallint AS stage,',
      '  $3::text     AS status,',
      '  $9::text     AS owner_email,',
      '  chaser.record_reminder($1::bigint, $2::smallint, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text) AS ok',
    ].join('\n'),
    '={{ [$json.invoice_id, $json.stage, $json.status, $json.customer_email, $json.subject, $json.html, $json.provider_message_id, $json.error, $json.owner_email] }}'
  ),
  ifNode('Escalate?', [2960, 120], [
    {
      id: 'cond-stage',
      leftValue: '={{ $json.stage }}',
      rightValue: 3,
      operator: { type: 'number', operation: 'equals' },
    },
    {
      id: 'cond-status',
      leftValue: '={{ $json.status }}',
      rightValue: 'sent',
      operator: { type: 'string', operation: 'equals' },
    },
    {
      id: 'cond-owner',
      leftValue: '={{ $json.owner_email }}',
      rightValue: '',
      operator: { type: 'string', operation: 'notEquals' },
    },
  ]),
  {
    parameters: {
      fromEmail: "={{ $('Compose Email').first().json.from_name }} <{{ $('Compose Email').first().json.from_email }}>",
      toEmail: '={{ $json.owner_email }}',
      subject: "={{ $('Compose Email').first().json.owner_subject }}",
      emailFormat: 'text',
      text: "={{ $('Compose Email').first().json.owner_text }}",
      options: { appendAttribution: false },
    },
    type: 'n8n-nodes-base.emailSend',
    typeVersion: 2.1,
    position: [3180, 20],
    id: 'ChaserOwnerAlert1',
    name: 'Send Owner Alert',
    credentials: SMTP_CRED,
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 3000,
    onError: 'continueRegularOutput',
  },
  pg(
    'Log Run',
    [760, 540],
    'SELECT chaser.log_run($1::timestamptz, $2::text) AS run_id',
    "={{ [$('Config').first().json.run_started_at, 'scheduled run'] }}",
    { executeOnce: true }
  ),
  {
    parameters: {},
    type: 'n8n-nodes-base.noOp',
    typeVersion: 1,
    position: [980, 540],
    id: 'ChaserEnd0000001',
    name: 'Done',
  },
  {
    parameters: {
      content:
        '## Overdue Invoice Chaser\n\n' +
        'Runs weekdays at 08:00 Europe/Dublin.\n\n' +
        '1. Load settings from `chaser.settings`\n' +
        '2. Read every invoice that is legally chasable (`chaser.v_due_invoices`)\n' +
        '3. Decide the next escalation stage (7 / 14 / 30 days, one step per run)\n' +
        '4. Atomically claim the invoice so two runs can never double-send\n' +
        '5. Compose, send (or dry-run), and write the audit row\n' +
        '6. Alert the owner at stage 3\n\n' +
        '**Dry run is ON by default.** Flip `dry_run` to `false` in `chaser.settings` only after the SMTP credential is attached.',
      height: 460,
      width: 520,
      color: 4,
    },
    type: 'n8n-nodes-base.stickyNote',
    typeVersion: 1,
    position: [-600, -260],
    id: 'ChaserNote000001',
    name: 'Overview',
  },
  {
    parameters: {
      content:
        '### Attach an SMTP credential here\n\n' +
        'Both email nodes need the `smtp` credential:\n\n' +
        '* **Send Reminder Email**\n' +
        '* **Send Owner Alert**\n\n' +
        'While `dry_run = true` these nodes never execute, so the workflow still runs end to end and logs exactly what it would have sent.',
      height: 300,
      width: 400,
      color: 3,
    },
    type: 'n8n-nodes-base.stickyNote',
    typeVersion: 1,
    position: [2260, -280],
    id: 'ChaserNote000002',
    name: 'SMTP',
  },
];

const mainConnections = {
  'Daily 08:00': { main: [[link('Load Settings')]] },
  'Load Settings': { main: [[link('Config')]] },
  Config: { main: [[link('Fetch Due Invoices')]] },
  'Fetch Due Invoices': { main: [[link('Plan Reminders')]] },
  'Plan Reminders': { main: [[link('Any Due?')]] },
  'Any Due?': {
    main: [[link('Explode Items')], [link('Log Run')]],
  },
  'Explode Items': { main: [[link('Loop Over Invoices')]] },
  'Loop Over Invoices': {
    main: [[link('Log Run')], [link('Throttle')]],
  },
  Throttle: { main: [[link('Claim Reminder')]] },
  'Claim Reminder': { main: [[link('Claimed?')]] },
  'Claimed?': {
    main: [[link('Compose Email')], [link('Loop Over Invoices')]],
  },
  'Compose Email': { main: [[link('Send Live?')]] },
  'Send Live?': {
    main: [[link('Send Reminder Email')], [link('Record Result')]],
  },
  'Send Reminder Email': { main: [[link('Capture Send Result')]] },
  'Capture Send Result': { main: [[link('Record Result')]] },
  'Record Result': { main: [[link('Escalate?')]] },
  'Escalate?': {
    main: [[link('Send Owner Alert')], [link('Loop Over Invoices')]],
  },
  'Send Owner Alert': { main: [[link('Loop Over Invoices')]] },
  'Log Run': { main: [[link('Done')]] },
};

const mainWorkflow = {
  name: 'Overdue Invoice Chaser',
  nodes: mainNodes,
  connections: mainConnections,
  active: true,
  settings: {
    executionOrder: 'v1',
    timezone: 'Europe/Dublin',
    errorWorkflow: ERR_ID,
    saveManualExecutions: true,
    saveExecutionProgress: false,
    executionTimeout: 900,
    callerPolicy: 'workflowsFromSameOwner',
    timeSavedPerExecution: 20,
  },
  pinData: {},
  meta: {},
  id: MAIN_ID,
  tags: [],
  createdAt: now,
  updatedAt: now,
};

/* --------------------------------------------------------- error flow ---- */

const errorNodes = [
  {
    parameters: {},
    type: 'n8n-nodes-base.errorTrigger',
    typeVersion: 1,
    position: [-640, 300],
    id: 'ChaserErrTrig001',
    name: 'On Workflow Error',
  },
  // Max, not first row: the settings row might not exist yet and a 0-row
  // Postgres node would starve Format Incident of $json.alert_webhook_url.
  pg(
    'Load Alert URL',
    [-420, 420],
    "SELECT COALESCE(MAX(value), '') AS alert_webhook_url FROM chaser.settings WHERE key = 'alert_webhook_url'",
    null,
    { onError: 'continueRegularOutput', id: 'LoadAlertUrlPg' }
  ),
  code('Format Incident', [-200, 300], ERROR_FORMAT_CODE),
  pg(
    'Record Incident',
    [20, 300],
    [
      'INSERT INTO chaser.incidents',
      '  (workflow_name, workflow_id, execution_id, node_name, message, stack, execution_url)',
      'VALUES ($1, $2, $3, $4, $5, $6, $7)',
      'RETURNING id',
    ].join('\n'),
    '={{ [$json.workflow_name, $json.workflow_id, $json.execution_id, $json.node_name, $json.message, $json.stack, $json.execution_url] }}',
    { onError: 'continueRegularOutput' }
  ),
  ifNode('Webhook Configured?', [240, 300], [
    {
      id: 'cond-hook',
      leftValue: '={{ $json.alert_webhook_url }}',
      rightValue: '',
      operator: { type: 'string', operation: 'notEquals' },
    },
  ]),
  {
    parameters: {
      method: 'POST',
      url: '={{ $json.alert_webhook_url }}',
      sendBody: true,
      specifyBody: 'json',
      jsonBody:
        '={{ JSON.stringify({ text: "n8n incident in " + $json.workflow_name + ": " + $json.message + " (execution " + $json.execution_id + ")" }) }}',
      options: {},
    },
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.2,
    position: [460, 220],
    id: 'ChaserErrHook001',
    name: 'Post To Webhook',
    onError: 'continueRegularOutput',
  },
  {
    parameters: {},
    type: 'n8n-nodes-base.noOp',
    typeVersion: 1,
    position: [680, 300],
    id: 'ChaserErrEnd0001',
    name: 'Done',
  },
  {
    parameters: {
      content:
        '## Error handler\n\n' +
        'Every failure from the chaser lands here:\n\n' +
        '* the incident is written to `chaser.incidents`\n' +
        "* if `alert_webhook_url` is set in `chaser.settings` (Slack/Teams webhook), a message is posted\n\n" +
        'Check the DB first:\n\n' +
        '    SELECT * FROM chaser.incidents ORDER BY id DESC LIMIT 20;\n\n' +
        "Note: `$env` is blocked on this instance (`N8N_BLOCK_ENV_ACCESS_IN_NODE`), so the webhook URL comes from the settings table instead of the container env.",
      height: 340,
      width: 520,
      color: 3,
    },
    type: 'n8n-nodes-base.stickyNote',
    typeVersion: 1,
    position: [-660, -40],
    id: 'ChaserErrNote001',
    name: 'Notes',
  },
];

const errorWorkflow = {
  name: 'Overdue Invoice Chaser — Error Handler',
  nodes: errorNodes,
  connections: {
    'On Workflow Error': { main: [[link('Load Alert URL')]] },
    'Load Alert URL': { main: [[link('Format Incident')]] },
    'Format Incident': { main: [[link('Record Incident')]] },
    'Record Incident': { main: [[link('Webhook Configured?')]] },
    'Webhook Configured?': { main: [[link('Post To Webhook')], [link('Done')]] },
    'Post To Webhook': { main: [[link('Done')]] },
  },
  active: true,
  settings: {
    executionOrder: 'v1',
    timezone: 'Europe/Dublin',
    saveManualExecutions: true,
    saveExecutionProgress: false,
  },
  pinData: {},
  meta: {},
  id: ERR_ID,
  tags: [],
  createdAt: now,
  updatedAt: now,
};

/* ---------------------------------------------------------- sheet sync --- */

const syncNodes = [
  {
    parameters: {
      rule: { interval: [{ field: 'minutes', minutesInterval: 30 }] },
    },
    type: 'n8n-nodes-base.scheduleTrigger',
    typeVersion: 1.2,
    position: [-420, 300],
    id: 'ChaserSyncTrig01',
    name: 'Every 30 Minutes',
  },
  pg('Load Settings', [-200, 300], "SELECT key, value FROM chaser.settings WHERE key IN ('invoice_sheet_id','invoice_sheet_tab')"),
  code('Sheet Config', [20, 300], SHEET_CONFIG_CODE),
  ifNode('Sheet Configured?', [240, 300], [
    {
      id: 'cond-sheet',
      leftValue: '={{ $json.invoice_sheet_id }}',
      rightValue: '',
      operator: { type: 'string', operation: 'notEquals' },
    },
  ]),
  {
    parameters: {
      resource: 'sheet',
      operation: 'read',
      documentId: {
        __rl: true,
        mode: 'id',
        value: '={{ $json.invoice_sheet_id }}',
      },
      sheetName: {
        __rl: true,
        mode: 'name',
        value: '={{ $json.invoice_sheet_tab }}',
      },
      options: { range: 'A1:T' },
    },
    type: 'n8n-nodes-base.googleSheets',
    typeVersion: 4.7,
    position: [460, 220],
    id: 'ChaserSyncSheet1',
    name: 'Read Invoice Sheet',
    credentials: { googleSheetsOAuth2Api: { id: 'ZKfcLDnyZHUHGGHk', name: 'Google Sheets account' } },
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 3000,
  },
  code('Map Rows', [680, 220], SHEET_MAP_CODE),
  pg(
    'Upsert Invoices',
    [900, 220],
    'SELECT chaser.upsert_invoice($1::jsonb) AS invoice_id',
    '={{ [$json] }}'
  ),
  {
    parameters: {},
    type: 'n8n-nodes-base.noOp',
    typeVersion: 1,
    position: [460, 380],
    id: 'ChaserSyncEnd001',
    name: 'Skipped',
  },
  {
    parameters: {
      content:
        '## Invoice sync\n\n' +
        "Pulls the **'Invoices'** tab (20 columns, the Invoice Chaser Template layout) into the chaser ledger every 30 minutes.\n\n" +
        'Columns used: Invoice ID, Customer name, Customer email, Customer phone, Customer type, Job description, Invoice date, Due date, Amount, Amount paid, Balance, Status, Last reminder (stage/date), Owner alerted, Flag, Notes.\n\n' +
        'Dates dd/mm/yyyy are converted. Amounts with \u20ac or commas are parsed. Built-in `@example.com` demo rows are skipped automatically.\n\n' +
        'Config: `invoice_sheet_id` = 1XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX, tab = Invoices.',
      height: 380,
      width: 460,
      color: 6,
    },
    type: 'n8n-nodes-base.stickyNote',
    typeVersion: 1,
    position: [-460, -80],
    id: 'ChaserSyncNote01',
    name: 'Setup',
  },
];

const syncWorkflow = {
  name: 'Overdue Invoice Chaser — Invoice Sync (Google Sheets)',
  nodes: syncNodes,
  connections: {
    'Every 30 Minutes': { main: [[link('Load Settings')]] },
    'Load Settings': { main: [[link('Sheet Config')]] },
    'Sheet Config': { main: [[link('Sheet Configured?')]] },
    'Sheet Configured?': {
      main: [[link('Read Invoice Sheet')], [link('Skipped')]],
    },
    'Read Invoice Sheet': { main: [[link('Map Rows')]] },
    'Map Rows': { main: [[link('Upsert Invoices')]] },
  },
  active: true,
  settings: {
    executionOrder: 'v1',
    timezone: 'Europe/Dublin',
    errorWorkflow: ERR_ID,
    saveManualExecutions: true,
    saveExecutionProgress: false,
    executionTimeout: 600,
    callerPolicy: 'workflowsFromSameOwner',
  },
  pinData: {},
  meta: {},
  id: SYNC_ID,
  tags: [],
  createdAt: now,
  updatedAt: now,
};

/* ---------------------------------------------------------------- write --- */

function write(name, obj) {
  fs.writeFileSync(path.join(OUT, name), JSON.stringify(obj, null, 2) + '\n', 'utf8');
  console.log('wrote', name);
}

write('01-overdue-invoice-chaser.json', mainWorkflow);
write('02-error-handler.json', errorWorkflow);
write('03-google-sheets-sync.json', syncWorkflow);
