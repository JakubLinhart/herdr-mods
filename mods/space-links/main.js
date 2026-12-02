// Links: URLs printed by a space's agents (and ones added by hand), kept per space.
// The panel shows them; collector.js gathers them, started by a 0px copy of this mod.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { spaces, agents, exec, theme, shared, setShared, window, checking, props } from "herdr";
import { Collector, CONFIG, STATE, capDismissed, classify, loadState, merge, startCollector } from "./collector.js";

// The tab bar restores a space's panel only if its id is listed here; listing it from this mod
// keeps tabs-links a one-line diff from the shipped tabs. The default is the tab bar's own.
function listPanel() {
  const panels = shared("workspace.panels") ?? ["files", "changes"];
  if (!panels.includes("space-links")) setShared("workspace.panels", [...panels, "space-links"]);
}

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
    // Its own Collector only for Scan and for labelling URLs added by hand; it runs no timer.
    this.links = new Collector({ restore: true });
    this.draft = "";
    this.input = InputState.new({ placeholder: "Paste a URL and press Enter" });
    this.input.on("change", (_e, cx) => { this.draft = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => this.addManual(cx));
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    if (!checking()) cx.spawn(async (cx) => { await this.links.loadConfig(); cx.notify(); });
  }

  scanShown(cx) {
    const space = spaces().find((s) => s.active);
    for (const a of agents()) if (a.space === space?.id) this.links.queue.set(a.address, a.space);
    this.links.read(cx);
    cx.notify();
  }

  addManual(cx) {
    const space = spaces().find((s) => s.active);
    const url = this.draft.trim();
    if (!space || !/^https?:\/\/\S+$/.test(url)) { this.note = "Not a URL"; cx.notify(); return; }
    this.note = null;
    merge(new Map([[space.id, [{ url, ...classify(url, this.links.rules) }]]]), true);
    this.input.set_value(""); this.draft = "";
    cx.notify();
  }

  remove(space, url) {
    const state = loadState(), entry = state.spaces[space];
    if (!entry) return;
    state.spaces[space] = {
      items: entry.items.filter((i) => i.url !== url),
      dismissed: capDismissed([...new Set([...entry.dismissed, url])]),
    };
    setShared(STATE, state);
  }

  // Puts `from` where `to` is.
  move(space, from, to) {
    const state = loadState(), entry = state.spaces[space];
    if (!entry) return;
    const items = [...entry.items];
    const a = items.findIndex((i) => i.url === from), b = items.findIndex((i) => i.url === to);
    if (a < 0 || b < 0) return;
    const [moved] = items.splice(a, 1);
    items.splice(b, 0, moved);
    state.spaces[space] = { ...entry, items };
    setShared(STATE, state);
  }

  // Cleared links go to `dismissed` so the timer doesn't bring them back; Scan or Undo does
  // (Undo offered on that space until the next Clear or a reload).
  clear(space) {
    const state = loadState(), entry = state.spaces[space];
    if (!entry) return;
    this.cleared = { space, items: entry.items };
    state.spaces[space] = { items: [], dismissed: capDismissed([...new Set([...entry.dismissed, ...entry.items.map((i) => i.url)])]) };
    setShared(STATE, state);
  }

  undoClear() {
    const { space, items } = this.cleared ?? {};
    this.cleared = null;
    const state = loadState(), entry = state.spaces[space];
    if (!entry) return;
    const back = new Set(items.map((i) => i.url));
    const known = new Set(entry.items.map((i) => i.url));
    state.spaces[space] = {
      items: [...entry.items, ...items.filter((i) => !known.has(i.url))],
      dismissed: entry.dismissed.filter((u) => !back.has(u)),
    };
    setShared(STATE, state);
  }

  render(cx) {
    if (this.collector) return div().id("space-links-collector");
    const t = theme();
    const space = spaces().find((s) => s.active);
    const items = space ? loadState().spaces[space.id]?.items ?? [] : [];
    const error = this.links.error;

    const small = (id, text, action) => div().id(id).px(6).h(22).flex().items_center().rounded(5).text_size(11.5)
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action).child(text);

    // Press on one link, release on another to move it there (as the tab bar does).
    const dragging = items.find((i) => i.url === this.pressed);
    const row = (item, i) => h_flex().id(`link-${i}`).px(10).py(5).gap(8).items_center().rounded(6)
      .when(item === dragging, (el) => el.opacity(0.5))
      .hover((s) => s.bg(dragging && dragging !== item ? t.selected : t.hover))
      .on_mouse_down("left", (_e, cx) => { this.pressed = item.url; cx.notify(); })
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        this.pressed = null;
        if (from && from !== item.url) this.move(space.id, from, item.url);
        cx.notify();
      })
      .child(v_flex().id(`open-${i}`).flex_1().min_w(0).gap(1).cursor_pointer()
        .on_click(() => openExternal(item.url))
        .child(h_flex().gap(6).items_center().min_w(0)
          .child(div().flex_none().px(5).rounded(4).bg(t.raised).text_size(10.5).text_color(t.muted).child(item.rule))
          .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.foreground).child(item.label)))
        .child(div().truncate().text_size(11).text_color(t.dim).child(item.url.replace(/^https?:\/\//, ""))))
      .child(small(`rm-${i}`, "×", () => this.remove(space.id, item.url)));

    const list = items.map(row);

    return v_flex().id("space-links-root").size_full().bg(t.surface).text_color(t.foreground)
      .on_mouse_up("left", (_e, cx) => { if (this.pressed) { this.pressed = null; cx.notify(); } })
      .child(h_flex().px(12).h(36).flex_none().items_center().gap(6).border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().child(space ? `Links · ${space.name}` : "Links"))
        .child(small("scan", this.links.reading ? "Reading…" : "Scan", (_e, cx) => this.scanShown(cx)))
        .child(small("rules", "Rules", () => openExternal(CONFIG())))
        .when(this.cleared?.space === space?.id, (el) => el.child(small("undo", "Undo", () => this.undoClear())))
        .when(items.length > 0, (el) => el.child(small("clear", "Clear", () => this.clear(space.id)))))
      .child(v_flex().px(10).pt(10).pb(6).flex_none().gap(4)
        .child(Input.new(this.input).h(30).px(8).rounded(7).border_1().border_color(this.typing ? t.accent : t.input)
          .bg(t.background).text_size(12.5).text_color(t.foreground))
        .when(Boolean(this.note || error), (el) => el.child(div().text_size(11).text_color(t.dim).child(this.note ?? error))))
      .child(div().id("list").flex_1().min_h(0).overflow_y_scrollbar().px(4).pb(10)
        .when(!items.length, (el) => el.child(div().p(12).text_size(12).text_color(t.dim)
          .child("No links yet. Jira, Confluence, GitHub PR, Slack, Navigator and Claude artifact URLs printed by this space's agents show up here when a turn ends.")))
        .children(list));
  }
}
