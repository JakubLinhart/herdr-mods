// nav hook: turns a Navigator conversation's status into Herdr's agent status, and labels the terminal so a lost chat can be resumed.
// Herdr reads the status only as an escape code the program writes to its own terminal, so this hook needs `"stdout": "terminal"` in nav's hooks.json.
// The OSC 7501 record format (`state=…:kind=…:app=…`) is undocumented; it was found by probing herdr-core 0.1.23 (see AGENTS.local.md).
// No OSC 7577 resume record on purpose: herdr-core would start nav by itself, where Claude only gets its resume line typed (spaces-cost/restore.js).
import { execFileSync } from 'node:child_process';

// Outside a Herdr terminal the escape codes would only be noise.
if (!process.env.HC_TERMINAL_ID) process.exit(0);

const RECORDS = {
  working: 'state=working',
  blocked: 'state=blocked:kind=question',
  idle: 'state=idle',
};

// spaces-cost/restore.js types `nav chat --resume <id>`, without Enter, into the bare shell a lost terminal or a core restart leaves.
// It skips the shell nav last ran in (`nav.shell`), so a crash there isn't mistaken for a restart. A failed label only loses that offer.
// agents-context/closed.js logs the session when the tab closes, and `nav.cwd` is where its Reopen starts it.
const hc = (args) => {
  try { return execFileSync('hc', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
};
function label(event, conversationId, cwd) {
  const t = process.env.HC_TERMINAL_ID;
  if (event === 'session_start') {
    const shell = JSON.parse(hc(['get', t, '--json']) ?? '{}').pid;
    hc(['label', t, `nav.session=${conversationId}`, `nav.shell=${shell ?? ''}`, `nav.cwd=${cwd ?? ''}`, 'nav.staged=']);
  }
  // Ended on purpose: nothing to offer after a restart. closed.js reads the cleared labels as a clean exit.
  if (event === 'session_end') hc(['label', t, 'nav.session=', 'nav.shell=', 'nav.cwd=', 'nav.staged=', 'nav.title=']);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  const { event, status, conversationId, cwd } = JSON.parse(input);
  // OSC 7501 has no clear record, so a conversation that ends leaves the terminal idle rather than stuck on working.
  const record = event === 'session_end' ? RECORDS.idle : event === 'status' ? RECORDS[status] : undefined;
  if (record) process.stdout.write(`\x1b]7501;${record}:app=navigator\x1b\\`);
  label(event, conversationId, cwd);
});
