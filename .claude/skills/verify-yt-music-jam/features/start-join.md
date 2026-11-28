# Start, join and end a Jam

A person starts a Jam from the extension popup and gets a 6-character code; others type the code to join. Everyone sees who is in the Jam, the Guest's player jumps to what the Host is playing, and when the Host ends the Jam it ends for everyone.

## Sub-features

- `jam-start` Host clicks "Start a Jam" and sees a 6-character code and "Waiting for your partner".
- `jam-join` Guest enters name and code, clicks Join; both popups and both Jam panels show each other's name.
- `jam-adopt` On join, the Guest's player loads the Host's song at the Host's position and plays in sync.
- `jam-bad-code` A code nobody started shows "No Jam uses that code".
- `jam-leave` A Guest's "Leave Jam" ends the Jam only for them.
- `jam-end` The Host's "End Jam for everyone" shows "Jam ended" / "The host ended the Jam." for the Guest.

## How to get to it (user POV)

- Toolbar icon → popup → name → "Start a Jam".
- Toolbar icon → popup → name + "Got a code?" → "Join".
- Popup while in a Jam → "Leave Jam" (Guest) or "End Jam for everyone" (Host).

## Driving it with jamctl

Preconditions: baseline; A playing `dQw4w9WgXcQ` (`$J eval --who A --js "document.querySelector('#movie_player').playVideo()"` stands in for the user pressing play before the Jam exists).

- **Start.** `$J start --name Ruth`. Output `code` matches `^[A-Z0-9]{6}$`; `status.status` is `live`.
- **Join.** `$J join --code <code> --name Sari`. Output `partners` is `["Ruth"]`; `$J status --who A` shows `partners` `["Sari"]`.
- **Adopt.** Wait 5 s, `$J probe`. B's `videoId` equals A's, both `paused: false`, panel label `Jamming with …` on both. `$J drift` median under 50 ms.
- **Bad code.** On a fresh pair, `$J join --code ZZZZZZ`. Status `ended` with `endedReason` `missing`.
- **Guest leave.** On a fresh Jam, `$J leave --who B`. B's status is `idle`; `$J status --who A` stays `live` with `partners` `[]`.
- **End.** `$J leave --who A`. Within 5 s `$J status --who B` is `ended` with `endedReason` `ended`, and B's panel stays visible with label "Jam ended" and "Playback is yours again" until B presses Done in the popup.
- **Proof.** `$J shot --who A --name join-popup-A --popup true`, `$J shot --who B --name join-page-B`.

## Gotchas

- The popup is opened as a tab (`chrome-extension://<id>/popup.html`), not the toolbar bubble; behavior is the same.
- `start` and `join` first bring the popup back to its idle view like a user would: Done on the ended view, Leave / End Jam on the live view. So `start` on a Host that is in a Jam ends that Jam for everyone, and each `start` gives a new code.
- A Jam ends 30 s after the Host disconnects, not instantly; closing A's page is not the same as "End Jam for everyone".
- The relay also refuses `expired` (12 h limit), `taken` and `full` (9th person); the popup shows a sentence for each. They are not reachable in a normal run; report them as not driven.
