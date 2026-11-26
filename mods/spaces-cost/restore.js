// Brings Claude Code sessions back after herdr-core restarts (a reboot, `hc server restart`).
// A kept terminal returns as a bare shell; herdr never re-runs its program. agents-context labels each
// terminal with its Claude session while Claude runs (claude.session, claude.cwd, claude.title),
// and herdr keeps labels across restarts. A labelled terminal whose shell was replaced gets
// `claude --resume <id>` typed at its prompt, without Enter, and its tab named after the session.
//
// Typed key by key with `hc keys`, so any shell takes it: the line is only lowercase letters,
// digits, spaces and dashes, and needs no shell syntax. No timer: terminals() and panes() are
// live, so herdr re-renders spaces-cost on every change and render calls check(). It lives in
// spaces-cost because a mod runs only while a layout shows it.
import { terminals, panes, spaces, run, hc, notify, checking } from "herdr";

const SESSION = "claude.session";
const CWD = "claude.cwd";
const TITLE = "claude.title";
const TAB = "claude.tab"; // the tab name this mod set, so it may replace it but never a name someone chose
const TAB_WAS = "claude.tab-was"; // the name before it; absent: herdr's automatic name
const STAGED = "claude.staged"; // the shell pid it was offered in, so a reload doesn't offer it twice
const SHELL = "claude.shell"; // the shell pid Claude last ran in, set by agents-context
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The same test as in cost.js, agents-context and menu-claude, so all four agree on which terminals run Claude.
const isClaude = (t) => [t.app, t.report?.app, t.status_app, t.agent].includes("claude-code") ||
  t.program?.key === "claude" || /^claude(\.exe)?$/i.test(t.foreground?.name ?? "");
const labelled = (t) => UUID.test(t?.labels?.[SESSION] ?? "");
// Nothing runs in front of the shell: it waits at its prompt.
const atPrompt = (t) => t.foreground?.pid != null && t.foreground.pid === t.pid;
// Windows paths compare without case; elsewhere case is part of the name.
const samePath = (a, b) => (/^[A-Za-z]:[\\/]/.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b);
// `hc keys` names: a space is "space", every other character here is its own key.
const keysFor = (line) => [...line].map((c) => (c === " " ? "space" : c));

const tabOf = (address) => {
  const pane = panes().find((p) => p.terminal === address);
  return pane && spaces().flatMap((s) => s.tabs ?? []).find((t) => t.id === pane.tab);
};

// Names the terminal's tab while the shell waits, unless it holds other panes too (one session's
// name would mislabel them) or someone named it: only an unnamed tab, herdr's "Claude Code", or
// our own last name. Returns the labels that let it be undone, or null.
function nameTab(address, name, labels) {
  const tab = tabOf(address);
  if (!tab || tab.panes !== 1) return null;
  const ours = labels[TAB];
  if (tab.named && tab.name !== "Claude Code" && tab.name !== ours) return null;
  // Still ours from a restart before Claude came back: the name to return to is already kept.
  const was = tab.named && tab.name !== ours ? tab.name : tab.name === ours ? labels[TAB_WAS] ?? "" : "";
  if (tab.name !== name) run("tab.rename", { id: tab.id, name });
  return [`${TAB}=${name}`, `${TAB_WAS}=${was}`];
}

// Claude reporting in again is the sign it resumed: hand the tab its old name back, which for
// herdr's automatic name ("") follows Claude's live title again.
function unnameTab(t) {
  const tab = tabOf(t.address);
  if (tab && tab.name === t.labels[TAB]) run("tab.rename", { id: tab.id, name: t.labels[TAB_WAS] ?? "" });
}

export class ClaudeRestore {
  constructor() {
    this.busy = false;
  }

  check(cx) {
    if (checking()) return;
    // A change while busy was rendered but not looked at: look once more when done.
    if (this.busy) { this.missed = true; return; }
    const live = terminals().filter((t) => t.state === "live" && !t.address.includes("/"));
    const resumed = live.filter((t) => t.labels?.[TAB] && isClaude(t));
    // Claude gone from the same shell it ran in (agents-context's `claude.shell`) was quit or crashed,
    // not lost to a restart: agents-context lists it as inactive, and nothing is typed. A label, not
    // memory, so a mod reload doesn't type the line into a shell whose Claude crashed.
    const due = live.filter((t) => labelled(t) && !isClaude(t) && atPrompt(t) &&
      t.labels[STAGED] !== String(t.pid) && t.labels[SHELL] !== String(t.pid));
    if (!resumed.length && !due.length) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      const staged = [];
      try {
        for (const t of resumed) {
          unnameTab(t);
          await hc(["label", t.address, `${TAB}=`, `${TAB_WAS}=`]);
        }
        for (const t of due) {
          const l = t.labels;
          // `cd` can't be typed in every shell (a Windows drive needs ":", which `hc keys` lacks);
          // a session from another folder stays for agents-context's Resume, which can.
          if (l[CWD] && t.foreground.cwd && !samePath(l[CWD], t.foreground.cwd)) continue;
          const typed = await hc(["keys", t.address, ...keysFor(`claude --resume ${l[SESSION]}`)]);
          if (typed.code !== 0) continue;
          const undo = l[TITLE] ? nameTab(t.address, l[TITLE], l) : null;
          await hc(["label", t.address, `${STAGED}=${t.pid}`, ...(undo ?? [])]);
          staged.push(t.address);
        }
        if (staged.length) notify({ title: "Claude sessions ready to resume", body: `Press Enter in ${staged.join(", ")}`, level: "info", timeout: 8000 });
      } finally {
        this.busy = false;
        if (this.missed) { this.missed = false; cx.notify(); }
      }
    });
  }
}
