// Property-based tests for extension/updater.js (fast-check + node:test).
// Oracles: `git hash-object --stdin` as the external hash authority, plus
// set/order invariants computed from the fixtures (never by re-implementing
// the module's logic).
//
// The module reads globals chrome / fetch / crypto.subtle at call time, so we
// install fakes on globalThis BEFORE importing it. IndexedDB helpers
// (savedFolder/saveFolder/forgetFolder) are out of scope here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { execFileSync } from 'node:child_process';

const API = 'https://api.github.com/repos/mavolty/yt-music-jam';
const RAW_PREFIX = 'https://raw.githubusercontent.com/mavolty/yt-music-jam/';
const EXT_URL = 'chrome-extension://x/';

globalThis.chrome = {
  runtime: { getURL: (p) => EXT_URL + p },
  storage: { local: { get: async () => ({}) } },
};
let route = async () => ({ ok: false, status: 404, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) });
globalThis.fetch = (url, opts) => route(url, opts);

const U = await import('../../extension/updater.js');

// ---------- oracle helpers ----------

// External authority: the same hash git gives a file.
const gitSha = (bytes) =>
  execFileSync('git', ['hash-object', '--stdin'], {
    input: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    encoding: 'utf8',
  }).trim();

const bytesArb = fc.uint8Array({ minLength: 0, maxLength: 2000 });
const shaArb = fc
  .array(fc.constantFrom(...'0123456789abcdef'.split('')), { minLength: 40, maxLength: 40 })
  .map((a) => a.join(''));

const jsonRes = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  arrayBuffer: async () => new ArrayBuffer(0),
});
const binRes = (status, bytes) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => {
    throw new Error('not json');
  },
  arrayBuffer: async () => {
    const ab = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(ab).set(bytes);
    return ab;
  },
});

const POOL = ['manifest.json', 'lyrics.js', 'updater.js', 'popup.js', 'style.css', 'README.md'];
const namesArb = fc.shuffledSubarray(POOL, { minLength: 1, maxLength: POOL.length }); // distinct, shuffled
const padArb = (n, arb) => fc.array(arb, { minLength: n, maxLength: n });

// ---------- blobSha ----------

test('U1 blobSha: equals `git hash-object --stdin` for random byte arrays', async (t) => {
  await fc.assert(
    fc.asyncProperty(bytesArb, async (bytes) => {
      assert.equal(await U.blobSha(bytes), gitSha(bytes), `length ${bytes.byteLength}`);
    }),
    { numRuns: 40 },
  );
});

