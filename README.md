# YT Music Jam

Listen to YouTube Music together, in sync, like Spotify Jam. Up to 8 people use desktop Chrome on music.youtube.com, each with their own Premium account.

- One person starts a Jam and shares a 6 character code. The others type it in.
- Everyone controls everything: play, pause, seek, next, previous, picking a song. This works on both of YouTube Music's player bars (the classic one and the newer miniplayer).
- Previous within the first 3 s of a song goes back to the song the Jam played before; later it restarts the song.
- "Add to queue" and "Play next" put songs in a shared Jam queue, showing who added them. It works from the ⋮ button or a right-click, on any list, shelf or the player page's Up next.
- Drag a queued song to reorder the queue for everyone, or focus it and press Alt+↑ / Alt+↓. Everyone in the Jam needs this version: an older one keeps its own order and ignores drags.
- When the queue is empty, the host's autoplay picks the next song. If the host's autoplay is off, the Jam stops at the start of the song, and anyone's Play starts it again for everyone.
- The Jam panel has a Chat tab and a Lyrics tab with lyrics highlighted line by line as the song plays.
- When the host ends the Jam or is gone for 30 s, the Jam ends for everyone.

Terms are defined in [GLOSSARY.md](GLOSSARY.md).

## How it works

```
music.youtube.com tab                         Cloudflare
┌──────────────────────────┐   port   ┌──────────────┐  wss  ┌─────────────────────┐
│ page.js (main world)     │◄───────► │ background.js│◄────► │ relay/worker.js     │
│  drives YTM's player     │ content  │  Jam session │       │ Durable Object/room │
│ content.js (isolated)    │   .js    │  clock, crypto│      │ forwards, clock ping│
│  bridge + Jam panel      │          └──────────────┘       └─────────────────────┘
└──────────────────────────┘
```

- **No echo loops.** User intent is read only from input: player bar buttons, keyboard shortcuts, media keys, the progress bar, YTM's song navigator and the queue menus. A change applied from your partner never produces an intent, so it can't bounce back.
- **Shared state merges without a leader.** Playback is last-writer-wins on `(version, peer)`, and carries the last 20 songs played before it, so Previous and Now playing can never disagree. Queue items are keyed by id with removals kept as tombstones; each item's place is its own last-writer-wins register, so two people dragging at once settle on one order, and a title found later (by asking YouTube Music when a menu gave none) only ever fills in. Every change sends the whole state, so late or duplicate messages are harmless. This is what fixes "next goes back".
- **Chat** messages travel as their own encrypted frames, not inside the state. Each browser keeps the newest 200 and resends them when someone joins or reconnects.
- **Lyrics** come from [LRCLIB](https://lrclib.net) and YouTube Music itself, in this order: LRCLIB synced lyrics of the same length, YouTube Music's timed lyrics, LRCLIB synced lyrics of another version (marked "Timing approximate", with −/+ buttons that shift it for the whole Jam), YouTube Music's plain lyrics, LRCLIB plain lyrics. The highlight reads your player's position every frame, so it follows pause, seek and sync corrections. Each browser sends the song's title, artist and length to lrclib.net; nothing else leaves the Jam.
- **Sync.** Both browsers measure their offset to the relay clock. Every playback change carries the server time it takes effect, and starts wait for that moment. Small drift is corrected by nudging playback speed up to ±5%, with pitch preserved. Gaps over 200 ms trigger a seek, and the extension learns how far ahead to seek on your machine.
- **Connections heal.** Every frame from the relay counts as a sign of life; with pongs every 5 s, 15 s of silence means the connection died without anyone noticing (a dropped Wi-Fi path), so the extension reconnects and catches up. Large states go out in pieces so a long queue never passes the relay's 64 KB frame limit.
- **End to end encrypted.** AES-GCM with a key derived from the code. The relay only sees ciphertext.

## Install

1. Download [the latest version](https://github.com/mavolty/yt-music-jam/archive/refs/heads/jam.zip) and unzip it somewhere it can stay (not a folder that gets cleaned up).
2. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and pick the `extension` folder inside it.

### Updating

The extension checks GitHub every few hours. When a new version is out, its toolbar icon shows ↑:

1. Click the icon, then **Update**.
2. The first time, pick the same `extension` folder you loaded and click **Allow**. If Chrome asks again after a restart, choose **Allow on every visit**.

From then on an update is one click. The extension restarts and your YouTube Music tabs reload; if you were in a Jam, rejoin it (a Host starts a new one).

## Relay

The relay is live at `https://yt-music-together.saddamh2403.workers.dev` (already set in `extension/config.js`). To redeploy after changing `relay/worker.js`:

```sh
npm install
CLOUDFLARE_API_TOKEN=... npm run deploy   # token from the "Edit Cloudflare Workers" template
```

## Use

1. Open music.youtube.com and play something.
2. Click the extension, type your name and click **Start a Jam**. Send the code to your partner.
3. Your partner opens music.youtube.com, clicks the extension, types their name and the code, then clicks **Join**.
4. The panel at the bottom left shows who you're jamming with. Click it for the shared queue, the chat and the lyrics.

## Test

```sh
npm test             # property tests: every fixed bug, over simulated Jams of 2-8 people (~30 s)
npm run prove        # z3 proofs of the merge, clock and bound invariants
npm run explore -- 3000 42   # 3000 random Jams, tallying any broken invariant
```

`npm test` runs the real `background.js`, `page.js` and relay on virtual time against a fake YouTube Music that reproduces the player's quirks seen live, with random clocks, networks, worker restarts and people. See [test/README.md](test/README.md) for the invariants, the bug-to-property table and the proofs.

End to end, with two Chromium profiles, a local relay and the real YouTube Music:

```sh
npm run relay        # local relay on :8797, in another terminal
npm run e2e          # TRACE=1 prints drift traces, HEADED=1 shows the browsers
node e2e/screens.mjs <dir>   # screenshots of the popup and panel
```

For driving a live pair step by step (both player bars, chat, lyrics), use the verification skill in [.claude/skills/verify-yt-music-jam](.claude/skills/verify-yt-music-jam/SKILL.md). Its `jamctl` script starts a relay and two browsers and keeps screenshots and logs under `artifacts/verify/`. `node .claude/skills/verify-yt-music-jam/scripts/lyrics-check.mjs` checks the lyrics source order offline.

The test profiles are logged out, so the tests strip ads from player responses to behave like Premium. On a datacenter IP, YouTube's bot check may let only one video stream. Song changes are still checked by videoId.

## Known limits

- Desktop Chrome only. The YouTube Music mobile app can't run extensions.
- Only single songs can go in the Jam queue, not albums or playlists.
- Lyrics show only during a Jam. YouTube Music's own timed lyrics appear only for some songs and may need you to be signed in; LRCLIB covers most songs, including many Indonesian ones.
- Sync is measured at the player. Bluetooth headphones add their own delay (often 100–250 ms), so if one of you uses wired and the other Bluetooth, you may hear an offset.
