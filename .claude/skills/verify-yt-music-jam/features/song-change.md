# Picking songs and autoplay

Clicking any song in YouTube Music while in a Jam switches everyone to that song. When a song ends and the Jam queue is empty, the Host's YouTube Music autoplay picks the next song and everyone moves to it together.

## Sub-features

- `pick-guest` A Guest clicking a song title switches the Host too, and it sticks.
- `pick-host` Same from the Host.
- `auto-end` At song end with an empty queue, both land on the same next song chosen by the Host.
- `auto-queue` At song end with a non-empty queue, the queue head plays instead.
- `auto-off` At song end with an empty queue and the Host's YouTube Music autoplay off, the Jam stops at 0:00 paused about 4 s later. Play from either side then starts both; a song picked by either side plays on both.
- `pick-slow-worker` A song picked from YouTube Music's own queue while the extension's worker is slow to answer keeps playing; the old song never comes back (B100).
- `end-busy` A song that runs to its end by itself (the page's main thread busy at that moment) is followed by YouTube Music's next song, none skipped (B101).
- `stuck-player` A player YouTube Music leaves unstarted (state -1 or 5, no media) while the Jam plays is told to play. If it is still stuck after 4 s (Chrome blocked autoplay on a tab nobody clicked), it shows "Music not starting on this tab? Press play."; pressing play there joins that player only and never pauses the others.

## How to get to it (user POV)

- Search, home shelves, artist pages: click a song title or its play button.
- The play button on a row of YouTube Music's own "Up next" list (it goes through the same navigation).
- Let a song run to its end.

## Driving it with jamctl

Preconditions: a live Jam from `start-join.md`, queue empty.

- **Guest pick.** `$J pick --who B --query "abba gimme gimme gimme"` → `{ picked: <id> }`. Within 10 s both `videoId` equal `picked`; 4 s later still.
- **Back to the playable song.** `$J load --who B --video-id dQw4w9WgXcQ` stands in for picking it; both return to it.
- **Song end.** `$J seek --who B --fraction 0.985`. Within 20 s both `videoId` change to the same new id and stay together 4 s later.
- **Song end with a queue.** `$J queue-add --who A --query "a-ha take on me"`, back to `dQw4w9WgXcQ`, then `$J seek --who B --fraction 0.985`. Both land on the queued id, not the autoplay pick.
- **Song end, autoplay off.** Turn off the Host's autoplay (setup, not the behavior under test): `$J eval --who A --js "document.querySelector('#automix').click()"`. Then `$J seek --who A --fraction 0.985`. Within 10 s `$J status --who A` shows `nowPlaying.playing: false, pos: 0`. `$J click --who B --control play` → both play, `$J drift` under 50 ms. Then `$J pick --who A --query "a-ha take on me"` → both on the picked id, playing.
- **Pick while the worker is slow.** `$J stall-worker --who A --ms 7000`, then at once `$J tap --who A --selector "ytmusic-player-queue-item >> nth=2 >> .left-items"` (a row of YTM's own queue). Record `getVideoData().video_id` every 20 ms with a read-only `eval` interval: it changes to the picked id and never back. A previous release went back to the old song after 2 s.
- **Song end with a busy page.** Queue empty in the Jam. `$J block-page --who A --ms 1200 --before 0.6`, then `$J seek --who A --fraction 0.965`. Note YTM's queue (`ytmusic-player-queue-item[selected]` and the row after it) before the end: both players land on that next row's song, not the one after it. A previous release skipped it every time.
- **Stuck Guest.** Fault injection on B: wrap `#movie_player.playVideo` so it does nothing until a trusted `pointerdown` on the page, then call `stopVideo()` (state 5). Within 6 s B's panel shows the toast (read `.toast` in `#ytm-jam-root`'s shadow root) and `console-B.log` has `still paused after start`; A keeps playing. `$J click --who B --control play` → B joins A's position and `nowPlaying.v` is unchanged (nobody was paused). Install the wrapper once per page: wrapping a wrapper breaks it.
- **Proof.** Probe JSON after each step and `$J shot --who A --name autoplay-A`.

## Gotchas

- `load` dispatches the same navigation the extension uses, so it is a stand-in for the user's click, not proof of `pick-*`.
- jamctl launches Chromium with `--autoplay-policy=no-user-gesture-required`, and Playwright gives every `eval` about 5 s of user activation, so Chrome's real autoplay block never happens here; `stuck-player` needs the fault injection above. Gate on a real `pointerdown`, not `navigator.userActivation.isActive`.
- The autoplay pick is whatever the Host's YouTube Music has next; do not assert a specific id.
