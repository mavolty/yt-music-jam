// Property-based tests for extension/lyrics.js (fast-check + node:test).
// Oracles: hand-computed examples generalised, metamorphic relations
// (idempotence), format invariants, and expected multisets computed from the
// generator's own numbers (never by re-parsing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { cleanTitle, mainArtist, parseLrc, chooseLyrics } from '../../extension/lyrics.js';

const RUNS = 300;

// ---------- shared generators ----------

// Letters only: no whitespace, no [&,.x-], so words never collide with the
// separator/tag syntax under test.
const LETTERS = 'abcdefghilmnoprstuvw'.split('');
const wordArb = fc
  .array(fc.constantFrom(...LETTERS), { minLength: 1, maxLength: 9 })
  .map((a) => a.join(''));
const wordsJoinedArb = fc.array(wordArb, { minLength: 1, maxLength: 6 }).map((a) => a.join('\n'));
const bodyArb = fc.oneof(fc.constant(''), wordArb);

// The keyword set the file documents as stripped title tags (English + Indonesian).
const TAGS = [
  'official', 'music video', 'lyric', 'lyrics', 'audio', 'visualizer', 'visualiser',
  'live', 'remaster', 'remastered', '4k', '8k', 'hd', 'uhd', 'hq', 'mv', 'm/v',
  'video', 'klip', 'lirik', 'version', 'edit', 'acoustic', 'explicit', 'clean',
  'feat', 'ft', 'featuring', 'prod', 'topic', 'full', 'original', 'soundtrack',
  'ost', 'performance', 'session', 'karaoke', 'instrumental', 'short film',
  'versi', 'akustik', 'resmi', 'video musik', 'video klip',
];
const tagBracketArb = fc
  .record({
    tag: fc.constantFrom(...TAGS),
    wrap: fc.constantFrom('paren', 'bracket'),
    caseMode: fc.constantFrom('lower', 'upper', 'capitalised'),
    spaced: fc.boolean(),
  })
  .map(({ tag, wrap, caseMode, spaced }) => {
    const cased =
      caseMode === 'upper'
        ? tag.toUpperCase()
        : caseMode === 'capitalised'
          ? tag.replace(/\b\w/g, (m) => m.toUpperCase())
          : tag;
    const open = wrap === 'paren' ? '(' : '[';
    const close = wrap === 'paren' ? ')' : ']';
    return { open: spaced ? `${open} ` : open, body: cased, close };
  });

// An [mm:ss(.|:)f] stamp with its exact expected time in whole milliseconds,
// computed from the generator's own numbers (integers: no float error).
const stampArb = fc
  .record({
    min: fc.nat({ max: 999 }),
    sec: fc.nat({ max: 99 }),
    fracLen: fc.nat({ max: 3 }),
    fracVal: fc.nat({ max: 999 }),
    dot: fc.constantFrom('.', ':'),
  })
  .map(({ min, sec, fracLen, fracVal, dot }) => {
    const len = fracLen === 0 ? 0 : fracLen;
    const val = fracVal % 10 ** len;
    const fracStr = len ? dot + String(val).padStart(len, '0') : '';
    const ms = min * 60000 + sec * 1000 + (len ? val * 10 ** (3 - len) : 0);
    return { tag: `[${min}:${String(sec).padStart(2, '0')}${fracStr}]`, ms };
  });

// Lines that must never produce output, mixed into generated documents.
const noiseLineArb = fc
  .record({ kind: fc.constantFrom('meta', 'plain', 'stampless'), w: wordArb })
  .map(({ kind, w }) => (kind === 'meta' ? `[ar:${w}]` : kind === 'plain' ? `just ${w}` : `[${w}]`));