test('U1b blobSha: hand-checked edges (empty, ramp 0x00..0xff, single byte)', async () => {
  const empty = new Uint8Array(0);
  assert.equal(await U.blobSha(empty), gitSha(empty));
  const ramp = new Uint8Array(Array.from({ length: 256 }, (_, i) => i));
  assert.equal(await U.blobSha(ramp), gitSha(ramp));
  const one = new Uint8Array([0x63]);
  assert.equal(await U.blobSha(one), gitSha(one));
  // known value: blob of empty input
  assert.equal(gitSha(empty), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
});

// ---------- checkForUpdate ----------

test('U2 checkForUpdate: changed = names whose local blob hash differs from the listed sha (or local fetch fails); state follows changed', async () => {
  const caseArb = fc
    .record({
      commitSha: shaArb.map((s) => s.slice(0, 8)),
      names: namesArb,
      modes: padArb(POOL.length, fc.constantFrom('match', 'mismatch', 'fetchfail', 'httpfail')),
      bytesList: padArb(POOL.length, fc.uint8Array({ minLength: 0, maxLength: 300 })),
      shas: padArb(POOL.length, shaArb),
    })
    .map(({ commitSha, names, modes, bytesList, shas }) => {
      // one git call per file: the oracle hash of the local bytes
      const localHash = names.map((_, i) => gitSha(bytesList[i]));
      const entries = names.map((name, i) => ({
        name,
        type: 'file',
        sha: modes[i] === 'match' ? localHash[i] : shas[i],
        download_url: `${RAW_PREFIX}jam/extension/${name}`,
      }));
      const local = Object.fromEntries(names.map((name, i) => [name, { mode: modes[i], bytes: bytesList[i] }]));
      const expected = names.filter(
        (_, i) => modes[i] === 'fetchfail' || modes[i] === 'httpfail' || localHash[i] !== entries[i].sha,
      );
      return { commitSha, entries, local, expected };
    });

  await fc.assert(
    fc.asyncProperty(caseArb, async ({ commitSha, entries, local, expected }) => {
      route = (url) => {
        const u = String(url);
        if (u.startsWith(`${API}/commits?`)) return jsonRes(200, [{ sha: commitSha }]);
        if (u.startsWith(`${API}/contents/extension?ref=${commitSha}`)) return jsonRes(200, entries);
        if (u.startsWith(EXT_URL)) {
          const f = local[u.slice(EXT_URL.length)];
          if (!f) return binRes(404, new Uint8Array(0));
          if (f.mode === 'fetchfail') throw new Error('disk boom');
          if (f.mode === 'httpfail') return binRes(500, new Uint8Array(0));
          return binRes(200, f.bytes);
        }
        return jsonRes(404, {});
      };
      const res = await U.checkForUpdate();
      assert.deepEqual(res.changed.map((f) => f.name), expected, 'changed must be exactly the differing files, in order');
      assert.equal(res.state, expected.length > 0 ? 'available' : 'current');
      assert.equal(res.sha, commitSha);
      assert.equal(typeof res.checkedAt, 'number');
    }),
    { numRuns: 40 },
  );
});

test('U3 checkForUpdate: any non-file entry throws; all-file entries resolve', async () => {
  const caseArb = fc.record({
    names: namesArb,
    types: padArb(POOL.length, fc.constantFrom('file', 'dir', 'symlink')),
  });
  await fc.assert(
    fc.asyncProperty(caseArb, async ({ names, types }) => {
      const zeroSha = gitSha(new Uint8Array(0));
      const entries = names.map((name, i) => ({ name, type: types[i], sha: zeroSha, download_url: `${RAW_PREFIX}jam/extension/${name}` }));
      route = (url) => {
        const u = String(url);
        if (u.startsWith(`${API}/commits?`)) return jsonRes(200, [{ sha: 'deadbeef' }]);
        if (u.startsWith(`${API}/contents/extension?ref=deadbeef`)) return jsonRes(200, entries);
        if (u.startsWith(EXT_URL)) return binRes(200, new Uint8Array(0));
        return jsonRes(404, {});
      };
      const shouldThrow = types.slice(0, names.length).some((t) => t !== 'file');
      let threw = false;
      try {
        await U.checkForUpdate();
      } catch {
        threw = true;
      }
      assert.equal(threw, shouldThrow);
      if (!threw) {
        // zero bytes everywhere, shas all match: nothing changed
        const res = await U.checkForUpdate();
        assert.equal(res.state, 'current');
        assert.deepEqual(res.changed, []);
      }
    }),
    { numRuns: 30 },
  );
});

test('U4 checkForUpdate: 403 and 429 from GitHub reject with a limiting message', async () => {
  for (const status of [403, 429]) {
    route = () => jsonRes(status, {});
    await assert.rejects(U.checkForUpdate(), (err) => err instanceof Error && /limiting/i.test(err.message), `status ${status}`);
  }
});

// ---------- downloadChanged ----------

const filesCaseArb = fc
  .record({
    names: fc.shuffledSubarray(POOL, { minLength: 1, maxLength: 4 }),
    bytesList: padArb(4, fc.uint8Array({ minLength: 0, maxLength: 500 })),
  })
  .map(({ names, bytesList }) =>
    names.map((name, i) => ({
      name,
      sha: gitSha(bytesList[i]),
      url: `${RAW_PREFIX}jam/extension/${name}`,
      bytes: bytesList[i],
    })),
  );

test('U5 downloadChanged: valid entries round-trip their bytes unchanged, in order', async () => {
  await fc.assert(
    fc.asyncProperty(filesCaseArb, async (files) => {
      const served = Object.fromEntries(files.map((f) => [f.url, f.bytes]));
      route = (url) => {
        const b = served[String(url)];
        return b ? binRes(200, b) : jsonRes(404, {});
      };
      const out = await U.downloadChanged(files.map(({ name, sha, url }) => ({ name, sha, url })));
      assert.equal(out.length, files.length);
      files.forEach((f, i) => {
        assert.equal(out[i].name, f.name);
        assert.ok(Buffer.from(out[i].bytes).equals(Buffer.from(f.bytes)), `bytes of ${f.name}`);
      });
    }),
    { numRuns: 60 },
  );
});

test('U6 downloadChanged: rejects on non-repo URL, non-ok response, or bytes whose blob hash differs from the listed sha', async () => {
  const badUrlArb = fc.constantFrom(
    'https://evil.example/payload/',
    'http://raw.githubusercontent.com/mavolty/yt-music-jam/jam/extension/', // wrong scheme
    'https://raw.githubusercontent.com/mavolty/some-other-repo/jam/extension/', // wrong repo
    'https://raw.githubusercontent.com/otheruser/yt-music-jam/jam/extension/', // wrong owner
  );
  const caseArb = fc.record({
    files: filesCaseArb,
    badKind: fc.constantFrom('url', 'http', 'hash'),
    badStatus: fc.constantFrom(404, 500, 403),
    badUrlBase: badUrlArb,
  });
  await fc.assert(
    fc.asyncProperty(caseArb, async ({ files, badKind, badStatus, badUrlBase }) => {
      const [first, ...rest] = files;
      const goodUrl = first.url;
      let badBytes = first.bytes;
      if (badKind === 'hash') badBytes = new Uint8Array([...first.bytes, 0x09]); // different length => different blob hash
      const badUrl = badKind === 'url' ? badUrlBase + first.name : goodUrl;
      route = (url) => {
        const u = String(url);
        if (u === badUrl) return binRes(badStatus, badBytes);
        const other = rest.find((f) => f.url === u);
        return other ? binRes(200, other.bytes) : jsonRes(404, {});
      };
      const list = [{ name: first.name, sha: first.sha, url: badUrl }, ...rest.map(({ name, sha, url }) => ({ name, sha, url }))];
      await assert.rejects(U.downloadChanged(list), Error, `${badKind} status=${badStatus}`);
    }),
    { numRuns: 80 },
  );
});

// ---------- writeFiles ----------

test('U7 writeFiles: every file written exactly once with exact bytes, close after write, manifest.json last', async () => {
  const caseArb = fc.record({
    names: namesArb, // distinct; includes manifest.json sometimes
    bytesList: padArb(POOL.length, fc.uint8Array({ minLength: 0, maxLength: 200 })),
  });
  await fc.assert(
    fc.asyncProperty(caseArb, async ({ names, bytesList }) => {
      const files = names.map((name, i) => ({ name, bytes: bytesList[i] }));
      const events = [];
      const dir = {
        getFileHandle: async (name, opts) => {
          events.push({ op: 'open', name, create: opts?.create === true });
          return {
            createWritable: async () => {
              events.push({ op: 'writable', name });
              return {
                write: async (b) => events.push({ op: 'write', name, bytes: Buffer.from(b.buffer, b.byteOffset, b.byteLength) }),
                close: async () => events.push({ op: 'close', name }),
              };
            },
          };
        },
      };
      await U.writeFiles(dir, files);
      assert.equal(events.length, files.length * 4, 'exactly one open+writable+write+close per file');
      for (const f of files) {
        const mine = events.filter((e) => e.name === f.name);
        assert.deepEqual(mine.map((e) => e.op), ['open', 'writable', 'write', 'close'], `${f.name} op order`);
        assert.ok(mine[0].create, 'getFileHandle called with create: true');
        assert.ok(mine[2].bytes.equals(Buffer.from(f.bytes.buffer, f.bytes.byteOffset, f.bytes.byteLength)), `${f.name} exact bytes`);
      }
      if (names.includes('manifest.json')) {
        const manifestOpen = events.findIndex((e) => e.name === 'manifest.json');
        const lastNonManifest = Math.max(...events.map((e, i) => (e.name !== 'manifest.json' ? i : -1)));
        assert.ok(manifestOpen > lastNonManifest, 'manifest.json block must come after every other file');
      }
    }),
    { numRuns: 300 },
  );
});

// ---------- landed ----------

test('U8 landed: true iff every changed file\'s local blob hash now equals its listed sha', async () => {
  const caseArb = fc
    .record({
      names: namesArb,
      modes: padArb(POOL.length, fc.constantFrom('match', 'mismatch', 'gone')),
      bytesList: padArb(POOL.length, fc.uint8Array({ minLength: 0, maxLength: 300 })),
      shas: padArb(POOL.length, shaArb),
    })
    .map(({ names, modes, bytesList, shas }) => {
      const localHash = names.map((_, i) => gitSha(bytesList[i]));
      const changed = names.map((name, i) => ({ name, sha: modes[i] === 'match' ? localHash[i] : shas[i] }));
      const local = Object.fromEntries(names.map((name, i) => [name, { mode: modes[i], bytes: bytesList[i] }]));
      const expected = names.every((_, i) => modes[i] === 'match');
      return { changed, local, expected };
    });
  await fc.assert(
    fc.asyncProperty(caseArb, async ({ changed, local, expected }) => {
      route = (url) => {
        const u = String(url);
        if (u.startsWith(EXT_URL)) {
          const f = local[u.slice(EXT_URL.length)];
          if (!f || f.mode === 'gone') return binRes(404, new Uint8Array(0));
          return binRes(200, f.bytes);
        }
        return jsonRes(404, {});
      };
      assert.equal(await U.landed(changed), expected);
    }),
    { numRuns: 40 },
  );
});

test('U8b landed: empty change list is vacuously landed (true)', async () => {
  route = () => jsonRes(500, {});
  assert.equal(await U.landed([]), true);
});

// ---------- isThisExtension ----------

test('U9 isThisExtension: true iff picked manifest.json hash-equals local manifest.json; errors yield false, not throw', async () => {
  const caseArb = fc.record({
    local: fc.uint8Array({ minLength: 0, maxLength: 200 }),
    picked: fc.uint8Array({ minLength: 0, maxLength: 200 }),
    scenario: fc.constantFrom('ok', 'no-handle', 'no-file', 'no-buffer'),
  });
  await fc.assert(
    fc.asyncProperty(caseArb, async ({ local, picked, scenario }) => {
      route = (url) => (String(url) === `${EXT_URL}manifest.json` ? binRes(200, local) : jsonRes(404, {}));
      const dir = {
        getFileHandle: async (name) => {
          if (scenario === 'no-handle') throw new Error('no handle');
          if (name !== 'manifest.json') throw new Error('wrong file');
          return {
            getFile: async () => {
              if (scenario === 'no-file') throw new Error('file gone');
              return {
                arrayBuffer: async () => {
                  if (scenario === 'no-buffer') throw new Error('unreadable');
                  const ab = new ArrayBuffer(picked.byteLength);
                  new Uint8Array(ab).set(picked);
                  return ab;
                },
              };
            },
          };
        },
      };
      const expected = scenario === 'ok' && gitSha(picked) === gitSha(local);
      const got = await U.isThisExtension(dir); // must not throw
      assert.equal(got, expected, `scenario=${scenario} localLen=${local.byteLength} pickedLen=${picked.byteLength}`);
    }),
    { numRuns: 60 },
  );
});
