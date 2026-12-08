# Tests

Three layers, each run against the real code:

| Layer | What runs | Command |
| --- | --- | --- |
| Property tests | fast-check properties over a deterministic simulation of whole Jams (`test/sim`), plus the pure modules | `npm test` |
| Proofs | z3 proofs of the merge, clock and bound invariants, with counterexamples where they fail | `npm run prove` |
| Live | random real input on two Chromium profiles on music.youtube.com through a local relay | `.claude/skills/verify-yt-music-jam/scripts/fuzz-live.mjs` (see the verify skill) |

`npm run explore -- <count> <seed>` runs many random Jams and tallies broken invariants; `node --experimental-vm-modules test/sim/replay.mjs <count> <seed> <index>` re-runs one with a trace, and `test/sim/trace.mjs` samples one peer's sync loop.

## The simulator

`test/sim` runs the unmodified `extension/background.js`, `extension/page.js` and `relay/worker.js` on virtual time. Every timer, socket frame and port message is an event on one queue; microtasks drain after each event. A 60 s Jam of 8 people runs in about 140 ms.

- **Peers** (`world.mjs`): each has its own service worker context with fake `chrome` (storage that serializes as JSON, ports, popup messages), its own clock skew, and a tab running `page.js`. Each tab runs the real `extension/bridge.js` (content.js's port and outbox) in its own isolated-world context. Workers can be stopped and restarted; tabs reloaded; the extension reloaded under an open tab (`reloadExtension`: the tab's runtime goes away and its ports close). The rest of content.js is mirrored, not run: what it shows the page (`toPage`), and its `standDown()` when the bridge is cut off (the page leaves the Jam).
- **Relay** (`relay.mjs`): the real `Room` class on a fake Durable Object. Links are FIFO with random latency. A clean drop closes both ends soon; a silent drop (half-open TCP) loses frames and each end notices only after its own timeout, possibly never. Frames over 64 KB are dropped, as the relay does. The relay can be made unreachable: sockets then fail with 1006 without opening. The room's Durable Object has its real lifecycle: one alarm (setAlarm replaces it, deleteAlarm cancels it), storage that survives a rebuilt Room after a deploy or eviction, blockConcurrencyWhile holding events while it rehydrates, and close events delivered even when the server closed first.
- **YouTube Music** (`ytm.mjs`): a player that behaves the way it was seen to behave live in this project. `getVideoData` switches before media loads; `video.duration` is NaN until then while `getDuration()` knows the length; some loads stay unstarted (state -1/5, no media) until `playVideo()`; `nextVideo()` with nothing next resets to an unstarted 0:00; the "ended" state lingers; reaching the end on its own triggers YTM's autoplay within 0.6 s when autoplay is on, which neither a pause nor `nextVideo()` cancels (a `nextVideo()` in that window steps once more, both seen live) while a load does; Next and autoplay step from YTM's own queue position; Chrome blocks play on a tab until a click; buffering stalls; setting `currentTime` to a non-number throws. Both player bars, keyboard shortcuts, media keys, the progress bar, song clicks and the song menu are modelled as trusted input; the song menu opens five ways (a list row's ⋮, which anchors the menu inside the row; a right-click, which anchors it to a floating point; the player page's Up next; a Home shelf card; a right-click on no known row), and YTM's own `/youtubei/v1/next` answers a song's title, failing at a set rate; a click page.js does not capture runs YTM's own action. Hidden tabs clamp timers to 1 s unless audible. `world.blockMain` keeps a tab's main thread busy: neither page.js nor YTM runs a timer until it is free, while the media plays on (port messages are not held; a real busy thread would hold those too).

The model is not YouTube Music. Behaviour the live site shows that the model does not (ads, real buffering patterns) is covered only by the live layer.

## Invariants (`test/sim/check.mjs`)

Checked every 100 ms of virtual time, and at quiescence:

- **no-exception**: nothing in any page, worker or the relay throws.
- **no-echo**: every intent has a person behind it (input on that tab shortly before), except the end of a song, the start seed, metadata, and the Host's YTM stepping for the Jam.
- **input-captured**: no player bar click, shortcut or queue menu reaches YouTube Music directly during a Jam.
- **liveness**: when the Jam plays, every live tab Chrome does not block is playing it within 10 s.
- **toast-missing / toast-false-positive**: a blocked tab says "press play" once per write; an unblocked one never does.
- **drift**: a player that follows a write for 5 s stays within 0.25 s of it.
- **not-past-end**: a connected Jam never stays "playing" past the song's end for 8 s.
- **lamport-monotone, version-unique**: versions never go back, and one (v, by) never names two writes.
- **tombstone-monotone, tombstone-wins**: a removed queue item never comes back.
- **frame-size**: the relay never drops a frame.
- **illegal-transition**: no explicit state machine is sent an event its state does not list.
- **dead-worker-ran**: a stopped worker runs nothing; the simulation stops its timers, socket, ports, fetches and storage continuations, as Chrome does.
- **converged**: once left alone, live peers hold the same state (the queue in the same sequence), names, chat and presence, and every player follows it.
- **queue-titled**: once left alone, every queued song carries its own title and artist, and the panel shows the queue in the state's order.

