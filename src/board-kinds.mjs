// @ts-check
// Single owner of board-kind policy per room type.
// Lap limits stay in src/room.mjs for now (see docs/maps/Boards.md and docs/maps/Conversation.md).

/** @typedef {import("./contract.d.ts").BoardKind} BoardKind */
/** @typedef {import("./contract.d.ts").RoomType} RoomType */
/** @typedef {import("./contract.d.ts").BoardKindPolicy} BoardKindPolicy */
/** @typedef {import("./contract.d.ts").BoardRowEligibility} BoardRowEligibility */
/** @typedef {import("./contract.d.ts").BoardPolicy} BoardPolicy */

export const WORKBENCH_MARKER = '.workbench';
export const RESEARCH_MARKER = '.research';
export const ANALYSIS_MARKER = '.analysis';

/** @type {readonly BoardKind[]} */
export const BOARD_KINDS = Object.freeze(['sprint', 'brainstorm', 'workbench', 'research', 'analysis']);

/** @type {readonly RoomType[]} */
export const ROOM_TYPES = Object.freeze(['app', 'data-analysis']);

/**
 * @typedef {{
 *   marker: string | null;
 *   parentDir: 'discussions' | 'brainstorms';
 *   rulebook: 'discussing' | 'researching' | 'analyzing' | null;
 *   hasWorker: boolean;
 *   hasAgents: boolean;
 *   hasWorkerTab: boolean;
 *   autoSummary: boolean;
 *   autoDev: boolean;
 *   manualSummary: boolean;
 *   schedulable: boolean;
 *   replicated: boolean;
 *   peekChat: 'closed' | 'archived-closed';
 *   deleteWhen: 'not-open' | 'closed' | 'archived-closed';
 *   closeWhen: 'not-closed' | 'active-brainstorm';
 * }} BoardKindSpec
 */

/** @type {Record<BoardKind, BoardKindSpec>} */
export const BOARD_KIND_TABLE = Object.freeze({
  sprint: Object.freeze({
    marker: null,
    parentDir: 'discussions',
    rulebook: 'discussing',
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
 * Priority matches existing behaviour: brainstorm > workbench > research > analysis > sprint.
 * @param {{ brainstorm?: unknown; workbench?: unknown; research?: unknown; analysis?: unknown } | null | undefined} state
 * @returns {BoardKind}
 */
export function boardKindFromState(state) {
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

/** @param {BoardKind} kind @returns {'discussing' | 'researching' | 'analyzing'} */
export function rulebookForKind(kind) {
  return kindSpec(kind).rulebook ?? 'discussing';
}

/** @param {BoardKind} kind @returns {string | null} */
export function markerForKind(kind) {
  return kindSpec(kind).marker;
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
  return !!(multi && (active || kind !== defaultBoardKind(roomType) || openCount > 1));
}

/**
 * Whether /cancel is honoured on an unstarted board when it is the only open context in the room.
 * Matches server cancelCreation: never cancels the room's default empty board, and never cancels an
 * unstarted sprint (including in a data-analysis room).
 * @param {BoardKind} kind
 * @param {string | null | undefined} roomType
 * @returns {boolean}
 */
export function canCancelSingle(kind, roomType) {
  const rt = normalizeRoomType(roomType);
  if (kind === defaultBoardKind(rt)) return false;
  if (kind === 'sprint') return false;
  return true;
}

/** @param {{ kind: BoardKind; roomType: string | null | undefined; active: boolean; multi: boolean; openCount: number }} opts @returns {boolean} */
export function canCancelCurrent({ kind, roomType, active, multi, openCount }) {
  return !!(multi && !active && (openCount > 1 || canCancelSingle(kind, roomType)));
}

/** @param {{ kind: BoardKind; closed: boolean; archived: boolean }} opts @returns {boolean} */
export function canPeekChatRow({ kind, closed, archived }) {
  const mode = kindSpec(kind).peekChat;
  return mode === 'closed' ? !!closed : !!(closed && archived);
}

/** @param {{ kind: BoardKind; archived: boolean; current: boolean; open: boolean; closed: boolean }} opts @returns {{ shown: boolean; disabled: boolean }} */
export function deleteRowEligibility({ kind, archived, current, open, closed }) {
  const mode = kindSpec(kind).deleteWhen;
  if (mode === 'not-open') return { shown: true, disabled: !archived && (current || open) };
  if (mode === 'closed') return { shown: true, disabled: !closed || (!archived && (current || open)) };
  const shown = archived && closed;
  return { shown, disabled: false };
}

/** @param {{ kind: BoardKind; closed: boolean; archived: boolean; current: boolean; open: boolean }} opts @returns {{ shown: boolean; disabled: boolean }} */
export function closeRowEligibility({ kind, closed, archived, current, open }) {
  const mode = kindSpec(kind).closeWhen;
  if (mode === 'active-brainstorm') return { shown: !archived, disabled: !(current || open) };
  return { shown: !closed, disabled: false };
}

/**
 * Computes per-row action eligibility for one board row.
 * @param {{ kind: BoardKind; roomType: string | null | undefined; archived: boolean; current: boolean; open: boolean; closed: boolean }} opts
 * @returns {BoardRowEligibility}
 */
export function boardRowEligibility({ kind, roomType, archived, current, open, closed }) {
  const rt = normalizeRoomType(roomType);
  return {
    kind,
    hasWorker: hasWorker(kind),
    canPeekChat: canPeekChatRow({ kind, closed, archived }),
    close: closeRowEligibility({ kind, closed, archived, current, open }),
    delete: deleteRowEligibility({ kind, archived, current, open, closed }),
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
 *   boards?: { path: string; kind: BoardKind; archived: boolean; current: boolean; open: boolean; closed: boolean }[];
 * }} opts
 * @returns {BoardPolicy}
 */
export function boardPolicyFor({ kind, roomType, active, multi, openCount, boards = [] }) {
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
    };
  }
  /** @type {Record<string, BoardRowEligibility>} */
  const rows = {};
  for (const b of boards) {
    rows[b.path] = boardRowEligibility({ ...b, roomType: rt });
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
    },
    kinds,
    rows,
  };
}
