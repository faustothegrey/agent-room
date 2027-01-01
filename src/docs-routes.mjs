// Screen HTTP routes. The facade supplies the current page and reloadable helpers.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, copyFileSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, networkInterfaces, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleShell, ownHost, refusal } from './host-shell.mjs';
import { handleNotes } from './notes.mjs';

const openInFinder = (target) => new Promise((done, fail) => execFile('open', [target], (err) => err ? fail(err) : done()));

// Input endpoints accept only the page itself: same host, JSON. A page on another site can't send
// a JSON POST here without a CORS preflight, which this server never approves, and the Host check
// stops DNS-rebinding tricks. That matters because the agents act on what the User says.
// The room listens on the LAN too: ownHost (host-shell.mjs) is this machine's own addresses and names.
function fromOwnPage(req) {
  const host = req.headers.host ?? '';
  if (!ownHost(host)) return false;
  if (req.headers.origin && req.headers.origin !== `http://${host}`) return false;
  return (req.headers['content-type'] ?? '').startsWith('application/json');
}

// Picks the best installed macOS Premium or Enhanced voice for `lang` ('en' or 'it') from `say -v '?'`.
export function selectVoice(voiceListOutput, lang) {
  if (typeof voiceListOutput !== 'string' || (lang !== 'en' && lang !== 'it')) return null;
  const prefix = `${lang}_`;
  const premium = [];
  const enhanced = [];
  for (const line of voiceListOutput.split(/\r?\n/)) {
    const m = line.match(/^(.+?)\s+([a-z]{2}[_-][A-Z]{2})\s+#/);
    if (!m) continue;
    const name = m[1].trim();
    const locale = m[2].replace('-', '_').toLowerCase();
    if (!locale.startsWith(prefix)) continue;
    if (/\(Premium\)/i.test(name)) premium.push({ name, locale });
    else if (/\(Enhanced\)/i.test(name)) enhanced.push({ name, locale });
  }
  const pool = premium.length ? premium : enhanced;
  if (!pool.length) return null;
  pool.sort((a, b) => a.name.localeCompare(b.name));
  return pool[0].name;
}

let cachedSayVoices = null;
const listSayVoices = () => {
  if (cachedSayVoices) return cachedSayVoices;
  cachedSayVoices = new Promise((done, fail) => execFile('say', ['-v', '?'], { timeout: 5000 }, (err, stdout) => {
    if (err) { cachedSayVoices = null; return fail(err); }
    done(String(stdout ?? ''));
  }));
  return cachedSayVoices;
};

const synthesizeSayWav = (voice, text, outFile) => new Promise((done, fail) => {
  execFile('say', ['-v', voice, '-o', outFile, '--file-format=WAVE', '--data-format=LEI16@22050', text], { timeout: 15000 }, (err) => {
    if (err) return fail(err);
    done();
  });
});

// POST /__voice: synthesizes a short WAV clip via macOS `say` (Premium/Enhanced voice for en/it)
// and deletes the temporary clip as soon as it is read to serve. Returns 503 when unavailable so
// the browser falls back to speechSynthesis.
export function handleVoice(req, res, url, {
  platform = process.platform,
  listVoices = listSayVoices,
  synthesize = synthesizeSayWav,
  tempDir = tmpdir(),
} = {}) {
  if (url.pathname !== '/__voice') return false;
  const textHeaders = { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' };
  const replyText = (status, body = '', extra = {}) => { res.writeHead(status, { ...textHeaders, ...extra }); res.end(body); };
  if (req.method !== 'POST') { replyText(405, 'Method Not Allowed', { allow: 'POST' }); return true; }
  if (!fromOwnPage(req)) { replyText(403, 'Refused: only the room page can request voice clips.'); return true; }
  if (platform !== 'darwin') { replyText(503, 'Server voice clips are only available on macOS.'); return true; }
  let body = '', tooBig = false;
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 8_192 && !tooBig) { tooBig = true; replyText(413, 'Request too large.'); req.destroy?.(); }
  });
  req.on('end', async () => {
    if (tooBig) return;
    let parsed;
    try { parsed = JSON.parse(body); } catch { return replyText(400, 'Invalid JSON.'); }
    const text = typeof parsed?.text === 'string' ? parsed.text.trim() : '';
    const lang = parsed?.lang === 'it' ? 'it' : parsed?.lang === 'en' ? 'en' : null;
    if (!text || text.length > 500 || !lang) return replyText(400, 'Valid text and lang ("en" or "it") are required.');
    const tmpFile = join(tempDir, `agent-room-voice-${process.pid}-${randomBytes(8).toString('hex')}.wav`);
    try {
      const voicesOutput = await listVoices();
      const voice = selectVoice(voicesOutput, lang);
      if (!voice) return replyText(503, `No Premium or Enhanced ${lang} voice installed.`);
      await synthesize(voice, text, tmpFile);
      const bytes = readFileSync(tmpFile);
      if (!bytes.length) return replyText(503, 'Voice synthesis produced an empty clip.');
      res.writeHead(200, {
        'content-type': 'audio/wav',
        'content-length': String(bytes.length),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-voice-name': voice,
      });
      res.end(bytes);
    } catch (err) {
      replyText(503, err?.message || 'Voice synthesis failed.');
    } finally {
      try { rmSync(tmpFile, { force: true }); } catch {}
    }
  });
  return true;
}

