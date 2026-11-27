# Local setup notes

My own mods, the `main-claude` layout, `clone-bases/` and this file are versioned in the git repo `d:\_3rdparty\herdr-mods` (since 2026-11-26). `keys.json` and `settings.json` live there too, linked the same way, but are git-ignored as personal. Herdr reads them through links: the folders are junctions and the files are symlinks. Edit them in place, as usual. A new mod, layout or clone base must be moved into the repo and linked back, or it isn't versioned. If a symlink became a plain file, copy it back into the repo and link it again. The repo's `README.md` has the check and the setup commands.

## Rules for configuring Herdr

These hold across Herdr versions. Version-specific facts are in the next section.

1. The installed `AGENTS.md` and `herdr.d.ts` are the truth for this version. Notes, memory and earlier sessions are leads to verify against them, not facts.
2. Know where each claim comes from: documented, tested or assumed. Before designing around runtime behaviour, test it with a small probe mod.
3. Shipped mods are the de facto API: copy their patterns. If no shipped or published mod does something, assume it's unsupported and check the upstream issues before building around it.
4. Pick the least invasive extension: settings → keys / `palette` → own block → whole-mod swap → clone.
5. One mod, one job. Mods talk through shared state, never by putting one mod's work into another.
6. State that must survive a restart, or a mod that isn't running, goes in shared state, not in a mod's memory.
7. Every workaround gets a short comment at the spot saying why, plus a note here with the Herdr version and the upstream issue. Remove the workaround when that issue lands.
8. Experiment on copies (`layout.clone`, a scratch folder) and keep backups. After every edit run `herdr-app check` and look for `*.error` files.
9. A review finding needs a better alternative. If the platform allows nothing better, it's a documented constraint, not a defect.
10. When the limit is the platform's, say so with the issue link and stop. Don't keep cycling through trade-offs.

**Polling**, only when Herdr has no event or render path for the job:
- Each tick checks a cheap signal (`seq`, a count, a timestamp) and starts no process.
- A change only marks work as pending (e.g. which agents), it doesn't run it.
- The expensive work (`hc read`, `exec`, parsing) is throttled to how often its result is actually needed (a price: once a minute; links: per agent every few seconds). A burst of changes runs it once over everything pending, and the last change always gets a final run so it isn't lost.
- Read only what's new (`--lines`, `--offset`).
- Both intervals are configurable: the check interval and the minimum gap between expensive runs.
- The timer has a comment saying why it polls and which upstream issue would remove it.

