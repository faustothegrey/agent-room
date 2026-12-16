// Workshop's Boards-facing port (boardsWorkshop) for Boards harnesses: an idle workshop, with no
// task, hold or Worker tab entry, whose rollback confirmation runs at once. Override any call.
export function idleBoardsWorkshop(overrides = {}) {
  return {
    workNote: () => {},
    queueWork: () => {},
    autoDevInput: () => {},
    workerHold: () => null,
    recoverWorkerOwner: async () => true,
    isWriting: () => false,
    isHeldBy: () => false,
    hasBoardTask: () => false,
    hasOwnerTask: () => false,
    hasTaskFromOther: () => false,
    taskRecordState: () => null,
    runningWorkerName: () => null,
    ownerTasksFinished: async () => {},
    queuedBehindHold: () => [],
    workerLog: () => [],
    restoreWorkerLog: () => {},
    shareWorkerTab: () => {},
    endBoardWork: (ctx) => { Object.assign(ctx, { retryFailure: null, autoDev: null, autoDevSent: [], workDispatchedLen: 0, workReady: false }); },
    leaveBoardWorker: () => {},
    startWorkerFresh: () => {},
    resumeBoardWorker: () => false,
    workerProgress: (ctx) => ({ briefed: ctx.workerBriefed ?? null, tree: ctx.workerTree ?? null, label: ctx.workerLabel ?? null, handoff: !!ctx.workerHandoff, seat: ctx.workerSeat ?? null }),
    forgetWorkerSession: () => {},
    withPumpPaused: async (_ctx, _name, fn) => ({ busy: false, value: await fn() }),
    ...overrides,
  };
}
