// Gathers links for the space-links panel. A mod starts only once it's shown, so collection is
// started by a 0px copy of space-links that's always on screen (a mod can't import another's files).
// Mods get no agent event, so it compares each agent's `seq` on a timer (timers run even while
// the window is minimised) and reads a terminal with `hc read` when it changed.
// Upstream fixes that would remove this: background mods herdr-app #1111, output events #723.
// Plain shells report no status, so they aren't read. What counts as a link is in config.json.
import { agents, spaces, machines, hc, readTextFile, appHome, shared, setShared, checking } from "herdr";

export const STATE = "links.v1";
export const CONFIG = () => `${appHome()}/mods/space-links/config.json`;
// A cap, not a cost: a read returns only what the terminal holds (129 to 1,158 lines when measured).
const HISTORY_LINES = "2000";
// `seq` catches every turn whatever the period, so this only sets how soon a link shows up.
const DEFAULT_CHECK_SECONDS = 2;
const TRAILING = /[.,;:!?)\]}>'"`*]+$/;

function compile(config) {
  return (config.rules ?? []).flatMap((r) => {
    try { return [{ name: r.name, label: r.label ?? "", url: r.url, re: new RegExp(r.pattern, "g") }]; }
    catch { return []; }
  });
}

function cleanLabel(text, url) {
  let s = text.replace(/\+/g, " ");
  try { s = decodeURIComponent(s); } catch { /* keep as is */ }
  s = s.replace(/\s+/g, " ").trim();
  return s || url.replace(/^https?:\/\//, "");
}

const fill = (template, m) => template.replace(/\$(\d)/g, (_, n) => m[+n] ?? "");
const labelFor = (rule, m, url) => cleanLabel(fill(rule.label, m), url);
// A rule with `url` builds the link from what it matched (`gh pr close <n> -R <repo>` names a PR
// without printing its URL); without one, the match is the URL.
const urlFor = (rule, m) => rule.url ? fill(rule.url, m) : m[0].replace(TRAILING, "");

// A long URL hard-wrapped by the program (Claude Code wraps at the terminal width)
// is split over lines: join a full-width line ending in a URL with the next line's first word.
// Claude Code splits only a word longer than its text width and moves a shorter one down whole
// (seen 2026-11-26), so a URL that merely ends at the edge, with a word on the next line, is left
// alone: the two fit in the line's text width (from the continuation's indent), a split word doesn't.
// "Full width" is measured against nearby lines, not the whole history: history keeps the width it
// was printed at, so after a resize (opening the side panel) one wider old line would make no
// newer line count as full and leave their URLs cut.
const NEAR = 50;
// Claude Code's diff view wraps at its own width, narrower than the terminal, so the full-width test
// below never sees it. It splits mid-word and starts each continuation with the line's marker under
// the marker column ("  26 +…/herdr-mo" then "     +ds)"), so a diff line followed by that is a wrap
// whatever its width. Its own width is the widest line of the diff it's in (diffs of other widths
// can sit close by): a shorter line ended there.
const DIFF_HEAD = /^(\s*\d+ )([ +-])/;
function diffWidth(lines, i, gutter) {
  const pad = " ".repeat(gutter);
  const inDiff = (l) => l !== undefined && (DIFF_HEAD.test(l) || (l.startsWith(pad) && " +-".includes(l[gutter] ?? "x")));
  let a = i, b = i;
  while (inDiff(lines[a - 1])) a--;
  while (inDiff(lines[b + 1])) b++;
  return Math.max(...lines.slice(a, b + 1).map((l) => l.length));
}
// Tool output ("  ⎿  " and the lines indented under it) is the same: its own width, split mid-word
// (".../mews-j" then "s/pull/45318"), so the word-length test doesn't apply. When it's collapsed,
// "… +66 lines" follows the last line shown, and a URL ending that line at full width may go on in
// the hidden lines, so it counts as cut.
const COLLAPSED = /^\s*… \+\d+ lines?\b/;
function toolBlocks(lines) {
  const at = new Array(lines.length).fill(null);
  let block = null;
  lines.forEach((l, i) => {
    const start = /^\s*⎿\s+/.exec(l);
    if (start) block = { pad: " ".repeat(start[0].length), width: 0 };
    else if (block && !l.startsWith(block.pad)) block = null;
    if (block) { at[i] = block; block.width = Math.max(block.width, l.length); }
  });
  return at;
}
function unwrap(text) {
  const lines = text.split("\n");
  const widthAt = (i) => Math.max(0, ...lines.slice(Math.max(0, i - NEAR), i + NEAR + 1).map((l) => l.length));
  const tool = toolBlocks(lines);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const head = DIFF_HEAD.exec(line);
    if (head) {
      const cont = " ".repeat(head[1].length) + head[2];
      const width = diffWidth(lines, i, head[1].length);
      while (i + 1 < lines.length && lines[i].length >= width && lines[i + 1].startsWith(cont) && !DIFF_HEAD.test(lines[i + 1])) {
        line += lines[++i].slice(cont.length);
      }
      out.push(line);
      continue;
    }
    while (i + 1 < lines.length && /https?:\/\/\S+$/.test(line)) {
      const block = tool[i];
      const split = block && tool[i + 1] === block && lines[i].length >= block.width;
      if (split && COLLAPSED.test(lines[i + 1])) { line += "…"; break; }
      if (!split && lines[i].length < widthAt(i) - 1) break;
      const next = /^(\s*)([\w\-._~:/?#\[\]@!$&'()*+,;=%]+)(.*)$/.exec(lines[i + 1]);
      if (!next) break;
      const word = /\S+$/.exec(line)[0].length + /^\S*/.exec(lines[i + 1].slice(next[1].length))[0].length;
      if (!split && word <= lines[i].length - next[1].length) break;
      line += next[2];
      i++;
      if (next[3]) { out.push(line); line = next[3]; }
    }
    out.push(line);
  }
  return out.join("\n");
}

function extract(text, rules) {
  const found = [];
  const flat = unwrap(text);
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    for (const m of flat.matchAll(rule.re)) {
      // Claude Code shortens long lines with "…": that URL is cut, not real.
      if (m[0].includes("…") || flat[m.index + m[0].length] === "…") continue;
      const url = urlFor(rule, m);
      found.push({ url, rule: rule.name, label: labelFor(rule, m, url) });
    }
  }
  return found;
}

export function classify(url, rules) {
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    const m = rule.re.exec(url);
    if (m) return { rule: rule.name, label: labelFor(rule, m, url) };
  }
  return { rule: "Manual", label: cleanLabel("", url) };
}