const TRANSCRIBE_MAX_BYTES = 10 * 1024 * 1024;
const TRANSCRIBE_MIME_EXT = new Map([
  ['audio/webm', '.webm'],
  ['audio/ogg', '.ogg'],
  ['audio/mp4', '.mp4'],
]);
const DEFAULT_LOCALTTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'LocalTTS');
const transcribeLock = { busy: false };

export function cleanTranscript(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  if (/^(?:\[[^\]\r\n]+\]\s*)+$/.test(text)) return '';
  return text;
}

function resolveLocalTtsBin(localttsDir) {
  const override = typeof localttsDir === 'string' ? localttsDir.trim() : (process.env.AGENT_ROOM_LOCALTTS ?? '').trim();
  return join(override || DEFAULT_LOCALTTS_DIR, 'localtts');
}

const transcribeWithLocalTts = (file, localttsDir) => new Promise((done, fail) => {
  const bin = resolveLocalTtsBin(localttsDir);
  try {
    accessSync(bin, constants.X_OK);
  } catch {
    return fail(new Error('LocalTTS is not available.'));
  }
  execFile(bin, ['stt', file, '--model', 'small', '-l', 'auto'], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
    if (err) {
      if (err.killed || err.code === 'ETIMEDOUT') return fail(new Error('Transcription timed out.'));
      if (err.code === 'ENOENT') return fail(new Error('LocalTTS is not available.'));
      return fail(new Error('LocalTTS transcription failed.'));
    }
    done(String(stdout ?? ''));
  });
});

// POST /__transcribe: transcribes a raw audio recording via the sibling LocalTTS project.
// Accepts only same-host requests with a matching http://<host> Origin, raw audio/webm|ogg|mp4
// up to 10 MB, and runs one transcription at a time (taking the lock only after the body arrives).
export function handleTranscribe(req, res, url, {
  transcribe = transcribeWithLocalTts,
  localttsDir,
  tempDir = tmpdir(),
  maxBytes = TRANSCRIBE_MAX_BYTES,
  lock = transcribeLock,
} = {}) {
  if (url.pathname !== '/__transcribe') return false;
  const textHeaders = { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' };
  const replyText = (status, body = '', extra = {}) => { res.writeHead(status, { ...textHeaders, ...extra }); res.end(body); };
  if (req.method !== 'POST') { replyText(405, 'Method Not Allowed', { allow: 'POST' }); return true; }
  const host = req.headers.host ?? '';
  const origin = req.headers.origin;
  if (!ownHost(host) || !origin || origin !== `http://${host}`) {
    replyText(403, 'Refused: only the room page can request transcription.');
    return true;
  }
  const mime = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  const ext = TRANSCRIBE_MIME_EXT.get(mime);
  if (!ext) {
    replyText(415, 'Unsupported audio format: expected audio/webm, audio/ogg, or audio/mp4.');
    return true;
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    replyText(413, 'Recording too large (maximum 10 MB).');
    req.destroy?.();
    return true;
  }
  const chunks = [];
  let totalBytes = 0, tooBig = false, aborted = false;
  req.on('aborted', () => { aborted = true; chunks.length = 0; });
  req.on('error', () => { aborted = true; chunks.length = 0; });
  req.on('data', (chunk) => {
    if (tooBig || aborted) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      tooBig = true;
      chunks.length = 0;
      replyText(413, 'Recording too large (maximum 10 MB).');
      req.destroy?.();
      return;
    }
    chunks.push(buf);
  });
  req.on('end', async () => {
    if (tooBig || aborted) return;
    const audio = Buffer.concat(chunks, totalBytes);
    chunks.length = 0;
    if (!audio.length) return replyText(400, 'Empty recording.');
    if (lock.busy) return replyText(429, 'Another transcription is already in progress.');
    lock.busy = true;
    let tmpSubDir = null;
    try {
      tmpSubDir = mkdtempSync(join(tempDir, 'agent-room-stt-'));
      const tmpFile = join(tmpSubDir, `clip${ext}`);
      writeFileSync(tmpFile, audio, { flag: 'wx', mode: 0o600 });
      const raw = await transcribe(tmpFile, localttsDir);
      const text = cleanTranscript(raw);
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(JSON.stringify({ text }));
    } catch (err) {
      const reason = typeof err?.message === 'string' && err.message.trim()
        ? err.message.trim().split(/\r?\n/)[0].slice(0, 200)
        : 'Transcription failed.';
      replyText(503, reason);
    } finally {
      if (tmpSubDir) {
        try { rmSync(tmpSubDir, { recursive: true, force: true }); } catch {}
      }
      lock.busy = false;
    }
  });
  return true;
}

