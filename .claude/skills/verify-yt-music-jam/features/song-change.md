# Picking songs and autoplay

Clicking any song in YouTube Music while in a Jam switches everyone to that song. When a song ends and the Jam queue is empty, the Host's YouTube Music autoplay picks the next song and everyone moves to it together.

## Sub-features

- `pick-guest` A Guest clicking a song title switches the Host too, and it sticks.
- `pick-host` Same from the Host.
- `auto-end` At song end with an empty queue, both land on the same next song chosen by the Host.
- `auto-queue` At song end with a non-empty queue, the queue head plays instead.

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
- **Proof.** Probe JSON after each step and `$J shot --who A --name autoplay-A`.

## Gotchas

- `load` dispatches the same navigation the extension uses, so it is a stand-in for the user's click, not proof of `pick-*`.
- The autoplay pick is whatever the Host's YouTube Music has next; do not assert a specific id.