// A valid LRC document plus the exact multiset of `ms|text` entries it encodes.
const lrcCaseArb = fc
  .array(
    fc.record({ stamps: fc.array(stampArb, { minLength: 1, maxLength: 3 }), body: bodyArb }),
    { minLength: 1, maxLength: 5 },
  )
  .chain((chunks) => {
    const expected = chunks.flatMap((c) => c.stamps.map((s) => `${s.ms}|${c.body}`));
    const tagLines = chunks.map((c) => c.stamps.map((s) => s.tag).join('') + c.body);
    return fc
      .array(noiseLineArb, { minLength: 0, maxLength: 3 })
      .chain((noise) =>
        fc.shuffledSubarray([...tagLines, ...noise], {
          minLength: tagLines.length + noise.length,
          maxLength: tagLines.length + noise.length,
        }),
      )
      .map((lines) => ({ text: lines.join('\n'), expected, tagCount: expected.length }));
  });

// The full LRC text alone (for use as an LRCLIB record payload).
const lrcDocArb = lrcCaseArb.map((c) => c.text);

// ---------- parseLrc ----------

const assertSortedByTime = (lines) => {
  for (let i = 1; i < lines.length; i++) assert.ok(lines[i - 1].t <= lines[i].t, 'lines must be time-sorted');
};

test('P1 parseLrc: arbitrary string never throws; lines have finite t >= 0 and string text; sorted', () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 150 }), (text) => {
      const lines = parseLrc(text);
      assert.ok(Array.isArray(lines));
      for (const l of lines) {
        assert.equal(typeof l.text, 'string');
        assert.equal(typeof l.t, 'number');
        assert.ok(Number.isFinite(l.t), 'time must be finite');
        assert.ok(l.t >= 0, 'time must be >= 0');
      }
      assertSortedByTime(lines);
    }),
    { numRuns: RUNS },
  );
});

test(
  'P1b parseLrc: stamp times should be finite even for absurd minute counts',
  // Regression: a stamp whose minute field is >= 307 digits overflowed to
  // Infinity (min * 60 > Number.MAX_VALUE); such a stamp is now skipped.
  () => {
    assert.deepEqual(parseLrc(`[${'9'.repeat(309)}:00]x`), []);
    assert.deepEqual(parseLrc(`[${'9'.repeat(309)}:00]x\n[00:01.00]y`), [{ t: 1, text: 'y' }]);
  },
);

test('P2 parseLrc: generated valid LRC yields exactly one line per tag with the tag-encoded time', () => {
  fc.assert(
    fc.property(lrcCaseArb, ({ text, expected, tagCount }) => {
      const lines = parseLrc(text);
      assert.equal(lines.length, tagCount, 'one output line per tag');
      assertSortedByTime(lines);
      // Multiset of "millis|text" keys must match the generator's numbers exactly.
      const gotKeys = lines.map((l) => `${Math.round(l.t * 1000)}|${l.text}`).sort();
      assert.deepEqual(gotKeys, [...expected].sort());
    }),
    { numRuns: RUNS },
  );
});

test('P3 parseLrc: hand-computed example (metadata, multi-stamp, empty body, integer stamp)', () => {
  const lines = parseLrc("[ar:x]\r\n[00:18.83]hello there\r\n[01:00][00:30]chorus\n[2:00]");
  assert.deepEqual(
    lines.map((l) => [Math.round(l.t * 1000), l.text]),
    [[18830, 'hello there'], [30000, 'chorus'], [60000, 'chorus'], [120000, '']],
  );
});

// ---------- cleanTitle ----------

const cleanInputArb = fc.oneof(
  fc.string({ maxLength: 60 }),
  fc.constant(null),
  fc.constant(undefined),
  fc.constant(0),
  fc.constant(123),
  fc.constant(true),
  fc.constant(NaN),
  fc.constant({}),
  fc.constant([]),
);

test('P4 cleanTitle: never throws on arbitrary values and is idempotent', () => {
  fc.assert(
    fc.property(cleanInputArb, (input) => {
      const once = cleanTitle(input);
      assert.equal(typeof once, 'string');
      assert.equal(cleanTitle(once), once, 'cleanTitle must be idempotent');
    }),
    { numRuns: 400 },
  );
});

test('P5 cleanTitle: "<base> (<tag>)" / "<base> [<tag>]" reduces to the base (any known tag, any case)', () => {
  fc.assert(
    fc.property(
      wordArb,
      tagBracketArb,
      fc.boolean(),
      (base, { open, body, close }, secondTag) => {
        const tail = secondTag
          ? ` ${open} ${body} ${close}`.replace(/\s+/g, ' ') // a second spaced tag group
          : '';
        const input = `${base} ${open}${body}${close}${tail}`;
        assert.equal(cleanTitle(input), base);
      },
    ),
    { numRuns: RUNS },
  );
});

