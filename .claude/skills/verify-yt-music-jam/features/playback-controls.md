# Shared playback controls

Anyone in the Jam controls playback for everyone with YouTube Music's own controls: play/pause, seek, next and previous on the player bar, keyboard shortcuts and media keys. A change applies on every player within a fraction of a second and stays applied; players stay within about 50 ms of each other.

## Sub-features

- `ctl-pause` Pause from the Guest pauses the Host (and the reverse) and nobody flaps between play and pause.
- `ctl-play` Play/space from one side resumes all, in sync.
- `ctl-seek-bar` Clicking the progress bar moves everyone to that point.
- `ctl-seek-key` Shift+→ / Shift+← / `l` jumps everyone by 10 s.
- `ctl-seek-btn` The miniplayer's "Rewind 10 seconds" / "Fast forward 30 seconds" buttons move everyone −10 s / +30 s, never past the song's end. YouTube Music hides them at the default 1280 px width.
- `ctl-next` Next plays the head of the Jam queue, or the Host's autoplay pick when the queue is empty, for everyone.
- `ctl-prev` Previous after 3 s restarts the song for everyone; within the first 3 s it goes back to the previous song in the Jam history, and pressing it again walks further back. With no history it restarts the song.
- `ctl-sync` After any of the above, `drift` median stays under 50 ms.

## How to get to it (user POV)

- Player bar buttons. Two layouts exist: classic (prev/play/next at the left) and miniplayer (shuffle, prev, play, next, repeat centered, progress line on top; seek −10/+30 buttons appear on wider windows).
- Keyboard on the page: space or `;` play/pause, `j`/Shift+N next, `k`/Shift+P previous, Shift+←/→ and `l` seek.
- OS media keys / media session controls.

## Driving it with jamctl

Preconditions: a live Jam from `start-join.md` with both playing `dQw4w9WgXcQ`. Run the whole recipe twice: `up --variant A=classic,B=miniplayer` and `up --variant A=miniplayer,B=classic`.

- **Guest pause.** `$J click --who B --control play`. Within 1 s `$J probe` shows both `paused: true`; 4 s later still both paused, `t` within 0.3 s of each other.
- **Host resume by key.** `$J key --who A --key " "`. Both `paused: false`; after 5 s `$J drift` median < 50 ms.
- **Guest seek by key.** `$J key --who B --key Shift+ArrowRight`. A's `t` jumps ~10 s within 2 s.
- **Host seek by bar.** `$J seek --who A --fraction 0.75`. After 5 s both `t` ≈ 160 s (±15 s); drift median < 50 ms.
- **Guest next, empty queue.** `$J click --who B --control next`. Within 10 s both `videoId` change to the same new id; 5 s later still that id on both (no bounce back to `dQw4w9WgXcQ`).
- **Guest previous within 3 s.** Right after the next above, `$J click --who B --control prev`. Both return to `dQw4w9WgXcQ` and stay there.
- **Previous after 3 s.** Wait 5 s, `$J click --who A --control prev`. Same `videoId`, both `t` back near 0.
- **Proof.** `probe` JSON before/after each step, `$J shot --who A --name ctl-A` and `--who B --name ctl-B`, plus the `drift` outputs.

## Gotchas

- The miniplayer's progress bar is a 3 px line at the top of the bar (`input.ytMusicMiniPlayerProgressBar`); `seek` handles both layouts.
- Songs other than `dQw4w9WgXcQ` may stall here, so after Next only compare `videoId`, not time.
- Headless profiles are muted and autoplay-enabled; a real user's first play may need a click.
- A Guest's Next with an empty queue waits for the Host's YouTube Music to pick, so it takes a round trip longer than the Host's own Next.
