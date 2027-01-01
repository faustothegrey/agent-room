import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import {
  ANALYSIS_MARKER,
  BOARD_KINDS,
  BOARD_KIND_TABLE,
  RESEARCH_MARKER,
  ROOM_TYPES,
  WORKBENCH_MARKER,
  allowedConversions,
  allowsAutoDev,
  allowsAutoSummary,
  allowsManualSummary,
  boardKindFromState,
  boardPolicyFor,
  canCancelCurrent,
  canCancelSingle,
  canCloseCurrent,
  canConvert,
  canCreateKind,
  canMoveBoard,
  canPeekChatRow,
  closeRowEligibility,
  creatableKinds,
  defaultBoardKind,
  deleteRowEligibility,
  hasAgents,
  hasWorker,
  hasWorkerTab,
  isDefaultEmptyBoard,
  isReplicated,
  isSchedulable,
  kindLabel,
  kindPossessive,
  markerForKind,
  moveRowEligibility,
  normalizeRoomType,
  rulebookForKind,
  shouldAutoSummarizeRound,
  shouldShowRoundAttention,
} from '../src/board-kinds.mjs';

test('board-kinds table defines marker, rulebook, worker, agents, summary, schedule and replication for every kind', () => {
  assert.deepEqual([...BOARD_KINDS], ['sprint', 'brainstorm', 'workbench', 'research', 'analysis', 'porch']);
  assert.deepEqual([...ROOM_TYPES], ['app', 'data-analysis']);

  assert.equal(markerForKind('sprint'), null);
  assert.equal(markerForKind('brainstorm'), null);
  assert.equal(markerForKind('workbench'), WORKBENCH_MARKER);
  assert.equal(markerForKind('research'), RESEARCH_MARKER);
  assert.equal(markerForKind('analysis'), ANALYSIS_MARKER);

  assert.equal(markerForKind('porch'), null);

  assert.equal(rulebookForKind('porch'), 'porch');
  assert.equal(rulebookForKind('sprint'), 'discussing');
  assert.equal(rulebookForKind('brainstorm'), 'discussing');
  assert.equal(rulebookForKind('workbench'), 'discussing');
  assert.equal(BOARD_KIND_TABLE.workbench.rulebook, null);
  assert.equal(rulebookForKind('research'), 'researching');
  assert.equal(rulebookForKind('analysis'), 'analyzing');

  assert.deepEqual(BOARD_KINDS.filter(hasWorker), ['sprint', 'workbench']);
  assert.deepEqual(BOARD_KINDS.filter(hasAgents), ['sprint', 'brainstorm', 'research', 'analysis', 'porch']);
  assert.deepEqual(BOARD_KINDS.filter(hasWorkerTab), ['sprint', 'brainstorm', 'workbench']);
  assert.deepEqual(BOARD_KINDS.filter(allowsAutoSummary), ['sprint']);
  assert.deepEqual(BOARD_KINDS.filter(allowsAutoDev), ['sprint']);
  assert.deepEqual(BOARD_KINDS.filter(allowsManualSummary), ['sprint', 'brainstorm', 'research', 'analysis']);
  assert.deepEqual(BOARD_KINDS.filter(isSchedulable), ['research']);
  assert.deepEqual(BOARD_KINDS.filter(isReplicated), ['sprint', 'research', 'analysis']);
});

