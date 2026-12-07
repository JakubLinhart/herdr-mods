# agents-context

A copy of herdr's `agents` sidebar list. Each Claude Code row gets a second line:
how full the context is, and how much life the prompt cache has left. Inactive sessions
(Claude gone, its shell still there) are listed dimmed with a Resume button: by space, at the end
of their space's group; by priority, in their own Inactive section. Resume acts only when
the shell is at its prompt; with another program in front it says the terminal is busy.

It needs no Claude hook, status line or particular shell.

## Closed sessions

The archive icon in the Agents header opens the Claude Code and Navigator (nav) sessions whose
tab was closed or that exited cleanly, from the last 4 weeks, by space. Each row can copy its
session id or Reopen it: a new tab in its space (or a space of the same name, or a new one) and
folder, running `claude --resume <id>` or `nav chat --resume <id>`. A Claude row's Reopen is
greyed out when the folder no longer exists; a nav row opens without it.

nav sessions come from the `nav.*` labels nav's hook sets (`navigator/nav-to-herdr.mjs`); their
title is the `nav.title` that `spaces-cost/restore.js` keeps. A nav session counts as exited when
the hook clears its labels on `session_end`. Reopen needs the `nav` shim on the PATH.

The search box keeps rows whose title, folder, space, session id or how it closed contain every
word typed, ignoring case. **All weeks** loads every week file instead of the last 4.

Each close is one line in `data/agents-context/closed-<ISO week>.jsonl`, so a write touches only
this week's file and nothing else reads them. Files are never edited or deleted; a session's
latest line wins. Inactive sessions (restore candidates) keep their labels and aren't listed
until they close.

## Where the numbers come from

- **Session:** a terminal's foreground pid names `~/.claude/sessions/<pid>.json`, which gives
  the session id and its folder, and from them the transcript in `~/.claude/projects/`.
- **Context used and cache:** the newest main-thread API response in the transcript's
  last 1 MB. The cache lifetime (5m or 1h) comes from its newest cache write.
- **Context window:** `claude -p --output-format json --no-session-persistence /context`,
  run in the session's folder with its `--settings` and model. Claude itself combines model,
  managed, project and user settings, flags and environment, so nothing is duplicated here.
  It makes no API call and saves no session.

## When it reads

- **On each redraw:** the mod only compares values.
- **Session file and transcript:** read again when a Claude terminal's process, status or
  title words change. The transcript is skipped while a turn is still working.
- **Window probe:** one per distinct setup (Claude binary, folder, `--settings`, model),
  shared by all sessions on that setup. The first one takes a few seconds.
- **Timer:** a 30-second redraw only moves the cache countdown.

## Limitations

- **Settings changed mid-session aren't picked up.** The window is cached until the mod
  reloads (saving any file in this folder reloads it).
- **The window doesn't follow model aliases.** It's probed for the model the transcript
  names (e.g. `claude-opus-5-5`). An alias the transcript doesn't record, such as a `[1m]`
  variant, isn't seen.
- **The session's own environment isn't used.** The probe runs in herdr-app's environment.
  A window set by an environment variable only in the session's own shell isn't seen.
- **A failed probe shows `?%`.** That happens when Claude isn't on PATH, a timeout of 60 s,
  or `/context` output in an unrecognised format. Saving a file here reloads the mod and
  retries.
- **Context % counts the last request's input** (fresh, cache read, cache write), as
  `/context` does. During a long turn it updates only when the turn stops.
- **Large transcripts are read whole.** Neither `fs/promises` nor `readTextFile` can read
  part of a file (`hc file read` pages by line, not from the end); only the last 1 MB is parsed.
- **Remote machines' terminals are skipped.**
- **Labels are cleared on a clean exit only.** `claude.session`, `claude.cwd` and
  `claude.title` are removed when Claude exits and deletes its session file. If herdr-app
  isn't running at that moment, they stay and the session shows as Inactive.
- **The Resume `cd` is shell-specific.** It's written for PowerShell, cmd, fish, nu or
  POSIX shells (bash, zsh, sh). Any other shell gets the POSIX form.
