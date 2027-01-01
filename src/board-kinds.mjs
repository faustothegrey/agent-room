// @ts-check
// Single owner of board-kind policy per room type.
// Lap limits stay in src/room.mjs for now (see docs/maps/Boards.md and docs/maps/Conversation.md).

/** @typedef {import("./contract.d.ts").BoardKind} BoardKind */
/** @typedef {import("./contract.d.ts").RoomType} RoomType */
/** @typedef {import("./contract.d.ts").BoardKindPolicy} BoardKindPolicy */
/** @typedef {import("./contract.d.ts").BoardRowMoveEligibility} BoardRowMoveEligibility */
/** @typedef {import("./contract.d.ts").BoardRowEligibility} BoardRowEligibility */
/** @typedef {import("./contract.d.ts").BoardPolicy} BoardPolicy */

export const WORKBENCH_MARKER = '.workbench';
export const RESEARCH_MARKER = '.research';
export const ANALYSIS_MARKER = '.analysis';
// The Porch's one reference in its room: its folder under the root, its name in commands and its
// checkpoint key. Its state is a brainstorm's (agents, no worker) with `porch: true` added.
export const PORCH = 'porch';
/** @param {unknown} ref @returns {boolean} */
export const isPorchRef = (ref) => String(ref ?? '').trim().replace(/\/+$/, '') === PORCH;
/**
 * Whether a queued board sends its result back: as its file or the User asks, but never to the
 * Porch, which takes no results back (the flag is then ignored).
 * @param {{ from?: unknown; sendBack?: unknown }} board @returns {boolean}
 */
export const sendsResultBack = ({ from, sendBack }) => sendBack === true && !isPorchRef(from);

/** @type {readonly BoardKind[]} */
export const BOARD_KINDS = Object.freeze(['sprint', 'brainstorm', 'workbench', 'research', 'analysis', 'porch']);

/** @type {readonly RoomType[]} */
export const ROOM_TYPES = Object.freeze(['app', 'data-analysis']);

/**
 * @typedef {{
 *   marker: string | null;
 *   parentDir: 'discussions' | 'brainstorms' | null;
 *   rulebook: 'discussing' | 'researching' | 'analyzing' | 'porch' | null;
 *   label: string;
 *   possessive: string;
 *   hasWorker: boolean;
 *   hasAgents: boolean;
 *   hasWorkerTab: boolean;
 *   autoSummary: boolean;
 *   autoDev: boolean;
 *   manualSummary: boolean;
 *   schedulable: boolean;
 *   replicated: boolean;
 *   peekChat: 'closed' | 'archived-closed' | 'never';
 *   deleteWhen: 'not-open' | 'closed' | 'archived-closed' | 'never';
 *   closeWhen: 'not-closed' | 'active-brainstorm' | 'never';
 * }} BoardKindSpec
 */

