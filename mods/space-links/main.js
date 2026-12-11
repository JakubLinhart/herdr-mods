// Links: URLs printed by an agent's session (and ones added by hand), kept per session.
// The panel shows the focused agent's, or all of a space's; collector.js gathers them, started by
// a 0px copy of this mod.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, agents, focused, exec, theme, shared, setShared, window, checking, props, openOverlay, closeOverlay } from "herdr";
import { Collector, CONFIG, STATE, capDismissed, classify, loadState, merge, sessionOf, startCollector, titleOf } from "./collector.js";

// The tab bar restores a space's panel only if its id is listed here; listing it from this mod
// keeps tabs-links a one-line diff from the shipped tabs. The default is the tab bar's own.
function listPanel() {
  const panels = shared("workspace.panels") ?? ["files", "changes"];
  if (!panels.includes("space-links")) setShared("workspace.panels", [...panels, "space-links"]);
}

// Which links the panel shows. In shared state because the menu is a popup copy of this mod, and
// a copy with other props has its own localStorage.
const VIEWS = [
  { id: "session", label: "This session", icon: "mods/space-links/link.svg" },
  { id: "space", label: "This space", icon: "mods/workspace-chrome/layers.svg" },
];
const VIEW = "links.view";
const viewOf = () => VIEWS.find((v) => v.id === shared(VIEW)) ?? VIEWS[0];

function openExternal(target) {
  const platform = window()?.platform;
  const run = platform === "windows" ? ["rundll32", ["url.dll,FileProtocolHandler", target]]
    : platform === "macos" ? ["open", [target]] : ["xdg-open", [target]];
  exec(...run).catch(() => null);
}

