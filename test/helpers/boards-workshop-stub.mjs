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
    seatedWorker: () => null,
    ownerTasksFinished: async () => {},
    queuedBehindHold: () => [],
    workerLog: () => [],
    restoreWorkerLog: () => {},
    shareWorkerTab: () => {},
    withPumpPaused: async (_ctx, _name, fn) => ({ busy: false, value: await fn() }),
    ...overrides,
  };
}
