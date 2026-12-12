// Agents in grouped or priority views; parents take their most urgent sub-agent's place.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, hc, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, home, appHome, readTextFile, checking, exec, notify } from "herdr";
import * as fs from "fs/promises";
import { ClosedLog, ClosedPopup, openClosed, SESSION_ID } from "./closed.js";

// Claude Code sessions, found without hooks or a status line: a terminal's foreground pid names
// ~/.claude/sessions/<pid>.json (session id, cwd), which leads to the transcript. Claude deletes
// that file on a clean exit, so a file left behind means it was killed and is worth resuming.
// The same test as in spaces-cost (cost.js, restore.js) and menu-claude, so all agree on which terminals run Claude.
const isClaude = (k) => [k.app, k.report?.app, k.status_app, k.agent].includes("claude-code") ||
  k.program?.key === "claude" || /^claude(\.exe)?$/i.test(k.foreground?.name ?? "");
// Claude animates a spinner in front of its title while working; only the words count as a change.
const words = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
const telling = (s) => Boolean(s) && !/^claude( code)?$/i.test(s) && !/^[~/]|^[A-Za-z]:\\/.test(s);

// The window size: Claude itself, asked once per setup. Its effective window combines the
// model, managed/remote, project and user settings, --settings and environment, which no file
// states alone; `claude -p /context` reports it ("Tokens: 30k / 500k") with no API call.
// --no-session-persistence keeps the probe out of ~/.claude/projects.
function settingsArg(argv) {
  const args = argv ?? [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--settings") return args[i + 1] ?? null;
    if (args[i].startsWith("--settings=")) return args[i].slice("--settings=".length);
  }
  return null;
}

async function probeWindow(bin, cwd, settings, model) {
  // No MCP servers: they don't change the window, and connecting them is much of the startup
  // (7.7 s → 6.1 s here, 2026-11-26). Hooks and plugins still run; no flag skips only those.
  const args = ["-p", "--output-format", "json", "--no-session-persistence", "--strict-mcp-config"];
  if (model) args.push("--model", model);
  if (settings) args.push("--settings", settings);
  args.push("/context");
  const r = await exec(bin, args, { cwd, timeout: 60000 });
  const m = /Tokens:\**\s*[\d.]+\s*[kKmM]?\s*\/\s*([\d.]+)\s*([kKmM]?)/.exec(JSON.parse(r.stdout).result ?? "");
  if (!m) return null;
  return Math.round(Number(m[1]) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1));
}

// A probe is a whole second Claude startup (hooks, plugins), and every running Claude reacts to
// it: measured 2026-12-12, each probe spiked all sessions and herdr-app for seconds. So a size,
// once probed, is kept across restarts with a fingerprint of the settings files that could change
// it, and probed again only when that fingerprint changes, or after RECHECK_MS for what no file
// shows (environment variables). Probes wait PROBE_DELAY_MS, so they don't land on an agent's
// own startup, and run one at a time.
const PROBE_DELAY_MS = 15000;
const RECHECK_MS = 86400000;
const MAX_SIZES = 200;
const SIZES = "windows.v2"; // localStorage: setup key -> { size, fp, at }

function setupOf(argv, cwd, model) {
  const own = argv?.[0] && /^claude(\.exe)?$/i.test(argv[0].split(/[\\/]/).pop()) ? argv[0] : "claude";
  const settings = settingsArg(argv);
  return { own, settings, key: [own, cwd, settings, model].join("\u0000") };
}

// Settings files Claude merges into its effective window, in no particular order: managed, user,
// project and local, and --settings (a file, or inline JSON).
function settingsFiles(cwd, settings) {
  const platform = window()?.platform;
  const managed = platform === "windows" ? "C:/Program Files/ClaudeCode/managed-settings.json"
    : platform === "macos" ? "/Library/Application Support/ClaudeCode/managed-settings.json"
    : "/etc/claude-code/managed-settings.json";
  const files = [managed, `${home()}/.claude/settings.json`];
  if (cwd) files.push(`${cwd}/.claude/settings.json`, `${cwd}/.claude/settings.local.json`);
  if (settings && !settings.trim().startsWith("{")) files.push(settings);
  return files;
}

