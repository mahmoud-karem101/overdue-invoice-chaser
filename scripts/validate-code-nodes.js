/* Syntax-checks every Code node in the generated workflows using the
 * n8n container's Node. Catches escaping bugs before import.
 * Run:  node /tmp/build/validate-code-nodes.js /tmp/build/out
 */
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
let failures = 0;

for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
  const wf = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  for (const node of wf.nodes.filter((n) => n.type === 'n8n-nodes-base.code')) {
    const code = node.parameters.jsCode;
    try {
      // Compile-only. n8n runtime helpers ($input, $json, $) are undefined
      // here; we only care that the source is syntactically valid JS.
      new Function('$input', '$json', '$', '$env', code);
      console.log(`ok   ${file} :: ${node.name} (${code.length} chars)`);
    } catch (e) {
      failures++;
      console.error(`FAIL ${file} :: ${node.name}`);
      console.error('     ' + e.message);
    }
  }
  // Also verify connections reference real nodes.
  const names = new Set(wf.nodes.map((n) => n.name));
  for (const [src, outs] of Object.entries(wf.connections)) {
    if (!names.has(src)) { console.error(`FAIL ${file}: connection source "${src}" not a node`); failures++; }
    if (!Array.isArray(outs) || !outs[0]) continue; // terminal node, no main output
    for (const output of outs[0]) if (!names.has(output.node)) { console.error(`FAIL ${file}: target "${output.node}" not a node`); failures++; }
  }
}

console.log(failures === 0 ? '\nAll Code nodes and connections OK.' : `\n${failures} problem(s) found.`);
process.exit(failures === 0 ? 0 : 1);
