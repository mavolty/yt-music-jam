// Self-update for an unpacked install. The extension compares the git blob
// hash of each of its own files with the files under extension/ on GitHub.
// Updating writes the changed files into the folder Chrome loaded it from
// (File System Access, granted once by picking that folder), then reloads.

export const REPO = 'mavolty/yt-music-jam';
export const BRANCH = 'jam';
const DIR = 'extension';
const API = `https://api.github.com/repos/${REPO}`;

// Same hash git gives a file: sha1("blob <size>\0" + bytes).
export async function blobSha(bytes) {
  const head = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const all = new Uint8Array(head.length + bytes.byteLength);
  all.set(head);
  all.set(new Uint8Array(bytes), head.length);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return [...digest].map(b => b.toString(16).padStart(2, '0')).join('');
}

const TIMEOUT = 15000;

// The browser cache revalidates with ETags; GitHub does not count a 304
// against the 60 requests per hour it allows without a login.
async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(TIMEOUT) });
  if (res.status === 403 || res.status === 429) throw new Error('GitHub is limiting update checks from your network right now. Try again in an hour.');
  if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
  return res.json();
}

// The newest commit that touched extension/, and its files.
async function remoteBuild(branch) {
  const [commit] = await getJson(`${API}/commits?sha=${encodeURIComponent(branch)}&path=${DIR}&per_page=1`);
  const entries = await getJson(`${API}/contents/${DIR}?ref=${commit.sha}`);
  if (entries.some(entry => entry.type !== 'file')) throw new Error('This release changes folders; reinstall it by hand.');
  return { sha: commit.sha, files: entries.map(({ name, sha, download_url }) => ({ name, sha, url: download_url })) };
}

async function localSha(name) {
  try {
    const res = await fetch(chrome.runtime.getURL(name), { cache: 'no-store' });
    return res.ok ? blobSha(await res.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

// { state: 'current' | 'available', sha, changed: [file names] }
export async function checkForUpdate() {
  const { updateBranch } = await chrome.storage.local.get('updateBranch'); // dev override
  const remote = await remoteBuild(updateBranch || BRANCH);
  const changed = [];
  for (const file of remote.files) if (await localSha(file.name) !== file.sha) changed.push(file);
  return { state: changed.length ? 'available' : 'current', sha: remote.sha, changed, checkedAt: Date.now() };
}

// Download every changed file and check it against the hash GitHub listed,
// so a half-finished or tampered download never reaches the folder.
export async function downloadChanged(changed) {
  const out = [];
  for (const file of changed) {
    if (!file.url.startsWith(`https://raw.githubusercontent.com/${REPO}/`)) throw new Error(`Unexpected download address for ${file.name}`);
    const res = await fetch(file.url, { signal: AbortSignal.timeout(TIMEOUT) });
    if (!res.ok) throw new Error(`Could not download ${file.name} (${res.status})`);
    const bytes = await res.arrayBuffer();
    if (await blobSha(bytes) !== file.sha) throw new Error(`${file.name} did not match GitHub's copy`);
    out.push({ name: file.name, bytes });
  }
  return out;
}

// After writing: Chrome serves an unpacked extension's files from disk, so
// if they still differ, the folder written was a copy, not the loaded one.
export async function landed(changed) {
  for (const file of changed) if (await localSha(file.name) !== file.sha) return false;
  return true;
}

// The picked folder must look like the one Chrome runs this extension from.
// An identical copy also passes; landed() catches that after writing.
export async function isThisExtension(dir) {
  try {
    const picked = await (await (await dir.getFileHandle('manifest.json')).getFile()).arrayBuffer();
    return await blobSha(picked) === await localSha('manifest.json');
  } catch {
    return false;
  }
}

// manifest.json last: a stopped update leaves the old manifest, which still
// loads, rather than a new manifest pointing at files that are not there.
export async function writeFiles(dir, files) {
  const ordered = [...files].sort((a, b) => (a.name === 'manifest.json') - (b.name === 'manifest.json'));
  for (const file of ordered) {
    const writable = await (await dir.getFileHandle(file.name, { create: true })).createWritable();
    await writable.write(file.bytes);
    await writable.close();
  }
}

// The folder handle survives browser restarts in IndexedDB.
function db() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('ytm-jam-updater', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('handles');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function savedFolder() {
  const store = (await db()).transaction('handles').objectStore('handles');
  return new Promise(resolve => {
    const req = store.get('extension');
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
}

function commit(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

export async function forgetFolder() {
  const tx = (await db()).transaction('handles', 'readwrite');
  tx.objectStore('handles').delete('extension');
  return commit(tx);
}

export async function saveFolder(handle) {
  const tx = (await db()).transaction('handles', 'readwrite');
  tx.objectStore('handles').put(handle, 'extension');
  return commit(tx);
}