export function loadState() {
  const s = shared(STATE);
  return s && typeof s === "object" && s.spaces ? s : { spaces: {} };
}

// A dismissed URL only matters while some agent's history still shows it, so the newest few
// hundred are plenty; the list is in dismissal order.
const MAX_DISMISSED = 200;
export const capDismissed = (urls) => urls.slice(-MAX_DISMISSED);

// Closed spaces' links. Only when every machine answered: a space away isn't a closed one.
function dropClosedSpaces() {
  const all = machines();
  if (!all.length || !all.every((m) => m.layout === "ready")) return;
  const ids = new Set(spaces().map((s) => s.id));
  const state = loadState();
  const gone = Object.keys(state.spaces).filter((id) => !ids.has(id));
  if (!gone.length) return;
  for (const id of gone) delete state.spaces[id];
  setShared(STATE, state);
}

// `restore`: a dismissed URL found again comes back. Asking for it (adding by hand, Scan) says the
// person wants it; the timer only keeps a removed link from returning on its own.
export function merge(found, manual, restore = manual) {
  const state = loadState(), now = Date.now();
  let changed = false;
  for (const [space, list] of found) {
    const entry = state.spaces[space] ?? { items: [], dismissed: [] };
    const known = new Set(entry.items.map((i) => i.url));
    const dismissed = new Set(entry.dismissed);
    const added = [];
    for (const f of list) {
      if (known.has(f.url) || (!restore && dismissed.has(f.url))) continue;
      known.add(f.url);
      added.push({ ...f, at: now, ...(manual ? { manual: true } : {}) });
    }
    if (!added.length) continue;
    // No URL is dropped for being a prefix of another: .../pull/12 and MOD-12 are as valid as
    // .../pull/123 and MOD-123, and the text alone can't tell them from a cut one. Wrapped URLs
    // are rejoined by unwrap() and ones shortened with "…" are skipped by extract().
    state.spaces[space] = {
      items: [...added, ...entry.items],
      dismissed: restore ? entry.dismissed.filter((u) => !known.has(u)) : entry.dismissed,
    };
    changed = true;
  }
  if (changed) setShared(STATE, state);
}

