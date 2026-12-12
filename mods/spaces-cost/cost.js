// What the Claude Code sessions in each space have cost, at API list prices (cost.json),
// summed from the `usage` on assistant messages in their transcripts.
//
// Self-contained on purpose (no hooks, no status line, no PowerShell): a Claude terminal's
// session comes from its process (hc get -> ~/.claude/sessions/<pid>.json), and transcripts
// are read with `hc file read`, which pages by line and has no 1 MiB cap like readTextFile.
// Subagents' usage isn't in the session's transcript: Claude Code writes each subagent to
// `<sessionId>/subagents/agent-*.jsonl` beside it, so those files count towards the session.
//
// Scans happen when an agent's turn ends (status leaves `working`), at most once per
// `refreshMinutes`, and read only lines added since the last scan. Every `fullEveryMinutes`
// a full pass rereads the live sessions' transcripts from the start to correct drift.
//
// Cost stays bounded by the live sessions: a session that ended is folded into its space's
// `ended` total and never read again, and spaces that are gone are dropped.
//
// A resumed session's transcript repeats its history with the original timestamps, so a
// session counts only messages from after its process started (`startedAt`); the history
// was counted under the session that ran it.
import { agents, terminals, panes, spaces, machines, hc, readTextFile, home, appHome, shared, setShared, checking } from "herdr";
import * as fs from "fs/promises";

// { [spaceId]: { ended: usd, unpriced?: [model], live: { [sessionId]: { usd, cutoff, path, unpriced? } } } }
// `unpriced`: models with no price in cost.json, so a total that misses them says so.
const STATE = "space-cost.v4";
const DIR = () => `${appHome()}/mods/spaces-cost`;
const DEFAULTS = { refreshMinutes: 5, fullEveryMinutes: 60, checkSeconds: 2 };
// lines per `hc file read`. Small on purpose: each page is parsed on the window's one script thread, and a transcript line can be 10 KB or more, so 2000 lines (up to 8 MB) could stall typing in every pane; the window gets a turn between pages.
const PAGE = 100;
const READS = "reads.v1"; // localStorage: CostTracker.reads, see restoreReads()
const KEEP_SEEN = 200;

// The same test as in restore.js, agents-context and menu-claude, so all four agree on which
// terminals run Claude. Herdr names it in different fields depending on where it's read
// (agents(): `app`; terminals(): `report.app`, `status_app`, `agent`), and the process in
// front names it before Claude reports a status.
const isClaude = (t) => [t.app, t.report?.app, t.status_app, t.agent].includes("claude-code") ||
  t.program?.key === "claude" || /^claude(\.exe)?$/i.test(t.foreground?.name ?? "");
// Claude Code names a project folder after its launch folder, every other character a dash.
const slug = (cwd) => cwd.replace(/[^A-Za-z0-9]/g, "-");

// Local terminals running Claude, with their space. agents() lists only terminals that report
// a status, so a Claude that doesn't is found in terminals() and placed through its pane.
function claudeTerminals() {
  const listed = new Map(agents().map((a) => [a.address, a]));
  let spaceOf = null;
  return terminals().flatMap((t) => {
    if (t.state !== "live" || t.address.includes("/")) return [];
    const a = listed.get(t.address);
    const c = { ...t, ...a, space: a?.space };
    if (!isClaude(c)) return [];
    if (!c.space) {
      spaceOf ??= new Map(panes().filter((p) => p.terminal).map((p) => [p.terminal,
        spaces().find((s) => (s.tabs ?? []).some((tab) => tab.id === p.tab))?.id]));
      c.space = spaceOf.get(c.address);
    }
    return c.space ? [c] : [];
  });
}

