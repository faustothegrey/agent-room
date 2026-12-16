// Boards' task-record and rollback calls on workshopBoards, for Workshop harnesses: each transition
// calls `save(ctx, name, opts)` as Boards saves (the queued one strict, throwing to stop dispatch);
// a task starts with no interrupted records unless `interrupted(name)` returns some. Override any call.
export function taskRecordCalls({ save = () => {}, interrupted = () => [], ...overrides } = {}) {
  return {
    taskQueued: (ctx, name) => { save(ctx, name, { strict: true }); },
    taskStarted: (ctx, name) => { save(ctx, name); return { at: new Date().toISOString(), interrupted: interrupted(name).map((r) => ({ ...r })) }; },
    taskBase: (ctx, name) => { save(ctx, name); },
    interruptedTold: (ctx, name) => { save(ctx, name); },
    taskEnded: (ctx, name) => { save(ctx, name); },
    taskNotStarted: (ctx, name) => { save(ctx, name); },
    taskCancelled: (ctx, name) => { save(ctx, name); },
    rollbackFor: () => null,
    rollbackRunning: () => {},
    rollbackNotRun: () => {},
    ...overrides,
  };
}
