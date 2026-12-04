// nav hook: turns a Navigator conversation's status into Herdr's agent status, and tells herdr-core how to resume it.
// Herdr reads both only as escape codes the program writes to its own terminal, so this hook needs `"stdout": "terminal"` in nav's hooks.json.
// The OSC 7501 record format (`state=…:kind=…:app=…`) is undocumented; it was found by probing herdr-core 0.1.23 (see AGENTS.local.md).
// OSC 7577 follows herdr-core 0.1.23's crates/herdr-core/src/resume/protocol.rs.
import { createHash } from 'node:crypto';

// Outside a Herdr terminal the escape codes would only be noise.
if (!process.env.HC_TERMINAL_ID) process.exit(0);

const RECORDS = {
  working: 'state=working',
  blocked: 'state=blocked:kind=question',
  idle: 'state=idle',
};

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64');

// herdr-core keeps the command while `pid` lives and runs it again in a kept terminal whose program was lost; it rejects a pid whose ancestors don't reach the terminal's root.
// `pid` must be nav itself: this hook and its shell exit at once, and herdr-core drops a record two seconds after its process exits.
function resumeReport({ pid, action }) {
  const token = process.env.OSC7577_TOKEN;
  if (!token || !pid) return '';
  const body = `pid=${pid}:time=${Math.floor(Date.now() / 1000)}:${action}`;
  const mac = createHash('sha256').update(`${body}:${token}`).digest('hex');
  return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (input += chunk));
process.stdin.on('end', () => {
  const { event, status, conversationId, cwd, pid, command } = JSON.parse(input);
  let out = '';
  if (event === 'session_start') {
    // nav's own start command, so a resume needs no `nav` on the PATH.
    const argv = [...(command ?? ['nav']), 'chat', '--resume', conversationId].map(b64).join(',');
    out += resumeReport({ pid, action: `argv=${argv}${cwd ? `:cwd=${b64(cwd)}` : ''}` });
  }
  // A chat the person ended is not resumed; a lost terminal never gets here, so its command stays.
  if (event === 'session_end') out += resumeReport({ pid, action: 'clear=1' });
  // OSC 7501 has no clear record, so a conversation that ends leaves the terminal idle rather than stuck on working.
  const record = event === 'session_end' ? RECORDS.idle : event === 'status' ? RECORDS[status] : undefined;
  if (record) out += `\x1b]7501;${record}:app=navigator\x1b\\`;
  if (out) process.stdout.write(out);
});
