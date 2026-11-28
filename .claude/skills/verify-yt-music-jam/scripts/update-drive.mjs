#!/usr/bin/env node
// Drives the extension's self-update the way a user does, against real
// GitHub: popup banner → Update page → folder picker (the real GTK dialog,
// typed into with XTest) → Chrome's "edit files" prompt → files on disk →
// extension and YouTube Music tab reload. Needs an X display:
//
//   xvfb-run -a -s "-screen 0 1280x900x24" .claude/skills/verify-yt-music-jam/scripts/update-drive.mjs [--branch feat/x]
//
// --branch is the GitHub branch to update from (default jam); it must be
// pushed, because the extension reads GitHub, not this checkout.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, appendFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../../..');
const branch = process.argv.includes('--branch') ? process.argv[process.argv.indexOf('--branch') + 1] : 'jam';
const runId = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
const evidence = join(REPO, 'artifacts', 'verify', `update-${runId}`);
const install = join(evidence, 'install', 'extension'); // the folder the "user" loaded
const decoy = join(evidence, 'install', 'not-the-extension');
const copy = join(evidence, 'install', 'copy-of-extension'); // identical files, but not what Chrome loaded
const sleep = ms => new Promise(r => setTimeout(r, ms));
const keys = (...k) => execFileSync('python3', [join(HERE, 'xtype.py'), ...k]);
const shot = name => execFileSync('python3', [join(HERE, 'xshot.py'), join(evidence, `${name}.png`)]);
const blob = path => { const b = readFileSync(path); return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex'); };
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };

if (!process.env.DISPLAY) throw new Error('No X display. Run under xvfb-run (see the header of this file).');
mkdirSync(decoy, { recursive: true });
writeFileSync(join(decoy, 'manifest.json'), '{"name":"something else"}');
cpSync(join(REPO, 'extension'), install, { recursive: true });
// Make the install older than GitHub: three files differ, the manifest too.
appendFileSync(join(install, 'popup.css'), '\n/* older build */\n');
appendFileSync(join(install, 'config.js'), '\n// older build\n');
writeFileSync(join(install, 'manifest.json'), readFileSync(join(install, 'manifest.json'), 'utf8').replace('"description": "', '"description": "Older build. '));
const stale = ['popup.css', 'config.js', 'manifest.json'];
cpSync(install, copy, { recursive: true });
const decoyBefore = readFileSync(join(decoy, 'manifest.json'), 'utf8');

// Type a path into the GTK folder picker, click Open, then Allow on Chrome's
// "edit files" prompt. Return in GTK's path box cancels the dialog, so the
// buttons are clicked; their positions hold for a 1280x900 window at 0,0.
const OPEN_BUTTON = '1074,798';
const ALLOW_BUTTON = '786,192';
// Chrome's prompt for remembered folders after a restart lists every folder
// granted so far (here 3), one 34 px row each, above its buttons.
const ALLOW_EVERY_VISIT = `280,${349 + 34}`;
async function pickFolder(path) {
  const label = path === install ? 'install' : path === copy ? 'copy' : 'decoy';
  await sleep(2500);
  keys('key:ctrl+l', 'sleep:0.6', path, 'sleep:0.8');
  shot(`picker-${label}`);
  keys(`click:${OPEN_BUTTON}`, 'sleep:2');
  shot(`edit-prompt-${label}`);
  keys(`click:${ALLOW_BUTTON}`, 'sleep:1.5');
}

