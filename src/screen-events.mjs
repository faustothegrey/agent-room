// @ts-check

/**
 * Shared input parser for /__say and MCP send_message: trims the text and
 * identifies whether it is a slash command (leading '/' after trimming).
 * @param {unknown} text
 * @returns {{ empty: boolean, text: string, isCommand: boolean, command: string | null }}
 */
export function parseSayInput(text) {
  if (typeof text !== 'string') return { empty: true, text: '', isCommand: false, command: null };
  const trimmed = text.trim();
  if (!trimmed) return { empty: true, text: '', isCommand: false, command: null };
  const isCommand = trimmed.startsWith('/');
  const command = isCommand ? trimmed.split(/\s+/, 1)[0] : null;
  return { empty: false, text: trimmed, isCommand, command };
}

const ITALIAN_WORDS = new Set([
  'il', 'lo', 'la', 'gli', 'le', 'un', 'uno', 'una', 'di', 'del', 'dello', 'della', 'dei', 'degli', 'delle',
  'al', 'allo', 'alla', 'ai', 'agli', 'alle', 'dal', 'dallo', 'dalla', 'nel', 'nello', 'nella', 'nei', 'negli', 'nelle',
  'sul', 'sullo', 'sulla', 'sui', 'sugli', 'sulle', 'con', 'per', 'tra', 'fra', 'che', 'chi', 'cui', 'non', 'e',
  'io', 'tu', 'noi', 'voi', 'loro',
  'è', 'sono', 'siamo', 'sei', 'hanno', 'abbiamo', 'ho', 'hai', 'ha', 'era', 'erano', 'stato', 'stata', 'stati', 'state',
  'questo', 'questa', 'questi', 'queste', 'quello', 'quella', 'quelli', 'quelle', 'come', 'quando', 'dove', 'cosa',
  'perché', 'perche', 'più', 'piu', 'può', 'puo', 'così', 'cosi', 'cioè', 'già', 'però', 'sarà', 'anche', 'molto',
  'tutto', 'tutta', 'tutti', 'tutte', 'ogni', 'fatto', 'fare', 'possiamo', 'dobbiamo', 'vorrei', 'voglio', 'serve',
  'bisogna', 'prima', 'dopo', 'ancora', 'ora', 'adesso', 'bene', 'meglio', 'sempre', 'solo', 'senza', 'oppure',
  'quindi', 'allora', 'invece', 'mentre', 'se', 'ma', 'mi', 'ti', 'ci', 'vi', 'suo', 'sua', 'mio', 'mia', 'nostro', 'nostra',
  'aggiungi', 'cambia', 'controlla', 'verifica', 'sistema', 'spiega', 'aggiorna', 'rimuovi', 'usa', 'crea', 'prova', 'guarda', 'dimmi',
  'metti', 'basta', 'coda', 'fai', 'fallo', 'fammi', 'dammi', 'togli', 'lascia', 'tieni', 'manda', 'invia', 'avvia', 'ferma',
  'apri', 'chiudi', 'salva', 'mostra', 'scrivi', 'leggi', 'cerca', 'trova', 'scegli', 'penso', 'credo', 'sembra',
  'vuoi', 'puoi', 'devi', 'devo', 'posso', 'faccio', 'subito', 'qui', 'lì', 'qua', 'là', 'poi', 'giusto', 'certo',
  'nuovo', 'nuova', 'altro', 'altra', 'altri', 'altre', 'stesso', 'stessa',
]);

const ENGLISH_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'has', 'are', 'was', 'were', 'been', 'will',
  'would', 'could', 'should', 'can', 'not', 'but', 'what', 'when', 'where', 'which', 'how', 'why', 'about',
  'into', 'over', 'after', 'before', 'between', 'under', 'again', 'only', 'also', 'just', 'make', 'use',
  'add', 'update', 'check', 'fix', 'change', 'remove', 'keep', 'run', 'please', 'need', 'want', 'let',
  'does', 'there', 'their', 'your', 'our', 'his', 'her', 'its', 'some', 'any', 'all', 'each', 'more', 'most',
  'other', 'than', 'then', 'now', 'here', 'it', 'is', 'to', 'of', 'on', 'we', 'you', 'they',
]);

/**
 * Detects whether a substantive User message is English ('en') or Italian ('it').
 * Returns null for slash commands, short replies (e.g. "OK", "yep"), or unclear text.
 * @param {unknown} text
 * @returns {'en' | 'it' | null}
 */