// POST /__finder: opens an existing directory inside the room root in macOS Finder.
// Refused unless from this computer with a matching Origin (refusal in host-shell.mjs) and on macOS.
export function handleFinder(req, res, url, dir, { platform = process.platform, open = openInFinder } = {}) {
  if (url.pathname !== '/__finder') return false;
  const headers = { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' };
  const reply = (status, body = '', extra = {}) => { res.writeHead(status, { ...headers, ...extra }); res.end(body); };
  if (req.method !== 'POST') { reply(405, 'Method Not Allowed', { allow: 'POST' }); return true; }
  const why = refusal(req, { originRequired: true });
  if (why) { reply(why[0], why[1]); return true; }
  if (platform !== 'darwin') { reply(501, 'Open in Finder is only available on macOS.'); return true; }
  let body = '', tooBig = false;
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 16_384 && !tooBig) { tooBig = true; reply(413, 'Request too large.'); req.destroy?.(); }
  });
  req.on('end', () => {
    if (tooBig) return;
    let parsed;
    try { parsed = JSON.parse(body); } catch { return reply(400, 'Invalid JSON.'); }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.path !== 'string') return reply(400, 'Folder path is required.');
    let root;
    try { root = realpathSync(dir); } catch { return reply(500, 'Room folder is unavailable.'); }
    const rel = parsed.path;
    if (rel.includes('\0') || isAbsolute(rel)) return reply(403, 'Forbidden: folder is outside the room.');
    const prefix = root === sep ? sep : root + sep;
    const candidate = resolve(root, rel);
    if (candidate !== root && !candidate.startsWith(prefix)) return reply(403, 'Forbidden: folder is outside the room.');
    let target;
    try { target = realpathSync(candidate); } catch { return reply(404, 'Folder not found.'); }
    if (target !== root && !target.startsWith(prefix)) return reply(403, 'Forbidden: folder is outside the room.');
    let stat;
    try { stat = statSync(target); } catch { return reply(404, 'Folder not found.'); }
    if (!stat.isDirectory()) return reply(400, 'Not a folder.');
    Promise.resolve(open(target)).then(
      () => reply(204),
      (err) => reply(500, err?.message || 'Could not open Finder.'));
  });
  return true;
}

export function createRoutes({ broadcast, resetEvent, handleNext, files, parseSayInput }) {
const { docFiles, inside, servable, isViewable, roomBranch } = files;
// The machine's short name for the header (not the --node name): hostname up to its first dot
// (Machiste.local → Machiste) unless it is an IPv4 address; else the first LAN IPv4 address.
function shortHost() {
  try {
    const name = hostname().trim();
    const short = /^\d{1,3}(\.\d{1,3}){3}$/.test(name) ? name : name.split('.')[0];
    if (short) return short;
  } catch {}
  try { return Object.values(networkInterfaces()).flat().find((i) => i?.family === 'IPv4' && !i.internal)?.address ?? null; } catch { return null; }
}
// Attachments travel base64-encoded in the same-page JSON request and are saved in the board's files/ folder.
const ATTACH_LIMIT = 25 * 1024 * 1024;
const ATTACH_TOTAL = 250 * 1024 * 1024;
const attachName = (name) => String(name ?? '').split(/[\\/]/).pop().replace(/[\x00-\x1f]/g, '').replace(/^\.+/, '').trim() || 'file';
// Saves files ([{ name, data: base64 }]) into folder, created if missing. A name already there is saved
// as name-2.ext, name-3.ext, …: nothing is overwritten. All or nothing: on any failure, the files saved
// by this call are removed and the error is thrown. Returns the names saved, in order.
function saveAttachments(folder, files) {
  const blobs = files.map((f) => {
    const name = attachName(f?.name);
    if (typeof f?.data !== 'string') throw new Error(`${name}: no content.`);
    const data = Buffer.from(f.data, 'base64');
    if (data.length > ATTACH_LIMIT) throw new Error(`${name} is over 25 MB.`);
    return { name, data };
  });
  if (blobs.reduce((total, file) => total + file.data.length, 0) > ATTACH_TOTAL) throw new Error('Over 250 MB at once: attach fewer files per message.');
  return writeAttachments(folder, blobs, ({ data }, path) => writeFileSync(path, data, { flag: 'wx' }));
}

function writeAttachments(folder, files, write) {
  const saved = [];
  try {
    mkdirSync(folder, { recursive: true });
    for (const file of files) {
      const { name } = file;
      const ext = extname(name), stem = name.slice(0, name.length - ext.length);
      for (let n = 1; ; n++) {
        const candidate = n === 1 ? name : `${stem}-${n}${ext}`;
        try { write(file, join(folder, candidate)); saved.push(candidate); break; } catch (err) {
          if (err.code === 'EEXIST') continue;
          try { rmSync(join(folder, candidate), { force: true }); } catch {} // created by this call, partly written
          throw err;
        }
      }
    }
  } catch (err) {
    removeAttachments(folder, saved);
    throw err;
  }
  return saved;
}
const attachmentLine = (text, names) => (text ? text + '\n\n' : '') + 'Attached: ' + names.map((name) => 'files/' + name).join(', ');
const removeAttachments = (folder, names) => { for (const f of names) rmSync(join(folder, f), { force: true }); };

function readJson(req, limit = 100_000) {
  return new Promise((done) => {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > limit) req.destroy(); });
    req.on('end', () => { try { done(JSON.parse(body)); } catch { done(null); } });
  });
}

