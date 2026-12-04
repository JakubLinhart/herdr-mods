// Closed Claude and Navigator (nav) sessions: once a terminal or its agent is gone, its labels are too, so a close is
// logged as one JSON line in a file per ISO week. A write rewrites only this week's few KB, the
// popup reads only recent weeks, and no other mod reads them. Never edited: a session's latest line
// wins. Kept out of main.js so the clone of the shipped `agents` stays small to re-apply.
import { div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, terminals, run, props, openOverlay, closeOverlay, appHome, readTextFile, writeTextFile, exec, checking, notify } from "herdr";
import * as fs from "fs/promises";

const WEEKS_SHOWN = 4;
const HEIGHT = 480; // the popup's
const TOP = 36 + 40; // title bar + search row, above the list
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Keyed by label prefix, which is also an entry's `app`; a line without one predates nav and is Claude's.
// agents-context labels Claude's terminals; nav's hook (navigator/nav-to-herdr.mjs) labels nav's. Claude needs its own
// folder to find the transcript; nav resumes anywhere. `nav` is the ~/.local/bin shim restore.js uses too.
const APPS = {
  claude: { id: SESSION_ID, argv: (id) => ["claude", "--resume", id], needsCwd: true },
  nav: { id: /^[0-9a-f][0-9a-f-]{7,}$/, argv: (id) => ["nav", "chat", "--resume", id], needsCwd: false },
};
const appOf = (e) => APPS[e.app ?? "claude"];

// The session a terminal's labels name, if any.
function labelled(l = {}) {
  for (const [app, { id }] of Object.entries(APPS)) {
    if (id.test(l[`${app}.session`] ?? "")) return { app, id: l[`${app}.session`], title: l[`${app}.title`] ?? "", cwd: l[`${app}.cwd`] ?? "" };
  }
  return null;
}

function isoWeek(ms) {
  const d = new Date(ms);
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7)); // the week's Thursday names its year
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}
const DIR = () => `${appHome()}/data/agents-context`;
const weekFile = (ms) => `${DIR()}/closed-${isoWeek(ms)}.jsonl`;

// writeTextFile replaces only the text it was handed, so two windows logging at once both land.
async function log(entry) {
  const file = weekFile(entry.at);
  let error;
  for (let i = 0; i < 5; i++) {
    try {
      const before = await readTextFile(file);
      await writeTextFile(file, `${before ?? ""}${JSON.stringify(entry)}\n`, before);
      return;
    } catch (e) { error = e; }
  }
  notify({ title: "Closed session not saved", body: `${entry.title || entry.id}: ${error}`, level: "warning", timeout: 8000 });
}

// `everything`: every week file there is, for a search that reaches further back. No folder yet
// (nothing closed so far) is no files, not an error.
async function load(now, errors, everything) {
  const files = everything
    ? (await fs.readdir(DIR()).catch(() => [])).filter((n) => /^closed-\d{4}-W\d{2}\.jsonl$/.test(n)).map((n) => `${DIR()}/${n}`)
    : Array.from({ length: WEEKS_SHOWN }, (_, i) => weekFile(now - i * 7 * 86400000));
  const latest = new Map();
  for (const file of files) {
    const text = await readTextFile(file).catch((e) => { errors.push(`${file}: ${e}`); return null; });
    for (const line of (text ?? "").split("\n")) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (appOf(e ?? {})?.id.test(e.id ?? "") && !(latest.get(e.id)?.at > e.at)) latest.set(e.id, e);
    }
  }
  return [...latest.values()].sort((a, b) => b.at - a.at);
}

// fs reads only under home; a folder elsewhere (e.g. another drive on Windows) is tested by
// starting a no-op in it.
const folderExists = (dir) =>
  (/^[A-Za-z]:[\\/]/.test(dir) ? exec("cmd", ["/d", "/c", "rem"], { cwd: dir }) : exec("true", [], { cwd: dir })).then(() => true, () => false);

// The space a session belongs to now: its own if it still exists, else one of the same name
// (reopened since). Both grouping and Reopen use it, so a row opens where it is listed.
function spaceNow(e) {
  const all = spaces().filter((s) => !s.machine);
  return all.find((s) => s.id === e.space) ?? (e.spaceName ? all.find((s) => s.name === e.spaceName) : null) ?? null;
}

// In `folder` (null: herdr picks one); with its space gone, in a new space of that name. Run as the tab's program on
// purpose: herdr starts an `argv` agent inside the interactive shell, which stays after it exits (AGENTS.md, "Tabs:
// tab.new"), so `claude.shell` / `nav.shell` get the shell's pid as with any other tab. Inactive Resume types the line only because its
// shell already exists.
function reopen(e, folder) {
  const argv = appOf(e).argv(e.id);
  const where = folder ? { folder } : {};
  const space = spaceNow(e);
  if (space) run("tab.new", { space: space.id, ...where, argv });
  else run("space.new", { ...(e.spaceName ? { name: e.spaceName } : {}), ...where, argv });
}

const ago = (ms) => {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m ago";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
};

