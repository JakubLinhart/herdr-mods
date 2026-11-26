# Herdr setup

My own Herdr mods, the `main-claude` layout, clone bases, keys and settings. It mirrors `~/.config/herdr-app`. No work state (`shared.json`, `view.json`, `data/`, `layouts/.state`) is kept here.

This repo is the source. Herdr loads the files through links:

- `mods/<mod>` and `clone-bases` are directory junctions.
- `AGENTS.local.md`, `keys.json`, `settings.json` and `layouts/main-claude.json` are file symlinks (they need Developer Mode).

Why the mods and clones look the way they do: `AGENTS.local.md`.

## Check the links

If an app saves a file by writing a new copy and renaming it, the symlink becomes a plain file and this repo stops seeing changes. Run this to check:

```powershell
Get-ChildItem ~/.config/herdr-app, ~/.config/herdr-app/layouts, ~/.config/herdr-app/mods -Force |
  Where-Object LinkType | Select-Object Name, LinkType, Target
```

Every item in this repo should be listed. If one is missing, copy the file into the repo and link it again.

## Set up on a new machine

From this folder, in PowerShell:

```powershell
$h = "$HOME/.config/herdr-app"
Get-ChildItem mods -Directory | ForEach-Object { New-Item -ItemType Junction "$h/mods/$($_.Name)" -Target $_.FullName }
New-Item -ItemType Junction "$h/clone-bases" -Target (Resolve-Path clone-bases)
'AGENTS.local.md','keys.json','settings.json','layouts/main-claude.json' |
  ForEach-Object { New-Item -ItemType SymbolicLink "$h/$_" -Target (Resolve-Path $_) -Force }
```

Then run `herdr-app check "$h/mods/<mod>"` on each mod.