test(
  'P5b cleanTitle: leading tag group is also stripped ("(tag) base" -> "base")',
  // Regression: cleanTitle('(official) ft') returned '(official) ft' (both the
  // tag group and the feat-like base stripped away, so it fell back to raw).
  () => {
  fc.assert(
    fc.property(wordArb, tagBracketArb, (base, { open, body, close }) => {
      assert.equal(cleanTitle(`${open}${body}${close} ${base}`), base);
    }),
    { numRuns: 150 },
  );
});

test('P6 cleanTitle: non-empty plain base (no tags) comes back trimmed', () => {
  fc.assert(
    fc.property(
      wordArb,
      fc.array(fc.constantFrom(' ', '\t', '\n'), { minLength: 1, maxLength: 4 }),
      fc.array(fc.constantFrom(' ', '\t', '\n'), { minLength: 1, maxLength: 4 }),
      (base, lead, trail) => {
        assert.equal(cleanTitle(`${lead.join('')}${base}${trail.join('')}`), base);
      },
    ),
    { numRuns: 200 },
  );
});

// ---------- mainArtist ----------

test('P7 mainArtist: never throws on arbitrary values and is idempotent', () => {
  fc.assert(
    fc.property(cleanInputArb, (input) => {
      const once = mainArtist(input);
      assert.equal(typeof once, 'string');
      assert.equal(mainArtist(once), once, 'mainArtist must be idempotent');
    }),
    { numRuns: 400 },
  );
});

test('P8 mainArtist: strips "&", ",", "x"/"×", feat/ft/featuring and " - Topic" secondaries', () => {
  const sepArb = fc.constantFrom('&', ',', 'x', '×', 'feat', 'feat.', 'ft', 'ft.', 'featuring');
  const trailingSepArb = fc.constantFrom('&', ',', 'feat', 'feat.', 'ft', 'ft.', 'featuring');
  const topicArb = fc.constantFrom('- Topic', '- topic', '-TOPIC', '-  Topic');
  fc.assert(
    fc.property(
      wordArb,
      fc.option(wordArb, { nil: null }),
      sepArb,
      trailingSepArb,
      topicArb,
      fc.nat({ max: 3 }),
      (a, bOpt, sep, trailingSep, topic, shape) => {
        const b = bOpt ?? 'someone';
        const inputs = [
          `${a} ${sep} ${b}`,
          `${a} & ${b} ${topic}`,
          `${a} ${topic}`,
          shape === 0 ? `${a} ${sep} ${b} ${topic}` : `${a} ${trailingSep}`,
        ];
        const input = inputs[shape];
        assert.equal(mainArtist(input), a, `input: ${JSON.stringify(input)}`);
      },
    ),
    { numRuns: RUNS },
  );
});

// ---------- chooseLyrics ----------

const junkValArb = fc.oneof(
  fc.constant(null),
  fc.constant(undefined),
  fc.constant(0),
  fc.constant(42),
  fc.constant('x'),
  fc.constant(true),
  fc.constant({}),
  fc.constant([]),
  fc.constant(NaN),
  fc.constant(Infinity),
  fc.double(),
);
// A record the file must skip entirely: never a string where lyrics go.
const deadRecArb = fc.record({
  instrumental: junkValArb,
  duration: junkValArb,
  syncedLyrics: fc.oneof(fc.constant(null), fc.constant(42), fc.constant(true), fc.constant({}), fc.constant([])),
  plainLyrics: fc.oneof(fc.constant(null), fc.constant(42), fc.constant(true), fc.constant({}), fc.constant([])),
});
const junkRecArb = fc.record({
  instrumental: junkValArb,
  duration: junkValArb,
  syncedLyrics: fc.oneof(junkValArb, lrcDocArb),
  plainLyrics: junkValArb,
});
// Instrumental record with rich, non-empty lyrics: only the flag may exclude it.
const instrArb = fc
  .record({ duration: fc.integer({ min: 1, max: 6000 }), body: bodyArb })
  .map(({ duration, body }) => {
    const t = body || 'instr';
    return {
      instrumental: true,
      duration,
      syncedLyrics: `[00:01.00]${t}\n[00:02.00][00:03.00]${t}`,
      plainLyrics: `${t}\n${t}`,
    };
  });