export const openClosed = () => openOverlay({ mod: "agents-context", kind: "popup", width: 520, height: HEIGHT, props: { closed: true, opened: Date.now() } });

// Remembers each labelled terminal's session and space while it lives, because once its pane
// closes neither can be read.
export class ClosedLog {
  constructor() {
    this.tracked = new Map(); // address -> { app, id, title, cwd, space, spaceName }
  }

  // Herdr has no close event: a close is noticed at the next redraw, so its time can be late (a
  // minimised window). With no terminals listed at all (a core disconnect) nothing is logged, or
  // every session would be. One that only seems gone (a core restart) is logged; the popup hides
  // sessions that are live again.
  track(all, paneList) {
    if (checking() || !all.length) return;
    const live = new Map(all.filter((k) => k.state === "live" && !k.address.includes("/")).map((k) => [k.address, k]));
    for (const [address, e] of this.tracked) {
      if (live.has(address)) continue;
      this.tracked.delete(address);
      log({ ...e, at: Date.now(), how: "closed" });
    }
    let where = null;
    for (const k of live.values()) {
      const s = labelled(k.labels);
      const prev = this.tracked.get(k.address);
      if (!s) {
        // nav's hook clears its labels on a clean end, so that's its exit; Claude's is logged by exited() first.
        if (prev?.app === "nav") log({ ...prev, at: Date.now(), how: "exited" });
        this.tracked.delete(k.address);
        continue;
      }
      where ??= new Map(spaces().flatMap((s) => (s.tabs ?? []).map((tab) => [tab.id, s])));
      const pane = paneList.find((p) => p.terminal === k.address);
      const space = pane && where.get(pane.tab);
      this.tracked.set(k.address, { ...s, space: space?.id ?? prev?.space ?? "", spaceName: space?.name ?? prev?.spaceName ?? "" });
    }
  }

  // Claude exited cleanly in terminal `k` (its labels are about to be cleared). Taken off the
  // tracker so closing the tab before the labels clear doesn't log it twice.
  exited(k) {
    const s = labelled(k.labels);
    if (s?.app !== "claude") return;
    const at = this.tracked.get(k.address);
    this.tracked.delete(k.address);
    log({ ...s, space: at?.space ?? "", spaceName: at?.spaceName ?? "", at: Date.now(), how: "exited" });
  }
}

// "nav" is in it so a search for nav finds its rows.
const howLabel = (e) => `${e.app === "nav" ? "nav, " : ""}${e.how === "exited" ? "/exit" : "tab closed"}`;

// The popup: by space, newest first, minus sessions live in a terminal again, narrowed by the
// search box to rows holding every word typed.
export class ClosedPopup {
  constructor() {
    this.dirs = new Map(); // folder -> exists
    this.query = "";
    this.everything = false; // all weeks, not just the last WEEKS_SHOWN
    this.loads = 0;
  }

  // InputState.new is a host call, so not from render: Agents.init calls this, or reload's task
  // after a hot reload (which keeps the view without running init).
  makeInput() {
    if (this.input) return;
    this.input = InputState.new({ placeholder: "Search title, folder, space or id" });
    this.input.on("change", (_e, cx) => { this.query = this.input.value(); cx.notify(); });
  }

  // `opening`: a new opening of the popup, which starts with an empty search.
  reload(cx, opening) {
    const load_ = ++this.loads;
    const errors = [];
    this.history = null;
    this.errors = errors;
    cx.spawn(async (cx) => {
      if (opening) {
        // spawn runs the body at once, and an opening's call is a render: the input's host calls,
        // and the notify in the change event set_value fires, wait for the next tick.
        await cx.sleep(0);
        this.makeInput();
        this.input.set_value(""); this.query = "";
        // Again later, as the shipped popups do: an early focus can land on nothing.
        this.input.focus();
        cx.timer.after(600, () => this.input.focus());
      }
      const history = await load(Date.now(), errors, this.everything).catch((e) => { errors.push(String(e)); return []; });
      if (load_ !== this.loads) return; // the toggle was flipped meanwhile
      this.history = history;
      cx.notify();
      // Checked again on each opening, since the copy is kept; a toggle reuses what's known.
      for (const dir of new Set(history.map((e) => e.cwd).filter(Boolean))) {
        if (opening || !this.dirs.has(dir)) this.dirs.set(dir, await folderExists(dir));
      }
      cx.notify();
    });
  }