export function detectMessageLanguage(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('/')) return null;
  const cleaned = trimmed
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/^\[pointing at:.*\]$/gm, ' ')
    .replace(/^Attached:.*$/gm, ' ')
    .replace(/https?:\/\/\S+/g, ' ');
  const tokens = cleaned.toLowerCase().match(/[\p{L}']+/gu) ?? [];
  if (tokens.length < 3) return null;
  let itScore = 0;
  let enScore = 0;
  for (const raw of tokens) {
    if (/^(?:c'è|l'|un'|d'|nell'|dell'|all'|sull'|quest'|quell')/.test(raw)) {
      itScore += 2;
      continue;
    }
    const word = raw.replace(/^'+|'+$/g, '');
    if (!word) continue;
    if (ITALIAN_WORDS.has(word)) itScore++;
    if (ENGLISH_WORDS.has(word)) enScore++;
  }
  if (itScore >= 1 && itScore > enScore) return 'it';
  if (enScore >= 1 && enScore > itScore) return 'en';
  return null;
}

/**
 * Picks the board's announcement language from the User's latest substantive message
 * in the transcript (or workbench fallback), defaulting to 'en'.
 * @param {readonly { speaker?: string, text?: string | null }[] | null | undefined} transcript
 * @param {'en' | 'it' | null | undefined} [fallback]
 * @returns {'en' | 'it'}
 */
export function detectBoardLanguage(transcript, fallback = null) {
  if (Array.isArray(transcript)) {
    for (let i = transcript.length - 1; i >= 0; i--) {
      const m = transcript[i];
      if (m?.speaker !== 'User') continue;
      const detected = detectMessageLanguage(m.text);
      if (detected) return detected;
    }
  }
  return fallback === 'it' ? 'it' : 'en';
}

/** @param {{parse(text: string): string}} md @param {() => string} page @param {(screen: import("./contract.d.ts").Screen) => string | null} webVersion */
export function createScreenEvents(md, page, webVersion) {
// A transcript entry as the page shows it: the text rendered as Markdown. Summary turns are
// hidden (only the summary's result is shown); the result carries its label.
/** @param {import("./contract.d.ts").TranscriptEntry} m @returns {import("./contract.d.ts").MessageView} */
function messageView(m) {
  /** @type {import("./contract.d.ts").MessageView} */
  const view = { speaker: m.speaker, html: md.parse(m.text ?? ''), error: !!m.error, pass: !!m.pass };
  if (m.error) view.errorText = m.text ?? '';
  if (m.summary) view.hidden = true;
  if (m.outcome) {
    view.outcome = m.outcome;
    view.speaker = m.outcome === 'agreed' ? `Summary — agreed, by ${m.by}` : `Summary — not agreed: the last version, by ${m.by}`;
  }
  return view;
}

// Sends one event ({ type, ... }) to every open screen. The last round's end line is remembered
// until the User speaks again, so a page opened later still shows that it is the User's turn.
/** @param {import("./contract.d.ts").Screen} screen @param {import("./contract.d.ts").ScreenEvent} event */
function broadcast(screen, event) {
  if (event.type === 'turn') screen.status = event.text;
  if (event.type === 'message' && event.message.speaker === 'User') screen.status = null;
  for (const res of screen.clients) res.write(`data: ${JSON.stringify(event)}\n\n`);
}

// Sends a last event to every open screen and closes their streams; resolves once it has gone out
// (or after a second), so the process can exit without dropping it.
/** @param {import("./contract.d.ts").Screen} screen @param {import("./contract.d.ts").ScreenEvent} event */
function endAll(screen, event) {
  const sent = [...screen.clients].map((res) => new Promise(/** @type {(done: (value: void) => void) => void} */ ((done) => {
    res.end(`data: ${JSON.stringify(event)}\n\n`, done);
  })));
  screen.clients.clear();
  return Promise.race([Promise.all(sent), new Promise(/** @type {(done: (value: void) => void) => void} */ ((done) => setTimeout(done, 1000)))]);
}

// Everything a page shows, to start over from: sent to a page that (re)connects, and to every open
// page when a discussion is resumed or started afresh.
/** @param {import("./contract.d.ts").Screen} screen @returns {import("./contract.d.ts").ResetEvent} */
function resetEvent(screen) {
  const peek = screen.peek ?? null;
  return { type: 'reset', messages: peek ? peek.messages : screen.transcript.map(messageView),
    doc: peek ? peek.doc : screen.doc,
    thinking: screen.thinking, status: screen.status, busy: !!screen.busy, input: !!screen.say,
    room: screen.room ?? null, worker: peek ? (Array.isArray(peek.worker) ? peek.worker : []) : (screen.workerForPage?.() ?? screen.worker ?? []), working: screen.working ?? null, workInput: !!screen.work, workerInfo: screen.workerInfo ?? null,
    quota: screen.quota, quotaAt: screen.quotaAt ?? null, monitor: screen.monitor ?? null, newRoom: !!screen.newRoom, page: page(), webVersion: webVersion(screen),
    replica: screen.replica ?? null, replicaOff: screen.replicaOff ?? null, viewing: screen.viewing ?? null, peek, startup: screen.startup ?? null };
}

// Assembles the Room payload sent on reset and room events, checked against src/contract.d.ts.
// Takes only already-computed values, never ctx, so the page domain stays independent of room internals.
/** @param {import("./contract.d.ts").Room} room @returns {import("./contract.d.ts").Room} */
function roomView(room) {
  return {
    folder: room.folder,
    primary: !!room.primary,
    roomType: room.roomType,
    previewCommand: room.previewCommand ?? null,
    boardPolicy: room.boardPolicy,
    ownCheckout: room.ownCheckout,
    agents: room.agents,
    worker: room.worker,
    workerModel: room.workerModel,
    cliSessions: room.cliSessions,
    board: room.board,
    active: room.active,
    started: room.started,
    fresh: room.fresh,
    brainstorm: room.brainstorm,
    workbench: room.workbench,
    research: room.research,
    analysis: room.analysis,
    continuedFrom: room.continuedFrom ?? null,
    trail: room.trail ?? null,
    waitingReturns: room.waitingReturns ?? [],
    workbenches: room.workbenches,
    researches: room.researches,
    analyses: room.analyses,
    researchStats: room.researchStats,
    members: room.members,
    failedAgents: room.failedAgents,
    autoDev: room.autoDev,
    workerStop: room.workerStop,
    retryId: room.retryId,
    transcript: room.transcript,
    checkpoints: room.checkpoints,
    closedBoards: room.closedBoards,
    closingBoards: room.closingBoards,
    busyWorkers: room.busyWorkers,
    back: room.back,
    code: room.code,
    rollbacks: room.rollbacks,
    multi: room.multi,
    open: room.open,
  };
}

return { messageView, roomView, broadcast, endAll, resetEvent };
}