**Forked (cloned) mods.** Herdr has no tooling for these (#889).
- Clone only when nothing less invasive works, and change only the lines you need: no own copies of assets, and move settings into the extending mod.
- Save the shipped files you cloned from in `clone-bases/<mod>/<version>/`, outside `mods/`, so you can later see what upstream changed.
- Note each clone here: what it changes and why.
- After a Herdr update:
  1. Diff the base against the new shipped file.
  2. If your change is small, re-clone and re-apply it.
  3. Save the new base and bump `cloned_from.version`.

## Extending Herdr: why the clones and workarounds are deliberate (checked 2026-11-26, Herdr 0.1.18)

Reviews: don't flag clones, the 0px block or polling as problems in themselves. They're the only options today. Report only real drift: a clone whose `cloned_from.version` is older than the app, with the upstream changes it misses (diff `clone-bases/<mod>/<version>/` against the shipped file).

- **No UI extension points.** A mod can't add a button, menu item or status entry to another mod's UI. The only ways are cloning the mod, or putting a block next to it. Composition is limited to whole blocks, whole-mod swaps (`terminal_menu`, `toast`, `link_handlers`), `palette` entries and keys. Two clones of the same shipped mod can't both be used, so UI-extending mods don't combine. Upstream (open, no maintainer reply): tab-bar `button` herdrdev/herdr-app#246, named slots #888, `"replaces"` #289, clone diff tooling #889. Third-party workaround: gadenbuie/herdr-mod-tab-host (its buttons sit in their own block after the tab bar, which was rejected here).
- **No background mods.** A copy starts only when its block is first shown, and renders only while on screen; timers keep running. Hence the 0px collector block. Upstream: `"background": true` #1111 (open). An invisible kept overlay window (`openOverlay({kind:"window", keep:true})`) is an alternative, untested.
- **No code sharing.** A mod can't import files outside its own folder, and a subclass can't reach the middle of a shipped `render()`. Mods share only data (`shared`/`setShared`) and commands (`run`), and neither starts a copy that was never shown.
- **No output events.** Only polling `hc read`; `exec()` resolves on exit, so `hc events` can't stream. Upstream: #723, #749, #1016 (open).
- **Clones are kept minimal** so re-applying them after an update is trivial: no own icons, and settings moved into the extending mod where possible. Re-apply by hand.
- **Alternatives looked at:** none fixes all four on Windows. Zellij has background plugins and output events but no UI contribution points. VS Code has contribution points but is a weaker agent dashboard. A Claude Code `Stop` hook could replace polling for Claude agents only (not built).

**Re-check after every Herdr update.** The facts above are as of 0.1.18:

| Fact | How to re-check | If it no longer holds |
|---|---|---|
| A mod starts only when shown | grep `AGENTS.md` for `background` / `startup`; #1111 | drop the 0px collector block |
| Renders only while on screen | probe mod logging `render()` while hidden | polling may go |
| No UI extension points | grep the `mod.json` docs for `button` / `slot`; #246, #888 | drop the clone (e.g. `tabs-links`) |
| No imports across mod folders | `herdr-app check` on a test import | share code instead of copying (`isClaude`) |
| No event streams | `herdr.d.ts` for event / subscribe APIs; #723 | replace polling with events |
| `seq` +1 at turn start and end | probe: watch `seq` during one turn | collector change detection |
| Layout props come from `props()` | `herdr.d.ts` | fix how mods read their props |
| Every clone's base matches its `cloned_from.version` | compare `clone-bases/` with the app version | follow the fork steps above |

- Layout `main-claude` (cloned from `main`) uses `tabs-links`, a clone of the shipped `tabs` mod, only to add a **Links** button next to Files and Changes. It's kept to a one-line diff from `mods/tabs/main.js` on purpose (no own icons; `space-links` adds itself to shared `workspace.panels` so the tab bar restores it per space), so it's easy to re-apply after an update.
- Clone bases: the shipped files a clone was made from live in `clone-bases/<shipped mod>/<version>/` (outside `mods/`, so Herdr never loads or replaces them; `tabs`, `spaces`, `menu` and `agents` at 0.1.18). After a Herdr update, diff the base against the new shipped file to see what the clone misses, re-apply the clone's change by hand, then store the new base and bump `cloned_from.version`.
- `mods/space-links` (renamed from `links` 2026-11-26; its layout block is `space-links` too): per-space list of Jira / Confluence / GitHub PR / Slack URLs, plus ones added by hand. Self-contained and cross-platform on purpose (no hooks, no PowerShell). Two copies of the mod: the panel block `space-links` only shows links (plus Scan and manual add), and a 0px block `space-links-collector` (props `{"role": "collector"}`, between `work-body` and `status` in `layouts/main-claude.json`) only calls `startCollector` from `collector.js`; it's there so collection starts with Herdr, since a mod starts only once it's shown. tabs-links can't start it instead: a mod can't import files from another mod's folder (checked 2026-11-26). The collector polls on a timer (`check_seconds` in `config.json`, default 2): mods get no agent event, and Herdr doesn't render mods off screen or in a minimised window, but timers keep running (tested 2026-11-26). Whenever an agent's `seq` changes (it goes up on each status change, so a turn that ends between checks isn't missed) it runs `hc read` on that terminal and matches the screen + history. Every agent is read once when it loads. If the collector block is missing from a layout, nothing is collected automatically. Plain shells and links Claude Code collapsed on screen aren't covered, by choice. Rules (name, regex, label template) live in `mods/space-links/config.json`. Data is in shared state key `links.v1` (by space id; removed URLs go to `dismissed`, newest 200 kept, so a rescan doesn't bring them back). Closed spaces' entries are dropped once every machine's layout is `ready`.
- Layout `main-claude` sets `"terminal_menu": "menu-claude"`, a clone of the shipped `menu` mod, only to add **Copy Claude session ID** on Claude terminals (search `copy-claude-session` in `mods/menu-claude/main.js`). hc doesn't track Claude's session ID, so it goes terminal → `hc get` foreground pid → `~/.claude/sessions/<pid>.json` `sessionId` → `cx.write_to_clipboard` (Herdr's own clipboard, no PowerShell). If the shipped menu changes, re-clone `menu` and re-apply that item.
- Layout `main-claude` uses `spaces-cost`, a clone of the shipped `spaces` sidebar, to show each space's Claude Code cost on its row (it also holds `restore.js`). `mods/spaces-cost/cost.js` is self-contained and cross-platform on purpose (no hooks, no status line, no PowerShell). It finds sessions with `hc get` (pid) and `~/.claude/sessions/<pid>.json`, cached per terminal. Which terminals run Claude is one `isClaude` test copied into `cost.js`, `restore.js`, agents-context and menu-claude: keep the four the same. It reads transcripts with `hc file read --offset` (lines; no 1 MiB cap): the session's `<id>.jsonl` plus its subagents' `<id>/subagents/agent-*.jsonl` (subagent usage isn't in the main transcript; the folder is listed on every scan). A scan runs when an agent's turn ends (noticed on an in-memory timer every `checkSeconds`, default 2; not in render, which the timer already covers), at most every `refreshMinutes`. A model with no price in `cost.json` isn't counted; the space's cost then shows `+?` with the model in its tooltip (`unpriced` in the state). A full reread of the live sessions runs every `fullEveryMinutes` (both in `cost.json`, with the list prices and an optional per-model `long` tier for messages whose prompt is over `over` tokens). A session counts only messages after its process's `startedAt`, because a resumed copy repeats the history with the old timestamps. Ended sessions fold into their space's `ended` total and aren't read again; closed spaces are dropped. agents-context reads `cost.json` too, for its wake cost, so renaming its keys or moving the file breaks that. Totals are in shared state `space-cost.v4` (`v1`–`v3` are leftovers; `space-cost.v4.migrated` marks the one-time import from `v3`). Hooks in `main.js`: search `cost` (import, `this.cost` and `this.cost.start(cx)` in init, the `formatUsd` child in `row`). If the shipped sidebar changes, re-clone `spaces` and re-apply them. A Claude terminal whose session file can't be read blocks folding for that scan (folding a live session would recount it later), and a transcript that fails to read keeps its last total.
- `hc file read` (and `hc` errors generally) put their JSON error on **stderr** with a non-zero code; parse `stderr` when `code !== 0`.
- `restore.js` types the resume line only into a shell other than the one Claude last ran in, read from the terminal label `claude.shell` (set by agents-context). It's a label rather than memory so a mod reload doesn't type it into a shell whose Claude crashed.
- Layout `main-claude` uses `agents-context`, a clone of the shipped `agents` sidebar list (see its `README.md`). It adds a context % and prompt-cache line to each Claude row, plus an **Inactive** section with Resume, and a **Closed sessions** popup (archive icon in the header). It also sets the terminal labels `claude.session`, `claude.cwd`, `claude.title` and `claude.shell` that `spaces-cost/restore.js` reads. Its diff from the base is the largest: the helpers at the top, the `watch`/`refresh`/`usage`/`ctxLine` methods (`usage` reads only new transcript lines with `hc file read --offset`), the row split into `top` + `info`, the Inactive rows, the sort menu opening `agents-context`, and the closed-sessions hooks: the `./closed.js` import, `this.closedLog.track()` in `render`, `this.closedLog?.exited(k)` in `ended`, the `props().closed` branches in `init` and `render`, and the header's archive button; the wake cost: the `appHome`/`readTextFile` import, `PRICES`/`usd`/`nextTurn`, the price reread in `refresh`, the wake cost and tooltip in `ctxLine`, and the header's `ag-cache` summary. Everything else of that feature is in `closed.js`, which logs to `data/agents-context/closed-<ISO week>.jsonl`. If the shipped `agents` changes, re-clone and re-apply these. The window probe (`claude -p /context`) passes `--strict-mcp-config` because MCP servers don't change the window and connecting them slows startup.
- Space links: **Clear** offers **Undo** until the next Clear or a reload, since cleared URLs are dismissed and a rescan won't bring them back.
- Backups before the 2026-11-26 review fixes: `backups/2026-11-26-review/`; before the second round: `backups/2026-11-26-review2/`.
- Renamed 2026-11-26 to `<shipped base>-<what it adds>` so each clone sorts next to its base: `my-spaces` → `spaces-cost`, `my-tabs` → `tabs-links`, `claude-menu` → `menu-claude`, `agents-ctx` → `agents-context`, layout `mine` → `main-claude`. Their `data/<mod>/` folders moved with them. Old copies in `backups/2026-11-26-rename/`.