test('a round is auto-summarized only on an auto-summary kind, after a reply or an auto dev decision, with no failed turn or early stop', () => {
  const round = { kind: 'sprint', spoke: true, deciding: false, turnFailed: false, stoppedEarly: false };
  assert.equal(shouldAutoSummarizeRound(round), true, 'a sprint round with a reply');
  for (const kind of ['brainstorm', 'workbench', 'research', 'analysis', 'porch']) {
    assert.equal(shouldAutoSummarizeRound({ ...round, kind }), false, `${kind} never auto-summarizes`);
    assert.equal(shouldAutoSummarizeRound({ ...round, kind, deciding: true }), false, `${kind} not even when deciding`);
  }
  assert.equal(shouldAutoSummarizeRound({ ...round, spoke: false }), false, 'only passes');
  assert.equal(shouldAutoSummarizeRound({ ...round, spoke: false, deciding: true }), true, 'only passes, but an auto dev run is deciding');
  assert.equal(shouldAutoSummarizeRound({ ...round, turnFailed: true }), false, 'a failed turn');
  assert.equal(shouldAutoSummarizeRound({ ...round, deciding: true, turnFailed: true }), false, 'a failed turn while deciding');
  assert.equal(shouldAutoSummarizeRound({ ...round, stoppedEarly: true }), false, 'stopped early');
  assert.equal(shouldAutoSummarizeRound({ ...round, deciding: true, stoppedEarly: true }), false, 'stopped early while deciding');
});

test('round-ended attention is shown only for an open agent-bearing board whose opening still matches and no round is ongoing', () => {
  const base = { kind: 'sprint', boardOpen: true, openingMatches: true, ongoing: false };
  for (const kind of ['sprint', 'brainstorm', 'research', 'analysis', 'porch']) {
    assert.equal(shouldShowRoundAttention({ ...base, kind }), true, `${kind} shows round-ended attention`);
  }
  assert.equal(shouldShowRoundAttention({ ...base, kind: 'workbench' }), false, 'workbench has no agents');
  assert.equal(shouldShowRoundAttention({ ...base, boardOpen: false }), false, 'board closed');
  assert.equal(shouldShowRoundAttention({ ...base, openingMatches: false }), false, 'opening moved or gone');
  assert.equal(shouldShowRoundAttention({ ...base, ongoing: true }), false, 'round ongoing');
});

test('room-type table gates default kind, creation and conversions for app and data-analysis rooms', () => {
  assert.equal(normalizeRoomType(undefined), 'app');
  assert.equal(normalizeRoomType('notes'), 'app');
  assert.equal(normalizeRoomType('data-analysis'), 'data-analysis');

  assert.equal(defaultBoardKind('app'), 'sprint');
  assert.equal(defaultBoardKind('data-analysis'), 'analysis');

  assert.deepEqual(creatableKinds('app'), ['sprint', 'workbench', 'research', 'brainstorm']);
  assert.deepEqual(creatableKinds('data-analysis'), ['analysis', 'research', 'brainstorm']);
  assert.equal(canCreateKind('analysis', 'app'), false);
  assert.equal(canCreateKind('sprint', 'data-analysis'), false);
  assert.equal(canCreateKind('workbench', 'data-analysis'), false);
  assert.equal(canCreateKind('analysis', 'data-analysis'), true);

  assert.deepEqual(allowedConversions('brainstorm', 'app'), ['sprint', 'research']);
  assert.deepEqual(allowedConversions('research', 'app'), ['sprint']);
  assert.deepEqual(allowedConversions('brainstorm', 'data-analysis'), ['analysis', 'research']);
  assert.deepEqual(allowedConversions('research', 'data-analysis'), ['analysis']);
  for (const rt of ROOM_TYPES) {
    assert.deepEqual(allowedConversions('sprint', rt), []);
    assert.deepEqual(allowedConversions('workbench', rt), []);
    assert.deepEqual(allowedConversions('analysis', rt), []);
    assert.deepEqual(allowedConversions('porch', rt), []);
    assert.equal(canCreateKind('porch', rt), false);
  }
  assert.equal(canConvert('brainstorm', 'analysis', 'app'), false);
  assert.equal(canConvert('brainstorm', 'analysis', 'data-analysis'), true);
  assert.equal(canConvert('research', 'sprint', 'data-analysis'), false);
  assert.equal(canConvert('research', 'sprint', 'app'), true);
});

test('boardKindFromState resolves flags with deterministic priority', () => {
  assert.equal(boardKindFromState({}), 'sprint');
  assert.equal(boardKindFromState({ brainstorm: true }), 'brainstorm');
  assert.equal(boardKindFromState({ brainstorm: true, porch: true }), 'porch');
  assert.equal(boardKindFromState({ workbench: true }), 'workbench');
  assert.equal(boardKindFromState({ research: true }), 'research');
  assert.equal(boardKindFromState({ analysis: true }), 'analysis');
  assert.equal(boardKindFromState({ research: true, analysis: true }), 'research');
});

