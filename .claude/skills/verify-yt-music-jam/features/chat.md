# Chat

Everyone in a Jam can send text and emoji messages in the Jam panel's Chat tab. Messages are end-to-end encrypted, show the sender's name in a per-person color with local HH:MM timestamps, notify with an unread badge and toast when Chat is not open, isolate keystrokes from YouTube Music shortcuts, and sync recent history (newest 200 messages) to anyone who joins or reconnects.

## Sub-features

- `chat-tabs` The Jam panel card switches between Queue, Chat and Lyrics tabs (`role=tablist` / `role=tab` / `role=tabpanel`), by click or with ←/→ on a focused tab.
- `chat-unread` When Chat is closed or hidden behind another tab, incoming messages from others increment the unread badge on the pill and on the Chat tab (shown as `99+` above 99) and show a `"<name>: <text>"` toast (truncated to 80 chars); opening Chat clears the badge; own messages never toast or count.
- `chat-literal` Messages up to 500 characters (text and emoji) render with `textContent` only, so HTML tags appear as literal text and consecutive messages by the same sender within 2 minutes group under one name.
- `chat-keys` No key pressed anywhere in the Jam panel (chat input, Send, tabs) reaches YouTube Music's or the Jam's shortcuts: `j`, `k`, `;`, `l`, `/`, space never pause, skip, seek or focus YTM search. Enter in the input sends; Space on a focused Send button sends.
- `chat-history` Joining or rejoining a live Jam receives earlier Chat messages in `(at, id)` order; ending or leaving a Jam clears Chat.

## How to get to it (user POV)

- Click the Jam pill at the bottom left to open the card, then click the **Chat** tab.
- Type in the input pinned at the bottom of the Chat panel and press **Enter** (or click **Send**).

## Driving it with jamctl

Preconditions: a live Jam from `start-join.md` with A playing `dQw4w9WgXcQ` and B joined with B's card closed.

- **Unread & toast.** `$J chat-send --who A --text "Halo sayang 👋"`. Within 3 s `$J chat-read --who B` shows `unread: 1` and a toast appears on B (`$J shot --who B --name chat-toast-B`). Open Chat on B with `$J panel --who B --open true --tab chat`; `$J chat-read --who B` shows `unread: 0`, `tab: "Chat"`, and the message under `"Ruth"`.
- **Length & literal HTML.** Send a 500-character message and `"<b>not bold</b>"` from B via `$J chat-send`. `$J chat-read --who A` shows both texts verbatim with no HTML parsing.
- **Keyboard isolation.** Record `$J probe`, then `$J chat-send --who B --text "j k ; l / jjj"` (the spaces are typed too). Type `x` into the input with `$J panel-key --who B --target input --key x`, then `$J panel-key --who B --target send --key " "`: A's chat gains a message `x`. Then `$J panel-key --who B --target tab-chat --key ArrowLeft` selects Queue. Four seconds after the first probe, `$J probe` shows the same `videoId`, `paused: false`, and normal position advance on both A and B.
- **History sync.** `$J leave --who B`, send another message from A, then `$J join --code <code> --name Sari`. Open Chat on B and check `$J chat-read --who B` lists all earlier messages in order.
- **Proof.** `$J shot --who A --name chat-panel-A` and `$J shot --who B --name chat-panel-B` with both Chat tabs open.

## Gotchas

- `chat-read` never changes which tab or card state is open, so you can check `unread` before opening Chat.
- Toasts auto-dismiss after a few seconds; take the toast screenshot right after sending.
- Chat history is kept in memory and in `chrome.storage.session` (key `jamChat`) only for the lifetime of the Jam; leaving or ending a Jam clears it.
- Messages stamped more than 13 h from the shared clock are dropped as invalid.
