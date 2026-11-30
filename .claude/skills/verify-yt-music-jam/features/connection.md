# Connection loss and random use

A person whose network drops, or whose connection dies silently (the Wi-Fi path or a NAT entry is gone but neither end got a close), rejoins the Jam on their own and catches up with everything that happened meanwhile. Their popup says "reconnecting" while they are cut off, not "live". This file also holds the live random fuzzer, which drives random real input on both profiles and checks the Jam's invariants after every step.

## Sub-features

- `conn-heartbeat` No frame from the relay for 15 s (pongs arrive every 5 s) means the socket is dead: the extension drops it and reconnects; the relay replaces the stale socket by peer id.
- `conn-catch-up` Changes made by others while a person was cut off reach them as soon as they reconnect (the whole state is resent on connect).
- `conn-press-during-restart` A press while the service worker restarts is queued in the tab and delivered when it reconnects.
- `fuzz-live` Random real input (player bar, keys, seeks, running into the song's end, chat, network cuts) keeps both sides on the same Now playing, the same song, the same play state, within 150 ms, with no page errors.

## How to get to it (user POV)

- Turn Wi-Fi off for half a minute during a Jam, then on again.
- Use the Jam normally for a while, both people.

## Driving it with jamctl

Preconditions: a live Jam from `start-join.md`, both on `dQw4w9WgXcQ` and playing.

- **Heartbeat.** `$J offline --who B --on true`; `$J click --who A --control play`; poll `$J status --who B` every 3 s. About 15-20 s in, B's status turns `reconnecting`. `$J offline --who B --on false`; within 5 s B is `live` with A's write (`nowPlaying.v` equal) and `$J drift` is under 50 ms. A short cut (under 15 s) never shows `reconnecting`; frames held by the emulation arrive when it ends.
- **Live fuzz.** `scripts/fuzz-live.mjs --steps 30 --seed <n>` prints each step and `N/N steps held every invariant`; exit 1 on any violation, with the step and what broke. Run it once per player bar arrangement (`up --variant A=classic,B=miniplayer`, then swapped). `--offline false` leaves out network cuts.
- **Proof.** The status polls with timestamps, the fuzzer's step log, and `console-*.log` free of `pageerror`.

## Gotchas

- Playwright's offline emulation holds a WebSocket's frames rather than killing its TCP connection, so it shows the heartbeat firing and the catch-up, not a truly half-open socket; the simulator (`test/sim`, property B23) covers that one.
- A worker restart cannot be driven from jamctl; the simulator covers it (B14, B26).
- The fuzzer judges play state and drift only on `dQw4w9WgXcQ`, the one song that streams here; on other songs it checks that both sides agree.