function price(u, model, fast, cfg) {
  const base = cfg.models[model];
  if (!base) return null;
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5m = u.cache_creation?.ephemeral_5m_input_tokens ?? Math.max(0, (u.cache_creation_input_tokens ?? 0) - w1h);
  const input = u.input_tokens ?? 0, read = u.cache_read_input_tokens ?? 0;
  // A long-context tier bills the whole request at its rates once the prompt is over `over`.
  const p = base.long && input + read + w5m + w1h > base.long.over ? base.long : base;
  const usd = input * p.input + (u.output_tokens ?? 0) * p.output +
    read * p.cacheRead + w5m * p.input * cfg.cacheWrite5m + w1h * p.input * cfg.cacheWrite1h;
  return (usd / 1e6) * (fast ? cfg.fastMultiplier : 1);
}

// Brings the previous version's sessions in, once. It counted each message id once across
// transcripts, so a session with a cost there ran that history itself and keeps all of it
// (cutoff 0). Sessions at $0 there were resumed copies and keep their process's cutoff.
const MIGRATED = "space-cost.v4.migrated";
function mergeV3(state) {
  for (const [sp, sessions] of Object.entries(shared("space-cost.v3") ?? {})) {
    for (const [id, v] of Object.entries(sessions)) if (v.usd > 0) {
      const at = Object.keys(state).find((k) => id in state[k].live) ?? sp;
      state[at] ??= { ended: 0, live: {} };
      state[at].live[id] = { usd: v.usd, cutoff: 0, path: `${v.dir}/${id}.jsonl` };
    }
  }
}

export class CostTracker {
  constructor() {
    // In memory only, so a reload rereads the live transcripts once:
    this.reads = new Map(); // transcript path -> { next: first unread line, seen: Set<msg id> }
    this.pids = new Map(); // terminal address -> its Claude pid (hc get is the only slow lookup)
    this.statuses = new Map(); // terminal address -> agent status at the last look
    this.cfg = { ...DEFAULTS };
    this.lastRun = 0;
    this.lastFull = 0; // 0: the first scan after a reload is a full one
    this.due = true; // a turn ended (or anything else worth a scan) since the last scan
    this.pending = false; // a scan is waiting for its slot or running
    this.restoreReads();
  }

  // Where each transcript was read up to, kept across restarts: a full first scan reread every
  // live transcript at once, tens of MB each, just as restored sessions were starting. The hourly
  // full pass still corrects drift. Only the newest message ids are kept: a message's repeated
  // usage lines are adjacent, and older ids don't come back.
  restoreReads() {
    if (checking()) return;
    try {
      const saved = JSON.parse(localStorage.getItem(READS) ?? "null");
      if (!saved || saved.v !== 1 || !Array.isArray(saved.reads)) return;
      for (const [path, r] of saved.reads) {
        this.reads.set(path, { next: r.next, usd: r.usd, cutoff: r.cutoff, seen: new Set(r.seen), unpriced: new Set(r.unpriced) });
      }
      this.lastFull = saved.lastFull ?? 0;
    } catch { this.reads.clear(); }
  }

  saveReads() {
    const reads = [...this.reads].map(([path, r]) =>
      [path, { next: r.next, usd: r.usd, cutoff: r.cutoff, seen: [...r.seen].slice(-KEEP_SEEN), unpriced: [...r.unpriced] }]);
    localStorage.setItem(READS, JSON.stringify({ v: 1, lastFull: this.lastFull, reads }));
  }

  // Polls because a folded sidebar may not render and mods get no agent events (herdr-app
  // #723, #1111); each tick only compares statuses. Period: `checkSeconds` in cost.json.
  start(cx) {
    cx.spawn(async (cx) => {
      let secs = DEFAULTS.checkSeconds;
      try { secs = JSON.parse((await readTextFile(`${DIR()}/cost.json`)) ?? "{}").checkSeconds ?? secs; } catch { /* default */ }
      if (!(typeof secs === "number" && secs >= 0.5)) secs = DEFAULTS.checkSeconds;
      cx.timer.every(secs * 1000, (cx) => this.check(cx));
    });
  }