  render(t, cx) {
    // Herdr keeps the popup's copy between openings, so read the weeks again on each one.
    const opened = props().opened ?? props().overlay;
    if (this.history === undefined || this.openedAs !== opened) {
      this.openedAs = opened;
      this.reload(cx, true);
    }
    const now = Date.now();
    const open = new Set(terminals().filter((k) => k.state === "live").map((k) => labelled(k.labels)?.id).filter(Boolean));
    const words = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (e) => {
      const text = [e.title, e.cwd, e.spaceName, spaceNow(e)?.name, e.id, howLabel(e)].join("\n").toLowerCase();
      return words.every((w) => text.includes(w));
    };
    const closed = (this.history ?? []).filter((e) => !open.has(e.id));
    const list = closed.filter(hit);
    // Grouped by the space as it is now, so a space renamed between closes is one group.
    const groups = new Map();
    for (const e of list) {
      const space = spaceNow(e);
      const key = space ? `id:${space.id}` : `name:${e.spaceName}`;
      if (!groups.has(key)) groups.set(key, { name: space ? space.name : `${e.spaceName || "No space"} (closed)`, members: [] });
      groups.get(key).members.push(e);
    }
    const button = (id, label, tip, on) => div()
      .id(id)
      .flex_none()
      .px(6)
      .h(18)
      .rounded(5)
      .text_size(10.5)
      .font_semibold()
      .flex()
      .items_center()
      .tooltip(tip)
      .text_color(on ? t.foreground : t.dim)
      .bg(t.raised)
      .when(Boolean(on), (el) => el.cursor_pointer().hover((el) => el.bg(t.selected)).on_click((_e, cx) => { cx.stop_propagation(); on(cx); }))
      .child(label);
    const row = (e) => {
      const folder = e.cwd && this.dirs.get(e.cwd) !== false ? e.cwd : null;
      const usable = Boolean(folder) || !appOf(e).needsCwd;
      return v_flex()
        .id(`cl-${e.id}`)
        .px(8)
        .py(5)
        .gap(3)
        .flex_none()
        .rounded(8)
        .hover((el) => el.bg(t.hover))
        .child(h_flex().gap(8).items_center()
          .child(div().id(`cl-title-${e.id}`).flex_1().min_w(0).truncate().text_color(t.foreground).tooltip(e.cwd || "Folder unknown").child(e.title || `Session ${e.id.slice(0, 8)}`))
          .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(now - e.at))))
        .child(h_flex().gap(8).items_center().text_size(11)
          .child(div().id(`cl-id-${e.id}`).flex_none().text_color(t.muted).tooltip(e.id).child(`${e.id.slice(0, 8)}…${e.id.slice(-4)}`))
          .child(button(`cl-copy-${e.id}`, this.copied === e.id ? "Copied" : "Copy", "Copy the session id", (cx) => { cx.write_to_clipboard(e.id); this.copied = e.id; cx.notify(); }))
          .child(div().flex_1().text_color(t.dim).child(howLabel(e)))
          .child(button(`cl-reopen-${e.id}`, "Reopen", usable ? appOf(e).argv(e.id).join(" ") : !e.cwd ? "Folder unknown" : "Folder no longer exists",
            usable ? () => { reopen(e, folder); closeOverlay(props().overlay); } : null)));
    };
    const rows = [...groups.values()].flatMap((g) => [
      div().px(8).pt(8).pb(2).text_size(11).font_medium().text_color(t.dim).truncate().child(g.name),
      ...g.members.map(row),
    ]);
    const span = this.everything ? "" : ` in the last ${WEEKS_SHOWN} weeks`;
    const note = this.history == null ? "Loading…"
      : list.length ? null
      : closed.length ? `No closed sessions match${span}.`
      : `No closed sessions${span}.`;
    const toggle = div()
      .id("cl-all")
      .flex_none()
      .px(6)
      .h(20)
      .rounded(5)
      .text_size(11)
      .flex()
      .items_center()
      .cursor_pointer()
      .tooltip(this.everything ? `Show only the last ${WEEKS_SHOWN} weeks` : "Show every week on file")
      .text_color(this.everything ? t.foreground : t.dim)
      .when(this.everything, (el) => el.bg(t.selected))
      .hover((el) => el.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { this.everything = !this.everything; this.reload(cx, false); cx.notify(); })
      .child("All weeks");
    // A popup sizes to its content, so a flex_1 list would get no height: give it the popup's.
    return v_flex()
      .w_full()
      .h(HEIGHT)
      .bg(t.popover)
      .text_size(12.5)
      .child(h_flex().px(14).h(36).flex_none().items_center().justify_between()
        .child(div().font_medium().text_color(t.foreground).child("Closed sessions"))
        .child(h_flex().gap(8).items_center()
          .when(words.length > 0 && this.history != null, (el) => el.child(div().text_size(11).text_color(t.dim).child(`${list.length} of ${closed.length}`)))
          .child(toggle)))
      .child(h_flex().px(12).h(40).flex_none().items_center()
        .when(Boolean(this.input), (el) => el.child(Input.new(this.input).w_full().h(28).px(8).rounded(7).border_1().border_color(t.input)
          .bg(t.background).text_size(12.5).text_color(t.foreground))))
      .when(Boolean(note), (el) => el.child(div().px(14).py(8).text_size(12).text_color(t.dim).child(note)))
      .children(this.errors.map((e) => div().px(14).pb(4).text_size(11).text_color(t.blocked).child(e)))
      .child(v_flex().id("cl-list").h(HEIGHT - TOP).min_h(0).px(6).pb(6).overflow_y_scrollbar().children(rows));
  }
}
