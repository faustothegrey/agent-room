import { boardKindFromState, boardPolicyFor } from '../../src/board-kinds.mjs';
import type { BoardKind } from '../../src/contract';

const DATED = /^\d{4}-\d{2}-\d{2}-/;

function extractBoardPaths(files: string[]): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    const parts = file.split('/');
    if (parts[0] !== 'discussions' && parts[0] !== 'brainstorms') continue;
    if ((parts[1] === 'archive' || parts[1] === 'deferred') && parts[2] && DATED.test(parts[2])) {
      paths.add(`${parts[0]}/${parts[1]}/${parts[2]}`);
    } else if (parts[1] && DATED.test(parts[1])) {
      paths.add(`${parts[0]}/${parts[1]}`);
    }
  }
  return [...paths];
}

export function withBoardPolicy<T extends Record<string, any>>(event: T, files: string[] = []): T {
  const r = event?.room;
  if (!r || r.boardPolicy) return event;
  const openList = Array.isArray(r.open)
    ? r.open.map((entry: any) => (entry.kind ? entry : { ...entry, kind: boardKindFromState(entry) }))
    : [];
  const closedSet = new Set<string>(Array.isArray(r.closedBoards) ? r.closedBoards : []);
  const workbenches = new Set<string>(Array.isArray(r.workbenches) ? r.workbenches : []);
  const researches = new Set<string>(Array.isArray(r.researches) ? r.researches : []);
  const analyses = new Set<string>(Array.isArray(r.analyses) ? r.analyses : []);

  const allPaths = new Set<string>(extractBoardPaths(files));
  if (typeof r.active === 'string') allPaths.add(r.active);
  for (const entry of openList) if (typeof entry.active === 'string') allPaths.add(entry.active);
  for (const name of [...closedSet, ...workbenches, ...researches, ...analyses]) {
    if (![...allPaths].some((p) => p.endsWith('/' + name))) allPaths.add(`discussions/${name}`);
  }
  for (const cp of Array.isArray(r.checkpoints) ? r.checkpoints : []) {
    const p = cp.name.startsWith('brainstorms/') ? cp.name : `discussions/${cp.name}`;
    if (![...allPaths].some((x) => x.endsWith('/' + cp.name.split('/').at(-1)))) allPaths.add(p);
  }

  const boards = [...allPaths].map((path) => {
    const parts = path.split('/');
    const brainstorm = parts[0] === 'brainstorms';
    const archived = parts[1] === 'archive' || parts[1] === 'deferred';
    const section: 'archive' | 'deferred' | null = parts[1] === 'archive' ? 'archive' : parts[1] === 'deferred' ? 'deferred' : null;
    const name = parts.at(-1)!;
    const kind: BoardKind = brainstorm ? 'brainstorm'
      : workbenches.has(name) ? 'workbench'
      : researches.has(name) ? 'research'
      : analyses.has(name) ? 'analysis'
      : 'sprint';
    const current = r.active === path;
    const open = openList.some((entry: any) => entry.active === path && !entry.current);
    const closed = brainstorm ? !current && !open : closedSet.has(name);
    return { path, kind, archived, section, current, open, closed };
  });

  return {
    ...event,
    room: {
      ...r,
      ...(Array.isArray(r.open) ? { open: openList } : {}),
      boardPolicy: boardPolicyFor({
        kind: boardKindFromState(r),
        roomType: r.roomType ?? 'app',
        active: !!r.active,
        multi: !!r.multi,
        openCount: openList.length,
        boards,
      }),
    },
  };
}