export default class Links extends View {
  init(_props, cx) {
    // The 0px copy (props {"role": "collector"}) only starts collection: it's always on screen,
    // and a mod starts only once it's shown. There's no way around it: a mod can't import another
    // mod's files, and shared state or commands don't start a copy that was never shown.
    // Upstream: background mods herdr-app #1111.
    // Layout props come from props(), not init's argument.
    this.collector = props()?.role === "collector";
    // Here because the collector copy starts with Herdr; the panel copy may never be opened.
    if (this.collector) { listPanel(); startCollector(cx); return; }
    if (props()?.viewMenu) return;
    // Its own Collector only for Scan and for labelling URLs added by hand; it runs no timer.
    this.links = new Collector({ restore: true });
    this.draft = "";
    this.input =InputState.new({ placeholder: "Paste a URL and press Enter" });
    this.input.on("change", (_e, cx) => { this.draft = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => this.addManual(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    if (!checking()) cx.spawn(async (cx) => { await this.links.loadConfig(); cx.notify(); });
  }

  // The focused agent's session, else the agent last focused in this space, so focusing a shell
  // or the panel itself doesn't empty it. In memory: after a reload it waits for a focused agent.
  shownSession(space) {
    if (!space) return null;
    this.last ??= new Map();
    const list = agents(), at = focused()?.agent;
    if (list.some((a) => a.address === at && a.space === space.id)) this.last.set(space.id, at);
    const address = this.last.get(space.id);
    return list.some((a) => a.address === address) ? { address, ...sessionOf(address) } : null;
  }

  scanShown(cx) {
    const space = spaces().find((s) => s.active);
    if (viewOf().id === "session") {
      const shown = this.shownSession(space);
      if (shown) this.links.queue.set(shown.address, space.id);
    } else {
      for (const a of agents()) if (a.space === space?.id) this.links.queue.set(a.address, a.space);
    }
    this.links.read(cx);
    cx.notify();
  }

  addManual(cx) {
    const space = spaces().find((s) => s.active);
    const shown = this.shownSession(space);
    const url = this.draft.trim();
    if (!/^https?:\/\/\S+$/.test(url)) { this.note = "Not a URL"; cx.notify(); return; }
    if (!shown) { this.note = "Focus an agent to add a link to its session"; cx.notify(); return; }
    this.note = null;
    merge(shown.id, [{ url, ...classify(url, this.links.rules) }], { manual: true, title: shown.title, space: space.id });
    this.input.set_value(""); this.draft = "";
    cx.notify();
  }

  remove(key, url) {
    const state = loadState(), entry = state.sessions[key];
    if (!entry) return;
    state.sessions[key] = {
      ...entry,
      items: entry.items.filter((i) => i.url !== url),
      dismissed: capDismissed([...new Set([...entry.dismissed, url])]),
    };
    setShared(STATE, state);
  }

  // Puts `from` where `to` is, within one session.
  move(key, from, to) {
    const state = loadState(), entry = state.sessions[key];
    if (!entry) return;
    const items = [...entry.items];
    const a = items.findIndex((i) => i.url === from), b = items.findIndex((i) => i.url === to);
    if (a < 0 || b < 0) return;
    const [moved] = items.splice(a, 1);
    items.splice(b, 0, moved);
    state.sessions[key] = { ...entry, items };
    setShared(STATE, state);
  }

  // Clears the shown sessions. Cleared links go to `dismissed` so the timer doesn't bring them
  // back; Scan or Undo does (Undo offered on the same view until the next Clear or a reload).
  clear(scope, keys) {
    const state = loadState();
    const cleared = keys.filter((k) => state.sessions[k]?.items.length).map((k) => ({ key: k, items: state.sessions[k].items }));
    if (!cleared.length) return;
    this.cleared = { scope, sessions: cleared };
    for (const { key, items } of cleared) {
      const entry = state.sessions[key];
      state.sessions[key] = { ...entry, items: [], dismissed: capDismissed([...new Set([...entry.dismissed, ...items.map((i) => i.url)])]) };
    }
    setShared(STATE, state);
  }

  undoClear() {
    const cleared = this.cleared?.sessions ?? [];
    this.cleared = null;
    const state = loadState();
    for (const { key, items } of cleared) {
      const entry = state.sessions[key];
      if (!entry) continue;
      const back = new Set(items.map((i) => i.url));
      const known = new Set(entry.items.map((i) => i.url));
      state.sessions[key] = {
        ...entry,
        items: [...entry.items, ...items.filter((i) => !known.has(i.url))],
        dismissed: entry.dismissed.filter((u) => !back.has(u)),
      };
    }
    setShared(STATE, state);
  }

  // The view menu, as agents' sort menu is.
  viewMenu(t) {
    const on = viewOf().id;
    return v_flex().w_full().p(5).bg(t.popover).text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Show links of"))
      .children(VIEWS.map((v) => h_flex().id(`view-${v.id}`).h(31).px(8).gap(9).rounded(7).items_center()
        .text_color(t.foreground).hover((el) => el.bg(t.hover))
        .on_click(() => { setShared(VIEW, v.id); closeOverlay(props().overlay); })
        .child(svg(v.icon).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(v.label))
        .when(v.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  render(cx) {
    if (this.collector) return div().id("space-links-collector");
    const t = theme();
    if (props()?.viewMenu) return this.viewMenu(t);
    const view = viewOf();
    const space = spaces().find((s) => s.active);
    const state = loadState();
    const shown = view.id === "session" ? this.shownSession(space) : null;
    // The sessions shown, newest links first; a space's links that no session showed last.
    const keys = view.id === "session" ? (shown ? [shown.id] : [])
      : Object.keys(state.sessions).filter((k) => state.sessions[k].space === space?.id)
        .sort((a, b) => (a.startsWith("space:") - b.startsWith("space:")) || state.sessions[b].at - state.sessions[a].at);
    const scope = view.id === "session" ? `session:${shown?.id}` : `space:${space?.id}`;
    const count = keys.reduce((n, k) => n + (state.sessions[k]?.items.length ?? 0), 0);
    const error = this.links.error;

    const small = (id, text, action) => div().id(id).px(6).h(22).flex().items_center().rounded(5).text_size(11.5)
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(text);

    // Press on one link, release on another of the same session to move it there (as the tab bar does).
    const pressed = this.pressed;
    const row = (key, item, id) => {
      const dragged = pressed?.key === key && pressed.url === item.url;
      const target = pressed && pressed.key === key && !dragged;
      return h_flex().id(`link-${id}`).px(10).py(5).gap(8).items_center().rounded(6)
        .when(dragged, (el) => el.opacity(0.5))
        .hover((s) => s.bg(target ? t.selected : t.hover))
        .on_mouse_down("left", (_e, cx) => { this.pressed = { key, url: item.url }; cx.notify(); })
        .on_mouse_up("left", (_e, cx) => {
          const from = this.pressed;
          this.pressed = null;
          if (from?.key === key && from.url !== item.url) this.move(key, from.url, item.url);
          cx.notify();
        })
        .child(v_flex().id(`open-${id}`).flex_1().min_w(0).gap(1).cursor_pointer()
          .on_click(() => openExternal(item.url))
          .child(h_flex().gap(6).items_center().min_w(0)
            .child(div().flex_none().px(5).rounded(4).bg(t.raised).text_size(10.5).text_color(t.muted).child(item.rule))
            .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(item.label)))
          .child(div().truncate().text_size(11).text_color(t.dim).child(item.url.replace(/^https?:\/\//, ""))))
        .child(small(`rm-${id}`, "×", () => this.remove(key, item.url)));
    };

    // Folded groups of the space view, by session; kept across restarts. Loaded here, not in
    // init, because a hot reload keeps the copy without running init() again.
    if (!this.folded) {
      try { this.folded = new Set(JSON.parse(localStorage.getItem("folded") ?? "[]")); } catch { this.folded = new Set(); }
    }
    const fold = (key) => {
      this.folded.has(key) ? this.folded.delete(key) : this.folded.add(key);
      // Forget sessions no longer kept, so the saved set doesn't grow forever.
      for (const k of this.folded) if (!loadState().sessions[k]) this.folded.delete(k);
      localStorage.setItem("folded", JSON.stringify([...this.folded]));
    };
    const header = (key, g, n) => {
      const open = !this.folded.has(key);
      return h_flex().id(`group-${g}`).px(10).pt(8).pb(2).gap(4).items_center().cursor_pointer()
        .text_size(11).font_medium().text_color(t.dim).hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { fold(key); cx.notify(); })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .child(div().flex_1().min_w(0).truncate().child(titleOf(key, state.sessions[key])))
        .when(!open, (el) => el.child(div().flex_none().child(String(n))));
    };
    const list = view.id === "session"
      ? (state.sessions[shown?.id]?.items ?? []).map((item, i) => row(shown.id, item, `${i}`))
      : keys.filter((k) => state.sessions[k].items.length).flatMap((key, g) => {
        const items = state.sessions[key].items;
        return [header(key, g, items.length), ...(this.folded.has(key) ? [] : items.map((item, i) => row(key, item, `${g}-${i}`)))];
      });

    const title = view.id === "session"
      ? (shown ? `Links · ${shown.title || titleOf(shown.id, state.sessions[shown.id])}` : "Links")
      : (space ? `Links · ${space.name}` : "Links");
    const empty = view.id === "session" && !shown
      ? "Focus an agent to see the links its session printed."
      : `No links yet. Jira, Confluence, GitHub PR, Slack, Navigator and Claude artifact URLs printed by ${view.id === "session" ? "this session" : "this space's agents"} show up here when a turn ends.`;
    return v_flex().id("space-links-root").size_full().bg(t.surface).text_color(t.foreground)
      .on_mouse_up("left", (_e, cx) => { if (this.pressed) { this.pressed = null; cx.notify(); } })
      .child(h_flex().px(12).h(36).flex_none().items_center().gap(6).border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().child(title))
        .child(small("scan", this.links.reading ? "Reading…" : "Scan", (_e, cx) => this.scanShown(cx)))
        .child(small("rules", "Rules", () => openExternal(CONFIG())))
        .when(this.cleared?.scope === scope, (el) => el.child(small("undo", "Undo", () => this.undoClear())))
        .when(count > 0, (el) => el.child(small("clear", "Clear", () => this.clear(scope, keys))))
        .child(div().id("view").flex_none().ml(4).text_color(t.dim).hover((s) => s.text_color(t.foreground))
          .tooltip(`Show links of: ${view.label}`)
          .on_click(() => openOverlay({ mod: "space-links", kind: "popup", width: 200, height: 110, props: { viewMenu: true } }))
          .child(svg(view.icon).size(14))))
      .child(v_flex().px(10).pt(10).pb(6).flex_none().gap(4)
        .child(Input.new(this.input).h(30).px(8).rounded(7).border_1().border_color(this.typing ? t.accent : t.input)
          .bg(t.background).text_size(12.5).text_color(t.foreground))
        .when(Boolean(this.note || error), (el) => el.child(div().text_size(11).text_color(t.dim).child(this.note ?? error))))
      .child(div().id("list").flex_1().min_h(0).overflow_y_scrollbar().px(4).pb(10)
        .when(!count, (el) => el.child(div().p(12).text_size(12).text_color(t.dim).child(empty)))
        .children(list));
  }
}