Since B100 a tab whose song-change report is lost (the worker down past the bridge's 10 s outbox) stays on its own song for up to 12 s (`REPORT_WAIT`) before going back to the Jam's; undoing a pick that is only slow to arrive was the worse failure. The liveness monitor's 10 s budget would flag that band; no scenario drives it yet.

## Bugs, as properties

Every bug fixed in this project, and every one this work found, has a property that fails on the old code.

| Bug | Fixed in | Property |
| --- | --- | --- |
| Miniplayer controls not captured; Guests could not pause, skip or seek | 7958433 | B01 (`sim-controls`) |
| Shortcuts dead while the miniplayer's progress input had focus | 7958433 | B02 |
| Empty slider value read as 0 | 7958433 | B03 |
| Button and keyboard seeks past the end | 7958433 | B04; now also clamped by YTM's metadata length when media is not loaded |
| Keys typed in the Jam panel (Space on Send) paused or skipped | 7958433, chat review | B05 |
| One press producing several commands | 0.1.3 | B12 |
| Seek without a finite time became NaN (found by z3, T8) | this work | B28 |
| Previous asked the Host's empty YTM history | cf0506b | B06 (`sim-songs`) |
| Next bounced back to the old song | a12a892 | B08 |
| Play dropped while the duration was unknown | 0.1.3 | B10 |
| A pick rolled back while another song loaded; also two quick clicks lost the second (found here) | 0.1.3, this work | B11 |
| With no queue and Host autoplay off, the Jam stayed "playing" past the end; Play read as Pause | today's report | B19 |
| A player YTM left unstarted was never told to play | today's report | B20 |
| A tab Chrome blocks: no hint, and its Play paused everyone | today's report | B21 |
| YTM's lingering "ended" state stopped a restarted song; Play in the end window sent Pause and restarted the Host's song from 0 (found here) | this work | B22 |
| The stop at the end was lost when the Host's worker restarted (found by the fuzzer) | this work | B26 |
| In the last 0.3 s, while still playing, a press restarted the song instead of pausing (found in review) | this work | B30 |
| Play pressed on a player still loading a song someone just started sent Pause to everyone (found by fast-check) | this work | B31 |
| Seek-lead learning thrown off by an outside jump; a bound on it then stopped it recovering (found by the fuzzer) | this work | B27 |
| Concurrent additions lost | 0.1.x | B13 (`sim-state`) |
| Recovery after a service worker restart; a press while the worker restarted was lost, and a tab could hear "no Jam" before the worker restored it (found here) | c19329b, this work | B14 |
| People who left stayed in presence; Host end and 30 s absence | f58b4f6, a12a892 | B15 |
| A half-open connection left a person out for as long as the OS took, up to 15 min (found by the fuzzer) | this work | B23 |
| A rejoin reused (v, by) for a different write; a peer holding the first ignored the second forever (found by the fuzzer, z3 T3) | this work | B24 |
| Past ~140 queued songs the state frame passed 64 KB and every later change was dropped (found by probing) | this work | B25 |
| Names merged by arrival order; a rejoin under a new name could disagree (z3 T5) | this work | B29 |
| Songs added with a right-click showed as "Unknown song" (the menu is anchored to a floating point, not the row) | 2026-12-01 report | B32 (`sim-queue`) |
| A title lookup that failed was never retried; the same song queued twice untitled was looked up once (found by the explorer) | this work | B32b, B32 |
| Drag and drop: drops land where dropped for everyone, also after a gap runs out of numbers; concurrent drags agree; a removal beats a drag | new feature | B33, B34, B35 |
| Queue items from a peer merged unchecked: a non-number place split the Jam, a huge version froze every later change (found in review) | this work | B36 |
| A guest joining while the host was away re-armed the 12 h TTL over the 30 s host grace, so a Jam whose host left stayed open for 12 h (found in the state machine audit) | this work | B40 (`sim-relay`) |
| An ended room kept its alarm armed, and a host socket closing after the end re-armed one | this work | B41 |
| A room stored by the previous relay release must load with its host grace intact after a deploy | this work | B42 |
| The room's single alarm could drift from what its state implies | this work | B43 |
| The room kept keys its state did not need (a host-away mark outliving the room) | this work | B44 |
| "Done" on a live Jam left the socket, heartbeat and stored copy: partners kept a ghost host, and a worker restart resurrected the Jam | this work | B45 (`sim-worker`) |
| Starting or joining another Jam did not announce the end to the old room; its partners waited out the 30 s host grace | this work | B46 |
| A popup opened right after a worker restart was answered before the Jam was restored | this work | B47 |
| A song queued during the 4 s wait for YTM's autoplay was ignored and the Jam stopped with the queue full | this work | B48 |
| After a natural end (expected position trailing the media), YTM's reset player was kicked and replayed the old song, and Play sent Pause; this was the B22 flake | this work | B49 |
| Shifting rate-limited lyrics that could not be cached showed "loading" forever | this work | B50 |
| A tab reloading mid-fetch waited 15 s on the dead tab's lyrics answer | this work | B51 |
| Concurrent update checks doubled GitHub calls and could overwrite a fresh answer with a failure | this work | B52, B53 |
| The session machine's first version: an ended Jam vanished from the panel; a retry read as a new "connecting" Jam; and a socket that had been live reconnected with no backoff, dialling an unreachable relay in a hot loop (found in review) | this work | B54, B55, B56 |
| A blocked tab that left and rejoined the same Jam on the same write never showed the press-play hint again (found by the explorer) | this work | B60 (`sim-page`) |
| Seeks made while paused or at the start barrier fed the seek-lead learning | this work | B61 |
| Leaving a Jam left the page's picks and load guard behind: an in-flight pick hijacked the next Jam, and a stale guard held off loading for 6 s | this work | B62, B63 |
| A song the page had just reported held off a newer write for 2 s (the Host's autonav while the queue had a song) | this work | B64 |
| Play pressed before YTM mounted its video element paused the whole Jam | this work | B65 |
| pointercancel, or the Jam ending mid-drag, left the progress bar "dragging" forever; a first drag's timer cut a second drag short | this work | B66, B67 |
| Leaving the start barrier early left the MessageChannel spinning until the old start instant | this work | B68 |
| Leaving a Jam did not clear the page's target, so the player bar stayed captured | this work | B69 |
| The follow machine's first version sent Pause only from its playing phases: a press while the song was still starting did nothing although the button showed Pause (found in review) | this work | B70 |
| A sender's chat messages could swap places when the clock estimate stepped back between them (found by fast-check, pinned as an example) | this work | B16 |
| A knock past the 12 h TTL wrote the tombstone without telling the connected peers, and frames kept flowing (found in review) | this work | B75 (`sim-review`) |
| A host reconnecting to a full room while away moved the room to active before the refusal; its alarm then re-armed the 12 h TTL for a hostless room | this work | B76 |
| A host end frame while the host was away was refused by the machine but still ran end() without a tombstone | this work | B77 |
| The room wrote alarm storage for rooms that do not exist and rewrote unchanged alarms on every wake | this work | B78 |
| A replaced socket still closing counted as a peer: presence, forwarding, the full check and the host-away check | this work | B79 |
| One socket throwing in end() left the rest unended | this work | B80 |
| The popup opened mid-join (or a double-clicked Start) got no code and threw | this work | B81 |
| Play, Pause or Seek refetched lyrics that could not be cached and dropped the panel back to loading | this work | B82 |
| Lyrics were looked up with no tab connected and a match without the song's length was cached for good | this work | B83 |
| A second YouTube Music tab stalled the lyrics fetch for 15 s | this work | B84 |
| A frame sealed while the Jam was left went to the next socket, or threw | this work | B85 |
| A worker restart forgot the sender's last chat stamp, so order could break again | this work | B86 |
| A silent reconnect kept the old partners, and the panel never said "Reconnecting…" | this work | B87 |
| A storage failure during an update check left the popup without an answer; the update's reload raced the restore | this work | B88 |
| Play or Pause while a new song loaded sent the old song's position | this work | B89 |
| The OS media keys still sent the old song's position while a new song loaded (found in review) | this work | B71 (`sim-page`) |
| A message re-queued during a failed port flush got a fresh timestamp, so the 10 s outbox limit never expired it | this work | B90 (`content`) |
| `chrome.runtime.connect` or the hello throwing (a restarted or reloaded extension) threw uncaught and broke the reconnect loop | this work | B91 |
| At the 50-message outbox cap the newest press was dropped instead of the oldest | this work | B92 |
| A stale port's late disconnect cleared the live port | this work | B93 |
| Returning to the Lyrics tab scrolled twice, and the scroll loop lived outside the scroll state | this work | B94, B95 |
| The update page's copy diverged from whether the folder must be picked again, and clicks outside ready/failed were not guarded | this work | B96, B97 |
| `forgetFolder()` resolved before its IndexedDB transaction committed | this work | B98 |
| The queue drag's transitions (threshold, pointer ownership, cancel) | new feature | B99 |
| A song picked in YTM, or YTM's autoplay, was undone after 2 s while the worker was slow to answer: the old song played again (reported 2026-12-03, reproduced live) | this work | B100 (`sim-song-end`) |
| A song that ran to its end by itself (the page's main thread busy at that moment) skipped the next song: YTM's autoplay and the extension's Next both stepped (reproduced live, every time) | this work | B101 |
| The end and the autoplay, both answered by a worker that woke late: Next stepped a player YTM had already moved, and the autoplay report, or the page's 6 s retry of the end, popped a second queued song (the retry found in review) | this work | B102 |
| After the extension was reloaded under an open YTM tab, the old page script still held the Jam: Next, Play and keys did nothing, and the song froze at its end (reproduced live; the fix verified live with keys, a click and a natural end) | this work | B103 (`sim-song-end`) |
| Chat history to late joiners, newest 200, invalid messages | chat review | B16 (`sim-chat-lyrics`) |
| Lyrics "loading" forever, 429 cached, timeouts | lyrics review | B18 |
| Indonesian tags, `(official) ft` emptied, LRC stamp overflow (found by fast-check) | lyrics review, this work | `lyrics.test.mjs` |
| Update check: hash, changed files, manifest last, copies, limits | self-update review | `updater.test.mjs` |

### Do the properties catch their bugs?

A property that also passes on the buggy code proves nothing, so each was run against the bug:

- **Old commits** (`JAM_EXT=<old checkout>/extension npm test`): on `9f1b003` (before this work) B11, B14 and B19-B31 fail; on `2ee3a4e` (before the miniplayer fix) B01, B02, B06 fail; on `7958433` B06 fails. Fixes made before the current design (`a12a892`) cannot run in this harness.
- **Mutants** (`node --experimental-vm-modules test/sim/mutants.mjs`): copies of today's code with one fix reverted, for fixes that never had a buggy commit (made during review) and for the rest. 105 mutants; 104 are killed (`mutants.mjs` counts a kill only when the named property fails). B14's "presses handled before the worker restored the Jam" survives (a rare random seed kills it, about one run in four): since the simulator runs the real bridge, a restarted worker's port reconnects on the bridge's retry schedule, after the restore has finished, so no press can arrive before it (in Chrome, the dial itself wakes the worker; the model does not). B49's two mutants were removed: since B101 the page never steps a song that ran out by itself, so YTM is never reset to an unstarted 0:00 under a held song and those guards have no observable effect in the model (they stay, as a defence against a YTM that resets on its own). Several survived at first, and each led to a stronger property: B19 (the repeated "ended" masked a missing stop timer), B14 (the press came after the restarted worker had caught up; acting at once then found a real bug, presses lost during a worker restart), B08 (no concurrent traffic to deliver a stale frame), B22 (the model never kept YTM's "ended" state; it now does either, as seen live), B11 and B27 (their windows are narrow; the properties now aim at them: a first click landing before the second, and YTM moving the player right after a catch-up seek).

`sim-fuzz.test.mjs` is the model-based property over all of it: random Jams of 2-6 people with random networks, browsers and actions, every invariant above.

## Proofs (`test/formal/prove.py`)

Proved: the play register merge is a semilattice (any delivery order and duplicates give the same result); the queue merge is too, tombstones are permanent, and merging a state in pieces equals merging it whole (bounded, 3 ids); one writer's versions strictly increase, so (v, writer) is unique; the per-person name register is a semilattice and a later name wins; `clampShift` stays in range and is idempotent over all doubles; the clock offset error is at most rtt/2 and two peers start within (rttA + rttB)/2; `seekBy` stays inside the song; a write made after merging another always wins; an honest chat message is kept by everyone for a Jam's 12 h.

The queue's per-item registers (place last-writer-wins, title only growing, tombstones) merge as a semilattice, a removed song never returns and a title is never lost, a later drag always wins, and merging a state in its gone and items pieces equals merging it whole (T11, bounded); in IEEE-754 doubles the drop midpoint lands strictly between its neighbours whenever any number fits there, so the queue renumbers only when a gap is truly used up (T12, bit-blasted).

Counterexamples kept as documentation: T3 and T5 are the designs before their fixes; T4b shows the queue needs one value per id (ids are random UUIDs); T10 shows the chat window edge, unreachable for honest messages by T10b.
