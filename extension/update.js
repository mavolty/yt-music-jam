import { checkForUpdate, downloadChanged, forgetFolder, isThisExtension, landed, savedFolder, saveFolder, writeFiles } from './updater.js';

const $ = id => document.getElementById(id);
let update = null;
let mustPick = false;

function fail(message) {
  $('status').textContent = `A new version is ready (${update.changed.length} file${update.changed.length === 1 ? '' : 's'} changed).`;
  $('error').textContent = message;
  $('go').disabled = false;
}

async function show() {
  try {
    update = await checkForUpdate();
  } catch (error) {
    $('status').textContent = `Could not check for updates. ${error.message}`;
    return;
  }
  if (update.state === 'current') {
    $('status').textContent = 'You have the latest version.';
    $('status').classList.add('ok');
    return;
  }
  $('status').textContent = `A new version is ready (${update.changed.length} file${update.changed.length === 1 ? '' : 's'} changed).`;
  $('files').replaceChildren(...update.changed.map(file => Object.assign(document.createElement('li'), { textContent: file.name })));
  $('files').hidden = false;
  const known = Boolean(await savedFolder().catch(() => null));
  $('first').hidden = known;
  $('again').hidden = !known;
  $('go').hidden = false;
  const jam = await chrome.runtime.sendMessage({ type: 'status' }).catch(() => null);
  if (['connecting', 'live', 'reconnecting'].includes(jam?.status)) {
    $('jam').textContent = jam.role === 'host'
      ? `Updating restarts the extension and ends your Jam ${jam.code} for everyone. Start a new one after.`
      : `Updating restarts the extension and takes you out of Jam ${jam.code}. Join it again with the same code after.`;
    $('jam').hidden = false;
  }
}

// Called from the button's click, so the folder picker and the permission
// prompt both have the user gesture they need. Only one of them can use it,
// hence a second click when a remembered folder lost its permission.
async function folder() {
  let dir = mustPick ? null : await savedFolder().catch(() => null);
  if (dir) {
    const granted = await dir.queryPermission({ mode: 'readwrite' }).then(p => p === 'granted' || dir.requestPermission({ mode: 'readwrite' }).then(q => q === 'granted')).catch(() => false);
    if (!granted) {
      mustPick = true;
      throw new Error('Chrome needs permission to edit the extension folder. Click Update now and pick the folder again.');
    }
  }
  if (!dir) dir = await window.showDirectoryPicker({ id: 'ytm-jam-extension', mode: 'readwrite' });
  if (!(await isThisExtension(dir))) {
    mustPick = true;
    throw new Error(`"${dir.name}" is not the folder Chrome loaded YT Music Jam from. Pick the folder shown under YT Music Jam in chrome://extensions.`);
  }
  await saveFolder(dir);
  mustPick = false;
  return dir;
}

$('go').addEventListener('click', async () => {
  $('go').disabled = true;
  $('error').textContent = '';
  try {
    const dir = await folder();
    $('status').textContent = 'Downloading…';
    const files = await downloadChanged(update.changed);
    $('status').textContent = 'Installing…';
    await writeFiles(dir, files);
    if (!(await landed(update.changed))) {
      await forgetFolder();
      mustPick = true;
      throw new Error(`"${dir.name}" is a copy of the extension, not the folder Chrome runs it from. Click Update now and pick the folder shown under YT Music Jam in chrome://extensions.`);
    }
    $('status').textContent = 'Updated. Restarting YT Music Jam and your YouTube Music tabs…';
    await chrome.runtime.sendMessage({ type: 'reload-after-update' });
  } catch (error) {
    if (error.name === 'AbortError') return fail('Nothing changed: no folder was picked, or Chrome was not allowed to edit it.');
    fail(error.message);
  }
});

show();
