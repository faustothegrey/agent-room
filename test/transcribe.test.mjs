import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cleanTranscript, handleTranscribe } from '../src/docs-routes.mjs';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'transcribe-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function invokeTranscribe({
  method = 'POST',
  headers = {
    host: '127.0.0.1:5566',
    origin: 'http://127.0.0.1:5566',
    'content-type': 'audio/webm;codecs=opus',
  },
  chunks = [Buffer.from('fake-webm-audio')],
  abortAfterFirstChunk = false,
  opts = {},
} = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = method;
    req.headers = headers;
    let destroyed = false;
    req.destroy = () => { destroyed = true; };
    const res = {
      status: 0,
      headers: {},
      ended: false,
      writeHead(status, hdrs) { this.status = status; this.headers = hdrs; },
      end(body = '') {
        this.ended = true;
        queueMicrotask(() => resolve({ status: this.status, headers: this.headers, body: String(body), destroyed }));
      },
    };
    const handled = handleTranscribe(req, res, new URL('http://127.0.0.1:5566/__transcribe'), opts);
    assert.equal(handled, true);
    if (res.ended) return;
    for (let i = 0; i < chunks.length; i++) {
      if (destroyed) break;
      req.emit('data', chunks[i]);
      if (abortAfterFirstChunk && i === 0) {
        req.emit('aborted');
        resolve({ status: res.status, headers: res.headers, body: '', aborted: true, destroyed });
        return;
      }
    }
    if (!destroyed) req.emit('end');
  });
}

test('handleTranscribe transcribes valid audio, ignores codec params, uses private temp file and deletes it', async (t) => {
  const dir = makeTempDir(t);
  const lock = { busy: false };
  let seenPath = null;
  let seenBytes = null;
  let seenFileMode = null;
  let seenDirMode = null;

  const res = await invokeTranscribe({
    headers: {
      host: '127.0.0.1:5566',
      origin: 'http://127.0.0.1:5566',
      'content-type': 'audio/webm; codecs=opus',
    },
    chunks: [Buffer.from('part-1-'), Buffer.from('part-2')],
    opts: {
      tempDir: dir,
      lock,
      transcribe: async (file) => {
        seenPath = file;
        seenBytes = readFileSync(file);
        seenFileMode = statSync(file).mode & 0o777;
        seenDirMode = statSync(dirname(file)).mode & 0o777;
        return '  Hello from voice input.\n';
      },
    },
  });

  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^application\/json/);
  assert.deepEqual(JSON.parse(res.body), { text: 'Hello from voice input.' });
  assert.ok(seenPath?.endsWith('.webm'));
  assert.equal(seenBytes.toString(), 'part-1-part-2');
  assert.equal(seenFileMode, 0o600);
  assert.equal(seenDirMode, 0o700);
  assert.equal(existsSync(seenPath), false, 'temp file must be deleted on success');
  assert.equal(existsSync(dirname(seenPath)), false, 'temp dir must be deleted on success');
  assert.equal(lock.busy, false);

  // Also accepts audio/ogg and audio/mp4.
  for (const [ct, ext] of [['audio/ogg;codecs=opus', '.ogg'], ['audio/mp4', '.mp4']]) {
    let extSeen = '';
    const r = await invokeTranscribe({
      headers: { host: '127.0.0.1:5566', origin: 'http://127.0.0.1:5566', 'content-type': ct },
      opts: { tempDir: dir, lock, transcribe: async (file) => { extSeen = file; return 'ok'; } },
    });
    assert.equal(r.status, 200);
    assert.ok(extSeen.endsWith(ext));
    assert.equal(existsSync(extSeen), false);
  }
});