// Serves the page, its event stream, the file list and the two inputs (say, show); returns false
// for any other path.
function handleScreen(req, res, url, dir, screen) {
  const send = (status, type, body) => { res.writeHead(status, { 'content-type': type }); res.end(body); };
  if (url.pathname === '/__preview-picker.js') {
    if (req.method !== 'GET') { send(405, 'text/plain; charset=utf-8', 'Use GET.'); return true; }
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff' });
    res.end(PREVIEW_PICKER_JS);
    return true;
  }
  if (handleNext(req, res, url, screen)) return true;
  if (handleShell(req, res, url)) return true; // the terminal pane (host-shell.mjs)
  if (handleFinder(req, res, url, dir)) return true; // Open in Finder (macOS, local only)
  if (handleVoice(req, res, url)) return true; // macOS say TTS clip for room announcements
  if (handleTranscribe(req, res, url)) return true; // LocalTTS STT for push-to-talk voice input
  if (handleNotes(req, res, url, dir)) return true; // the Notes pane (notes.mjs)
  // The heartbeat: the page and the Dock app ask every few seconds; a new pid means a new process.
  if (url.pathname === '/__health') {
    send(200, 'application/json', JSON.stringify({ app: 'agent-room', pid: process.pid, root: dir, host: shortHost(),
      startedAt: screen.startedAt ?? null, board: screen.room?.active ?? null, pages: screen.clients.size }));
    return true;
  }
  if (url.pathname === '/__board') {
    if (req.method !== 'GET') { send(405, 'text/plain; charset=utf-8', 'Use GET.'); return true; }
    if (!screen.boardState) { send(409, 'text/plain; charset=utf-8', 'Board state is unavailable in this room.'); return true; }
    try { send(200, 'application/json', JSON.stringify(screen.boardState())); }
    catch (err) { send(500, 'text/plain; charset=utf-8', err.message); }
    return true;
  }
  if (url.pathname === '/__rooms') {
    if (req.method !== 'GET') { send(405, 'text/plain', 'Use GET.'); return true; }
    if (!screen.listRooms) { send(409, 'text/plain', 'Room discovery is unavailable.'); return true; }
    screen.listRooms().then((rooms) => send(200, 'application/json', JSON.stringify(rooms)),
      (err) => send(500, 'text/plain; charset=utf-8', err.message));
    return true;
  }
  if (url.pathname === '/__provider-health') {
    if (!screen.providerHealth || !screen.checkProviderHealth) { send(409, 'text/plain', 'Provider health is unavailable.'); return true; }
    if (req.method !== 'GET' && (req.method !== 'POST' || !fromOwnPage(req))) { send(403, 'text/plain', 'Refused.'); return true; }
    Promise.resolve().then(() => req.method === 'GET' ? screen.providerHealth() : screen.checkProviderHealth()).then(
      (data) => send(200, 'application/json', JSON.stringify(data)), (err) => send(500, 'text/plain; charset=utf-8', err.message));
    return true;
  }
  if (url.pathname === '/__prompt-test') {
    if (req.method !== 'POST' || !fromOwnPage(req)) { send(403, 'text/plain', 'Refused: only the room page can run a prompt test.'); return true; }
    if (!screen.testPrompt) { send(409, 'text/plain', 'Prompt tests are unavailable in this room.'); return true; }
    readJson(req).then((body) => screen.testPrompt(body)).then(
      (result) => send(200, 'application/json', JSON.stringify(result)),
      (err) => send(400, 'text/plain; charset=utf-8', err.message));
    return true;
  }
  if (url.pathname === '/__capability-test') {
    if (req.method !== 'POST' || !fromOwnPage(req)) { send(403, 'text/plain', 'Refused: only the room page can run a capability test.'); return true; }
    if (!screen.testCapabilities) { send(409, 'text/plain', 'Capability tests are unavailable in this room.'); return true; }
    Promise.resolve().then(() => screen.testCapabilities()).then(
      (result) => send(200, 'application/json', JSON.stringify(result)),
      (err) => send(400, 'text/plain; charset=utf-8', err.message));
    return true;
  }
  // The Instructions tab: the prompt catalog, with each rulebook's current text.
  if (url.pathname === '/__instructions') {
    if (req.method !== 'GET') { send(405, 'text/plain', 'Use GET.'); return true; }
    if (!screen.instructions) { send(409, 'text/plain', 'Instructions are unavailable in this room.'); return true; }
    try { send(200, 'application/json', JSON.stringify(screen.instructions())); }
    catch (err) { send(500, 'text/plain; charset=utf-8', err.message); }
    return true;
  }
  // The Schedule page: recurring discussion tasks and quota floor for this room.
  if (url.pathname === '/__schedule') {
    if (!screen.getSchedule || !screen.saveSchedule) { send(409, 'text/plain', 'Schedule is unavailable in this room.'); return true; }
    if (req.method === 'GET') {
      Promise.resolve().then(() => screen.getSchedule()).then(
        (data) => send(200, 'application/json', JSON.stringify(data)),
        (err) => send(500, 'text/plain; charset=utf-8', err.message));
      return true;
    }
    if (req.method !== 'POST' || !fromOwnPage(req)) { send(403, 'text/plain', 'Refused: only the room page can update the schedule.'); return true; }
    readJson(req).then((body) => screen.saveSchedule(body)).then(
      (result) => send(200, 'application/json', JSON.stringify(result)),
      (err) => send(400, 'text/plain; charset=utf-8', err.message));
    return true;
  }
  // The Boards board queue: Markdown files in discussions/queue/ with room-local order and launch.
  if (url.pathname === '/__queue') {
    if (!screen.getQueue || !screen.saveQueue) { send(409, 'text/plain', 'Queue is unavailable in this room.'); return true; }
    if (req.method === 'GET') {
      Promise.resolve().then(() => screen.getQueue()).then(
        (data) => send(200, 'application/json', JSON.stringify(data)),
        (err) => send(500, 'text/plain; charset=utf-8', err.message));
      return true;
    }
    if (req.method !== 'POST' || !fromOwnPage(req)) { send(403, 'text/plain', 'Refused: only the room page can update the queue.'); return true; }
    readJson(req).then((body) => screen.saveQueue(body)).then(
      (result) => send(200, 'application/json', JSON.stringify(result)),
      (err) => err?.payload
        ? send(err.status ?? 409, 'application/json', JSON.stringify(err.payload))
        : send(err?.status ?? 400, 'text/plain; charset=utf-8', err.message));
    return true;
  }
  if (url.pathname === '/__files') {
    let files = [];
    try { files = docFiles(dir, screen); } catch {} // no discussions/ yet
    if (url.searchParams.get('detail') === '1') {
      const unviewable = files.filter((f) => {
        const full = inside(dir, f);
        return full ? !isViewable(full) : false;
      });
      const branch = roomBranch(dir);
      send(200, 'application/json', JSON.stringify({ files, unviewable, branch }));
      return true;
    }
    send(200, 'application/json', JSON.stringify(files));
    return true;
  }
  if (url.pathname === '/__settings') {
    if (!screen.getSettings || !screen.saveSettings) { send(409, 'text/plain', 'Settings are unavailable in this room.'); return true; }
    if (req.method === 'GET') {
      Promise.resolve().then(() => screen.getSettings()).then(
        (settings) => send(200, 'application/json', JSON.stringify(settings)),
        (err) => send(500, 'text/plain; charset=utf-8', err.message));
      return true;
    }
    if (req.method !== 'POST' || !fromOwnPage(req)) { send(403, 'text/plain', 'Refused: only the room page can save settings.'); return true; }
    readJson(req).then((body) => screen.saveSettings(body)).then(
      (result) => send(200, 'application/json', JSON.stringify(result)),
      (err) => send(400, 'text/plain; charset=utf-8', err.message));
    return true;
  }
  // A received snapshot's files, while its line is open in View (or still its latest round).
  if (url.pathname === '/__rfiles') {
    const q = url.searchParams;
    send(200, 'application/json', JSON.stringify(screen.receivedFiles?.(q.get('d') ?? '', q.get('n') ?? '', q.get('c') ?? '') ?? []));
    return true;
  }
  if (['/__view', '/__pair'].includes(url.pathname)) {
    if (req.method !== 'POST' || !fromOwnPage(req)) { send(403, 'text/plain; charset=utf-8', 'Refused: only the room page can do this.'); return true; }
    const act = url.pathname === '/__view' ? screen.view : screen.pair;
    if (!act) { send(409, 'text/plain; charset=utf-8', 'This room doesn\'t replicate (start it with --node).'); return true; }
    readJson(req).then((body) => (url.pathname === '/__view' ? act({ ...body, client: req.headers['x-view-client'] }) : act(String(body?.peer ?? ''), !!body?.confirm))).then(
      (result) => send(200, 'application/json', JSON.stringify(result)),
      (err) => send(400, 'text/plain; charset=utf-8', err.message));
    return true;
  }
  if (['/__say', '/__show', '/__work', '/__workerinfo', '/__newroom', '/__primary', '/__retry', '/__agent-enabled', '/__follow-up-permission', '/__cancelclose', '/__cancelreturn', '/__stopworker', '/__discard', '/__merge', '/__catchup'].includes(url.pathname)) {
    if (req.method !== 'POST' || !fromOwnPage(req)) { send(403, 'text/plain; charset=utf-8', 'Refused: only the room page can send input.'); return true; }
    readJson(req, ['/__say', '/__work'].includes(url.pathname) ? ATTACH_TOTAL * 1.4 : undefined).then((body) => {
      if (url.pathname === '/__newroom') {
        if (!screen.newRoom) return send(409, 'text/plain; charset=utf-8', 'This room can\'t open another one.');
        // {}: the chooser's answer; { token }: Create room for that answer (see newRoom in ui.mjs).
        return screen.newRoom(body ?? {}).then((r) => send(200, 'application/json', JSON.stringify(r)),
          (err) => send(err.status ?? 500, 'text/plain; charset=utf-8', err.message));
      }
      if (url.pathname === '/__primary') {
        if (screen.peek) return send(409, 'text/plain; charset=utf-8', 'Read-only: return to the active board first.');
        if (screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain; charset=utf-8', 'Read-only: return to this node before changing the primary room.');
        if (!screen.setPrimary) return send(409, 'text/plain; charset=utf-8', 'Primary room is unavailable in this room.');
        return Promise.resolve().then(() => screen.setPrimary(body?.primary)).then(
          (result) => send(200, 'application/json', JSON.stringify(result)),
          (err) => send(err.status ?? 400, 'text/plain; charset=utf-8', err.message));
      }
      if (url.pathname === '/__show') {
        const target = typeof body?.file === 'string' ? servable(dir, body.file, screen) : null;
        if (!target || !isViewable(target)) return send(404, 'text/plain; charset=utf-8', 'No such document.');
        screen.doc = body.file;
        broadcast(screen, { type: 'doc', file: body.file });
        return send(204, 'text/plain', '');
      }
      if (url.pathname === '/__workerinfo') { // the Worker tab is shown: recheck its branches (sent as a workerinfo event)
        screen.refreshWorker?.();
        return send(204, 'text/plain', '');
      }
      if (url.pathname === '/__cancelclose') {
        if (screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain', 'Read-only: return to this node before cancelling Close.');
        if (!screen.cancelClose?.(body?.name)) return send(409, 'text/plain; charset=utf-8', 'Close is no longer waiting for the worker.');
        return send(204, 'text/plain', '');
      }
      if (url.pathname === '/__cancelreturn') {
        if (screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain', 'Read-only: return to this node before cancelling a board return.');
        if (!screen.cancelReturn?.(body?.id)) return send(409, 'text/plain; charset=utf-8', 'This board is no longer waiting for that result.');
        return send(204, 'text/plain', '');
      }
      if (url.pathname === '/__discard') {
        if (screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain', 'Read-only: return to this node before discarding worker work.');
        if (!screen.discardPreview || !screen.closeAndDiscard) return send(409, 'text/plain; charset=utf-8', 'Close and Discard is unavailable.');
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        if (!name) return send(400, 'text/plain; charset=utf-8', 'Sprint name is required.');
        const act = body?.snapshot ? screen.closeAndDiscard(name, String(body.snapshot)) : screen.discardPreview(name);
        return Promise.resolve(act).then(
          (result) => send(200, 'application/json', JSON.stringify(result)),
          (err) => send(409, 'text/plain; charset=utf-8', err.message));
      }
      if (url.pathname === '/__merge') {
        if (screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain', 'Read-only: return to this node before merging worker work.');
        const keepOpen = body?.keepOpen === true;
        const previewFn = keepOpen ? screen.mergePreview : screen.mergePreviewClose;
        const mergeFn = keepOpen ? screen.mergeLane : screen.closeAndMerge;
        if (!previewFn || !mergeFn) return send(409, 'text/plain; charset=utf-8', keepOpen ? 'Merge is unavailable.' : 'Merge and Close is unavailable.');
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        if (!name) return send(400, 'text/plain; charset=utf-8', 'Sprint name is required.');
        const act = body?.snapshot ? mergeFn(name, String(body.snapshot)) : previewFn(name);
        return Promise.resolve(act).then(
          (result) => send(200, 'application/json', JSON.stringify(result)),
          (err) => send(409, 'text/plain; charset=utf-8', err.message));
      }
      if (url.pathname === '/__catchup') {
        if (screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain', 'Read-only: return to this node before catching up.');
        if (!screen.catchUpMerge) return send(409, 'text/plain; charset=utf-8', 'Catch up is unavailable.');
        const name = typeof body?.name === 'string' ? body.name.trim() : '';
        if (!name) return send(400, 'text/plain; charset=utf-8', 'Sprint name is required.');
        return Promise.resolve(screen.catchUpMerge(name)).then(
          (result) => send(200, 'application/json', JSON.stringify(result)),
          (err) => send(409, 'text/plain; charset=utf-8', err.message));
      }
      if (url.pathname === '/__agent-enabled') {
        if (screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain', 'Read-only: return to this node before changing discussion agents.');
        if (!screen.setAgentEnabled) return send(409, 'text/plain', 'Discussion agent controls are unavailable.');
        return Promise.resolve().then(() => screen.setAgentEnabled(body?.name, body?.enabled, body?.member === true)).then(() => send(204, 'text/plain', ''), (err) => send(400, 'text/plain', err.message));
      }
      if (url.pathname === '/__follow-up-permission') {
        if (screen.peek) return send(409, 'text/plain', 'Read-only: return to the active board first.');
        if (screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain', 'Read-only: return to this node before changing follow-up permission.');
        if (!screen.setFollowUpPermission) return send(409, 'text/plain', 'Follow-up scheduling permission is unavailable.');
        return Promise.resolve().then(() => screen.setFollowUpPermission(body?.allow === true)).then(() => send(204, 'text/plain', ''), (err) => send(400, 'text/plain', err.message));
      }
      if (url.pathname === '/__retry') {
        if (!screen.retryWork) return send(409, 'text/plain', 'Retry is unavailable.');
        return Promise.resolve(screen.retryWork(body?.id, body?.settings)).then(() => send(204, 'text/plain', ''), (err) => send(400, 'text/plain', err.message));
      }
      if (url.pathname === '/__stopworker') {
        if (screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain', 'Read-only: return to this node before stopping the worker.');
        if (!screen.stopWorker) return send(409, 'text/plain', 'Stopping the worker is unavailable.');
        try { screen.stopWorker(body?.mode); } catch (err) { return send(400, 'text/plain', err.message); }
        return send(204, 'text/plain', '');
      }
      const files = Array.isArray(body?.files) && body.files.length ? body.files : null;
      if (url.pathname === '/__work') {
        if (screen.peek) return send(409, 'text/plain; charset=utf-8', 'Read-only: you are peeking at a closed board. Click Back to return to the active board first.');
        if (!screen.work) return send(409, 'text/plain; charset=utf-8', 'This room has no worker input; the page only watches.');
        if (files && screen.isViewing?.(req.headers['x-view-client'])) return send(409, 'text/plain', 'Read-only: return to this node before sending attachments.');
        if (files && !screen.room?.workbench) return send(409, 'text/plain', 'Worker attachments are only available on workbenches. Nothing was sent.');
        if (typeof body?.text !== 'string' || (!body.text.trim() && !files)) return send(400, 'text/plain; charset=utf-8', 'Nothing to send.');
        if (files) return sayWithFiles(body.text.trim(), files, false, undefined, screen.work);
        screen.work(body.text.trim());
        return send(204, 'text/plain', '');
      }
      if (!screen.say) return send(409, 'text/plain; charset=utf-8', 'This room is typed in the terminal; the page only watches.');
      const parsedSay = parseSayInput(body?.text);
      if (typeof body?.text !== 'string' || (parsedSay.empty && !files)) return send(400, 'text/plain; charset=utf-8', 'Nothing to send.');
      // While peeking at a closed board, non-command messages and attachments are refused so nothing can go to the wrong board.
      if (screen.peek && (files || !parsedSay.isCommand)) return send(409, 'text/plain; charset=utf-8', 'Read-only: you are peeking at a closed board. Click Back to return to the active board first.');
      // While another node's line is open in View, it is read-only: only these commands pass.
      if (screen.isViewing?.(req.headers['x-view-client']) && !VIEW_COMMANDS.includes(parsedSay.text)) return send(409, 'text/plain; charset=utf-8', `Read-only: you are viewing a received line. Go back to this node's line first.`);
      // When the caller names the board it expects this context to hold (e.g. MCP send_message),
      // refuse without delivering if the context has switched to another board meanwhile.
      if (body?.board !== undefined && body.board !== (screen.room?.active ?? null)) {
        return send(409, 'text/plain; charset=utf-8', `Board changed: expected ${body.board}, active is ${screen.room?.active ?? 'none'}. Nothing was sent.`);
      }
      if (files) {
        if (screen.room?.workbench && !screen.work) return send(409, 'text/plain; charset=utf-8', 'This room has no worker input; the page only watches.');
        return sayWithFiles(parsedSay.text, files, body.confirmed === true, body.researchKind,
          screen.room?.workbench ? screen.work : undefined);
      }
      const warning = screen.say(parsedSay.text, body.confirmed === true, body.researchKind);
      if (typeof warning === 'string') return send(409, 'text/plain; charset=utf-8', warning);
      send(204, 'text/plain', '');
    });
    return true;
  }
  // The board may still need a title and folder. Give each queued send its own staging folder.
  async function sayWithFiles(text, files, confirmed, researchKind, work) {
    const fail = (status, message) => send(status, 'text/plain; charset=utf-8', message + ' Nothing was sent.');
    if (!work && text.startsWith('/')) return fail(400, 'Attachments go with a message, not a command.');
    const active = work ? null : screen.room?.active;
    let folder, saved;
    try {
      folder = active ? join(dir, active, 'files') : mkdtempSync(join(dir, '.agent-room-attachments-'));
      saved = saveAttachments(folder, files);
    } catch (err) {
      if (folder && !active) rmSync(folder, { recursive: true, force: true });
      return fail(/over 25 MB|Over 250 MB/.test(err.message) ? 413 : 400, `Couldn't save the attachments: ${err.message}`);
    }
    const staged = active ? undefined : {
      folder,
      // Another queued message may have created the board before this send runs.
      placeIn: (destination) => attachmentLine(text, writeAttachments(destination, saved.map((name) => ({ name })),
        ({ name }, path) => copyFileSync(join(folder, name), path, constants.COPYFILE_EXCL))),
      removeFrom: (destination) => removeAttachments(destination, saved),
    };
    let warning;
    try {
      const line = attachmentLine(text, saved);
      warning = work ? await work(line, staged) : screen.say(line, confirmed, researchKind, staged);
    } catch (err) { warning = err.message; }
    if (work) rmSync(folder, { recursive: true, force: true });
    if (typeof warning === 'string') {
      if (!work && staged) rmSync(folder, { recursive: true, force: true });
      if (!staged) removeAttachments(folder, saved);
      return fail(409, warning);
    }
    send(204, 'text/plain', '');
  }
  if (url.pathname !== '/__events') return false;
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  screen.clients.add(res);
  req.on('close', () => screen.clients.delete(res));
  // A page that (re)connects first gets everything so far, so it never shows a partial room.
  res.write(`data: ${JSON.stringify(resetEvent(screen))}\n\n`);
  return true;
}

// What the page can still send while viewing another node's line.
const VIEW_COMMANDS = ['/usage', '/reload', '/restart', '/quit', '/shutdown'];

// Small dev-only script an app can include via <script src="http://…/__preview-picker.js"></script>.
// When framed inside agent-room, it reports the app's current route (including SPA navigation)
// and supports Point mode (highlight + intercept one click) to the room's origin derived from
// this script's own URL. Standalone tabs do nothing.
const PREVIEW_PICKER_JS = `(() => {
  if (typeof window === 'undefined' || window.parent === window) return;
  if (window.__agentRoomPreviewPickerInstalled) return;
  let roomOrigin = null;
  try {
    let src = document.currentScript && document.currentScript.src;
    if (!src) {
      const scripts = document.scripts || [];
      for (let i = scripts.length - 1; i >= 0; i--) {
        if (/__preview-picker\\.js(?:\\?|$)/.test(scripts[i].src || '')) { src = scripts[i].src; break; }
      }
    }
    if (!src) return;
    const parsed = new URL(src);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    roomOrigin = parsed.origin;
  } catch { return; }
  window.__agentRoomPreviewPickerInstalled = true;
  let lastRoute = null;
  const currentRoute = () => (location.pathname || '/') + (location.search || '') + (location.hash || '');
  const postToRoom = (payload) => { try { window.parent.postMessage(payload, roomOrigin); } catch {} };
  const report = (force) => {
    const route = currentRoute();
    if (!force && route === lastRoute) return;
    lastRoute = route;
    postToRoom({ type: 'agent-room:preview-route', route });
  };
  const wrapHistory = (name) => {
    const orig = history && history[name];
    if (typeof orig !== 'function') return;
    history[name] = function (...args) {
      const result = orig.apply(this, args);
      report(false);
      return result;
    };
  };
  wrapHistory('pushState');
  wrapHistory('replaceState');
  window.addEventListener('popstate', () => report(false));
  window.addEventListener('hashchange', () => report(false));

  const cssEsc = (s) => (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(s) : String(s).replace(/([^a-zA-Z0-9_-])/g, '\\\\$1');
  const shortText = (el) => {
    const raw = (el.innerText || el.textContent || (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title'))) || '');
    return String(raw).replace(/\\s+/g, ' ').trim().slice(0, 60);
  };
  const selectorFor = (el) => {
    const parts = [];
    let cur = el;
    while (cur && cur.nodeType === 1 && parts.length < 4) {
      const tag = String(cur.tagName || 'div').toLowerCase();
      if (tag === 'html') break;
      if (cur.id) { parts.unshift('#' + cssEsc(cur.id)); break; }
      const testId = cur.getAttribute && cur.getAttribute('data-testid');
      if (testId) { parts.unshift(tag + '[data-testid="' + String(testId).replace(/"/g, '\\\\"') + '"]'); break; }
      let seg = tag;
      const cls = typeof cur.className === 'string' ? cur.className.trim().split(/\\s+/).filter((c) => c && c.length <= 32 && !/[\\[\\]:]/.test(c)).slice(0, 2) : [];
      if (cls.length) seg += '.' + cls.map(cssEsc).join('.');
      const parent = cur.parentElement;
      if (parent && parent.children) {
        const same = [];
        for (let i = 0; i < parent.children.length; i++) if (parent.children[i].tagName === cur.tagName) same.push(parent.children[i]);
        if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      if (tag === 'body') break;
      cur = parent;
    }
    return parts.join(' > ') || 'element';
  };

  let pointing = false;
  let hovered = null;
  let overlay = null;
  let badge = null;

  const ensureOverlay = () => {
    if (overlay || !document.documentElement) return;
    overlay = document.createElement('div');
    overlay.setAttribute('data-agent-room-picker', '1');
    overlay.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:2px solid #e8431f;background:rgba(232,67,31,0.12);box-sizing:border-box;display:none;';
    badge = document.createElement('div');
    badge.style.cssText = 'position:absolute;left:-2px;top:100%;margin-top:2px;padding:2px 6px;border-radius:3px;background:#e8431f;color:#fff;font:12px/1.3 -apple-system,system-ui,sans-serif;white-space:nowrap;max-width:280px;overflow:hidden;text-overflow:ellipsis;';
    overlay.appendChild(badge);
    document.documentElement.appendChild(overlay);
  };
  const updateOverlay = (el) => {
    if (!overlay || !el || typeof el.getBoundingClientRect !== 'function') return;
    const r = el.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) { overlay.style.display = 'none'; return; }
    overlay.style.display = 'block';
    overlay.style.left = r.left + 'px';
    overlay.style.top = r.top + 'px';
    overlay.style.width = r.width + 'px';
    overlay.style.height = r.height + 'px';
    if (badge) {
      const label = shortText(el) || String(el.tagName || '').toLowerCase();
      badge.textContent = label + ' · click to pick';
    }
  };
  const onMove = (e) => {
    if (!pointing) return;
    const target = (typeof document.elementFromPoint === 'function' ? document.elementFromPoint(e.clientX, e.clientY) : null) || e.target;
    if (!target || target === overlay || target === badge) return;
    hovered = target;
    updateOverlay(target);
  };
  const suppressPointer = (e) => {
    if (!pointing) return;
    if (e.type === 'mousedown') e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
  };
  const stopPoint = () => {
    if (!pointing) return;
    pointing = false;
    hovered = null;
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    overlay = null; badge = null;
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('pointerdown', suppressPointer, true);
    window.removeEventListener('mousedown', suppressPointer, true);
    window.removeEventListener('pointerup', suppressPointer, true);
    window.removeEventListener('mouseup', suppressPointer, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onKeyDown, true);
  };
  const onClick = (e) => {
    if (!pointing) return;
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    const target = (typeof document.elementFromPoint === 'function' && typeof e.clientX === 'number' ? document.elementFromPoint(e.clientX, e.clientY) : null) || e.target || hovered;
    const rect = target && typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    const payload = {
      type: 'agent-room:preview-picked',
      selector: target ? selectorFor(target) : 'element',
      tag: target && target.tagName ? String(target.tagName).toLowerCase() : 'element',
      text: target ? shortText(target) : '',
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      viewport: { width: window.innerWidth || 1, height: window.innerHeight || 1, dpr: window.devicePixelRatio || 1 },
      route: currentRoute(),
    };
    stopPoint();
    postToRoom(payload);
  };
  const onKeyDown = (e) => {
    if (!pointing || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
    stopPoint();
    postToRoom({ type: 'agent-room:preview-point-cancelled' });
  };
  const startPoint = () => {
    if (pointing) return;
    pointing = true;
    ensureOverlay();
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('pointerdown', suppressPointer, true);
    window.addEventListener('mousedown', suppressPointer, true);
    window.addEventListener('pointerup', suppressPointer, true);
    window.addEventListener('mouseup', suppressPointer, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKeyDown, true);
  };

  window.addEventListener('message', (event) => {
    if (event.origin !== roomOrigin || event.source !== window.parent) return;
    const type = event.data && event.data.type;
    if (type === 'agent-room:preview-ping') report(true);
    else if (type === 'agent-room:preview-point-start') startPoint();
    else if (type === 'agent-room:preview-point-cancel') stopPoint();
  });
  report(true);
})();
`;


return { fromOwnPage, ATTACH_LIMIT, ATTACH_TOTAL, saveAttachments, handleScreen, ownHost, PREVIEW_PICKER_JS };
}