const plainOnlyArb = fc
  .record({ duration: fc.integer({ min: 1, max: 6000 }), n: fc.integer({ min: 1, max: 4 }) })
  .map(({ duration, n }) => ({ duration, plainLyrics: Array(n).fill('PLAIN').join('\n'), syncedLyrics: null }));
const validSyncedArb = fc
  .record({ duration: fc.integer({ min: 1, max: 6000 }) })
  .chain(({ duration }) =>
    lrcDocArb.map((syncedLyrics) => ({ duration, syncedLyrics, plainLyrics: null })),
  );

const assertShape = (r) => {
  assert.ok(r && typeof r === 'object');
  assert.ok(['synced', 'plain', 'none'].includes(r.kind), `kind: ${r.kind}`);
  assert.ok(Array.isArray(r.lines));
  for (const l of r.lines) {
    assert.equal(typeof l.text, 'string');
    assert.ok(l.t === null || (typeof l.t === 'number' && Number.isFinite(l.t)));
  }
  assert.equal(typeof r.approximate, 'boolean');
  assert.ok(Number.isFinite(r.autoOffset), 'autoOffset must be finite');
  assert.ok(r.source === null || r.source === 'lrclib' || r.source === 'ytm', `source: ${r.source}`);
  if (r.kind === 'none') {
    assert.equal(r.source, null);
    assert.deepEqual(r.lines, []);
  } else {
    assert.ok(r.lines.length >= 1, 'non-none result needs lines');
    assert.ok(['lrclib', 'ytm'].includes(r.source));
  }
  if (r.approximate) {
    assert.equal(r.kind, 'synced');
    assert.equal(r.source, 'lrclib');
  }
  if (r.autoOffset !== 0) assert.equal(r.approximate, true, 'non-zero offset only when approximate');
};

test('P9 chooseLyrics: arbitrary junk inputs never throw; result shape and cross-field invariants hold', () => {
  const inputArb = fc.oneof(
    fc.record({
      duration: fc.oneof(fc.double(), fc.constant(NaN), fc.constant(Infinity), fc.constant(-Infinity), fc.constant(0)),
      isVideo: fc.oneof(fc.boolean(), fc.constant(null), fc.constant(undefined), fc.constant(0), fc.constant(''), fc.constant('yes')),
      lrclib: fc.array(
        fc.oneof(junkRecArb, deadRecArb, instrArb, plainOnlyArb, validSyncedArb, fc.constant(null), fc.constant(42)),
        { minLength: 0, maxLength: 5 },
      ),
      ytmTimed: fc.oneof(
        fc.constant(null),
        fc.constant(undefined),
        fc.constant([]),
        fc.array(junkValArb, { maxLength: 3 }),
        fc.array(fc.record({ t: junkValArb, text: junkValArb }), { maxLength: 3 }),
      ),
      ytmPlain: fc.oneof(fc.constant(null), fc.constant(undefined), fc.constant(''), fc.constant('   '), junkValArb, wordsJoinedArb),
    }),
    fc.constant(undefined),
    fc.constant({}),
  );
  fc.assert(
    fc.property(inputArb, (input) => {
      assertShape(chooseLyrics(input));
    }),
    { numRuns: 400 },
  );
});

// Synced LRCLIB records at least 3 s away from the TRACK duration (so they
// can only ever be the "approximate" candidate, never the exact one).
const farSyncedArb = (trackDuration) =>
  fc
    .record({
      k: fc.integer({ min: 3, max: 3000 }),
      sign: fc.constantFrom(-1, 1),
      n: fc.integer({ min: 1, max: 3 }),
    })
    .map(({ k, sign, n }) => ({
      duration: Math.max(1, trackDuration + sign * k),
      syncedLyrics: Array.from({ length: n }, (_, i) => `[00:0${i + 1}.00]OTHER`).join('\n'),
      plainLyrics: null,
    }));
