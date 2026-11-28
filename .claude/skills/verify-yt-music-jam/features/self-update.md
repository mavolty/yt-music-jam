# Self-update

An unpacked install updates itself from GitHub. The extension compares the git hash of each of its own files with `extension/` on the `jam` branch; when they differ, the toolbar icon shows ↑ and the popup offers Update. Updating writes the changed files into the folder Chrome loaded the extension from, restarts the extension and reloads open YouTube Music tabs.

## Sub-features

- `upd-detect` Every 6 h (and when the popup opens, at most every 10 min) the extension checks GitHub; a difference shows the ↑ badge and the popup banner "A new version is ready." with an Update button.
- `upd-page` Update opens a page listing the changed files, with first-time steps, and a warning when you are in a Jam (the Host's Jam ends; a Guest rejoins with the same code).
- `upd-first` First update: Update now → pick the extension folder in the system dialog → Allow editing. The files are written, the extension restarts, YouTube Music tabs reload.
- `upd-wrong-folder` Picking a folder that is not the loaded extension is refused with an error naming it; nothing is written.
- `upd-copy` Picking an identical copy of the extension (same files, but not the folder Chrome loaded) is caught after writing: the copy is written, the loaded extension is untouched, the remembered folder is forgotten and the page asks for the right one.
- `upd-again` Later updates reuse the remembered folder. After a restart Chrome asks once; "Allow on every visit" makes every later update one click.
- `upd-current` With nothing to update, the badge clears and the page says "You have the latest version."
- `upd-offline` A failed check (offline, GitHub rate limit) keeps the last answer, so a known update stays visible; the page explains a rate limit in words.
- `upd-jam` Updating during a Jam leaves it properly first (a Host ends it for everyone at once).

## How to get to it (user POV)

- Toolbar ↑ badge → popup → **Update**.
- Or open `chrome-extension://<id>/update.html` directly.

## Driving it with jamctl

jamctl's profiles cannot open the real folder dialog, so this feature has its own driver, `scripts/update-drive.mjs`, which runs headed Chromium on an X display and types into the real GTK dialog and Chrome's prompts with XTest (`scripts/xtype.py`), screenshotting the screen with `scripts/xshot.py`.

Preconditions: `xvfb-run` and `libXtst` on the machine; the branch under test is pushed (the extension reads GitHub, not this checkout).

- **Whole flow.** `xvfb-run -a -s "-screen 0 1280x900x24" .claude/skills/verify-yt-music-jam/scripts/update-drive.mjs --branch <pushed branch>` (omit `--branch` for `jam`). It copies `extension/` to a scratch install, makes three files older (manifest.json included), and checks in order: banner and ↑ badge, "3 files changed", a decoy folder refused and left untouched, an identical copy caught after writing with the loaded folder untouched, the real folder updated (extension restarts, YouTube Music tab reloads, files byte-equal to GitHub), state `current` with the badge cleared, no banner and "latest version" after, the "Allow on every visit" hint, a second update with one Allow and no picker, and a third update with exactly one click. Expect `16/16 checks passed`.
- **Proof.** Screenshots of the picker, both edit prompts, the refusal, the second-update prompt and the current state land in `artifacts/verify/update-<run>/`; the scratch install and profile are deleted.

## Gotchas

- The test profile must start with Developer mode on (the driver writes it into Preferences). Without it Chrome disables an unpacked extension as soon as it reloads itself; real installs always have it on because Load unpacked requires it.
- Return in the GTK path box cancels the dialog; the driver clicks Open and Allow at fixed positions for a 1280x900 screen with the window at 0,0. A different screen size moves the buttons.
- GitHub's API allows 60 unauthenticated requests per hour per IP; each check uses two. Running the driver many times in a row can hit that limit and show "Could not check for updates".
- `upd-offline` and `upd-jam` are not driven by the script; check them by reading `refreshUpdate` and the `reload-after-update` handler in background.js, or by hand.
- Chrome's remembered-folders prompt grows one row per granted folder; the driver's Allow-on-every-visit click assumes the 3 folders it grants.
- Files deleted upstream are not deleted locally, and a release that adds a subfolder under `extension/` is refused with "reinstall it by hand".