  // Called from the start() timer. In memory only.
  check(cx) {
    if (checking()) return;
    const claude = claudeTerminals();
    for (const a of claude) {
      const before = this.statuses.get(a.address);
      if (!this.statuses.has(a.address) || (before === "working" && a.status !== "working")) this.due = true;
      this.statuses.set(a.address, a.status);
    }
    for (const address of this.statuses.keys()) if (!claude.some((a) => a.address === address)) {
      this.statuses.delete(address); // a Claude ended: fold its session
      this.due = true;
    }
    const fullDue = Date.now() - this.lastFull >= this.cfg.fullEveryMinutes * 60000;
    if (this.pending || !(this.due || fullDue)) return;
    this.pending = true;
    const wait = Math.max(0, this.lastRun + this.cfg.refreshMinutes * 60000 - Date.now());
    cx.spawn(async (cx) => {
      try {
        if (wait) await cx.sleep(wait);
        if (await this.scan()) cx.notify();
      } catch {
        this.due = true; // e.g. cost.json unreadable: try again in the next slot
      } finally {
        this.pending = false;
      }
    });
  }

  // Live Claude sessions on this computer: { sessions: [{ space, id, cutoff, path }], sure }.
  // `sure` is false when a lookup failed, so a session that only looks gone isn't folded.
  async liveSessions() {
    const sessions = [];
    let sure = true;
    for (const a of claudeTerminals()) {
      try {
        let pid = this.pids.get(a.address);
        let raw = pid && (await readTextFile(`${home()}/.claude/sessions/${pid}.json`));
        if (!raw) { // new terminal, or Claude restarted in it
          pid = JSON.parse((await hc(["get", a.address, "--json"])).stdout)?.foreground?.pid;
          raw = pid && (await readTextFile(`${home()}/.claude/sessions/${pid}.json`));
          if (raw) this.pids.set(a.address, pid);
        }
        const s = raw && JSON.parse(raw);
        if (s?.sessionId && s.cwd) sessions.push({ space: a.space, id: s.sessionId, cutoff: s.startedAt ?? 0, path: `${home()}/.claude/projects/${slug(s.cwd)}/${s.sessionId}.jsonl` });
        // A Claude without a readable session file (starting up, or a failed read) may own a live
        // session: folding it would reread it from the start later and count it twice.
        else sure = false;
      } catch {
        sure = false;
      }
    }
    return { sessions, sure };
  }

  // This session's cost so far: its transcript and its subagents'. The folder is listed every
  // time because a live session keeps starting subagents.
  async readCost(s, cfg) {
    const dir = s.path.replace(/\.jsonl$/, "/subagents");
    const subs = (await fs.readdir(dir).catch(() => [])).filter((n) => /^agent-.*\.jsonl$/.test(n));
    const files = [await this.readFile(s.path, s.cutoff, cfg)];
    for (const n of subs) files.push(await this.readFile(`${dir}/${n}`, s.cutoff, cfg));
    return { usd: files.reduce((a, r) => a + r.usd, 0), unpriced: [...new Set(files.flatMap((r) => [...r.unpriced]))] };
  }

  // One transcript's cost so far, reading only what was added since the last call.
  async readFile(path, cutoff, cfg) {
    let r = this.reads.get(path);
    if (!r || r.cutoff !== cutoff) r = { next: 1, seen: new Set(), usd: 0, unpriced: new Set(), cutoff };
    for (;;) {
      const got = await hc(["file", "read", path, "--json", "--offset", String(r.next), "--limit", String(PAGE)]);
      // A failed read puts its JSON error on stderr.
      const out = JSON.parse((got.code === 0 ? got.stdout : got.stderr) || "{}");
      if (out.error) {
        const lines = Number(/the file has (\d+) lines/.exec(out.error.message ?? "")?.[1]);
        if (lines >= 0 && r.next > lines + 1) { // shorter than before: rewritten, start over
          this.reads.delete(path);
          return this.readFile(path, cutoff, cfg);
        }
        break; // nothing new, or no transcript yet
      }
      // Claude may be mid-write on the last line: leave a line without its newline for next time.
      const text = out.text ?? "";
      const complete = text.endsWith("\n") ? text : text.slice(0, text.lastIndexOf("\n") + 1);
      const lines = complete.split("\n").slice(0, -1);
      for (const line of lines) {
        if (!line.includes('"usage"')) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        const m = e.message;
        // Streamed content blocks repeat a message's usage: count it once.
        if (!m?.usage || !m.id || r.seen.has(m.id) || m.model === "<synthetic>") continue;
        r.seen.add(m.id);
        if (Date.parse(e.timestamp) < cutoff) continue; // resumed history
        const usd = price(m.usage, m.model, m.usage.speed === "fast", cfg);
        if (usd == null) r.unpriced.add(m.model);
        else r.usd += usd;
      }
      r.next += lines.length;
      if (!lines.length || r.next > out.lines) break;
    }
    this.reads.set(path, r);
    return r;
  }