const lowerSourcesArb = (trackDuration) =>
  fc.array(fc.oneof(instrArb, plainOnlyArb, farSyncedArb(trackDuration)), { minLength: 0, maxLength: 4 });

test('P10 priority: exact LRCLIB synced (|Δ| <= 2 s) beats ytm timed, plain, and other records', () => {
  const exactArb = fc
    .record({
      base: fc.integer({ min: 30, max: 3000 }),
      delta: fc.integer({ min: -2, max: 2 }),
      nTags: fc.integer({ min: 1, max: 4 }),
      nOthers: fc.integer({ min: 0, max: 4 }),
    })
    .chain(({ base, delta, nTags, nOthers }) =>
      fc.record({ others: lowerSourcesArb(base + delta), filler: fc.constant({ base, delta, nTags }) }).map(
        ({ others, filler }) => ({
          duration: filler.base + filler.delta,
          isVideo: true, // even a video must not offset the exact match
          lrclib: [
            { duration: filler.base, syncedLyrics: Array(filler.nTags).fill('[00:01.00]EXACT').join('\n') },
            ...others,
          ],
          ytmTimed: [{ t: 0.5, text: 'YTMTIMED' }],
          ytmPlain: 'YTMPLAIN',
        }),
      ),
    );
  fc.assert(
    fc.property(exactArb, (input) => {
      const r = chooseLyrics(input);
      assert.equal(r.kind, 'synced');
      assert.equal(r.source, 'lrclib');
      assert.equal(r.approximate, false);
      assert.equal(r.autoOffset, 0);
      assert.ok(r.lines.length >= 1);
      assert.ok(r.lines.every((l) => l.text === 'EXACT'), 'exact record must win over all lower sources');
    }),
    { numRuns: RUNS },
  );
});

test('P11 priority: valid ytm timed beats approximate LRCLIB synced and plain sources', () => {
  const timedArb = fc
    .record({
      base: fc.integer({ min: 30, max: 3000 }),
      n: fc.integer({ min: 1, max: 5 }),
      nOthers: fc.integer({ min: 0, max: 3 }),
      plainOpt: fc.option(wordsJoinedArb, { nil: null }),
    })
    .chain(({ base, n, nOthers, plainOpt }) =>
      fc
        .record({ others: lowerSourcesArb(base), order: fc.shuffledSubarray([...Array(n).keys()], { minLength: n, maxLength: n }) })
        .map(({ others, order }) => ({
          duration: base,
          lrclib: others,
          ytmTimed: order.map((i) => ({ t: i * 2 + 0.5, text: `YTM${i}`, junk: 'drop me' })),
          ytmPlain: plainOpt,
        })),
    );
  fc.assert(
    fc.property(timedArb, (input) => {
      const r = chooseLyrics(input);
      assert.equal(r.kind, 'synced');
      assert.equal(r.source, 'ytm');
      assert.equal(r.approximate, false);
      assert.equal(r.autoOffset, 0);
      // sorted by t, projected to {t, text} only
      assert.deepEqual(
        r.lines,
        [...Array(input.ytmTimed.length).keys()].map((i) => ({ t: i * 2 + 0.5, text: `YTM${i}` })),
      );
    }),
    { numRuns: RUNS },
  );
});

