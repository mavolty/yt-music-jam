import { checkForUpdate, downloadChanged, forgetFolder, isThisExtension, landed, savedFolder, saveFolder, writeFiles } from './updater.js';
import { createUpdateUi } from './update-ui.js';

const $ = id => document.getElementById(id);
let renderedFiles = '';

function applyView(view) {
  $('status').textContent = view.statusText;
  $('status').classList.toggle('ok', view.statusOk);
  const key = JSON.stringify(view.files);
  if (key !== renderedFiles) {
    renderedFiles = key;
    $('files').replaceChildren(...view.files.map(name => Object.assign(document.createElement('li'), { textContent: name })));
  }
  $('files').hidden = view.filesHidden;
  $('jam').textContent = view.jamText;
  $('jam').hidden = view.jamHidden;
  $('first').hidden = view.firstHidden;
  $('again').hidden = view.againHidden;
  $('go').hidden = view.goHidden;
  $('go').disabled = view.goDisabled;
  $('error').textContent = view.errorText;
}

const ui = createUpdateUi({
  checkForUpdate,
  downloadChanged,
  forgetFolder,
  isThisExtension,
  landed,
  savedFolder,
  saveFolder,
  writeFiles,
  pickDirectory: () => window.showDirectoryPicker({ id: 'ytm-jam-extension', mode: 'readwrite' }),
  getJamStatus: () => chrome.runtime.sendMessage({ type: 'status' }),
  reloadAfterUpdate: () => chrome.runtime.sendMessage({ type: 'reload-after-update' }),
  onRender: applyView
});

$('go').addEventListener('click', () => ui.start());

ui.show();