  // Returns true when a total changed.
  async scan() {
    const now = Date.now();
    this.lastRun = now;
    this.due = false;
    const cfg = JSON.parse((await readTextFile(`${DIR()}/cost.json`)) ?? "null");
    if (!cfg?.models) return false;
    this.cfg = { ...DEFAULTS, ...cfg };
    if (now - this.lastFull >= this.cfg.fullEveryMinutes * 60000) {
      this.lastFull = now;
      this.reads.clear();
    }
    const { sessions, sure } = await this.liveSessions();
    const before = JSON.stringify(shared(STATE) ?? {});
    const state = JSON.parse(before);
    const migrating = !shared(MIGRATED);
    if (migrating) mergeV3(state);
    const owner = (id) => Object.keys(state).find((sp) => id in (state[sp].live ?? {}));
    for (const s of sessions) {
      // First space wins: a session never moves between spaces.
      const sp = owner(s.id) ?? s.space;
      state[sp] ??= { ended: 0, live: {} };
      const known = state[sp].live[s.id];
      // An earlier process of the same session keeps its cutoff, so its messages still count.
      const cutoff = known ? Math.min(known.cutoff, s.cutoff) : s.cutoff;
      // One unreadable transcript mustn't stop every other space's total: keep its last value
      // (still live, so not folded) and retry it next scan.
      let c;
      try { c = await this.readCost({ ...s, cutoff }, cfg); } catch { this.due = true; continue; }
      state[sp].live[s.id] = { usd: c.usd, cutoff, path: s.path, ...(c.unpriced.length ? { unpriced: c.unpriced } : {}) };
    }
    // Ended sessions: their cost is final, so fold it in and stop reading them.
    const liveIds = new Set(sessions.map((s) => s.id));
    if (sure) for (const sp of Object.values(state)) for (const [id, v] of Object.entries(sp.live)) if (!liveIds.has(id)) {
      sp.ended += v.usd;
      if (v.unpriced) sp.unpriced = [...new Set([...(sp.unpriced ?? []), ...v.unpriced])];
      delete sp.live[id];
      const subs = v.path.replace(/\.jsonl$/, "/");
      for (const p of this.reads.keys()) if (p === v.path || p.startsWith(subs)) this.reads.delete(p);
    }
    // Closed spaces. Only when every machine answered: a space away isn't a closed one.
    if (machines().every((m) => m.layout === "ready")) {
      const ids = new Set(spaces().map((w) => w.id));
      for (const id of Object.keys(state)) if (!ids.has(id)) delete state[id];
    }
    const after = JSON.stringify(state);
    if (after !== before) setShared(STATE, state);
    this.saveReads();
    // Only once the import is saved, so a scan that fails before this doesn't lose it.
    if (migrating) setShared(MIGRATED, true);
    return after !== before;
  }

  total(spaceId) {
    const sp = (shared(STATE) ?? {})[spaceId];
    return sp ? sp.ended + Object.values(sp.live).reduce((a, v) => a + v.usd, 0) : 0;
  }

  // Models whose messages the total leaves out (no price in cost.json).
  unpriced(spaceId) {
    const sp = (shared(STATE) ?? {})[spaceId];
    return sp ? [...new Set([...(sp.unpriced ?? []), ...Object.values(sp.live).flatMap((v) => v.unpriced ?? [])])] : [];
  }
}

export function formatUsd(usd) {
  return usd >= 100 ? `$${Math.round(usd)}` : `$${usd.toFixed(2)}`;
}
