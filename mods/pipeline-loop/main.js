// Radar: where your merged PRs are on their way to PROD, your Jira issues in progress, and the
// monolith's watched pipelines.
// All logic is in the poll script (config.json: folder, script); this mod runs it, shows its state
// file and toasts its events. Two copies:
// - a 0px block (props {"role": "collector"}) runs the poll and the toasts, and answers the
//   pipeline-loop.show / .poll commands (toast clicks, the list's Poll now);
// - the list itself, a mod tab in the "loop" space, which pipeline-loop.show creates if missing.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, shared, setShared, window, checking, props, notify, run, readTextFile, watchFolder, nextCommand, appHome, spaces, panes } from "herdr";

const ID = "pipeline-loop";
const RUN = "pipeline-loop.run"; // { running, error, at }: the poll process itself, which the state file can't report

async function loadConfig() {
  return JSON.parse(await readTextFile(`${appHome()}/mods/${ID}/config.json`) ?? "{}");
}

async function loadState(folder) {
  try { return JSON.parse(await readTextFile(`${folder}/state.json`) ?? "null"); }
  catch { return null; } // a write in progress; the next change brings it
}

function openExternal(target) {
  if (!target) return;
  const platform = window()?.platform;
  const cmd = platform === "windows" ? ["rundll32", ["url.dll,FileProtocolHandler", target]]
    : platform === "macos" ? ["open", [target]] : ["xdg-open", [target]];
  exec(...cmd).catch(() => null);
}

function age(iso) {
  if (!iso) return "";
  const m = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  return m >= 1440 ? `${Math.floor(m / 1440)}d` : m >= 60 ? `${Math.floor(m / 60)}h` : `${m}m`;
}

async function until(cx, find) {
  for (let i = 0; i < 25; i++) {
    const found = find();
    if (found) return found;
    await cx.sleep(200);
  }
  return null;
}

export default class Radar extends View {
  init(_props, cx) {
    // Layout props come from props(), not init's argument.
    this.collector = props()?.role === "collector";
    this.state = null;
    if (checking()) return;
    if (this.collector) this.startCollector(cx);
    else this.watchState(cx);
  }

  // --- collector -------------------------------------------------------------------------------

