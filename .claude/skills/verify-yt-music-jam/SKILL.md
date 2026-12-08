---
name: verify-yt-music-jam
description: Drive YT Music Jam (the Chrome extension in extension/ plus the relay in relay/worker.js) the way two users do, using two real Chromium profiles on music.youtube.com and a local relay, and capture proof. Use it to verify or demo a change to the extension or relay, to reproduce a reported Jam bug (sync, next/prev, queue, chat, lyrics), or to check which YouTube Music player bar variant breaks something.
---

# Verify YT Music Jam

The product is a Chrome MV3 extension. Each user has music.youtube.com open; the extension drives YouTube Music's own player and talks to other people in the Jam through a Cloudflare relay. Verification therefore needs two browsers (A = Host, B = Guest), a relay, and the real YouTube Music site. `scripts/jamctl.mjs` owns all three.

Read `features/README.md` before driving, then the feature file that matches the change.

## Launch

From the repo root, after `npm ci` (Playwright's Chromium must be installed; `npx playwright install chromium` if `jamctl up` says it is missing):

```sh
J=.claude/skills/verify-yt-music-jam/scripts/jamctl.mjs
$J up                                      # or: $J up --variant A=classic,B=miniplayer
```

`up` starts `wrangler dev --local` on 127.0.0.1:8797 with its own state dir, then a detached daemon that launches two headless Chromium profiles with the unpacked `extension/`, points both at the local relay, opens music.youtube.com, loads `dQw4w9WgXcQ`, waits until it actually plays, and pauses it. It is ready when it prints the doctor JSON with `"healthy": true`; this takes 20 to 60 s. `HEADED=1 $J up` shows the browsers.

`--lrclib-skew <seconds>` adds that many seconds to every LRCLIB record's duration, to reach the "Timing approximate" lyrics path (see `features/lyrics.md`).

`--variant` pins YouTube Music's player bar per profile. YouTube Music A/B tests two bars: `classic` (`ytmusic-player-bar`) and `miniplayer` (`ytmusic-miniplayer` with `ytmusic-wiz-player-controls`). The experiment flag behind it is `music_web_enable_wiz_miniplayer`; jamctl pins it with an init script. Without `--variant` each profile gets whatever YouTube serves. Any change that touches player-bar input must be proved on both variants.

Only one run can be live at a time. `up` refuses if a run is live or if something else already serves the relay port; never drive an instance you did not start (pass `--relay-port`/`--control-port` to avoid a clash).

## Doctor

```sh
$J doctor
```

Read-only. Healthy means: the relay answers `YT Music Jam relay`, both pages are reachable, each profile's extension has the run's relay override, each page has the Jam panel's host (content.js loaded without an error; a load error shows nowhere else), and each reports a player bar variant other than `none`. It also prints each profile's Jam status (`idle`, `live`, `ended`). Run it before the first drive, after anything surprising, and after any failed command. If a page is wedged (doctor healthy but probes stop changing), `$J down` and `$J up` again rather than hoping.

## Drive

Every command prints JSON. `--who A|B` picks the profile. A is the Host by convention.

| Goal | Command |
| --- | --- |
| Start a Jam on A (popup) | `$J start --name Ruth` → `{ code }` |
| Join it on B (popup) | `$J join --code <code> --name Sari` |
| Player bar click (either variant) | `$J click --who B --control play\|next\|prev` |
| Click the progress bar | `$J seek --who A --fraction 0.75` |
| Keyboard shortcut | `$J key --who A --key " "` (also `j`, `k`, `Shift+ArrowRight`) |
| Song menu "Add to queue" / "Play next" | `$J queue-add --who B --query "a-ha take on me" [--next true]` |
| Pick a song from search | `$J pick --who B --query "abba gimme gimme gimme"` |
| Load a song the way the app does | `$J load --who A --video-id dQw4w9WgXcQ` |
| Read both players + Jam panel | `$J probe` |
| Open and read the Jam panel | `$J panel --who A --open true [--tab queue\|chat\|lyrics]` |
| Send a Chat message | `$J chat-send --who A --text "Halo 👋"` |
| Read Chat tab + unread badge | `$J chat-read --who B` |
| Read Lyrics tab (without switching tabs) | `$J lyrics --who A` |
| Nudge approximate lyrics timing (−/+ 0.25 s) | `$J lyrics-shift --who A --delta 0.25\|-0.25` |
| Key press on a panel element (chat input, Send, a tab) | `$J panel-key --who B --target send --key " "` |
| ▶ / ✕ on a queued song in the panel | `$J queue-act --who B --index 0 --action play\|remove` |
| Song menu on any row of the page (⋮ or right-click) | `$J menu-add --who B --selector "ytmusic-player-queue-item" --nth 3 [--right true] [--next true]` |
| Drag a queued row (or Alt+↑/↓) | `$J queue-drag --who A --from 2 --to 0\|end [--keys true]` |
| Real click on any element (e.g. a row of YTM's own queue) | `$J tap --who A --selector "ytmusic-player-queue-item >> nth=2 >> .left-items"` |
| Fault: the extension's service worker busy | `$J stall-worker --who A --ms 7000` |
| Fault: the page's main thread busy (now, or near the song's end) | `$J block-page --who A --ms 1200 [--before 0.6]` |
| Fault: the extension reloaded under the open tab (chrome://extensions Reload) | `$J reload-extension --who A` (then `down` and `up` for a clean rig) |
| Position difference A vs B | `$J drift --samples 20` |
| Popup status / leave / end | `$J status --who B`, `$J leave --who A` |
| Read-only page check | `$J eval --who B --js "document.querySelector('video').currentTime"` |
| Cut / restore one profile's network | `$J offline --who B --on true\|false` |

`click`, `seek`, `key`, `queue-add`, `queue-act`, `chat-send` and `pick` are real trusted mouse and keyboard input, the same path a user takes. `stall-worker`, `block-page` and `reload-extension` are fault injection (a slow worker, a busy laptop), not user input. `eval` is for reading state; never use it to call the extension's internals or YouTube's player API to cause the behavior you are proving (the only exception is starting playback on A before a Jam, which stands in for the user pressing play).

Only one song (`dQw4w9WgXcQ`) reliably streams on datacenter IPs; others may stall at YouTube's bot check. Prove timing on that song; for other songs prove that both sides land on and stay on the same `videoId`.

## Evidence

Everything lands in `artifacts/verify/<runId>/` (gitignored), printed by `up` and `doctor`:

- `shot --who A --name <label> [--popup true]` → `<label>.png`
- `console-A.log`, `console-B.log`: the extension's `[jam]` page logs and page errors
- `daemon.log`, `relay.log`

A proof records the action and the resulting state on both profiles: a `probe` before and after (video id, time, paused) plus a screenshot of the side that acted and the side that followed. For sync claims include `drift` numbers. Wait a few seconds after an action and probe again: the classic failure mode is a change that applies and then bounces back.

## Cleanup

```sh
$J down
```

Stops the daemon's process group (both browsers) and the relay it started, deletes the scratch profiles and relay state under `$TMPDIR/ytm-jam-verify/`, and leaves `artifacts/verify/<runId>/` in place. It prints what it stopped and where the evidence is. Run it after every run, including failed ones. It never touches a relay or browser it did not start.

## Helpers

- `scripts/jamctl.mjs` (executable). `$J help` lists every command and flag.
- `scripts/update-drive.mjs` (executable). Drives the self-update end to end against GitHub under `xvfb-run`; see `features/self-update.md`.
- `scripts/xtype.py`, `scripts/xshot.py` (executable). Type and click into whatever X window has focus (XTest), and screenshot the X screen; used for the system folder dialog and Chrome's prompts, which Playwright cannot reach.
- `scripts/lyrics-check.mjs` (executable). Runs pure unit checks for `extension/lyrics.js`.
- `scripts/fuzz-live.mjs` (executable). Random real input on a live pair with the Jam's invariants checked after every step; see `features/connection.md`.
- `test/` at the repo root holds the deterministic simulator of whole Jams, the property tests for every fixed bug, and the z3 proofs (`npm test`, `npm run prove`; see `test/README.md`). Use it to reproduce timing bugs the live pair cannot (worker restarts, half-open sockets, 8 people) before proving the fix live here.
- The older `npm run e2e` (needs `npm run relay` in another terminal) is a scripted regression of the classic player bar only; prefer jamctl for proofs.