test('Close, Cancel, Peek and Delete eligibility reflect board-kind rules and approved fixes', () => {
  assert.equal(isDefaultEmptyBoard({ kind: 'sprint', roomType: 'app', started: false }), true);
  assert.equal(isDefaultEmptyBoard({ kind: 'analysis', roomType: 'data-analysis', started: false }), true);
  assert.equal(isDefaultEmptyBoard({ kind: 'sprint', roomType: 'data-analysis', started: false }), false);

  // Close current board
  assert.equal(canCloseCurrent({ kind: 'sprint', roomType: 'app', active: false, multi: true, openCount: 1 }), false);
  assert.equal(canCloseCurrent({ kind: 'brainstorm', roomType: 'app', active: false, multi: true, openCount: 1 }), true);
  assert.equal(canCloseCurrent({ kind: 'analysis', roomType: 'data-analysis', active: false, multi: true, openCount: 1 }), false);
  assert.equal(canCloseCurrent({ kind: 'sprint', roomType: 'app', active: true, multi: false, openCount: 1 }), false);

  // Fix 4(a): Cancel is NOT offered for an unstarted sprint in a data-analysis room when it is the only board.
  assert.equal(canCancelSingle('sprint', 'app'), false);
  assert.equal(canCancelSingle('sprint', 'data-analysis'), false);
  assert.equal(canCancelSingle('analysis', 'data-analysis'), false);
  assert.equal(canCancelSingle('brainstorm', 'data-analysis'), true);
  assert.equal(canCancelSingle('research', 'data-analysis'), true);
  assert.equal(canCancelCurrent({ kind: 'sprint', roomType: 'data-analysis', active: false, multi: true, openCount: 1 }), false);
  assert.equal(canCancelCurrent({ kind: 'sprint', roomType: 'data-analysis', active: false, multi: true, openCount: 2 }), true);
  assert.equal(canCancelCurrent({ kind: 'brainstorm', roomType: 'data-analysis', active: false, multi: true, openCount: 1 }), true);
  assert.equal(canCancelCurrent({ kind: 'brainstorm', roomType: 'data-analysis', active: true, multi: true, openCount: 2 }), false);

  // Fix 4(b): Peek chat & files is offered for closed research and analysis boards too.
  assert.equal(canPeekChatRow({ kind: 'sprint', closed: true, archived: false }), true);
  assert.equal(canPeekChatRow({ kind: 'research', closed: true, archived: false }), true);
  assert.equal(canPeekChatRow({ kind: 'analysis', closed: true, archived: false }), true);
  assert.equal(canPeekChatRow({ kind: 'research', closed: false, archived: false }), false);
  assert.equal(canPeekChatRow({ kind: 'brainstorm', closed: true, archived: false }), false);
  assert.equal(canPeekChatRow({ kind: 'brainstorm', closed: true, archived: true }), true);

  // Delete row eligibility
  assert.deepEqual(deleteRowEligibility({ kind: 'brainstorm', archived: false, current: false, open: true, closed: false }), { shown: true, disabled: true });
  assert.deepEqual(deleteRowEligibility({ kind: 'brainstorm', archived: false, current: false, open: false, closed: true }), { shown: true, disabled: false });
  assert.deepEqual(deleteRowEligibility({ kind: 'research', archived: false, current: false, open: false, closed: false }), { shown: true, disabled: true });
  assert.deepEqual(deleteRowEligibility({ kind: 'analysis', archived: false, current: false, open: false, closed: true }), { shown: true, disabled: false });
  assert.deepEqual(deleteRowEligibility({ kind: 'sprint', archived: false, current: false, open: false, closed: true }), { shown: false, disabled: false });
  assert.deepEqual(deleteRowEligibility({ kind: 'sprint', archived: true, current: false, open: false, closed: true }), { shown: true, disabled: false });

  // Close row eligibility
  assert.deepEqual(closeRowEligibility({ kind: 'brainstorm', closed: true, archived: false, current: false, open: false }), { shown: true, disabled: true });
  assert.deepEqual(closeRowEligibility({ kind: 'brainstorm', closed: false, archived: false, current: true, open: false }), { shown: true, disabled: false });
  assert.deepEqual(closeRowEligibility({ kind: 'sprint', closed: true, archived: false, current: false, open: false }), { shown: false, disabled: false });
  assert.deepEqual(closeRowEligibility({ kind: 'sprint', closed: false, archived: false, current: true, open: false }), { shown: true, disabled: false });
});

