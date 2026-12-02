# Jam queue

"Add to queue" and "Play next" in any YouTube Music song menu put the song into the shared Jam queue instead of the person's own YouTube Music queue. The Jam panel (bottom left pill → card) shows Now playing and the queue with who added each song; anyone can play a queued song now or remove it, and Next plays the head of the queue.

## Sub-features

- `q-add` "Add to queue" appends the song for everyone, with a toast "Added to your Jam queue".
- `q-next` "Play next" puts the song at the head, toast "Playing next in your Jam".
- `q-panel` Both panels list the song with "you added" / "<name> added".
- `q-advance` Next (button or key) plays the queue head on both and removes it from the queue.
- `q-jump` The ▶ button on a queued song plays it now for everyone.
- `q-remove` The ✕ button removes it for everyone.
- `q-named` A song added from any menu, by ⋮ or right-click, on search, Home shelves or the player page's Up next, shows its own title and artist on both. (Right-click once showed "Unknown song": YTM anchors that menu to a floating point, not the row.)
- `q-drag` Dragging a queued row to another place reorders the queue for everyone; Alt+↑ / Alt+↓ on a focused row moves it one place and keeps focus on it.
- `q-not-single` Adding an album or playlist shows "Only single songs can go in the Jam queue for now."

## How to get to it (user POV)

- Hover a song row (search results, home shelves, "Up next") → ⋮ menu → "Add to queue" / "Play next".
- Or right-click a song row → "Add to queue" / "Play next".
- Click the Jam pill at the bottom left to open the card; ▶ and ✕ on each queued row; drag a row, or Tab to it and press Alt+↑ / Alt+↓.

## Driving it with jamctl

Preconditions: a live Jam from `start-join.md`.

- **Add.** `$J queue-add --who B --query "a-ha take on me"` → `{ queued: <id> }`. Within 5 s `$J panel --who A --open true` lists one queue item; same on B. `panel` returns titles only; read the "added" label with `$J eval --who A --js "document.querySelector('#ytm-jam-root').shadowRoot.querySelector('.queue li .a b').textContent"` → `Sari added` (and `you added` on B).
- **Play next.** `$J queue-add --who A --query "abba gimme gimme gimme" --next true`. Panels list it first.
- **Advance.** `$J click --who A --control next`. Within 10 s both `videoId` equal the first queued id; 5 s later still; panel queue shrank by one.
- **Jump.** Queue two songs, then `$J queue-act --who B --index 1 --action play`. Both `videoId` switch to that song within 10 s and the panel no longer lists it.
- **Remove.** `$J queue-act --who A --index 0 --action remove`. Within 3 s both panels list one item fewer.
- **Named from any surface.** On the player page (A is there after `up`): `$J menu-add --who B --selector "ytmusic-player-queue-item" --nth 3 --right true`; after a search: `$J menu-add --who A --selector "ytmusic-shelf-renderer ytmusic-responsive-list-item-renderer" --nth 1 --right true`. `menu-add` returns the row's own text; within 3 s both panels list that title, never "Unknown song".
- **Drag.** With three queued: `$J queue-drag --who A --from 2 --to 0` (mouse) and `$J queue-drag --who B --from 2 --to 0 --keys true` (Alt+↑). Each returns `before`/`after` titles on the acting side; within 2 s `$J panel` on the other side lists the same order. Dropping on the row just below the dragged one is no move.
- **Proof.** `$J shot --who A --name queue-panel-A` with the card open, and probe JSON after advance.

## Gotchas

- `queue-add` navigates the profile to a search page; the Jam keeps playing in the player bar.
- Search results change over time; trust the returned `queued` id, not the query text.
- The ⋮ menu only appears on hover; jamctl hovers first.
- Every key pressed inside the panel is stopped at window capture so YTM's shortcuts never see it (B05); a key handled in the panel must be handled from that guard in content.js, not from a listener inside the panel.
- `queue-add` always picks a single song from a songs-filtered search, so `q-not-single` (album or playlist rows) has no jamctl command; report it as not driven unless done by hand with `HEADED=1`.
