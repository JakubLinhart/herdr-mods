// Brings Claude Code and Navigator (nav) sessions back after herdr-core restarts (a reboot, `hc server restart`).
// A kept terminal returns as a bare shell; herdr never re-runs its program. Each terminal carries its session
// in labels while the program runs, and herdr keeps labels across restarts: agents-context sets claude.session,
// claude.cwd, claude.title and claude.shell; nav's hook (navigator/nav-to-herdr.mjs) sets nav.session and
// nav.shell, and this mod keeps nav.title. A labelled terminal whose shell was replaced gets the resume line
// typed at its prompt, without Enter, and its tab named after the session.
//
// Typed key by key with `hc keys`, so any shell takes it: the line is only lowercase letters,
// digits, spaces and dashes, and needs no shell syntax. That's why nav's line needs `nav` on the
// PATH (a shim): its full start command has a drive letter and backslashes. No timer: terminals()
// and panes() are live, so herdr re-renders spaces-cost on every change and render calls check().
// It lives in spaces-cost because a mod runs only while a layout shows it.
import { terminals, panes, spaces, run, hc, notify, checking } from "herdr";

// The same test as in cost.js, agents-context and menu-claude, so all four agree on which terminals run Claude.
const isClaude = (t) => [t.app, t.report?.app, t.status_app, t.agent].includes("claude-code") ||
  t.program?.key === "claude" || /^claude(\.exe)?$/i.test(t.foreground?.name ?? "");
// nav reports `app=navigator` from its hook; programs.json names it `navigator`. OSC 7501 has no
// clear record, so the report outlives nav at the shell: only something in front of it counts.
const isNav = (t) => ([t.app, t.report?.app, t.status_app, t.agent].includes("navigator") || t.program?.key === "navigator") && !atPrompt(t);

// `cwd`: the session resumes only in its own folder (Claude finds a transcript by it). A nav
// conversation lives on the server, so any folder will do. `auto`: herdr's own name for the tab.
const KINDS = [
  { prefix: "claude", is: isClaude, id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, line: (id) => `claude --resume ${id}`, cwd: true, auto: "Claude Code" },
  // Lowercase only: `hc keys` would need shift for a capital.
  { prefix: "nav", is: isNav, id: /^[0-9a-f][0-9a-f-]{7,}$/, line: (id) => `nav chat --resume ${id}`, cwd: false, auto: "Navigator" },
];
const NAV = KINDS[1];
const L = (kind, name) => `${kind.prefix}.${name}`;
// session: its id. tab: the tab name this mod set, so it may replace it but never a name someone
// chose. tab-was: the name before it; absent: herdr's automatic name. staged: the shell pid it was
// offered in, so a reload doesn't offer it twice. shell: the shell pid the program last ran in.
const labelled = (kind, t) => kind.id.test(t?.labels?.[L(kind, "session")] ?? "");
// Nothing runs in front of the shell: it waits at its prompt.
const atPrompt = (t) => t.foreground?.pid != null && t.foreground.pid === t.pid;
// Windows paths compare without case; elsewhere case is part of the name.
const samePath = (a, b) => (/^[A-Za-z]:[\\/]/.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b);
// `hc keys` names: a space is "space", every other character here is its own key.
const keysFor = (line) => [...line].map((c) => (c === " " ? "space" : c));
// nav's title before a conversation has one, or a folder: nothing to name a tab after.
const navTitle = (s) => (s && s !== "Navigator" && !/^[~/]|^[A-Za-z]:\\/.test(s) ? s : null);

const tabOf = (address) => {
  const pane = panes().find((p) => p.terminal === address);
  return pane && spaces().flatMap((s) => s.tabs ?? []).find((t) => t.id === pane.tab);
};

// Names the terminal's tab while the shell waits, unless it holds other panes too (one session's
// name would mislabel them) or someone named it: only an unnamed tab, herdr's own name, or our
// own last name. Returns the labels that let it be undone, or null.
function nameTab(kind, address, name, labels) {
  const tab = tabOf(address);
  if (!tab || tab.panes !== 1) return null;
  const ours = labels[L(kind, "tab")];
  if (tab.named && tab.name !== kind.auto && tab.name !== ours) return null;
  // Still ours from a restart before the program came back: the name to return to is already kept.
  const was = tab.named && tab.name !== ours ? tab.name : tab.name === ours ? labels[L(kind, "tab-was")] ?? "" : "";
  if (tab.name !== name) run("tab.rename", { id: tab.id, name });
  return [`${L(kind, "tab")}=${name}`, `${L(kind, "tab-was")}=${was}`];
}