/** @type {Record<BoardKind, BoardKindSpec>} */
export const BOARD_KIND_TABLE = Object.freeze({
  sprint: Object.freeze({
    marker: null,
    parentDir: 'discussions',
    rulebook: 'discussing',
    label: 'sprint',
    possessive: 'sprint’s',
    hasWorker: true,
    hasAgents: true,
    hasWorkerTab: true,
    autoSummary: true,
    autoDev: true,
    manualSummary: true,
    schedulable: false,
    replicated: true,
    peekChat: 'closed',
    deleteWhen: 'archived-closed',
    closeWhen: 'not-closed',
  }),
  brainstorm: Object.freeze({
    marker: null,
    parentDir: 'brainstorms',
    rulebook: 'discussing',
    label: 'brainstorm',
    possessive: 'brainstorm’s',
    hasWorker: false,
    hasAgents: true,
    hasWorkerTab: true,
    autoSummary: false,
    autoDev: false,
    manualSummary: true,
    schedulable: false,
    replicated: false,
    peekChat: 'archived-closed',
    deleteWhen: 'not-open',
    closeWhen: 'active-brainstorm',
  }),
  workbench: Object.freeze({
    marker: WORKBENCH_MARKER,
    parentDir: 'discussions',
    rulebook: null,
    // Kept as 'sprint' / 'sprint’s' to preserve today's UI strings until approved to change to 'workbench' / 'workbench’s'.
    label: 'sprint',
    possessive: 'sprint’s',
    hasWorker: true,
    hasAgents: false,
    hasWorkerTab: true,
    autoSummary: false,
    autoDev: false,
    manualSummary: false,
    schedulable: false,
    replicated: false,
    peekChat: 'closed',
    deleteWhen: 'archived-closed',
    closeWhen: 'not-closed',
  }),
  research: Object.freeze({
    marker: RESEARCH_MARKER,
    parentDir: 'discussions',
    rulebook: 'researching',
    label: 'research board',
    possessive: 'research board’s',
    hasWorker: false,
    hasAgents: true,
    hasWorkerTab: false,
    autoSummary: false,
    autoDev: false,
    manualSummary: true,
    schedulable: true,
    replicated: true,
    peekChat: 'closed',
    deleteWhen: 'closed',
    closeWhen: 'not-closed',
  }),
  analysis: Object.freeze({
    marker: ANALYSIS_MARKER,
    parentDir: 'discussions',
    rulebook: 'analyzing',
    label: 'analysis board',
    possessive: 'analysis board’s',
    hasWorker: false,
    hasAgents: true,
    hasWorkerTab: false,
    autoSummary: false,
    autoDev: false,
    manualSummary: true,
    schedulable: false,
    replicated: true,
    peekChat: 'closed',
    deleteWhen: 'closed',
    closeWhen: 'not-closed',
  }),
  // One per room, always there: never created, closed, moved, converted or deleted.
  porch: Object.freeze({
    marker: null,
    parentDir: null,
    rulebook: 'porch',
    label: 'Porch',
    possessive: 'Porch’s',
    hasWorker: false,
    hasAgents: true,
    hasWorkerTab: false,
    autoSummary: false,
    autoDev: false,
    manualSummary: false,
    schedulable: false,
    replicated: false,
    peekChat: 'never',
    deleteWhen: 'never',
    closeWhen: 'never',
  }),
});

/**
 * @typedef {{
 *   defaultKind: BoardKind;
 *   creatable: readonly BoardKind[];
 *   conversions: Record<BoardKind, readonly BoardKind[]>;
 * }} RoomTypeSpec
 */

/** @param {BoardKind[]} list @returns {readonly BoardKind[]} */
const freezeKinds = (list) => Object.freeze(list);

/** @type {Record<RoomType, RoomTypeSpec>} */
export const ROOM_TYPE_TABLE = Object.freeze({
  app: Object.freeze({
    defaultKind: 'sprint',
    creatable: freezeKinds(['sprint', 'workbench', 'research', 'brainstorm']),
    conversions: Object.freeze({
      sprint: freezeKinds([]),
      brainstorm: freezeKinds(['sprint', 'research']),
      workbench: freezeKinds([]),
      research: freezeKinds(['sprint']),
      analysis: freezeKinds([]),
      porch: freezeKinds([]),
    }),
  }),
  'data-analysis': Object.freeze({
    defaultKind: 'analysis',
    creatable: freezeKinds(['analysis', 'research', 'brainstorm']),
    conversions: Object.freeze({
      sprint: freezeKinds([]),
      brainstorm: freezeKinds(['analysis', 'research']),
      workbench: freezeKinds([]),
      research: freezeKinds(['analysis']),
      analysis: freezeKinds([]),
      porch: freezeKinds([]),
    }),
  }),
});

/** @param {string | null | undefined} roomType @returns {RoomType} */
export function normalizeRoomType(roomType) {
  return roomType === 'data-analysis' ? 'data-analysis' : 'app';
}

/** @param {string | null | undefined} roomType @returns {BoardKind} */
export function defaultBoardKind(roomType) {
  return ROOM_TYPE_TABLE[normalizeRoomType(roomType)].defaultKind;
}

/**
 * Resolves the board kind from a room's state flags (or equivalent boolean bag).
 * Priority: porch (its state is also a brainstorm's) > brainstorm > workbench > research > analysis > sprint.
 * @param {{ porch?: unknown; brainstorm?: unknown; workbench?: unknown; research?: unknown; analysis?: unknown } | null | undefined} state
 * @returns {BoardKind}
 */
export function boardKindFromState(state) {
  if (state?.porch) return 'porch';
  if (state?.brainstorm) return 'brainstorm';
  if (state?.workbench) return 'workbench';
  if (state?.research) return 'research';
  if (state?.analysis) return 'analysis';
  return 'sprint';
}

/** @param {BoardKind} kind @returns {BoardKindSpec} */
export function kindSpec(kind) {
  return BOARD_KIND_TABLE[kind] ?? BOARD_KIND_TABLE.sprint;
}

