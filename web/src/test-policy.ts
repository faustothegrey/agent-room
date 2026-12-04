import { boardKindFromState, boardPolicyFor } from '../../src/board-kinds.mjs';

export function withBoardPolicy<T extends Record<string, any>>(event: T): T {
  const r = event?.room;
  if (!r || r.boardPolicy) return event;
  return {
    ...event,
    room: {
      ...r,
      boardPolicy: boardPolicyFor({
        kind: boardKindFromState(r),
        roomType: r.roomType ?? 'app',
        active: !!r.active,
        multi: !!r.multi,
        openCount: Array.isArray(r.open) ? r.open.length : 0,
      }),
    },
  };
}