// A short hash of those files' contents (a missing file counts as empty).
async function fingerprint(cwd, settings) {
  let text = settings?.trim().startsWith("{") ? settings : "";
  for (const f of settingsFiles(cwd, settings)) {
    let body = "";
    try { body = (await readTextFile(f)) ?? ""; } catch { /* missing or unreadable */ }
    text += `\u0000${f}\u0000${body}`;
  }
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

// lines per `hc file read`. Small on purpose: each page is parsed on the window's one script thread, and a transcript line can be 10 KB or more, so 2000 lines (up to 8 MB) could stall typing in every pane; the window gets a turn between pages.
const PAGE = 100;
// One page of a transcript, or null. A read past the end fails with the line count on stderr.
async function readLines(file, offset, limit) {
  const got = await hc(["file", "read", file, "--json", "--offset", String(offset), "--limit", String(limit)]);
  const out = JSON.parse((got.code === 0 ? got.stdout : got.stderr) || "{}");
  return out.error ? null : out;
}

// Newest main-thread API response: context used, the model, when it landed (the cache clock
// starts there), and from the newest cache write whether the cache lives 5 minutes or an hour
// (ttl null: no cache write in this text; the caller keeps the one it saw before).
function readUsage(text) {
  const lines = text.split("\n");
  let out = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"usage"')) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    const u = e.message?.usage;
    if (!u || e.isSidechain || e.message.model === "<synthetic>") continue;
    if (!out) {
      const used = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      out = { used, model: e.message.model, fast: u.speed === "fast", last: Date.parse(e.timestamp), ttl: null };
    }
    if (u.cache_creation?.ephemeral_1h_input_tokens > 0) { out.ttl = 3600; break; }
    if (u.cache_creation?.ephemeral_5m_input_tokens > 0) { out.ttl = 300; break; }
  }
  return out;
}

// List prices come from spaces-cost's cost.json, read as a file: mods can't import each other,
// and a file is there even when spaces-cost isn't running, unlike shared state it would publish.
const PRICES = () => `${appHome()}/mods/spaces-cost/cost.json`;
const usd = (v) => (v >= 100 ? `$${Math.round(v)}` : `$${v.toFixed(2)}`); // as spaces-cost shows it