test('the Porch is permanent: no state offers Close, Cancel, Peek, Delete, Archive, Defer or a conversion', () => {
  for (const roomType of ROOM_TYPES) for (const active of [false, true]) for (const openCount of [1, 2]) {
    const { current } = boardPolicyFor({ kind: 'porch', roomType, active, multi: true, openCount });
    assert.deepEqual([current.canClose, current.canCancel, current.canSummarize, current.hasWorker, current.conversions], [false, false, false, false, []]);
  }
  for (const closed of [false, true]) for (const open of [false, true]) for (const archived of [false, true]) {
    const row = { kind: 'porch', closed, open, archived, current: false };
    assert.equal(canPeekChatRow(row), false);
    assert.equal(closeRowEligibility(row).shown, false);
    assert.equal(deleteRowEligibility(row).shown, false);
    assert.deepEqual(canMoveBoard({ ...row, to: 'archive' }), { allowed: false, code: 'permanent' });
    const move = moveRowEligibility({ ...row, section: archived ? 'archive' : null });
    assert.deepEqual([move.archive.shown, move.defer.shown, move.makeActive.shown], [false, false, false]);
  }
});

test('boardPolicyFor builds serialized browser policy with server-computed per-row decisions', () => {
  const appPolicy = boardPolicyFor({
    kind: 'brainstorm',
    roomType: 'app',
    active: true,
    multi: true,
    openCount: 1,
    boards: [
      { path: 'brainstorms/2026-11-01-idea', kind: 'brainstorm', archived: false, current: true, open: false, closed: false },
      { path: 'brainstorms/2026-11-02-closed-idea', kind: 'brainstorm', archived: false, current: false, open: false, closed: true },
      { path: 'brainstorms/archive/2026-10-01-old-idea', kind: 'brainstorm', archived: true, current: false, open: false, closed: true },
      { path: 'discussions/2026-11-03-study', kind: 'research', archived: false, current: false, open: false, closed: true },
      { path: 'discussions/2026-11-04-budget', kind: 'analysis', archived: false, current: false, open: false, closed: true },
      { path: 'discussions/2026-11-05-sprint', kind: 'sprint', archived: false, current: false, open: false, closed: true },
      { path: 'discussions/archive/2026-10-02-old-sprint', kind: 'sprint', archived: true, current: false, open: false, closed: true },
    ],
  });
  assert.deepEqual(appPolicy.creatable, ['sprint', 'workbench', 'research', 'brainstorm']);
  assert.equal(appPolicy.current.kind, 'brainstorm');
  assert.equal(appPolicy.current.hasWorker, false);
  assert.equal(appPolicy.current.hasWorkerTab, true);
  assert.equal(appPolicy.current.canClose, true);
  assert.equal(appPolicy.current.canCancel, false);
  assert.deepEqual(appPolicy.current.conversions, ['sprint', 'research']);
  assert.equal(appPolicy.kinds.sprint.allowsWorkReady, true);
  assert.equal(appPolicy.kinds.workbench.allowsWorkReady, false);
  assert.equal(appPolicy.kinds.brainstorm.allowsWorkReady, false);

  // Per-row server-computed decisions (no rule-mode fields left for the browser to evaluate).
  assert.deepEqual(appPolicy.rows['brainstorms/2026-11-01-idea'], {
    kind: 'brainstorm', hasWorker: false, canPeekChat: false,
    close: { shown: true, disabled: false }, delete: { shown: true, disabled: true },
    archive: { shown: true, disabled: true, reason: 'Close this brainstorm before moving it into archive/.' },
    defer: { shown: true, disabled: true, reason: 'Close this brainstorm before moving it into deferred/.' },
    makeActive: { shown: false, disabled: false },
    conversions: ['sprint', 'research'],
  });
  assert.deepEqual(appPolicy.rows['brainstorms/2026-11-02-closed-idea'], {
    kind: 'brainstorm', hasWorker: false, canPeekChat: false,
    close: { shown: true, disabled: true }, delete: { shown: true, disabled: false },
    archive: { shown: true, disabled: false },
    defer: { shown: true, disabled: false },
    makeActive: { shown: false, disabled: false },
    conversions: ['sprint', 'research'],
  });
  assert.deepEqual(appPolicy.rows['brainstorms/archive/2026-10-01-old-idea'], {
    kind: 'brainstorm', hasWorker: false, canPeekChat: true,
    close: { shown: false, disabled: true }, delete: { shown: true, disabled: false },
    archive: { shown: false, disabled: false },
    defer: { shown: true, disabled: false },
    makeActive: { shown: true, disabled: false },
    conversions: [],
  });
  assert.deepEqual(appPolicy.rows['discussions/2026-11-03-study'], {
    kind: 'research', hasWorker: false, canPeekChat: true,
    close: { shown: false, disabled: false }, delete: { shown: true, disabled: false },
    archive: { shown: true, disabled: false },
    defer: { shown: true, disabled: false },
    makeActive: { shown: false, disabled: false },
    conversions: ['sprint'],
  });
  assert.deepEqual(appPolicy.rows['discussions/2026-11-04-budget'], {
    kind: 'analysis', hasWorker: false, canPeekChat: true,
    close: { shown: false, disabled: false }, delete: { shown: true, disabled: false },
    archive: { shown: true, disabled: false },
    defer: { shown: true, disabled: false },
    makeActive: { shown: false, disabled: false },
    conversions: [],
  });
  assert.deepEqual(appPolicy.rows['discussions/2026-11-05-sprint'], {
    kind: 'sprint', hasWorker: true, canPeekChat: true,
    close: { shown: false, disabled: false }, delete: { shown: false, disabled: false },
    archive: { shown: true, disabled: false },
    defer: { shown: true, disabled: false },
    makeActive: { shown: false, disabled: false },
    conversions: [],
  });
  assert.deepEqual(appPolicy.rows['discussions/archive/2026-10-02-old-sprint'], {
    kind: 'sprint', hasWorker: true, canPeekChat: true,
    close: { shown: false, disabled: false }, delete: { shown: true, disabled: false },
    archive: { shown: false, disabled: false },
    defer: { shown: true, disabled: false },
    makeActive: { shown: true, disabled: false },
    conversions: [],
  });

  const daUnstartedSprint = boardPolicyFor({ kind: 'sprint', roomType: 'data-analysis', active: false, multi: true, openCount: 1 });
  assert.equal(daUnstartedSprint.current.canCancel, false);
  assert.equal(daUnstartedSprint.current.canClose, true);
  assert.deepEqual(daUnstartedSprint.current.conversions, []);
});

