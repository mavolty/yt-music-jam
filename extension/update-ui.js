// Self-updater page state machine and pure view derivation.
//
// Keeps the update page's lifecycle and copy derived from one machine state so
// `needPick` never diverges from the shown instructions and double-clicking
// Update now cannot start a second install.
import './machine.js';

const machine = globalThis.ytmJamMachine;

export const UPDATE_UI_TABLE = {
  checking: { current: 'upToDate', available: 'ready', fail: 'checkFailed' },
  upToDate: {},
  checkFailed: {},
  ready: { start: 'picking' },
  picking: { ok: 'downloading', fail: 'failed' },
  downloading: { ok: 'installing', fail: 'failed' },
  installing: { ok: 'verifying', fail: 'failed' },
  verifying: { ok: 'restarting', fail: 'failed' },
  restarting: {},
  failed: { start: 'picking' }
};

function readyText(update) {
  const n = update.changed.length;
  return `A new version is ready (${n} file${n === 1 ? '' : 's'} changed).`;
}

function jamWarning(jam) {
  if (!['connecting', 'live', 'reconnecting'].includes(jam?.status)) return '';
  return jam.role === 'host'
    ? `Updating restarts the extension and ends your Jam ${jam.code} for everyone. Start a new one after.`
    : `Updating restarts the extension and takes you out of Jam ${jam.code}. Join it again with the same code after.`;
}

export function viewOf(state, data = {}) {
  const hasUpdate = state === 'ready' || state === 'picking' || state === 'downloading'
    || state === 'installing' || state === 'verifying' || state === 'restarting' || state === 'failed';
  const statusText = state === 'checking' ? 'Checking for a new version…'
    : state === 'checkFailed' ? `Could not check for updates. ${data.error}`
    : state === 'upToDate' ? 'You have the latest version.'
    : state === 'downloading' ? 'Downloading…'
    : state === 'installing' ? 'Installing…'
    : state === 'verifying' ? 'Verifying…'
    : state === 'restarting' ? 'Updated. Restarting YT Music Jam and your YouTube Music tabs…'
    : readyText(data.update);
  const jamText = hasUpdate ? jamWarning(data.jam) : '';
  const needPick = Boolean(data.needPick);
  return {
    statusText,
    statusOk: state === 'upToDate',
    files: hasUpdate ? data.update.changed.map(file => file.name) : [],
    filesHidden: !hasUpdate,
    jamText,
    jamHidden: !jamText,
    firstHidden: !hasUpdate || !needPick,
    againHidden: !hasUpdate || needPick,
    goHidden: !hasUpdate,
    goDisabled: state !== 'ready' && state !== 'failed',
    errorText: state === 'failed' ? data.error : ''
  };
}

export function createUpdateUi({
  checkForUpdate,
  downloadChanged,
  forgetFolder,
  isThisExtension,
  landed,
  savedFolder,
  saveFolder,
  writeFiles,
  pickDirectory,
  getJamStatus,
  reloadAfterUpdate,
  onRender
}) {
  const ui = machine('update-ui', 'checking', UPDATE_UI_TABLE);

  function render() {
    const view = viewOf(ui.state, ui.data);
    onRender?.(view, ui.state, ui.data);
    return view;
  }

  function transition(event, data = {}) {
    if (!ui.go(event, data)) return false;
    render();
    return true;
  }

  async function show() {
    render();
    let update;
    try {
      update = await checkForUpdate();
    } catch (error) {
      transition('fail', { error: error?.message || String(error) });
      return;
    }
    if (update.state === 'current') {
      transition('current');
      return;
    }
    const [known, jam] = await Promise.all([
      savedFolder().catch(() => null),
      getJamStatus().catch(() => null)
    ]);
    transition('available', { update, needPick: !known, jam });
  }

  // Called from the button's click, so the folder picker and the permission
  // prompt both have the user gesture they need. Only one of them can use it,
  // hence a second click when a remembered folder lost its permission.
  async function start() {
    if (!ui.accepts('start')) return;
    const { update, jam } = ui.data;
    let needPick = Boolean(ui.data.needPick);
    transition('start', { update, needPick, jam });
    try {
      let dir = needPick ? null : await savedFolder().catch(() => null);
      if (dir) {
        const granted = await dir.queryPermission({ mode: 'readwrite' })
          .then(p => p === 'granted' || dir.requestPermission({ mode: 'readwrite' }).then(q => q === 'granted'))
          .catch(() => false);
        if (!granted) {
          needPick = true;
          throw new Error('Chrome needs permission to edit the extension folder. Click Update now and pick the folder again.');
        }
      }
      if (!dir) {
        needPick = true;
        dir = await pickDirectory();
      }
      if (!(await isThisExtension(dir))) {
        needPick = true;
        throw new Error(`"${dir.name}" is not the folder Chrome loaded YT Music Jam from. Pick the folder shown under YT Music Jam in chrome://extensions.`);
      }
      await saveFolder(dir);
      needPick = false;
      transition('ok', { update, needPick, jam });

      const files = await downloadChanged(update.changed);
      transition('ok', { update, needPick, jam });

      await writeFiles(dir, files);
      transition('ok', { update, needPick, jam });

      if (!(await landed(update.changed))) {
        await forgetFolder();
        needPick = true;
        throw new Error(`"${dir.name}" is a copy of the extension, not the folder Chrome runs it from. Click Update now and pick the folder shown under YT Music Jam in chrome://extensions.`);
      }
      transition('ok', { update, needPick, jam });
      await Promise.resolve(reloadAfterUpdate()).catch(() => {});
    } catch (error) {
      const message = error?.name === 'AbortError'
        ? 'Nothing changed: no folder was picked, or Chrome was not allowed to edit it.'
        : (error?.message || String(error));
      transition('fail', { update, needPick, jam, error: message });
    }
  }

  return {
    show,
    start,
    get state() { return ui.state; },
    get data() { return ui.data; },
    get view() { return viewOf(ui.state, ui.data); }
  };
}