test('P12 priority: out-of-length LRCLIB synced wins as approximate; video offset only for 2 < Δ <= 45', () => {
  const approxArb = fc
    .record({
      base: fc.integer({ min: 620, max: 4000 }),
      delta: fc.oneof(fc.integer({ min: 3, max: 600 }), fc.integer({ min: -600, max: -3 })),
      isVideo: fc.boolean(),
      nOthers: fc.integer({ min: 0, max: 3 }),
      plainOpt: fc.option(wordsJoinedArb, { nil: null }),
    })
    .chain(({ base, delta, isVideo, nOthers, plainOpt }) =>
      fc
        .record({ others: fc.array(fc.oneof(instrArb, plainOnlyArb), { minLength: nOthers, maxLength: nOthers }) })
        .map(({ others }) => ({
          duration: base + delta,
          isVideo,
          lrclib: [{ duration: base, syncedLyrics: '[00:05.00]APPROX\n[00:06.00][00:07.00]APPROX' }, ...others],
          ytmTimed: null,
          ytmPlain: plainOpt,
        })),
    );
  fc.assert(
    fc.property(approxArb, (input) => {
      const r = chooseLyrics(input);
      const delta = input.duration - input.lrclib[0].duration;
      assert.equal(r.kind, 'synced');
      assert.equal(r.source, 'lrclib');
      assert.equal(r.approximate, true, 'other-length LRCLIB must be marked approximate');
      assert.deepEqual(r.lines.map((l) => l.text), ['APPROX', 'APPROX', 'APPROX']);
      assert.equal(r.autoOffset, input.isVideo && delta > 2 && delta <= 45 ? delta : 0, `Δ=${delta} isVideo=${input.isVideo}`);
    }),
    { numRuns: RUNS },
  );
});

test('P13 priority: ytm plain beats LRCLIB plain (and instrumentals stay out)', () => {
  const ytmPlainArb = fc
    .record({ nOthers: fc.integer({ min: 0, max: 3 }), words: wordsJoinedArb, junk: fc.boolean() })
    .chain(({ nOthers, words, junk }) =>
      fc
        .record({ others: fc.array(fc.oneof(instrArb, plainOnlyArb, deadRecArb), { minLength: nOthers, maxLength: nOthers }) })
        .map(({ others }) => ({
          duration: 1000,
          lrclib: others,
          ytmTimed: junk ? [{ t: 'nope', text: 5 }] : null,
          ytmPlain: words,
        })),
    );
  fc.assert(
    fc.property(ytmPlainArb, (input) => {
      const r = chooseLyrics(input);
      assert.equal(r.kind, 'plain');
      assert.equal(r.source, 'ytm');
      assert.equal(r.approximate, false);
      assert.equal(r.autoOffset, 0);
      assert.deepEqual(r.lines.map((l) => l.text), input.ytmPlain.split('\n'));
    }),
    { numRuns: RUNS },
  );
});

test('P14 fallback: LRCLIB plain used when no synced and no ytm plain', () => {
  const lrclibPlainArb = fc
    .record({
      duration: fc.integer({ min: 1, max: 6000 }),
      words: wordsJoinedArb,
      nOthers: fc.integer({ min: 0, max: 3 }),
    })
    .chain(({ duration, words, nOthers }) =>
      fc
        .record({ others: fc.array(fc.oneof(instrArb, deadRecArb), { minLength: nOthers, maxLength: nOthers }) })
        .map(({ others }) => ({
          duration,
          lrclib: [{ duration, plainLyrics: words, syncedLyrics: null }, ...others],
          ytmTimed: null,
          ytmPlain: null,
        })),
    );
  fc.assert(
    fc.property(lrclibPlainArb, (input) => {
      const r = chooseLyrics(input);
      assert.equal(r.kind, 'plain');
      assert.equal(r.source, 'lrclib');
      assert.equal(r.approximate, false);
      assert.equal(r.autoOffset, 0);
      assert.deepEqual(r.lines.map((l) => l.text), input.lrclib[0].plainLyrics.split('\n'));
    }),
    { numRuns: 150 },
  );
});

test('P15 instrumental records never produce lines even with rich synced + plain lyrics', () => {
  const instrOnlyArb = fc
    .record({ duration: fc.integer({ min: 1, max: 6000 }), n: fc.integer({ min: 1, max: 3 }) })
    .chain(({ duration, n }) =>
      fc.array(instrArb, { minLength: n, maxLength: n }).map((instrs) => ({
        duration,
        lrclib: instrs,
        ytmTimed: null,
        ytmPlain: null,
      })),
    );
  fc.assert(
    fc.property(instrOnlyArb, (input) => {
      const r = chooseLyrics(input);
      assert.equal(r.kind, 'none');
      assert.equal(r.source, null);
      assert.deepEqual(r.lines, []);
      assert.equal(r.approximate, false);
      assert.equal(r.autoOffset, 0);
    }),
    { numRuns: 200 },
  );
});
