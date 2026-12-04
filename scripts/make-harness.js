/* Builds a throwaway WEBHOOK HARNESS from the main chaser workflow.
 * Replaces the Schedule trigger with a Webhook (POST /webhook/chaser-dryrun-test)
 * so the exact same graph can be run on the LIVE instance via HTTP.
 * Run inside the n8n container:  node /tmp/build/make-harness.js /tmp/build/main.json /tmp/build/out/harness.json
 */
const fs = require('fs');

const [, , inPath, outPath] = process.argv;
const wf = JSON.parse(fs.readFileSync(inPath, 'utf8'));

const TRIGGER_NAME = 'Test Webhook Trigger';
wf.id = 'ChaserHarness01';
wf.name = 'Overdue Invoice Chaser — TEST HARNESS (temporary)';
wf.active = false;

// drop the schedule trigger node
wf.nodes = wf.nodes.filter(n => n.name !== 'Daily 08:00');

// add a webhook trigger node
wf.nodes.push({
  parameters: {
    httpMethod: 'POST',
    path: 'chaser-dryrun-test',
    responseMode: 'onReceived',
    options: {},
  },
  type: 'n8n-nodes-base.webhook',
  typeVersion: 2,
  position: [-560, 320],
  id: 'ChaserHarnessWh',
  name: TRIGGER_NAME,
  webhookId: 'chaser-harness-webhook',
});

// re-wire connections: "Daily 08:00" key becomes the webhook trigger name
const c = wf.connections;
if (c['Daily 08:00']) {
  c[TRIGGER_NAME] = c['Daily 08:00'];
  delete c['Daily 08:00'];
}

// keep error workflow but point to same handler (it is already active)
wf.settings.errorWorkflow = 'ChaserErr0000001';

fs.mkdirSync(require('path').dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(wf, null, 2));
console.log('harness written:', outPath);
console.log('nodes:', wf.nodes.length, '| connections source:', Object.keys(c).length);