/** @param {BoardKind} kind @returns {'discussing' | 'researching' | 'analyzing' | 'porch'} */
export function rulebookForKind(kind) {
  return kindSpec(kind).rulebook ?? 'discussing';
}

/** @param {BoardKind} kind @returns {string | null} */
export function markerForKind(kind) {
  return kindSpec(kind).marker;
}

/** @param {BoardKind} kind @returns {string} */
export function kindLabel(kind) {
  return kindSpec(kind).label;
}

/** @param {BoardKind} kind @returns {string} */
export function kindPossessive(kind) {
  return kindSpec(kind).possessive;
}

/** @param {BoardKind} kind @returns {boolean} */
export function hasWorker(kind) {
  return kindSpec(kind).hasWorker;
}

/** @param {BoardKind} kind @returns {boolean} */
export function hasAgents(kind) {
  return kindSpec(kind).hasAgents;
}

/** @param {BoardKind} kind @returns {boolean} */
export function hasWorkerTab(kind) {
  return kindSpec(kind).hasWorkerTab;
}

/** @param {BoardKind} kind @returns {boolean} */
export function allowsAutoSummary(kind) {
  return kindSpec(kind).autoSummary;
}

/**
 * Whether a finished round is summarized automatically: only on a kind that allows it, after a
 * round in which an agent spoke or an auto dev run is deciding, with no failed turn and no early
 * stop (such as a quota guard).
 * @param {{ kind: BoardKind, spoke: boolean, deciding: boolean, turnFailed: boolean, stoppedEarly: boolean }} round
 * @returns {boolean}
 */
export function shouldAutoSummarizeRound({ kind, spoke, deciding, turnFailed, stoppedEarly }) {
  return allowsAutoSummary(kind) && (spoke || deciding) && !turnFailed && !stoppedEarly;
}

/**
 * Whether a board's recorded round-ended attention item should be shown: the board is open,
 * its kind has agents, the round's opening message is still at its recorded index, and no round
 * is currently ongoing.
 * @param {{ kind: BoardKind, boardOpen: boolean, openingMatches: boolean, ongoing: boolean }} opts
 * @returns {boolean}
 */
export function shouldShowRoundAttention({ kind, boardOpen, openingMatches, ongoing }) {
  return !!(boardOpen && hasAgents(kind) && openingMatches && !ongoing);
}

/** @param {BoardKind} kind @returns {boolean} */
export function allowsAutoDev(kind) {
  return kindSpec(kind).autoDev;
}

/** @param {BoardKind} kind @returns {boolean} */
export function allowsManualSummary(kind) {
  return kindSpec(kind).manualSummary;
}

/** @param {BoardKind} kind @returns {boolean} */
export function isSchedulable(kind) {
  return kindSpec(kind).schedulable;
}

/** @param {BoardKind} kind @returns {boolean} */
export function isReplicated(kind) {
  return kindSpec(kind).replicated;
}

/** @param {string | null | undefined} roomType @returns {BoardKind[]} */
export function creatableKinds(roomType) {
  return [...ROOM_TYPE_TABLE[normalizeRoomType(roomType)].creatable];
}

/** @param {BoardKind} kind @param {string | null | undefined} roomType @returns {boolean} */
export function canCreateKind(kind, roomType) {
  return ROOM_TYPE_TABLE[normalizeRoomType(roomType)].creatable.includes(kind);
}

/** @param {BoardKind} kind @param {string | null | undefined} roomType @returns {BoardKind[]} */
export function allowedConversions(kind, roomType) {
  return [...(ROOM_TYPE_TABLE[normalizeRoomType(roomType)].conversions[kind] ?? [])];
}

/** @param {BoardKind} fromKind @param {BoardKind} toKind @param {string | null | undefined} roomType @returns {boolean} */
export function canConvert(fromKind, toKind, roomType) {
  return (ROOM_TYPE_TABLE[normalizeRoomType(roomType)].conversions[fromKind] ?? []).includes(toKind);
}

/** @param {{ kind: BoardKind; roomType: string | null | undefined; started: boolean }} opts @returns {boolean} */
export function isDefaultEmptyBoard({ kind, roomType, started }) {
  return !started && kind === defaultBoardKind(roomType);
}

/** @param {{ kind: BoardKind; roomType: string | null | undefined; active: boolean; multi: boolean; openCount: number }} opts @returns {boolean} */
export function canCloseCurrent({ kind, roomType, active, multi, openCount }) {
  return !!(multi && kind !== 'porch' && (active || kind !== defaultBoardKind(roomType) || openCount > 1));
}