// The program reporting in again is the sign it resumed: hand the tab its old name back, which
// for herdr's automatic name ("") follows the program's live title again.
function unnameTab(kind, t) {
  const tab = tabOf(t.address);
  if (tab && tab.name === t.labels[L(kind, "tab")]) run("tab.rename", { id: tab.id, name: t.labels[L(kind, "tab-was")] ?? "" });
}

// One shell of one terminal: a new pid is a new shell, after a restart.
const shellKey = (t) => `${t.address}|${t.pid}`;

export class SessionRestore {
  constructor() {
    // Terminals with a job running; each terminal gets its own, so they all run at once: core
    // types ~30 ms a key per terminal, so a resume line takes ~2 s, and one after another
    // that added up to N times that after a restart.
    this.inflight = new Set();
    // Shells named and offered in by this copy, `address|pid`: a check can still see the labels
    // from before its own `tab`/`staged` landed, and would act twice.
    this.named = new Set();
    this.offered = new Set();
    this.staged = [];
  }

  check(cx) {
    if (checking()) return;
    const live = terminals().filter((t) => t.state === "live" && !t.address.includes("/"));
    const work = new Map();
    const add = (t, job) => { if (!this.inflight.has(t.address)) work.set(t.address, { t, ...work.get(t.address), ...job }); };
    for (const kind of KINDS) for (const t of live) if (t.labels?.[L(kind, "tab")] && kind.is(t)) add(t, { resumed: kind });
    // Gone from the same shell it ran in (`<kind>.shell`) was quit or crashed, not lost to a
    // restart: agents-context lists a Claude one as inactive, and nothing is typed. A label, not
    // memory, so a mod reload doesn't type the line into a shell whose program crashed. One line
    // per shell: a shell that holds both kinds (one crashed, then the other ran) gets the first.
    const taken = new Set();
    for (const kind of KINDS) for (const t of live) {
      if (taken.has(t.address) || !labelled(kind, t) || kind.is(t) || t.pid == null) continue;
      if (t.labels[L(kind, "staged")] === String(t.pid) || t.labels[L(kind, "shell")] === String(t.pid)) continue;
      taken.add(t.address);
      // The tab is named from the labels at once, without waiting for the shell's prompt; only once
      // its pane is back, which after a cold start can come after the terminal.
      const name = t.labels[L(kind, "title")] && tabOf(t.address) && !this.named.has(shellKey(t));
      const type = atPrompt(t) && !this.offered.has(shellKey(t));
      if (name || type) add(t, { kind, name, type });
    }
    // nav's title, kept while it runs so a restart can name the tab (agents-context does this for Claude).
    for (const t of live) if (labelled(NAV, t) && NAV.is(t) && navTitle(t.title) && t.labels[L(NAV, "title")] !== t.title) add(t, { title: t.title });
    for (const job of work.values()) this.start(cx, job);
  }

  start(cx, { t, resumed, kind, name, type, title }) {
    const key = shellKey(t);
    const l = t.labels;
    this.inflight.add(t.address);
    if (name) this.named.add(key);
    if (type) this.offered.add(key);
    cx.spawn(async (cx) => {
      try {
        if (title) await hc(["label", t.address, `${L(NAV, "title")}=${title}`]);
        if (resumed) {
          unnameTab(resumed, t);
          await hc(["label", t.address, `${L(resumed, "tab")}=`, `${L(resumed, "tab-was")}=`]);
        }
        if (name) {
          const undo = nameTab(kind, t.address, l[L(kind, "title")], l);
          if (undo) await hc(["label", t.address, ...undo]);
        }
        if (type) {
          // `cd` can't be typed in every shell (a Windows drive needs ":", which `hc keys` lacks);
          // a Claude session from another folder stays for agents-context's Resume, which can.
          const cwd = l[L(kind, "cwd")];
          if (kind.cwd && cwd && t.foreground.cwd && !samePath(cwd, t.foreground.cwd)) return;
          const typed = await hc(["keys", t.address, ...keysFor(kind.line(l[L(kind, "session")]))]);
          if (typed.code !== 0) return;
          await hc(["label", t.address, `${L(kind, "staged")}=${t.pid}`]);
          this.staged.push(t.address);
        }
      } finally {
        this.inflight.delete(t.address);
        // One toast once the last job is done, not one per terminal.
        if (!this.inflight.size && this.staged.length) {
          notify({ title: "Sessions ready to resume", body: `Press Enter in ${this.staged.join(", ")}`, level: "info", timeout: 8000 });
          this.staged = [];
        }
        // A change for this terminal while it was busy was skipped: look again.
        cx.notify();
      }
    });
  }
}