// What the next prompt would cost: while warm the context is read from the cache; once cold
// it is written into the cache again, at the write rate of the lifetime the session uses.
// Null when cost.json couldn't be read or has no price for the model.
function nextTurn(c, cfg) {
  const base = cfg?.models?.[c.model];
  if (!base) return null;
  const p = base.long && c.used > base.long.over ? base.long : base;
  const scale = (c.fast ? cfg.fastMultiplier ?? 1 : 1) / 1e6;
  const write = (c.ttl ?? 300) >= 3600 ? cfg.cacheWrite1h : cfg.cacheWrite5m;
  return { warm: c.used * p.cacheRead * scale, cold: c.used * p.input * write * scale };
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

// Drops what an agent puts before its title: a status glyph or spinner and the separator
// after it ("✦  Working", "⠋ - Thinking"), and Codex's blinking "[ ! ] " / "[ . ] " mark.
// Stops at an opening bracket or quote, so a title that starts with one ("[web] login") keeps it,
// and at an emoji ("🔴 login", "❤️ deploy"), except for known status marks.
const clean = (s) => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  // clean() would strip a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((l?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== (l?.terminal ?? l?.address) && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
// A kept sub-agent (one with a pane) is in agents() too: it keeps its own status, done included.
const kidStatus = (k, listed) => {
  if (listed.has(k.address)) return listed.get(k.address);
  const s = k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// Claude sessions whose terminal waits at a shell: labelled by this mod's watch() while Claude ran
// (the same labels spaces-cost/restore.js reads after a core restart), but not reporting as an agent.
// In space and tab order, so groups follow the spaces list.
function inactiveSessions(all, listed, paneList) {
  const where = new Map();
  spaces().forEach((s, si) => (s.tabs ?? []).forEach((tab, ti) => where.set(tab.id, { space: s.id, name: s.name, order: si * 1000 + ti })));
  return all
    .filter((k) => k.state === "live" && !k.address.includes("/") && !listed.has(k.address) && SESSION_ID.test(k.labels?.["claude.session"] ?? ""))
    .map((k) => {
      const pane = paneList.find((p) => p.terminal === k.address);
      const at = pane && where.get(pane.tab);
      const l = k.labels;
      return { asleep: true, address: k.address, session: l["claude.session"], cwd: l["claude.cwd"], title: l["claude.title"] || `Session ${l["claude.session"].slice(0, 8)}`, space: at?.space ?? "", spaceName: at?.name ?? "", order: at?.order ?? Infinity, here: pane?.cwd, shell: k.argv?.[0] };
    })
    .sort((x, y) => x.order - y.order);
}

// `cd` into `dir` and chain the next command, in the terminal's own shell's syntax.
function cdFor(shell, dir) {
  const name = (shell ?? "").split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, "");
  if (name === "pwsh" || name === "powershell") return `Set-Location -LiteralPath '${dir.replace(/'/g, "''")}'; `;
  if (name === "cmd") return `cd /d "${dir}" & `;
  if (name === "fish") return `cd '${dir.replace(/[\\']/g, "\\$&")}'; `;
  // A nu raw string has no escapes and ends at its closing '#: add #s until the path doesn't hold it.
  if (name === "nu") { let h = "#"; while (dir.includes(`'${h}`)) h += "#"; return `cd r${h}'${dir}'${h}; `; }
  return `cd '${dir.replace(/'/g, "'\\''")}' && `;
}

// Windows paths compare without case; elsewhere case is part of the name.
const samePath = (a, b) => (/^[A-Za-z]:[\\/]/.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b);

// Clears whatever waits at the prompt (a staged resume line included), then resumes there.
async function resumeSession(s) {
  // Ctrl+C would kill a program running in front of the shell (a build): only at the prompt,
  // as of now rather than the last render.
  const t = terminals().find((k) => k.address === s.address);
  if (t?.foreground?.pid == null || t.foreground.pid !== t.pid) {
    notify({ title: "Terminal is busy", body: `Something is running in ${s.address}. Resume once it's back at the prompt.`, level: "warning", timeout: 5000 });
    return;
  }
  const cd = s.cwd && s.here && !samePath(s.cwd, s.here) ? cdFor(s.shell, s.cwd) : "";
  // Ctrl+C drops the line in every shell; Esc only does in PowerShell (bash/zsh/fish read it as Meta).
  await hc(["keys", s.address, "ctrl+c"]);
  await hc(["send", s.address, `${cd}claude --resume ${s.session}`]);
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    if (props()?.closed) { this.closedPopup = new ClosedPopup(); this.closedPopup.makeInput(); return; }
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    try { this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}"); } catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};
    try { this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]"); } catch { this.pendingPins = []; }
    if (!Array.isArray(this.pendingPins)) this.pendingPins = [];
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    // Also ticks the cache countdown: time passing is the one change nothing announces.
    cx.timer.every(30000, (cx) => cx.notify());
    this.ctx = new Map(); // address -> { used, model, fast, last, ttl, size, pct }
    this.seen = new Map(); // address -> { key, pid: Claude's, shell: the shell's pid }
    this.paths = new Map(); // session id -> transcript path
    this.usages = new Map(); // transcript path -> { next: first unread line, u: newest usage }
    this.windows = new Map(); // setup key -> Promise of this load's probe: its window in tokens, or null
    localStorage.removeItem("windows"); // v1: sizes without a fingerprint
    try { this.sizes = JSON.parse(localStorage.getItem(SIZES) ?? "{}"); } catch { this.sizes = {}; }
    if (!this.sizes || typeof this.sizes !== "object" || Array.isArray(this.sizes)) this.sizes = {};
    this.probes = Promise.resolve(); // the probe queue's tail
  }

  // Runs on every redraw but only compares: files are read for a terminal whose Claude process,
  // status or title words changed, and the transcript only once a turn has stopped working.
  watch(all, cx) {
    if (checking()) return;
    for (const k of all) {
      if (k.state !== "live" || k.address.includes("/")) continue;
      const claude = isClaude(k) && k.foreground?.pid;
      const key = claude ? `${k.foreground.pid}|${k.status}|${k.status_ms}|${words(k.title)}` : `shell|${k.pid}`;
      const prev = this.seen.get(k.address);
      if (prev?.key === key) continue;
      this.seen.set(k.address, { ...prev, key, ...(claude ? { pid: k.foreground.pid, shell: k.pid } : { pid: null }) });
      if (claude) cx.spawn(async (cx) => { await this.refresh(k, cx); cx.notify(); });
      // Claude left this same shell: forget the session only if it exited cleanly.
      else if (prev?.pid && prev.shell === k.pid) cx.spawn(async (cx) => { await this.ended(k, prev.pid); cx.notify(); });
    }
  }

  async refresh(k, cx) {
    const pid = k.foreground.pid;
    let s;
    try { s = JSON.parse(await fs.readFile(`${home()}/.claude/sessions/${pid}.json`, "utf8")); } catch { return; }
    if (!SESSION_ID.test(s.sessionId ?? "")) return;
    const l = k.labels ?? {};
    const fresh = l["claude.session"] !== s.sessionId;
    const title = telling(words(k.title)) ? words(k.title) : null;
    const set = fresh ? [`claude.session=${s.sessionId}`, `claude.cwd=${s.cwd}`, "claude.staged="] : [];
    if (title && l["claude.title"] !== title) set.push(`claude.title=${title}`);
    else if (!title && fresh && l["claude.title"]) set.push("claude.title=");
    // The shell Claude runs in, so spaces-cost/restore.js can tell a crash in that same shell (no
    // resume typed) from a core restart (a new shell), even after either mod reloads.
    if (l["claude.shell"] !== String(k.pid)) set.push(`claude.shell=${k.pid}`);
    if (set.length) await hc(["label", k.address, ...set]);
    if (k.status === "working" && this.ctx.has(k.address) && !fresh) return;
    const file = await this.transcript(s.sessionId, s.cwd);
    if (!file) return;
    let u;
    try { u = await this.usage(file); } catch { return; }
    if (!u) return;
    // Reread at each turn end, so an edited cost.json shows without a reload; one small file.
    try { this.prices = JSON.parse((await readTextFile(PRICES())) ?? "null") ?? this.prices; } catch { /* keep the last */ }
    // Show the cache straight away; the % follows once the window is known (a first probe takes seconds).
    const setup = setupOf(k.foreground.argv, s.cwd, u.model);
    const saved = this.sizes[setup.key];
    const shown = saved?.size ?? this.ctx.get(k.address)?.size ?? null;
    this.ctx.set(k.address, { ...u, size: shown, pct: shown ? Math.round((100 * u.used) / shown) : null });
    cx.notify();
    const fp = await fingerprint(s.cwd, setup.settings);
    if (saved && saved.fp === fp && Date.now() - saved.at < RECHECK_MS) return;
    const size = (await this.windowFor(setup, fp, s.cwd, u.model, cx)) ?? shown;
    if (this.ctx.get(k.address)?.last === u.last) this.ctx.set(k.address, { ...u, size, pct: size ? Math.round((100 * u.used) / size) : null });
  }

  // The newest usage, reading only lines added since the last call: a long session's transcript
  // runs to tens of MB, too much to reread on every turn. `hc file read` pages by line.
  async usage(file) {
    let r = this.usages.get(file) ?? await this.tail(file);
    for (;;) {
      const got = await hc(["file", "read", file, "--json", "--offset", String(r.next), "--limit", String(PAGE)]);
      // A failed read puts its JSON error on stderr.
      const out = JSON.parse((got.code === 0 ? got.stdout : got.stderr) || "{}");
      if (out.error) {
        const lines = Number(/the file has (\d+) lines/.exec(out.error.message ?? "")?.[1]);
        if (lines >= 0 && r.next > lines + 1) { r = { next: 1, u: null }; continue; } // shorter: rewritten
        break; // nothing new
      }
      // Claude may be mid-write on the last line: leave a line without its newline for next time.
      const text = out.text ?? "";
      const complete = text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1);
      const n = complete.split("\n").length - 1;
      const u = n ? readUsage(complete) : null;
      if (u) r.u = { ...u, ttl: u.ttl ?? r.u?.ttl ?? null };
      r.next += n;
      if (!n || r.next > out.lines) break;
    }
    this.usages.set(file, r);
    return r.u;
  }

  // A first look at a transcript: only the newest usage and the newest cache write's lifetime
  // matter, so read pages backwards from the end until both are found, not the whole history
  // (a resumed session's runs to tens of MB, and every restart looked at each one again).
  async tail(file) {
    const head = await readLines(file, 1, 1);
    if (!head) return { next: 1, u: null }; // no transcript yet: read forward from the start later
    const total = head.lines;
    let start = Math.max(1, total - PAGE + 1), end = total, next = null, u = null;
    while (end >= 1) {
      const out = await readLines(file, start, end - start + 1);
      if (!out) return { next: 1, u: null }; // rewritten meanwhile: the forward read starts over
      const text = out.text ?? "";
      // The newest page may end mid-write: its torn line is read again next time.
      const complete = next == null && !text.endsWith("\n") ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
      next ??= start + complete.split("\n").length - 1;
      const found = readUsage(complete);
      if (!u) u = found;
      else if (found?.ttl != null) u.ttl = found.ttl;
      if (u?.ttl != null || start === 1) break;
      end = start - 1;
      start = Math.max(1, end - PAGE + 1);
    }
    return { next, u };
  }

  // One probe per setup (Claude binary, folder, --settings, model) and settings fingerprint, shared
  // by every session on it (see PROBE_DELAY_MS). Resolves with the probed size, or null when it
  // failed: the caller then keeps the last known one.
  windowFor(setup, fp, cwd, model, cx) {
    const once = `${setup.key}\u0000${fp}`;
    if (!this.windows.has(once)) {
      this.windows.set(once, (async () => {
        await cx.sleep(PROBE_DELAY_MS);
        const probe = this.probes.then(() => probeWindow(setup.own, cwd, setup.settings, model).catch(() => null));
        this.probes = probe;
        const size = await probe;
        if (size) {
          delete this.sizes[setup.key]; // newest last, so the cap drops the stalest
          this.sizes[setup.key] = { size, fp, at: Date.now() };
          for (const k of Object.keys(this.sizes).slice(0, -MAX_SIZES)) delete this.sizes[k];
          localStorage.setItem(SIZES, JSON.stringify(this.sizes));
        }
        return size;
      })().catch(() => null));
    }
    return this.windows.get(once);
  }

  async ended(k, pid) {
    this.ctx.delete(k.address);
    if (await fs.exists(`${home()}/.claude/sessions/${pid}.json`)) return;
    if (!k.labels?.["claude.session"]) return;
    this.closedLog?.exited(k);
    await hc(["label", k.address, "claude.session=", "claude.cwd=", "claude.staged=", "claude.title=", "claude.shell="]);
  }

  // Claude names a project folder after its cwd with every non-alphanumeric turned into "-";
  // very long paths get shortened, so fall back to looking for the session in each folder.
  async transcript(id, cwd) {
    if (this.paths.has(id)) return this.paths.get(id);
    const base = `${home()}/.claude/projects`;
    let found = null;
    const guess = `${base}/${(cwd ?? "").replace(/[^a-zA-Z0-9]/g, "-")}/${id}.jsonl`;
    if (await fs.exists(guess)) found = guess;
    else {
      for (const d of await fs.readdir(base).catch(() => [])) {
        if (await fs.exists(`${base}/${d}/${id}.jsonl`)) { found = `${base}/${d}/${id}.jsonl`; break; }
      }
    }
    if (found) this.paths.set(id, found);
    return found;
  }

  // Second line of a Claude row: context bar and %, then the prompt cache: time left while
  // warm (red in its last fifth), or how long it has been cold. From that last fifth on, also
  // what the next prompt costs once cold: the number worth acting on before it goes.
  ctxLine(t, a, now, indent) {
    const c = this.ctx.get(a.address);
    if (!c) return null;
    const pct = c.pct;
    const age = c.last ? now - c.last : null;
    const ttl = (c.ttl ?? 300) * 1000;
    // `last` isn't updated mid-turn (refresh skips working terminals), but a working turn keeps
    // the cache warm, so a long turn must not read as cold.
    const busy = a.status === "working";
    const cold = !busy && age != null && age > ttl;
    const cost = nextTurn(c, this.prices);
    const near = !busy && age != null && age > ttl * 0.8;
    const wake = cost && near ? usd(cost.cold) : null;
    const pctColor = pct == null ? t.dim : pct >= 80 ? t.blocked : pct >= 50 ? t.foreground : t.muted;
    const cacheColor = age == null || cold ? t.dim : near ? t.blocked : t.working;
    const life = ttl >= 3600000 ? "1h" : "5m";
    const cache = age == null ? "–" : cold ? `cold ${duration(age)}` : `${duration(ttl - age)} left`;
    const width = pct == null ? 0 : Math.min(100, Math.max(0, pct));
    return h_flex()
      .id(`ctx-${a.address}`)
      .pl(indent ? 25 : 0)
      .pb(7)
      .mt(-3)
      .gap(8)
      .items_center()
      .text_size(11)
      .tooltip(`Context ${pct ?? "?"}%${c.size ? ` of ${Math.round(c.size / 1000)}k` : ""} · cache ${life} · last API call ${age == null ? "none yet" : duration(age) + " ago"}` +
        (cost ? ` · next prompt ${usd(cost.warm)} warm, ${usd(cost.cold)} cold (list prices)`
          : this.prices ? ` · no price for ${c.model} in spaces-cost/cost.json` : " · spaces-cost/cost.json couldn't be read"))
      .child(div().flex_1().h(3).rounded(2).bg(t.border).child(div().h(3).rounded(2).bg(pctColor).w(`${width}%`)))
      .child(div().flex_none().text_color(pctColor).child(pct == null ? "?" : `${pct}%`))
      .when(Boolean(wake), (el) => el.child(div().flex_none().text_color(cold ? t.foreground : t.blocked).child(wake)))
      .child(div().flex_none().w(58).text_right().text_color(cacheColor).child(cache));
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  rank(a) {
    return RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => (this.listed.has(k.address) ? run("pane.focus", { terminal: k.address }) : this.peek(k.address)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    // A hot reload keeps the copy without running init() again, and its popup is the old class's:
    // replace it (its search box then comes from reload's spawn).
    if (props()?.closed) {
      if (!(this.closedPopup instanceof ClosedPopup)) this.closedPopup = new ClosedPopup();
      return this.closedPopup.render(t, cx);
    }
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    this.watch(all, cx);
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    // A kept sub-agent (one with a pane) is in agents() too: where a tree shows
    // it, it gets no row of its own, unless it's pinned.
    const nested = new Set(collapsed ? [] : list.flatMap((a) => this.tree(all, a.address).map((s) => s.t.address)));
    list = list.filter((a) => a.pinned || !nested.has(a.address));
    const tabCounts = new Map();
    for (const a of list) tabCounts.set(a.tab, (tabCounts.get(a.tab) ?? 0) + 1);
    const byPriority = sort.id === "priority";
    // A helper's done is its own row's news: it doesn't pull a working parent out of Working.
    const kidRank = (k) => { const s = kidStatus(k, this.listed); return RANK[s === "done" ? "idle" : s] ?? 0; };
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => kidRank(s.t)))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const paneList = panes();
    (this.closedLog ??= new ClosedLog()).track(all, paneList);
    const leads = leadPanes(paneList);
    const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
    const labels = new Map(list.map(a => {
      const tab = tabs.get(a.tab);
      const many = tabCounts.get(a.tab) > 1;
      return [a.address, tab ? title(many ? { ...tab, named: false } : tab, many ? a : leads.get(a.tab)) : (a.title || a.program?.name || "")];
    }));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .mx(6)
          .px(2)
          .rounded(6)
          .flex_none()
          .items_center()
          .gap(4)
          .when(a.focused, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1)))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      const info = this.ctxLine(t, a, now, Boolean(pic));
      const top = h_flex()
        .h(30)
        .items_center()
        .gap(9)
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))))
        .child(this.status(t, a, byPriority && !isPinned));
      return v_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .flex_none()
        .rounded(8)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        .child(top)
        .when(Boolean(info), (el) => el.child(info));
    };

    // Inactive: sessions waiting at a shell. Click to go there; Resume starts Claude in it.
    // Dimmed, so they read apart from live agents when they share a space's group.
    const asleep = collapsed ? [] : inactiveSessions(all, this.listed, paneList);
    // The Claude icon keeps their titles in line with the agents' (the terminal's own program is now its shell).
    const claudeIcon = () => icon(all.find((k) => k.program?.key === "claude")?.program, 16, t.foreground) ?? div().size(16).flex_none();
    const sleepRow = (s) => h_flex()
      .id(`in-${s.address}`)
      .h(30)
      .px(8)
      .gap(9)
      .flex_none()
      .rounded(8)
      .items_center()
      .opacity(this.hovered === s.address ? 1 : 0.6)
      .cursor_pointer()
      .hover((el) => el.bg(t.hover))
      .on_hover((on, cx) => {
        if (on) this.hovered = s.address;
        else if (this.hovered === s.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { terminal: s.address }))
      .child(claudeIcon())
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(s.title))
      .child(this.hovered === s.address
        ? div()
          .id(`resume-${s.address}`)
          .flex_none()
          .px(6)
          .h(18)
          .rounded(5)
          .text_size(10.5)
          .font_semibold()
          .text_color(t.foreground)
          .bg(t.raised)
          .flex()
          .items_center()
          .hover((el) => el.bg(t.selected))
          .tooltip(`claude --resume ${s.session}`)
          .on_click((_e, cx) => {
            cx.stop_propagation();
            cx.spawn(async () => { await resumeSession(s); });
          })
          .child("Resume")
        : div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.dim + "80"));

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a], space: byPriority ? undefined : a.space });
    }
    // By space, inactive sessions close their space's group; a space with only inactive ones gets
    // a group where the spaces list has it. By priority they keep their own section, below.
    if (!byPriority) {
      const at = new Map(spaces().map((s, i) => [s.id, i]));
      const pos = (id) => at.get(id) ?? Infinity;
      for (const s of asleep) {
        const id = `sp-${s.space || "none"}`;
        let g = groups.find((x) => x.id === id);
        if (!g) {
          g = { id, label: s.spaceName || "Not in a tab", status: null, members: [], space: s.space };
          const i = groups.findIndex((x) => x.space != null && pos(x.space) > pos(s.space));
          i < 0 ? groups.push(g) : groups.splice(i, 0, g);
        }
        g.members.push(s);
      }
    }

    // Section headers start folded; the ones opened are kept across restarts. Loaded here, not
    // in init, because a hot reload keeps the copy without running init() again.
    if (!this.opened) {
      try { this.opened = new Set(JSON.parse(localStorage.getItem("opened") ?? "[]")); } catch { this.opened = new Set(); }
    }
    const isOpen = (id) => this.opened.has(id);
    const toggle = (id) => {
      isOpen(id) ? this.opened.delete(id) : this.opened.add(id);
      // Forget closed spaces so the saved set doesn't grow forever. Ids with a machine
      // prefix are kept: an offline machine's spaces are missing from spaces().
      const live = new Set(spaces().map((s) => s.id));
      for (const k of this.opened) {
        const m = /^(?:in-)?sp-(.+)$/.exec(k);
        if (m && m[1] !== "none" && !m[1].includes("/") && !live.has(m[1])) this.opened.delete(k);
      }
      localStorage.setItem("opened", JSON.stringify([...this.opened]));
    };

    // A group's header; it folds the group. Folded, it says how many and the most urgent state,
    // subagents included, so a folded group can't hide one that needs you.
    // `divider` and `glyph` set a section apart from the live groups above it (Inactive).
    const header = (g, { divider = false, glyph = null } = {}) => {
      const open = isOpen(g.id);
      const r = Math.max(0, ...g.members.map((a) => rankOf(a) ?? 0));
      const top = Object.keys(RANK).find((k) => RANK[k] === r) ?? null;
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .when(divider, (el) => el.mt(8).border_t(1).border_color(t.border))
        .when(Boolean(glyph), (el) => el.child(svg(glyph).size(11).flex_none().text_color(t.dim)))
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          toggle(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(isOpen(g.id) ? g.members.flatMap((m, i) => (m.asleep ? [sleepRow(m)] : withKids(m, i))) : [])]);

    // By priority: a space's name under the Inactive header, folding its sessions like the agent groups do;
    // smaller than a section header so the nesting reads.
    const spaceLabel = (id, name, count) => {
      const open = isOpen(id);
      return h_flex()
        .id(id)
        .px(8)
        .pt(4)
        .h(22)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(10.5)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((el) => el.text_color(t.foreground))
        .on_click((_e, cx) => {
          toggle(id);
          cx.notify();
        })
        .child(div().truncate().child(name))
        .when(!open, (el) => el.child(div().child(String(count))))
        .child(div().flex_1())
        .when(!open, (el) => el.child(svg("mods/workspace-chrome/chevron-right.svg").size(10).flex_none()));
    };
    if (byPriority && asleep.length) {
      const g = { id: "sec-inactive", label: "Inactive", status: null, members: asleep };
      // No divider when nothing is above it.
      rows.push(header(g, { divider: rows.length > 0, glyph: "mods/workspace-chrome/clock.svg" }));
      if (isOpen(g.id)) {
        // The list is in space order, so neighbours make a group.
        const bySpace = [];
        for (const s of asleep) {
          if (bySpace.at(-1)?.space === s.space) bySpace.at(-1).members.push(s);
          else bySpace.push({ space: s.space, name: s.spaceName || "Not in a tab", members: [s] });
        }
        for (const sp of bySpace) {
          const id = `in-sp-${sp.space || "none"}`;
          rows.push(spaceLabel(id, sp.name, sp.members.length));
          if (isOpen(id)) rows.push(...sp.members.map(sleepRow));
        }
      }
    }

    // Header summary over the live Claude terminals: how many caches are warm, and what the next
    // prompt in each cold one would cost. A model without a price adds "+?" rather than $0.
    // A working terminal counts as warm, as in ctxLine.
    const live = new Map(all.filter((k) => k.state === "live").map((k) => [k.address, k.status]));
    const caches = [...this.ctx].filter(([address, c]) => live.has(address) && c.last);
    const isCold = ([address, c]) => live.get(address) !== "working" && now - c.last > (c.ttl ?? 300) * 1000;
    const warmCount = caches.filter((e) => !isCold(e)).length;
    const coldOnes = caches.filter(isCold).map(([, c]) => nextTurn(c, this.prices));
    const wakeAll = coldOnes.reduce((sum, x) => sum + (x?.cold ?? 0), 0);
    const summary = caches.length
      ? `${warmCount} warm${coldOnes.length ? ` · wake ${usd(wakeAll)}${coldOnes.some((x) => !x) ? "+?" : ""}` : ""}`
      : null;

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(h_flex().gap(8).items_center()
              .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
              .when(Boolean(summary), (el) => el.child(
                div()
                  .id("ag-cache")
                  .text_size(11)
                  .text_color(t.dim)
                  .tooltip(`Claude prompt caches: ${warmCount} of ${caches.length} warm; the first prompt in the ${coldOnes.length} cold ones writes their context to the cache again (list prices)`)
                  .child(summary))))
            .child(h_flex().gap(10).items_center()
              .child(
                div()
                  .id("ag-closed")
                  .text_color(t.dim)
                  .hover((s) => s.text_color(t.foreground))
                  .on_click(openClosed)
                  .tooltip("Closed sessions")
                  .child(svg("mods/workspace-chrome/archive.svg").size(14)),
              )
              .child(
                div()
                  .id("ag-sort")
                  .text_size(11)
                  .text_color(t.dim)
                  .hover((s) => s.text_color(t.foreground))
                  .on_click(() => openOverlay({ mod: "agents-context", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }))
                  .tooltip(`Sort agents: ${sort.label}`)
                  .child(svg(`mods/workspace-chrome/${sort.icon}.svg`).size(14)),
              )),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("always").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
