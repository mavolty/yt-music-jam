# YT Music Jam verification map

This directory is the maintained source for verifying what people in a Jam see and hear. Read this index before driving, then use the matching feature file as the recipe. Terms follow `GLOSSARY.md` at the repo root.

## Baseline preconditions

- `jamctl up` is live and `jamctl doctor` reports `"healthy": true`.
- Both profiles start paused on `dQw4w9WgXcQ`, not in a Jam.
- A acts as the Host and B as the Guest unless a recipe says otherwise.
- For anything that clicks the player bar, prove it once with `--variant A=classic,B=miniplayer` and once with `--variant A=miniplayer,B=classic`.

## Driving conventions

- Use jamctl's real-input commands (`click`, `seek`, `key`, `queue-add`, `pick`, popup commands). `eval` is read-only.
- After every action, probe immediately and again after 4 to 5 s. A change that reverts is a failure.
- Song ids other than `dQw4w9WgXcQ` may not stream here; judge them by `videoId` only.

## Proof and skip reporting

- Capture `probe` output before and after, and a screenshot of both profiles at the end state.
- Record the feature file, sub-feature id and player bar variant of each profile with every artifact.
- Report an unreachable path with the attempted command and the unmet precondition. Do not report a variant you did not drive as verified.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, then exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with jamctl`, `Gotchas`.

## Features

- [Start, join and end a Jam](./start-join.md): popup start, code, join, presence, leave, Host ending it.
- [Shared playback controls](./playback-controls.md): play/pause, seek, next, previous from the player bar, keyboard and media keys on both player bar variants, and staying in sync.
- [Jam queue](./jam-queue.md): "Add to queue" and "Play next", the Jam panel, play now, remove, Next playing the queue.
- [Chat](./chat.md): Chat tab in the Jam panel, live messages, unread badge and toasts, keyboard isolation, and history sync on join/reconnect.
- [Lyrics](./lyrics.md): Lyrics tab in the Jam panel, Synced lyrics highlight and auto-scroll, LRCLIB/YouTube Music fallback chain, and shared timing shift.
- [Picking songs and autoplay](./song-change.md): picking a song in YouTube Music switches everyone; at song end the Host's autoplay picks, or the Jam stops when there is nothing next; stuck players get told to play.
- [Connection loss and random use](./connection.md): the heartbeat after a silent drop, catching up after a cut, and the live random fuzzer (`scripts/fuzz-live.mjs`).
- [Self-update](./self-update.md): the ↑ badge, the Update page, the folder grant, and one-click updates from GitHub (its own driver, `scripts/update-drive.mjs`).
