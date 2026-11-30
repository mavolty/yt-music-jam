// Pure lyrics helpers: title/artist cleanup, LRC parsing, and source selection.

const TAG_KEYWORDS = /\b(?:official|music\s*video|lyric|lyrics|audio|visualizer|visualiser|live|remaster(?:ed)?|4k|8k|hd|uhd|hq|mv|m\/v|video|klip|lirik|version|edit|acoustic|explicit|clean|feat|ft|featuring|prod|topic|full|original|soundtrack|ost|performance|session|karaoke|instrumental|short\s*film|versi|akustik|resmi|video\s*musik|video\s*klip)\b/i;
const PAREN_OR_BRACKET = /\s*(?:\(([^)]*)\)|\[([^\]]*)\])/g;
const TRAILING_FEAT = /\s+(?:feat|ft|featuring)\.?(?:\s+.*|$)/i;
const ARTIST_SPLIT = /\s*(?:&|,|\s+[x×]\s+|\s+(?:feat|ft|featuring)\.?\b)/i;
const LRC_LINE = /^((?:\s*\[\d+:\d{2}(?:[.:]\d{1,3})?\])+)(.*)$/;
const LRC_STAMP = /\[(\d+):(\d{2})(?:[.:](\d{1,3}))?\]/g;

export function cleanTitle(title) {
  const raw = String(title || '').trim();
  if (!raw) return '';
  const untagged = raw
    .replace(PAREN_OR_BRACKET, (full, p, b) => (TAG_KEYWORDS.test(p ?? b) ? '' : full))
    .replace(/\s+/g, ' ')
    .trim();
  // Trimmed first, so a title that is only a feat word ("(Official) ft")
  // keeps that word: TRAILING_FEAT needs a space before it.
  const cleaned = untagged.replace(TRAILING_FEAT, '').trim();
  return cleaned || raw;
}

export function mainArtist(artist) {
  const raw = String(artist || '').trim();
  if (!raw) return '';
  const withoutTopic = raw.replace(/\s*-\s*Topic$/i, '').trim();
  const first = withoutTopic.split(ARTIST_SPLIT)[0].replace(/\s*-\s*Topic$/i, '').trim();
  return first || withoutTopic;
}

export function parseLrc(text) {
  if (typeof text !== 'string' || !text) return [];
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const match = LRC_LINE.exec(rawLine);
    if (!match) continue;
    const body = match[2].trim();
    LRC_STAMP.lastIndex = 0;
    let stamp;
    while ((stamp = LRC_STAMP.exec(match[1]))) {
      const min = Number(stamp[1]);
      const sec = Number(stamp[2]);
      const frac = stamp[3] ? Number(stamp[3]) / (10 ** stamp[3].length) : 0;
      const t = Math.round((min * 60 + sec + frac) * 1000) / 1000;
      if (Number.isFinite(t)) out.push({ t, text: body }); // a 300-digit minute overflows
    }
  }
  return out.sort((a, b) => a.t - b.t);
}

function splitPlain(text) {
  return text.replace(/\r\n?/g, '\n').trim().split('\n').map(line => ({ t: null, text: line }));
}

function validYtmTimed(ytmTimed) {
  if (!Array.isArray(ytmTimed) || !ytmTimed.length) return null;
  for (const item of ytmTimed) {
    if (!item || typeof item.t !== 'number' || !Number.isFinite(item.t) || typeof item.text !== 'string') return null;
  }
  return ytmTimed.map(({ t, text }) => ({ t, text })).sort((a, b) => a.t - b.t);
}

function closestByDuration(items, duration) {
  if (!items.length) return null;
  const hasDur = Number.isFinite(duration) && duration > 0;
  let best = items[0];
  let bestDiff = hasDur && Number.isFinite(best.duration) ? Math.abs(best.duration - duration) : Infinity;
  for (let i = 1; i < items.length; i++) {
    const item = items[i];
    const diff = hasDur && Number.isFinite(item.duration) ? Math.abs(item.duration - duration) : Infinity;
    if (diff < bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }
  return { item: best, diff: bestDiff };
}

export function chooseLyrics({ duration, isVideo = false, lrclib = [], ytmTimed = null, ytmPlain = null } = {}) {
  const records = Array.isArray(lrclib) ? lrclib : [];
  const hasDur = Number.isFinite(duration) && duration > 0;

  const syncedRecords = [];
  for (const rec of records) {
    if (!rec || rec.instrumental || typeof rec.syncedLyrics !== 'string') continue;
    const lines = parseLrc(rec.syncedLyrics);
    if (lines.some(l => l.text.length > 0)) syncedRecords.push({ duration: rec.duration, lines });
  }
  const bestSynced = closestByDuration(syncedRecords, duration);

  if (bestSynced && hasDur && bestSynced.diff <= 2) {
    return { kind: 'synced', lines: bestSynced.item.lines, source: 'lrclib', approximate: false, autoOffset: 0 };
  }

  const timed = validYtmTimed(ytmTimed);
  if (timed) {
    return { kind: 'synced', lines: timed, source: 'ytm', approximate: false, autoOffset: 0 };
  }

  if (bestSynced) {
    const delta = hasDur && Number.isFinite(bestSynced.item.duration) ? duration - bestSynced.item.duration : 0;
    const autoOffset = isVideo && delta > 2 && delta <= 45 ? Math.round(delta * 1000) / 1000 : 0;
    return { kind: 'synced', lines: bestSynced.item.lines, source: 'lrclib', approximate: true, autoOffset };
  }

  if (typeof ytmPlain === 'string' && ytmPlain.trim().length > 0) {
    return { kind: 'plain', lines: splitPlain(ytmPlain), source: 'ytm', approximate: false, autoOffset: 0 };
  }

  const plainRecords = records.filter(rec => rec && !rec.instrumental && typeof rec.plainLyrics === 'string' && rec.plainLyrics.trim().length > 0);
  const bestPlain = closestByDuration(plainRecords, duration);
  if (bestPlain) {
    return { kind: 'plain', lines: splitPlain(bestPlain.item.plainLyrics), source: 'lrclib', approximate: false, autoOffset: 0 };
  }

  return { kind: 'none', lines: [], source: null, approximate: false, autoOffset: 0 };
}