  // The 0px copy, because a mod starts only once it's shown and the list tab may never be opened.
  // Upstream: background mods herdr-app #1111.
  startCollector(cx) {
    cx.spawn(async (cx) => {
      this.config = await loadConfig();
      const first = await loadState(this.config.folder);
      // Toasts start from what is there now, so a restart doesn't replay the last poll's events.
      if (localStorage.getItem("polledAt") == null) localStorage.setItem("polledAt", first?.polledAt ?? "");
      this.poll(cx);
      // GitHub and Azure DevOps can't tell Herdr anything, so the script polls them. Each poll is a
      // few light HTTP calls asking only for what is new; the interval is config.json's pollMinutes.
      cx.timer.every(this.config.pollMinutes * 60000, (cx) => this.poll(cx));
      for (;;) {
        await watchFolder(this.config.folder);
        this.toast(await loadState(this.config.folder));
      }
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "show") await this.show(cx);
        else if (c === "poll") this.poll(cx);
      }
    });
  }

  poll(cx) {
    if (this.polling || !this.config) return;
    this.polling = true;
    setShared(RUN, { ...(shared(RUN) ?? {}), running: true });
    const { folder, script, timeoutMinutes } = this.config;
    cx.spawn(async () => {
      let error = null;
      try {
        const r = await exec("pwsh", ["-NoProfile", "-NonInteractive", "-File", `${folder}/${script}`, "-Quiet"],
          { cwd: folder, timeout: timeoutMinutes * 60000 });
        // A failure the script caught is in the state file; this is one it couldn't save.
        if (r.code !== 0) error = (r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ");
      } catch (e) { error = String(e?.message ?? e); }
      this.polling = false;
      setShared(RUN, { running: false, error, at: new Date().toISOString() });
    });
  }

  // One toast per event of a poll not toasted yet, and one when an error appears.
  toast(state) {
    if (!state?.polledAt || state.polledAt === localStorage.getItem("polledAt")) return;
    localStorage.setItem("polledAt", state.polledAt);
    const action = { name: `${ID}.show` };
    for (const e of state.events ?? []) {
      if (e.kind === "reached") notify({ title: `#${e.number} reached ${e.stage}`, body: e.title, level: "success", action });
      else if (e.kind === "failed") notify({ title: `#${e.number} failed on its way to ${e.stage}`, body: `${e.result}: ${e.title}`, level: "error", action });
    }
    const error = state.error ?? "";
    if (error !== (localStorage.getItem("error") ?? "")) {
      localStorage.setItem("error", error);
      if (error) notify({ title: "Radar poll failed", body: error, level: "warning", action });
    }
  }

  // Shows the list tab, making the "loop" space and the tab when they are missing.
  async show(cx) {
    // Read again each time: a rename in config.json must not need a restart of this copy.
    this.config = await loadConfig();
    const { space: name, tab } = this.config;
    const ours = () => panes().find((p) => p.mod === ID && !p.terminal);
    let pane = ours();
    if (!pane) {
      const named = () => spaces().find((s) => s.named && s.name === name);
      let space = named();
      const made = !space;
      if (made) {
        run("space.new", { name, folder: this.config.folder, focus: true });
        space = await until(cx, named);
      }
      if (!space) return;
      const before = space.tabs.map((t) => t.id);
      run("tab.new", { space: space.id, mod: ID, name: tab, focus: true });
      pane = await until(cx, ours);
      // A new space comes with a shell tab nobody asked for.
      if (made && pane) for (const id of before) run("tab.close", { id, confirmed: true });
    }
    if (!pane) return;
    const space = spaces().find((s) => s.tabs.some((t) => t.id === pane.tab));
    if (space) run("space.select", { id: space.id });
    run("tab.select", { id: pane.tab });
  }

  // --- the list --------------------------------------------------------------------------------

  watchState(cx) {
    cx.spawn(async (cx) => {
      this.config = await loadConfig();
      for (;;) {
        this.state = await loadState(this.config.folder);
        cx.notify();
        await watchFolder(this.config.folder);
      }
    });
  }

  render(cx) {
    if (this.collector) return div().id("pipeline-loop-collector");
    const t = theme();
    const s = this.state;
    const r = shared(RUN) ?? {};
    const cell = (w, text, color) => div().w(w).flex_none().truncate().text_color(color ?? t.foreground).child(String(text ?? ""));
    const head = (cols) => h_flex().px(12).py(4).gap(12).text_size(11).text_color(t.dim).children(cols);
    const row = (id, link, cols) => h_flex().id(id).px(12).py(5).gap(12).rounded(6).text_size(13)
      .hover((st) => st.bg(t.hover)).on_click(() => openExternal(link)).children(cols);
    const section = (title) => div().px(12).pt(14).pb(2).text_size(12).font_semibold().text_color(t.muted).child(title);

    const notes = [];
    if (s?.error) notes.push(["error", `Last poll failed: ${s.error}`]);
    if (r.error) notes.push(["error", `The poll could not run: ${r.error}`]);
    if (s?.jiraError) notes.push(["error", `Jira: ${s.jiraError}`]);
    for (const [k, until] of Object.entries(s?.paused ?? {})) notes.push(["warn", `${k} paused until ${new Date(until).toLocaleTimeString()}: its allowance ran low`]);

    const prs = s?.list ?? [];
    const pipes = s?.pipelines ?? [];
    const issues = s?.jira ?? [];
    const recent = s?.recent ?? [];
    // Folded unless opened; per copy, so it survives a reload of the tab.
    const recentOpen = localStorage.getItem("recentOpen") === "1";
    return v_flex().size_full().bg(t.background).text_color(t.foreground)
      .child(h_flex().px(12).py(10).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(15).font_semibold().child("Radar"))
        .child(div().text_size(12).text_color(t.dim).child(s?.polledAt ? `polled ${age(s.polledAt)} ago` : "not polled yet"))
        .when(!!r.running, (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).spin(900)))
        .child(div().flex_1())
        .child(h_flex().id("poll-now").px(8).py(3).rounded(6).text_size(12).text_color(t.muted).bg(t.raised)
          .hover((st) => st.bg(t.hover)).on_click(() => run(`${ID}.poll`)).child("Poll now")))
      .children(notes.map(([kind, text], i) => div().id(`note-${i}`).px(12).py(6).text_size(12)
        .text_color(kind === "error" ? t.blocked : t.muted).child(text)))
      .child(v_flex().id("body").flex_1().overflow_y_scrollbar().pb(12)
        .child(section(`Your PRs (${prs.length})`))
        .when(prs.length > 0, (el) => el
          .child(head([cell(64, "PR", t.dim), div().flex_1().min_w(0).child("Title"), cell(130, "At", t.dim), cell(130, "Next", t.dim), cell(150, "Status", t.dim), cell(50, "Since", t.dim)]))
          .children(prs.map((p) => {
            const red = p.colour === "red";
            return row(`pr-${p.number}`, p.link ?? p.url, [
              cell(64, `#${p.number}`, t.muted),
              div().flex_1().min_w(0).truncate().child(p.title),
              cell(130, p.at), cell(130, p.next, t.muted),
              cell(150, p.status, red ? t.blocked : p.colour === "done" ? t.done : t.muted),
              cell(50, age(p.since), t.dim)]);
          })))
        .when(prs.length === 0 && !!s, (el) => el.child(div().px(12).py(5).text_size(13).text_color(t.dim).child("Nothing on its way: every merged PR reached PROD.")))
        .when(recent.length > 0, (el) => el
          .child(h_flex().id("recent-toggle").px(12).pt(14).pb(2).gap(6).items_center().text_size(12).font_semibold().text_color(t.muted)
            .hover((st) => st.text_color(t.foreground))
            .on_click((_e, cx) => { localStorage.setItem("recentOpen", recentOpen ? "0" : "1"); cx.notify(); })
            .child(svg(`mods/workspace-chrome/chevron-${recentOpen ? "down" : "right"}.svg`).size(12))
            .child(`Reached PROD in the last 7 days (${recent.length})`))
          .when(recentOpen, (el) => el.children(recent.map((p) => row(`recent-${p.number}`, p.link ?? p.url, [
            cell(64, `#${p.number}`, t.muted),
            div().flex_1().min_w(0).truncate().text_color(t.muted).child(p.title),
            cell(130, p.at, t.done), cell(130, "", t.dim), cell(150, "done", t.done),
            cell(50, age(p.since), t.dim)])))))
        .child(section(`Jira in progress (${issues.length})`))
        .when(issues.length > 0, (el) => el
          .child(head([cell(100, "Key", t.dim), div().flex_1().min_w(0).child("Title"), cell(90, "Type", t.dim), cell(130, "Status", t.dim)]))
          .children(issues.map((i) => row(`jira-${i.key}`, i.link, [
            cell(100, i.key, t.muted),
            div().flex_1().min_w(0).truncate().child(i.summary),
            cell(90, i.type, t.muted),
            cell(130, i.status, i.status === "Blocked" ? t.blocked : t.muted)]))))
        .child(section("Pipelines"))
        .child(head([div().flex_1().min_w(0).child("Pipeline"), cell(90, "Branch", t.dim), cell(80, "In progress", t.dim),
          cell(48, "ok", t.dim), cell(48, "warn", t.dim), cell(48, "failed", t.dim), cell(60, "canceled", t.dim), cell(90, "Failing streak", t.dim), cell(80, "Last run", t.dim)]))
        .children(pipes.map((p, i) => row(`pipe-${i}`, p.link, [
          div().flex_1().min_w(0).truncate().child(p.name),
          cell(90, p.branch, t.muted),
          cell(80, p.inProgress || "", t.working),
          cell(48, p.succeeded, p.succeeded ? t.done : t.dim),
          cell(48, p.warnings, p.warnings ? t.muted : t.dim),
          cell(48, p.failed, p.failed ? t.blocked : t.dim),
          cell(60, p.canceled, t.dim),
          cell(90, p.streak, p.streak !== "0" ? t.blocked : t.dim),
          cell(80, p.finished ? `${age(p.finished)} ago` : "", t.dim)])))
        .child(div().px(12).pt(10).text_size(11).text_color(t.dim)
          .child(`Counts are of each pipeline's last ${pipes[0]?.runs ?? 20} finished runs. Click a row to open it.`)));
  }
}
