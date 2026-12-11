# herdr-mods

Herdr mods for working with Claude Code: context, prompt-cache state and cost per session and space, resuming sessions, and links collected per session. Plus the `main-claude` layout that uses them, and `clone-bases/`, the Herdr files the modified mods were copied from.

Why the mods look the way they do: `AGENTS.local.md`.

## Features

| Feature | herdr-mods files | Changes Herdr's | Needs |
|---|---|---|---|
| Context %, cache countdown and wake cost per Claude row | `mods/agents-context/` | `agents` 0.1.21 | `mods/spaces-cost/cost.json` |
| Inactive Claude sessions with Resume, closed sessions popup | `mods/agents-context/` | `agents` 0.1.21 | — |
| Claude cost per space | `mods/spaces-cost/` | `spaces` 0.1.21 | — |
| Resume Claude sessions after a crash or restart | `mods/spaces-cost/restore.js` | `spaces` 0.1.21 | labels set by `agents-context` |
| Links panel per session | `mods/space-links/` | nothing (a new mod) | its collector block in the layout |
| Links button in the tab bar | `mods/tabs-links/` | `tabs` 0.1.21 | `space-links` |
| Hidden-tab counts instead of a scrollbar | `mods/tabs-links/` | `tabs` 0.1.21 | shipped `sheet-tabs` (its popup) |
| Copy Claude session ID in the terminal menu | `mods/menu-claude/` | `menu` 0.1.21 | — |

Tested only on Windows with Herdr 0.1.21 and herdr-core (`hc`) 0.1.23. Claude sessions are found only under `~/.claude`, so sessions started with another `CLAUDE_CONFIG_DIR` don't show.

## Add features to your Herdr setup

Herdr mods don't compose: two modified copies of the same Herdr mod can't run side by side, so copying these mods would replace changes you already have. Instead, let your agent apply each feature to the mods you run. Paste this into Claude Code:

```text
Add features from the herdr-mods repo (https://github.com/JakubLinhart/herdr-mods)
to my Herdr setup. Don't clone herdr-mods and don't copy its mods over mine: Herdr mods
don't compose, so each feature has to go into the mods I already run.
Paths below are relative to the root of herdr-mods; my mods are in Herdr's config folder.

First read herdr-mods' README.md (the features table) and AGENTS.local.md (why its mods
look the way they do).

1. Show me the features table and ask which features I want. Add the ones they need.
2. For each feature, find the mod in my active layout that the feature changes
   (the "Changes Herdr's" column) and tell me what I run there:
   - A new mod (space-links): copy its folder from herdr-mods into my mods and add its
     blocks to my layout.
   - A change to a Herdr mod: the feature is the difference between
     clone-bases/<Herdr mod>/<version>/main.js and the herdr-mods mod's main.js, plus
     the files that mod imports. Apply that difference to the mod I run there:
     - If I run Herdr's own mod: copy it to a new mod folder, apply the difference there,
       and point my layout at the copy.
     - If I run a modified copy: apply the difference into it and keep its changes.
       On a conflict, show me both sides and ask.
3. If the <version> in clone-bases differs from my Herdr version, tell me what Herdr
   changed in that mod before applying anything.
4. Copy the data files a feature reads (cost.json, config.json). If I already have
   one, show me the difference instead of overwriting it. Herdr gives a mod no way to
   find its own folder, so the code names these by folder: PRICES in agents-context
   (pointing at spaces-cost), DIR in spaces-cost, CONFIG in space-links. If a mod lands
   in a folder with another name, update every constant that names it.
5. Don't touch my keys.json or settings.json.
6. Back up every file of mine before changing it. Check each mod you changed with
   `herdr-app check` and look for *.error files next to it.
7. Write down in my notes which features you applied, to which of my mods, and from
   which herdr-mods commit, so a later update only applies what changed since then.
```

## How this repo is used here

This repo mirrors Herdr's config folder (`~/.config/herdr-app`) and is the source for it: Herdr loads the files through links. `mods/<mod>` and `clone-bases` are directory links; `AGENTS.local.md`, `layouts/main-claude.json` and, if present, `keys.json` and `settings.json` are file links.

No work state (`shared.json`, `view.json`, `data/`, `layouts/.state`) is kept here. `keys.json` and `settings.json` are personal and git-ignored; without them Herdr uses its defaults, and no mod depends on them.

If an app saves a file by writing a new copy and renaming it, the link becomes a plain file and this repo stops seeing changes. Every item in this repo should still be a link in Herdr's config folder; if one isn't, copy the file into the repo and link it again.