/**
 * Whether /cancel is honoured on an unstarted board when it is the only open context in the room.
 * Matches server cancelCreation: never cancels the room's default empty board, and never cancels an
 * unstarted sprint (including in a data-analysis room) or the Porch.
 * @param {BoardKind} kind
 * @param {string | null | undefined} roomType
 * @returns {boolean}
 */
export function canCancelSingle(kind, roomType) {
  const rt = normalizeRoomType(roomType);
  if (kind === defaultBoardKind(rt)) return false;
  if (kind === 'sprint' || kind === 'porch') return false;
  return true;
}

/** @param {{ kind: BoardKind; roomType: string | null | undefined; active: boolean; multi: boolean; openCount: number }} opts @returns {boolean} */
export function canCancelCurrent({ kind, roomType, active, multi, openCount }) {
  return !!(multi && !active && kind !== 'porch' && (openCount > 1 || canCancelSingle(kind, roomType)));
}

/** @param {{ kind: BoardKind; closed: boolean; archived: boolean }} opts @returns {boolean} */
export function canPeekChatRow({ kind, closed, archived }) {
  const mode = kindSpec(kind).peekChat;
  if (mode === 'never') return false;
  return mode === 'closed' ? !!closed : !!(closed && archived);
}

/** @param {{ kind: BoardKind; archived: boolean; current: boolean; open: boolean; closed: boolean }} opts @returns {{ shown: boolean; disabled: boolean }} */
export function deleteRowEligibility({ kind, archived, current, open, closed }) {
  const mode = kindSpec(kind).deleteWhen;
  if (mode === 'never') return { shown: false, disabled: true };
  if (mode === 'not-open') return { shown: true, disabled: !archived && (current || open) };
  if (mode === 'closed') return { shown: true, disabled: !closed || (!archived && (current || open)) };
  const shown = archived && closed;
  return { shown, disabled: false };
}

/** @param {{ kind: BoardKind; closed: boolean; archived: boolean; current: boolean; open: boolean }} opts @returns {{ shown: boolean; disabled: boolean }} */
export function closeRowEligibility({ kind, closed, archived, current, open }) {
  const mode = kindSpec(kind).closeWhen;
  if (mode === 'never') return { shown: false, disabled: true };
  if (mode === 'active-brainstorm') return { shown: !archived, disabled: !(current || open) };
  return { shown: !closed, disabled: false };
}

/**
 * Shared core eligibility check for moving a board to active, archive/ or deferred/.
 * Used by both moveRowEligibility (row menu) and moveBoard/moveBrainstorm (/move command).
 * Command-time checks the menu cannot know (closing, writing, busy round, unmerged commits,
 * rollback confirmation, existing destination) stay in src/boards.mjs.
 *
 * @param {{
 *   kind: BoardKind;
 *   to: 'active' | 'archive' | 'deferred';
 *   closed: boolean;
 *   current: boolean;
 *   open: boolean;
 * }} opts
 * @returns {{ allowed: true } | { allowed: false; code: 'permanent' | 'open-brainstorm' | 'not-closed' | 'current' }}
 */
export function canMoveBoard({ kind, to, closed, current, open }) {
  if (kind === 'porch') return { allowed: false, code: 'permanent' };
  if (kind === 'brainstorm') {
    if (current || open || !closed) return { allowed: false, code: 'open-brainstorm' };
    return { allowed: true };
  }
  if (to !== 'active' && !closed) return { allowed: false, code: 'not-closed' };
  if (current) return { allowed: false, code: 'current' };
  return { allowed: true };
}

/**
 * Computes Archive, Defer and Make active eligibility for one board row menu, using canMoveBoard.
 * Existing menu-vs-command differences are kept explicit at this boundary until approved to consolidate:
 * - For archived/deferred rows (section !== null), the menu does not check `current` (for non-brainstorms)
 *   or open state (for brainstorms), whereas moveBoard/moveBrainstorm do.
 * - For archived/deferred rows, Make active is always enabled without checking `current` or open brainstorms.
 *
 * @param {{
 *   kind: BoardKind;
 *   section: 'archive' | 'deferred' | null;
 *   closed: boolean;
 *   current: boolean;
 *   open: boolean;
 * }} opts
 * @returns {{
 *   archive: BoardRowMoveEligibility;
 *   defer: BoardRowMoveEligibility;
 *   makeActive: BoardRowMoveEligibility;
 * }}
 */