// A real install has Developer mode on (Load unpacked needs it). Without it
// Chrome disables an unpacked extension the moment it reloads itself.
mkdirSync(join(evidence, 'profile', 'Default'), { recursive: true });
writeFileSync(join(evidence, 'profile', 'Default', 'Preferences'), JSON.stringify({ extensions: { ui: { developer_mode: true } } }));
const context = await chromium.launchPersistentContext(join(evidence, 'profile'), {
  channel: 'chromium', headless: false, viewport: null,
  args: [`--disable-extensions-except=${install}`, `--load-extension=${install}`, '--window-size=1280,900', '--window-position=0,0', '--mute-audio']
});
try {
  let worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  if (branch !== 'jam') await worker.evaluate(b => chrome.storage.local.set({ updateBranch: b }), branch);
  const ytm = context.pages()[0] || await context.newPage();
  await ytm.goto('https://music.youtube.com/');
  await ytm.waitForSelector('ytmusic-app');

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await popup.locator('#update:not([hidden])').waitFor({ timeout: 20000 });
  check('popup shows the update banner', true);
  check('toolbar badge shows the arrow', await worker.evaluate(() => chrome.action.getBadgeText({})) === '↑');

  const [page] = await Promise.all([context.waitForEvent('page'), popup.click('#update-go')]);
  await page.waitForSelector('#go:not([hidden])', { timeout: 20000 });
  const status = await page.locator('#status').innerText();
  check('update page lists the changed files', /3 files changed/.test(status), status);

  // Wrong folder first: refused, nothing written.
  await page.click('#go');
  await pickFolder(decoy);
  await page.waitForFunction(() => document.getElementById('error').textContent, null, { timeout: 10000 });
  const refusal = await page.locator('#error').innerText();
  check('a folder that is not the extension is refused', /not the folder/.test(refusal), refusal);
  check('and nothing was written there', readFileSync(join(decoy, 'manifest.json'), 'utf8') === decoyBefore);
  shot('refused');

  // An identical copy passes the manifest check but is not what Chrome runs:
  // caught after writing, the folder is forgotten, the extension untouched.
  await page.click('#go');
  await pickFolder(copy);
  await page.waitForFunction(() => /copy of the extension/.test(document.getElementById('error').textContent), null, { timeout: 20000 });
  check('an identical copy is caught after writing', true, await page.locator('#error').innerText());
  check('and the loaded folder is unchanged', blob(join(install, 'popup.css')) !== blob(join(REPO, 'extension', 'popup.css')));
  shot('copy-refused');

  // Right folder: files written, extension and YouTube Music reload.
  const ytmReloaded = ytm.waitForEvent('load', { timeout: 30000 });
  const newWorker = context.waitForEvent('serviceworker', { timeout: 30000 });
  await page.click('#go');
  await pickFolder(install);
  worker = await newWorker;
  check('extension restarted after the update', Boolean(worker));
  await ytmReloaded;
  check('YouTube Music tab reloaded', true);
  const want = Object.fromEntries(stale.map(f => [f, blob(join(REPO, 'extension', f))]));
  check('stale files now match GitHub', stale.every(f => blob(join(install, f)) === want[f]), stale.join(', '));

  const after = await worker.evaluate(async () => {
    for (let i = 0; i < 40; i++) {
      const { update } = await chrome.storage.local.get('update');
      if (update?.state === 'current') return { update, badge: await chrome.action.getBadgeText({}) };
      await new Promise(r => setTimeout(r, 500));
    }
    return { update: (await chrome.storage.local.get('update')).update, badge: await chrome.action.getBadgeText({}) };
  });
  check('extension now reports current and clears the badge', after.update?.state === 'current' && after.badge === '', JSON.stringify(after));
  const popup2 = await context.newPage();
  await popup2.goto(`chrome-extension://${id}/popup.html`);
  check('popup has no banner after updating', await popup2.locator('#update').isHidden());
  const page2 = await context.newPage();
  await page2.goto(`chrome-extension://${id}/update.html`);
  await page2.waitForFunction(() => /latest version/.test(document.getElementById('status').textContent), null, { timeout: 20000 });
  check('update page says it is current', true);
  shot('current');

  // Next release: the folder is remembered, so no picker. After the restart
  // Chrome asks once more; "Allow on every visit" makes later updates one click.
  appendFileSync(join(install, 'popup.css'), '\n/* older again */\n');
  await page2.reload();
  await page2.waitForSelector('#go:not([hidden])', { timeout: 20000 });
  check('later updates explain "Allow on every visit"', await page2.locator('#again').isVisible());
  let restarted = context.waitForEvent('serviceworker', { timeout: 30000 });
  await page2.click('#go');
  await sleep(2500);
  shot('second-update-prompt');
  keys(`click:${ALLOW_EVERY_VISIT}`);
  await restarted;
  check('second update: no folder picker, one Allow', blob(join(install, 'popup.css')) === want['popup.css']);

  appendFileSync(join(install, 'popup.css'), '\n/* older a third time */\n');
  const page3 = await context.newPage();
  await page3.goto(`chrome-extension://${id}/update.html`);
  await page3.waitForSelector('#go:not([hidden])', { timeout: 20000 });
  restarted = context.waitForEvent('serviceworker', { timeout: 30000 });
  await page3.click('#go');
  await restarted;
  check('third update: exactly one click', blob(join(install, 'popup.css')) === want['popup.css']);
} finally {
  await context.close();
  rmSync(join(evidence, 'profile'), { recursive: true, force: true });
  rmSync(join(evidence, 'install'), { recursive: true, force: true });
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} checks passed; screenshots in ${evidence}`);
  process.exitCode = passed === results.length && results.length ? 0 : 1;
}