export class Collector {
  // `restore`: what it reads brings dismissed URLs back (the panel's Scan).
  constructor({ restore = false } = {}) {
    this.restore = restore;
    this.rules = []; this.error = null; this.checkMs = DEFAULT_CHECK_SECONDS * 1000;
    this.seq = new Map(); this.queue = new Map(); this.reading = false;
  }

  async loadConfig() {
    try {
      const config = JSON.parse(await readTextFile(CONFIG()) ?? "{}");
      this.rules = compile(config);
      const bad = (config.rules ?? []).length - this.rules.length;
      const secs = config.check_seconds ?? DEFAULT_CHECK_SECONDS;
      const secsOk = typeof secs === "number" && secs >= 0.5;
      this.checkMs = (secsOk ? secs : DEFAULT_CHECK_SECONDS) * 1000;
      this.error = [
        bad ? `${bad} rule(s) in config.json have an invalid pattern` : null,
        secsOk ? null : `check_seconds in config.json must be a number of at least 0.5; using ${DEFAULT_CHECK_SECONDS}`,
      ].filter(Boolean).join(" · ") || null;
    } catch (e) {
      this.rules = [];
      this.error = `config.json: ${e?.message ?? e}`;
    }
  }

  // `seq` goes up only when an agent's status changes, so a turn that ended between two checks
  // still shows up here, even if the agent is working again. Every change is
  // read, not just ones ending in a non-working status: `seq` may be one counter shared by all
  // terminals, so a jump doesn't say how many changes happened. Agents seen for the first time are
  // read too (what's on screen at start).
  collect(cx) {
    dropClosedSpaces();
    if (!this.rules.length) return;
    const list = agents();
    for (const a of list) {
      if (this.seq.get(a.address) === a.seq) continue;
      this.seq.set(a.address, a.seq);
      if (a.space) this.queue.set(a.address, a.space);
    }
    const live = new Set(list.map((a) => a.address));
    for (const address of this.seq.keys()) if (!live.has(address)) this.seq.delete(address);
    this.read(cx);
  }

  // Reads the queued terminals one at a time (each `hc read` is a separate process).
  read(cx) {
    if (this.reading || !this.queue.size || !this.rules.length) return;
    this.reading = true;
    cx.spawn(async (cx) => {
      try {
        while (this.queue.size) {
          const [address, space] = this.queue.entries().next().value;
          this.queue.delete(address);
          const r = await hc(["read", address, "--json", "--lines", HISTORY_LINES]).catch(() => null);
          if (r?.code !== 0) continue;
          let text;
          try { text = JSON.parse(r.stdout).text ?? ""; } catch { continue; }
          merge(new Map([[space, extract(text, this.rules)]]), false, this.restore);
        }
      } finally {
        this.reading = false;
        cx.notify();
      }
    });
  }
}

// Call once from an always-shown mod's init(props, cx).
export function startCollector(cx) {
  if (checking()) return;
  const collector = new Collector();
  cx.spawn(async (cx) => {
    await collector.loadConfig();
    cx.timer.every(collector.checkMs, (cx) => collector.collect(cx));
  });
}
