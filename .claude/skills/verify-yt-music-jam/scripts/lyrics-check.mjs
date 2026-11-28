#!/usr/bin/env node
import assert from 'node:assert/strict';
import { cleanTitle, mainArtist, parseLrc, chooseLyrics } from '../../../../extension/lyrics.js';

const cases = [
  ['1. LRCLIB exact synced within ±2 s', () => {
    const r = chooseLyrics({ duration: 213.5, isVideo: false, lrclib: [{ duration: 213, syncedLyrics: '[00:01.00]a' }] });
    assert.equal(r.kind, 'synced');
    assert.equal(r.source, 'lrclib');
    assert.equal(r.approximate, false);
    assert.equal(r.autoOffset, 0);
  }],
  ['2. LRCLIB picks smallest |duration - song duration|', () => {
    const r = chooseLyrics({
      duration: 213,
      isVideo: false,
      lrclib: [
        { duration: 180, syncedLyrics: '[00:01.00]A' },
        { duration: 212, syncedLyrics: '[00:01.00]B' }
      ]
    });
    assert.equal(r.kind, 'synced');
    assert.equal(r.approximate, false);
    assert.equal(r.lines[0].text, 'B');
  }],
  ['3. Approximate LRCLIB on music video applies intro autoOffset', () => {
    const r = chooseLyrics({ duration: 213, isVideo: true, lrclib: [{ duration: 200, syncedLyrics: '[00:01.00]a' }] });
    assert.equal(r.kind, 'synced');
    assert.equal(r.source, 'lrclib');
    assert.equal(r.approximate, true);
    assert.equal(r.autoOffset, 13);
  }],
  ['4. Approximate LRCLIB on audio track keeps autoOffset 0', () => {
    const r = chooseLyrics({ duration: 213, isVideo: false, lrclib: [{ duration: 200, syncedLyrics: '[00:01.00]a' }] });
    assert.equal(r.kind, 'synced');
    assert.equal(r.approximate, true);
    assert.equal(r.autoOffset, 0);
  }],
  ['5. Approximate LRCLIB on music video with Δ > 45 s keeps autoOffset 0', () => {
    const r = chooseLyrics({ duration: 213, isVideo: true, lrclib: [{ duration: 120, syncedLyrics: '[00:01.00]a' }] });
    assert.equal(r.kind, 'synced');
    assert.equal(r.approximate, true);
    assert.equal(r.autoOffset, 0);
  }],
  ['5b. Δ of exactly 2 s is still the same recording; Δ of 45 s still gets the intro offset', () => {
    const exact = chooseLyrics({ duration: 215, lrclib: [{ duration: 213, syncedLyrics: '[00:01.00]a' }] });
    assert.equal(exact.approximate, false);
    const edge = chooseLyrics({ duration: 245, isVideo: true, lrclib: [{ duration: 200, syncedLyrics: '[00:01.00]a' }] });
    assert.equal(edge.approximate, true);
    assert.equal(edge.autoOffset, 45);
  }],
  ['5c. Indonesian tags are stripped from titles', () => {
    assert.equal(cleanTitle('Hati-Hati di Jalan (Versi Akustik)'), 'Hati-Hati di Jalan');
    assert.equal(cleanTitle('Tak Ingin Usai (Video Klip Resmi)'), 'Tak Ingin Usai');
    assert.equal(cleanTitle('Live'), 'Live');
  }],
  ['6. YTM timed lyrics when LRCLIB empty', () => {
    const r = chooseLyrics({ duration: 213, isVideo: false, lrclib: [], ytmTimed: [{ t: 1, text: 'a' }] });
    assert.equal(r.kind, 'synced');
    assert.equal(r.source, 'ytm');
    assert.equal(r.approximate, false);
  }],
  ['7. YTM timed lyrics beats approximate LRCLIB', () => {
    const r = chooseLyrics({
      duration: 213,
      isVideo: false,
      lrclib: [{ duration: 200, syncedLyrics: '[00:01.00]lrc' }],
      ytmTimed: [{ t: 1, text: 'ytm' }]
    });
    assert.equal(r.kind, 'synced');
    assert.equal(r.source, 'ytm');
    assert.equal(r.approximate, false);
    assert.equal(r.lines[0].text, 'ytm');
  }],
  ['8. YTM plain lyrics beats LRCLIB plain lyrics', () => {
    const r = chooseLyrics({
      duration: 213,
      isVideo: false,
      lrclib: [{ duration: 213, plainLyrics: 'x\ny', syncedLyrics: null }],
      ytmPlain: 'a\nb'
    });
    assert.equal(r.kind, 'plain');
    assert.equal(r.source, 'ytm');
    assert.deepEqual(r.lines.map(l => l.text), ['a', 'b']);
  }],
  ['9. LRCLIB plain lyrics when YTM plain absent', () => {
    const r = chooseLyrics({
      duration: 213,
      isVideo: false,
      lrclib: [{ duration: 213, plainLyrics: 'x\ny', syncedLyrics: null }],
      ytmPlain: null
    });
    assert.equal(r.kind, 'plain');
    assert.equal(r.source, 'lrclib');
    assert.deepEqual(r.lines.map(l => l.text), ['x', 'y']);
  }],
  ['10. Nothing found returns kind none', () => {
    const r = chooseLyrics({ duration: 213, isVideo: false, lrclib: [], ytmTimed: null, ytmPlain: null });
    assert.equal(r.kind, 'none');
    assert.equal(r.source, null);
    assert.deepEqual(r.lines, []);
  }],
  ['11. parseLrc handles metadata, multi-stamp, and empty gaps', () => {
    const lines = parseLrc("[ar:Rick]\n[00:18.83]We're no strangers\n[00:22.50][01:10.00]Chorus\n[00:30.00]");
    assert.deepEqual(lines, [
      { t: 18.83, text: "We're no strangers" },
      { t: 22.5, text: 'Chorus' },
      { t: 30, text: '' },
      { t: 70, text: 'Chorus' }
    ]);
  }],
  ['12. cleanTitle and mainArtist strip tags, feat, Topic, and secondary artists', () => {
    assert.equal(cleanTitle('Never Gonna Give You Up (Official Music Video) [4K Remaster]'), 'Never Gonna Give You Up');
    assert.equal(cleanTitle('Song ft. Someone'), 'Song');
    assert.equal(mainArtist('Rick Astley - Topic'), 'Rick Astley');
    assert.equal(mainArtist('Tulus & Ari Lesmana'), 'Tulus');
  }]
];

let failed = 0;
for (const [name, fn] of cases) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}: ${err.message}`);
  }
}

if (failed) process.exit(1);
