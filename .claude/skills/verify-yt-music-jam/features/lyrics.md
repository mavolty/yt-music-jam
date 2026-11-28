# Lyrics

Everyone in a Jam can open the Jam panel's Lyrics tab to see Synced lyrics for Now playing highlighted line by line in step with the player, falling back through LRCLIB and YouTube Music's own timed and Plain lyrics so international and Indonesian songs still resolve. When only an approximate LRCLIB timing exists, anyone in the Jam can nudge the timing in 0.25 s steps and everyone sees the same shift.

## Sub-features

- `lyrics-synced` Synced lyrics highlight the active line against `#movie_player video` `currentTime` every animation frame while the Lyrics tab is visible, auto-scrolling to keep the active line centered and pausing auto-scroll for 4 s after manual scrolling.
- `lyrics-playback` Pausing freezes the active line; resuming, seeking, Next/Previous, and drift corrections move the highlight immediately with no separate clock.
- `lyrics-fallback` Source chain stops at the first hit: LRCLIB synced within ±2 s, YouTube Music timed lyrics (all lines timed), LRCLIB synced with another duration ("Timing approximate" plus intro auto-offset for music videos with 2 < Δ ≤ 45 s), YouTube Music Plain lyrics ("Not synced"), LRCLIB Plain lyrics ("Not synced"), or "No lyrics found".
- `lyrics-shift` For "Timing approximate" only, − / + buttons adjust the per-song shift in 0.25 s steps (clamped to ±30 s) and sync across the Jam via a last-writer-wins register.
- `lyrics-empty` Instrumental or unmatched songs show "No lyrics found" without console errors; leaving or ending a Jam clears the panel.

## How to get to it (user POV)

- While in a Jam, click the Jam pill at the bottom left to open the card, then click the **Lyrics** tab.
- When "Timing approximate" appears in the Lyrics header, click **−** or **+** to shift the highlight earlier or later for everyone in the Jam.

## Driving it with jamctl

Preconditions: a live Jam from `start-join.md` with A playing `dQw4w9WgXcQ`, B joined, and the Lyrics tab open on both (`$J panel --who A --open true --tab lyrics`, `$J panel --who B --open true --tab lyrics`).

- **Synced advance.** Run `$J lyrics --who A` and `$J lyrics --who B` twice, ~6 s apart, alongside `$J probe`. Both report `kind: "synced"` and the same `source`; `activeIndex` advances, matches within one line between A and B, and `activeText` matches the line for the probed time.
- **Pause and seek.** `$J click --who B --control play` to pause; confirm `activeIndex` stays fixed for 4 s. Resume, then `$J seek --who A --fraction 0.5`; confirm `activeIndex` jumps to the line around 106 s on both A and B.
- **Indonesian fallback.** `$J pick --who B --query "Tak Ingin Usai Keisya Levronka"`. Wait for loading to finish and check `$J lyrics --who A` and `$J lyrics --who B` report the loaded `kind` and `source`.
- **Instrumental.** `$J pick --who A --query "lofi hip hop instrumental"`. Confirm `kind: "none"` and `label: "No lyrics found"` with no errors in `console-A.log`.
- **Approximate shift.** LRCLIB almost always has a recording of the right length (even the 13-minute "Thriller" short film), so start the run with `$J up --lrclib-skew 1000`, which adds 1000 s to every LRCLIB duration. Both report `approximate: true` and `label: "Timing approximate"`. `$J lyrics-shift --who A --delta 0.25` twice → within 3 s `$J lyrics --who B` shows `shift: 0.5`; `$J lyrics-shift --who B --delta -0.25` → both `0.25`. After Next, both show `shift: 0`.
- **Not found and plain.** "No lyrics found" for an instrumental is covered above. Plain-lyrics fallbacks and the selection order are proved offline by `node .claude/skills/verify-yt-music-jam/scripts/lyrics-check.mjs` (12 cases).
- **Proof.** `$J shot --who A --name lyrics-panel-A` and `$J shot --who B --name lyrics-panel-B` with both Lyrics tabs open.

## Gotchas

- `lyrics` never changes which tab or card state is open; open the Lyrics tab first when checking live `activeIndex` progression because the animation-frame loop runs only while the Lyrics tab is visible.
- Songs other than `dQw4w9WgXcQ` may fail to stream on datacenter IPs; lyrics still load from metadata and `/youtubei/v1/next` duration, but `activeIndex` stays -1 because the time never advances.
- `--lrclib-skew` is fault injection on the LRCLIB responses (Playwright routes the extension service worker's fetches); never use it for the exact-match recipes above.
- YouTube Music's own timed lyrics need a logged-in session that the test profiles do not have, so the `ytm` synced source is not reachable here; it is covered only by `lyrics-check.mjs` case 6 and 7.
- Pure selection, LRC parsing, and title/artist cleanup rules are verified offline by `scripts/lyrics-check.mjs`.