export function moveRowEligibility({ kind, section, closed, current, open }) {
  const label = kindLabel(kind);
  const archived = section !== null;

  /** @param {'archive' | 'deferred'} to @returns {BoardRowMoveEligibility} */
  const checkTarget = (to) => {
    if (section === to || kind === 'porch') return { shown: false, disabled: false };
    if (archived && kind === 'brainstorm') return { shown: true, disabled: false };
    const result = canMoveBoard({ kind, to, closed, current: archived ? false : current, open });
    if (result.allowed) return { shown: true, disabled: false };
    if (result.code === 'open-brainstorm') {
      return { shown: true, disabled: true, reason: `Close this brainstorm before moving it into ${to}/.` };
    }
    if (result.code === 'not-closed') {
      return { shown: true, disabled: true, reason: `Close the ${label} before moving it into ${to}/.` };
    }
    return { shown: true, disabled: true, reason: `The ${label} in use cannot be moved` };
  };

  return {
    archive: checkTarget('archive'),
    defer: checkTarget('deferred'),
    makeActive: { shown: archived && kind !== 'porch', disabled: false },
  };
}

/**
 * Computes per-row action eligibility for one board row.
 * @param {{ kind: BoardKind; roomType: string | null | undefined; archived: boolean; section?: 'archive' | 'deferred' | null; current: boolean; open: boolean; closed: boolean }} opts
 * @returns {BoardRowEligibility}
 */
export function boardRowEligibility({ kind, roomType, archived, section, current, open, closed }) {
  const rt = normalizeRoomType(roomType);
  const resolvedSection = section !== undefined ? section : archived ? 'archive' : null;
  const move = moveRowEligibility({ kind, section: resolvedSection, closed, current, open });
  return {
    kind,
    hasWorker: hasWorker(kind),
    canPeekChat: canPeekChatRow({ kind, closed, archived }),
    close: closeRowEligibility({ kind, closed, archived, current, open }),
    delete: deleteRowEligibility({ kind, archived, current, open, closed }),
    archive: move.archive,
    defer: move.defer,
    makeActive: move.makeActive,
    conversions: archived ? [] : allowedConversions(kind, rt),
  };
}

/**
 * Builds the serialized board-policy payload emitted to the browser on Room.
 * @param {{
 *   kind: BoardKind;
 *   roomType: string | null | undefined;
 *   active: boolean;
 *   multi: boolean;
 *   openCount: number;
 *   newConversationRefusal?: string | null;
 *   boards?: { path: string; kind: BoardKind; archived: boolean; section?: 'archive' | 'deferred' | null; current: boolean; open: boolean; closed: boolean }[];
 * }} opts
 * @returns {BoardPolicy}
 */
export function boardPolicyFor({ kind, roomType, active, multi, openCount, newConversationRefusal = null, boards = [] }) {
  const rt = normalizeRoomType(roomType);
  const spec = kindSpec(kind);
  /** @type {Record<BoardKind, BoardKindPolicy>} */
  const kinds = /** @type {any} */ ({});
  for (const k of BOARD_KINDS) {
    const s = BOARD_KIND_TABLE[k];
    kinds[k] = {
      hasWorker: s.hasWorker,
      hasAgents: s.hasAgents,
      hasWorkerTab: s.hasWorkerTab,
      allowsWorkReady: s.autoDev,
      label: s.label,
      possessive: s.possessive,
    };
  }
  /** @type {Record<string, BoardRowEligibility>} */
  const rows = {};
  for (const b of boards) {
    const section = b.section !== undefined ? b.section : b.archived ? (b.path.includes('/archive/') ? 'archive' : 'deferred') : null;
    rows[b.path] = boardRowEligibility({ ...b, section, roomType: rt });
  }
  return {
    creatable: creatableKinds(rt),
    current: {
      kind,
      hasWorker: spec.hasWorker,
      hasAgents: spec.hasAgents,
      hasWorkerTab: spec.hasWorkerTab,
      canSummarize: spec.manualSummary,
      canClose: canCloseCurrent({ kind, roomType: rt, active, multi, openCount }),
      canCancel: canCancelCurrent({ kind, roomType: rt, active, multi, openCount }),
      conversions: active ? allowedConversions(kind, rt) : [],
      startAnew: kind === 'porch' ? { disabled: !!newConversationRefusal, reason: newConversationRefusal } : null,
    },
    kinds,
    rows,
  };
}