test('kind display names and possessives are defined in BOARD_KIND_TABLE and exposed on boardPolicyFor', () => {
  assert.equal(kindLabel('sprint'), 'sprint');
  assert.equal(kindPossessive('sprint'), 'sprint’s');
  assert.equal(kindLabel('brainstorm'), 'brainstorm');
  assert.equal(kindPossessive('brainstorm'), 'brainstorm’s');
  assert.equal(kindLabel('workbench'), 'sprint');
  assert.equal(kindPossessive('workbench'), 'sprint’s');
  assert.equal(kindLabel('research'), 'research board');
  assert.equal(kindPossessive('research'), 'research board’s');
  assert.equal(kindLabel('analysis'), 'analysis board');
  assert.equal(kindPossessive('analysis'), 'analysis board’s');
  assert.equal(kindLabel('porch'), 'Porch');
  assert.equal(kindPossessive('porch'), 'Porch’s');

  const policy = boardPolicyFor({ kind: 'sprint', roomType: 'app', active: true, multi: true, openCount: 1 });
  for (const k of BOARD_KINDS) {
    assert.equal(policy.kinds[k].label, kindLabel(k));
    assert.equal(policy.kinds[k].possessive, kindPossessive(k));
  }
});

test('canMoveBoard and moveRowEligibility cover active, archive and deferred move rules', () => {
  // Core rule: non-brainstorms require closed for archive/deferred and never allow moving current.
  assert.deepEqual(canMoveBoard({ kind: 'sprint', to: 'archive', closed: false, current: false, open: false }), { allowed: false, code: 'not-closed' });
  assert.deepEqual(canMoveBoard({ kind: 'sprint', to: 'deferred', closed: false, current: true, open: false }), { allowed: false, code: 'not-closed' });
  assert.deepEqual(canMoveBoard({ kind: 'sprint', to: 'archive', closed: true, current: true, open: false }), { allowed: false, code: 'current' });
  assert.deepEqual(canMoveBoard({ kind: 'sprint', to: 'active', closed: false, current: true, open: false }), { allowed: false, code: 'current' });
  assert.deepEqual(canMoveBoard({ kind: 'sprint', to: 'active', closed: false, current: false, open: false }), { allowed: true });
  assert.deepEqual(canMoveBoard({ kind: 'sprint', to: 'archive', closed: true, current: false, open: true }), { allowed: true });

  // Core rule: brainstorms cannot move while open or current.
  assert.deepEqual(canMoveBoard({ kind: 'brainstorm', to: 'archive', closed: false, current: true, open: false }), { allowed: false, code: 'open-brainstorm' });
  assert.deepEqual(canMoveBoard({ kind: 'brainstorm', to: 'deferred', closed: false, current: false, open: true }), { allowed: false, code: 'open-brainstorm' });
  assert.deepEqual(canMoveBoard({ kind: 'brainstorm', to: 'active', closed: false, current: false, open: true }), { allowed: false, code: 'open-brainstorm' });
  assert.deepEqual(canMoveBoard({ kind: 'brainstorm', to: 'archive', closed: true, current: false, open: false }), { allowed: true });

  // Active row menu: disabled reasons for non-closed and current.
  assert.deepEqual(moveRowEligibility({ kind: 'research', section: null, closed: false, current: false, open: false }), {
    archive: { shown: true, disabled: true, reason: 'Close the research board before moving it into archive/.' },
    defer: { shown: true, disabled: true, reason: 'Close the research board before moving it into deferred/.' },
    makeActive: { shown: false, disabled: false },
  });
  assert.deepEqual(moveRowEligibility({ kind: 'analysis', section: null, closed: true, current: true, open: false }), {
    archive: { shown: true, disabled: true, reason: 'The analysis board in use cannot be moved' },
    defer: { shown: true, disabled: true, reason: 'The analysis board in use cannot be moved' },
    makeActive: { shown: false, disabled: false },
  });

  // Archived row menu: shows Make active and Defer (hides Archive); requires closed for non-brainstorms.
  assert.deepEqual(moveRowEligibility({ kind: 'sprint', section: 'archive', closed: false, current: false, open: false }), {
    archive: { shown: false, disabled: false },
    defer: { shown: true, disabled: true, reason: 'Close the sprint before moving it into deferred/.' },
    makeActive: { shown: true, disabled: false },
  });
  // Deferred row menu: shows Make active and Archive (hides Defer); brainstorm skips closed check in menu.
  assert.deepEqual(moveRowEligibility({ kind: 'brainstorm', section: 'deferred', closed: false, current: false, open: true }), {
    archive: { shown: true, disabled: false },
    defer: { shown: false, disabled: false },
    makeActive: { shown: true, disabled: false },
  });
});