test('handleTranscribe rejects non-POST, foreign origin, missing origin, wrong host, wrong type, and oversized body', async (t) => {
  const dir = makeTempDir(t);
  const opts = { tempDir: dir, lock: { busy: false }, transcribe: async () => 'should not run' };

  const getRes = await invokeTranscribe({ method: 'GET', opts });
  assert.equal(getRes.status, 405);
  assert.equal(getRes.headers.allow, 'POST');

  const foreignOrigin = await invokeTranscribe({
    headers: { host: '127.0.0.1:5566', origin: 'http://evil.example', 'content-type': 'audio/webm' },
    opts,
  });
  assert.equal(foreignOrigin.status, 403);

  const missingOrigin = await invokeTranscribe({
    headers: { host: '127.0.0.1:5566', 'content-type': 'audio/webm' },
    opts,
  });
  assert.equal(missingOrigin.status, 403);

  const foreignHost = await invokeTranscribe({
    headers: { host: 'evil.example:5566', origin: 'http://evil.example:5566', 'content-type': 'audio/webm' },
    opts,
  });
  assert.equal(foreignHost.status, 403);

  const wrongType = await invokeTranscribe({
    headers: { host: '127.0.0.1:5566', origin: 'http://127.0.0.1:5566', 'content-type': 'application/json' },
    opts,
  });
  assert.equal(wrongType.status, 415);

  for (const inherited of ['toString', 'constructor', 'valueOf', '__proto__']) {
    const inheritedType = await invokeTranscribe({
      headers: { host: '127.0.0.1:5566', origin: 'http://127.0.0.1:5566', 'content-type': inherited },
      opts,
    });
    assert.equal(inheritedType.status, 415, `expected 415 for inherited key ${inherited}`);
  }

  const tooLarge = await invokeTranscribe({
    chunks: [Buffer.alloc(600), Buffer.alloc(600)],
    opts: { ...opts, maxBytes: 1024 },
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.destroyed, true);
});

test('handleTranscribe enforces single-flight (429 when busy) and aborted uploads do not block later ones', async (t) => {
  const dir = makeTempDir(t);
  const lock = { busy: false };

  // 1. Aborted upload before end never takes the lock; subsequent request succeeds.
  let transcribeCalls = 0;
  const aborted = await invokeTranscribe({
    chunks: [Buffer.from('partial-chunk'), Buffer.from('never-sent')],
    abortAfterFirstChunk: true,
    opts: {
      tempDir: dir,
      lock,
      transcribe: async () => { transcribeCalls++; return 'unexpected'; },
    },
  });
  assert.equal(aborted.aborted, true);
  assert.equal(transcribeCalls, 0);
  assert.equal(lock.busy, false);

  const afterAbort = await invokeTranscribe({
    opts: {
      tempDir: dir,
      lock,
      transcribe: async () => { transcribeCalls++; return 'recovered'; },
    },
  });
  assert.equal(afterAbort.status, 200);
  assert.deepEqual(JSON.parse(afterAbort.body), { text: 'recovered' });
  assert.equal(transcribeCalls, 1);

  // 2. Concurrent request while transcription is running gets 429; after completion, lock is released.
  let releaseFirst;
  let startedFirst;
  const firstStarted = new Promise((r) => { startedFirst = r; });
  const firstPromise = invokeTranscribe({
    opts: {
      tempDir: dir,
      lock,
      transcribe: async () => {
        startedFirst();
        await new Promise((r) => { releaseFirst = r; });
        return 'first done';
      },
    },
  });
  await firstStarted;

  const busyRes = await invokeTranscribe({
    opts: { tempDir: dir, lock, transcribe: async () => 'second' },
  });
  assert.equal(busyRes.status, 429);

  releaseFirst();
  const firstRes = await firstPromise;
  assert.equal(firstRes.status, 200);
  assert.deepEqual(JSON.parse(firstRes.body), { text: 'first done' });
  assert.equal(lock.busy, false);
});

test('handleTranscribe treats empty output and bracketed markers as empty text, deletes temp file on failure, and reports 503 when LocalTTS is missing', async (t) => {
  const dir = makeTempDir(t);
  const lock = { busy: false };

  assert.equal(cleanTranscript(''), '');
  assert.equal(cleanTranscript('   \n '), '');
  assert.equal(cleanTranscript('[BLANK_AUDIO]'), '');
  assert.equal(cleanTranscript('  [BLANK_AUDIO]  [MUSIC] \n'), '');
  assert.equal(cleanTranscript('Hello [world]'), 'Hello [world]');

  const blankRes = await invokeTranscribe({
    opts: { tempDir: dir, lock, transcribe: async () => '[BLANK_AUDIO]\n' },
  });
  assert.equal(blankRes.status, 200);
  assert.deepEqual(JSON.parse(blankRes.body), { text: '' });

  // Temp file deleted on failure.
  let failedPath = null;
  const failRes = await invokeTranscribe({
    opts: {
      tempDir: dir,
      lock,
      transcribe: async (file) => {
        failedPath = file;
        assert.equal(existsSync(file), true);
        throw new Error('whisper crashed');
      },
    },
  });
  assert.equal(failRes.status, 503);
  assert.match(failRes.body, /whisper crashed/);
  assert.ok(failedPath);
  assert.equal(existsSync(failedPath), false, 'temp file must be deleted on failure');
  assert.equal(existsSync(dirname(failedPath)), false, 'temp dir must be deleted on failure');
  assert.equal(lock.busy, false);

  // Missing LocalTTS executable returns 503 with a short reason.
  const missingRes = await invokeTranscribe({
    opts: { tempDir: dir, lock, localttsDir: join(dir, 'no-such-localtts') },
  });
  assert.equal(missingRes.status, 503);
  assert.match(missingRes.body, /LocalTTS is not available/);
  assert.equal(lock.busy, false);
});
