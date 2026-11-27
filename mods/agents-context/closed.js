// Closed Claude sessions: once a terminal or its Claude is gone, its labels are too, so a close is
// logged as one JSON line in a file per ISO week. A write rewrites only this week's few KB, the
// popup reads only recent weeks, and no other mod reads them. Never edited: a session's latest line
// wins. Kept out of main.js so the clone of the shipped `agents` stays small to re-apply.
import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, terminals, run, props, openOverlay, closeOverlay, appHome, readTextFile, writeTextFile, exec, checking, notify } from "herdr";

const WEEKS_SHOWN = 4;
const HEIGHT = 480; // the popup's
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isoWeek(ms) {
  const d = new Date(ms);
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7)); // the week's Thursday names its year
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}
const weekFile = (ms) => `${appHome()}/data/agents-context/closed-${isoWeek(ms)}.jsonl`;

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

async function load(now, errors) {
  const latest = new Map();
  for (let i = 0; i < WEEKS_SHOWN; i++) {
    const file = weekFile(now - i * 7 * 86400000);
    const text = await readTextFile(file).catch((e) => { errors.push(`${file}: ${e}`); return null; });
    for (const line of (text ?? "").split("\n")) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (SESSION_ID.test(e?.id ?? "") && !(latest.get(e.id)?.at > e.at)) latest.set(e.id, e);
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

// Claude finds a transcript by its folder, so the session resumes there; with its space gone, in a
// new space of that name. Run as the tab's program on purpose: herdr starts an `argv` agent inside
// the interactive shell, which stays after it exits (AGENTS.md, "Tabs: tab.new"), so `claude.shell`
// gets the shell's pid as with any other tab. Inactive Resume types the line only because its
// shell already exists.
function reopen(e) {
  const argv = ["claude", "--resume", e.id];
  const space = spaceNow(e);
  if (space) run("tab.new", { space: space.id, folder: e.cwd, argv });
  else run("space.new", { ...(e.spaceName ? { name: e.spaceName } : {}), folder: e.cwd, argv });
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
    this.tracked = new Map(); // address -> { id, title, cwd, space, spaceName }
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
      const l = k.labels ?? {};
      if (!SESSION_ID.test(l["claude.session"] ?? "")) { this.tracked.delete(k.address); continue; }
      where ??= new Map(spaces().flatMap((s) => (s.tabs ?? []).map((tab) => [tab.id, s])));
      const pane = paneList.find((p) => p.terminal === k.address);
      const space = pane && where.get(pane.tab);
      const prev = this.tracked.get(k.address);
      this.tracked.set(k.address, { id: l["claude.session"], title: l["claude.title"] ?? "", cwd: l["claude.cwd"] ?? "", space: space?.id ?? prev?.space ?? "", spaceName: space?.name ?? prev?.spaceName ?? "" });
    }
  }

  // Claude exited cleanly in terminal `k` (its labels are about to be cleared). Taken off the
  // tracker so closing the tab before the labels clear doesn't log it twice.
  exited(k) {
    const l = k.labels ?? {};
    if (!SESSION_ID.test(l["claude.session"] ?? "")) return;
    const at = this.tracked.get(k.address);
    this.tracked.delete(k.address);
    log({ id: l["claude.session"], title: l["claude.title"] ?? "", cwd: l["claude.cwd"] ?? "", space: at?.space ?? "", spaceName: at?.spaceName ?? "", at: Date.now(), how: "exited" });
  }
}

// The popup: by space, newest first, minus sessions live in a terminal again.
export class ClosedPopup {
  constructor() {
    this.dirs = new Map(); // folder -> exists
  }

  render(t, cx) {
    // Herdr keeps the popup's copy between openings, so read the weeks again on each one.
    const opened = props().opened ?? props().overlay;
    if (this.history === undefined || this.openedAs !== opened) {
      this.openedAs = opened;
      this.history = null;
      this.errors = [];
      cx.spawn(async (cx) => {
        const history = await load(Date.now(), this.errors).catch((e) => { this.errors.push(String(e)); return []; });
        this.history = history;
        cx.notify();
        for (const dir of new Set(history.map((e) => e.cwd).filter(Boolean))) this.dirs.set(dir, await folderExists(dir));
        cx.notify();
      });
    }
    const now = Date.now();
    const open = new Set(terminals().filter((k) => k.state === "live").map((k) => k.labels?.["claude.session"]).filter(Boolean));
    const list = (this.history ?? []).filter((e) => !open.has(e.id));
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
      const usable = Boolean(e.cwd) && this.dirs.get(e.cwd) !== false;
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
          .child(div().flex_1().text_color(t.dim).child(e.how === "exited" ? "/exit" : "tab closed"))
          .child(button(`cl-reopen-${e.id}`, "Reopen", !e.cwd ? "Folder unknown" : usable ? `claude --resume ${e.id}` : "Folder no longer exists",
            usable ? () => { reopen(e); closeOverlay(props().overlay); } : null)));
    };
    const rows = [...groups.values()].flatMap((g) => [
      div().px(8).pt(8).pb(2).text_size(11).font_medium().text_color(t.dim).truncate().child(g.name),
      ...g.members.map(row),
    ]);
    const note = this.history == null ? "Loading…" : list.length ? null : `No closed sessions in the last ${WEEKS_SHOWN} weeks.`;
    // A popup sizes to its content, so a flex_1 list would get no height: give it the popup's.
    return v_flex()
      .w_full()
      .h(HEIGHT)
      .bg(t.popover)
      .text_size(12.5)
      .child(h_flex().px(14).h(36).flex_none().items_center().justify_between()
        .child(div().font_medium().text_color(t.foreground).child("Closed sessions"))
        .child(div().text_size(11).text_color(t.dim).child(`last ${WEEKS_SHOWN} weeks`)))
      .when(Boolean(note), (el) => el.child(div().px(14).py(8).text_size(12).text_color(t.dim).child(note)))
      .children(this.errors.map((e) => div().px(14).pb(4).text_size(11).text_color(t.blocked).child(e)))
      .child(v_flex().id("cl-list").h(HEIGHT - 36).min_h(0).px(6).pb(6).overflow_y_scrollbar().children(rows));
  }
}
