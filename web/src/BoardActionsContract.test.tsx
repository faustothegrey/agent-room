import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { startBoardContractFixture } from '../../test/helpers/board-contract-fixture.mjs';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)); }
}

const realFetch = globalThis.fetch;
const cleanups: (() => Promise<void>)[] = [];

async function startFixture(options: {
  roomType: 'app' | 'data-analysis';
  initialFiles: Record<string, string>;
}) {
  const fixture = await startBoardContractFixture(options);
  cleanups.push(() => fixture.stop());

  const { origin, roomBase, hasFile } = fixture;
  const sentCommands: string[] = [];

  const runServerCommand = async (text: string, forwardToApp = true) => {
    const res = await realFetch(`${origin}/__fixture/handle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) throw new Error(`Server handleLine(${text}) failed (${res.status}): ${await res.text()}`);
    const data = await res.json() as { events: any[]; navigated: boolean; reset: any };
    if (forwardToApp && Source.current) {
      if (data.navigated) Source.current.send(data.reset);
      else for (const ev of data.events) Source.current.send(ev);
    }
    return data;
  };

  const getReset = async () => {
    const res = await realFetch(`${origin}/__fixture/reset`);
    expect(res.ok).toBe(true);
    return res.json();
  };

  const fetchBridge = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === '__say' && init?.body) {
      const { text } = JSON.parse(String(init.body));
      await runServerCommand(text, true);
      sentCommands.push(text);
      return { ok: true, status: 204, text: async () => '', json: async () => ({}) };
    }
    if (url.startsWith('__files')) {
      return realFetch(roomBase + url, { headers: { origin } });
    }
    if (url === '__workerinfo') {
      return { ok: true, status: 204, text: async () => '', json: async () => ({}) };
    }
    if (url === '__replica') {
      return { ok: true, status: 200, text: async () => 'null', json: async () => null };
    }
    return { ok: true, status: 200, text: async () => '', json: async () => ({}) };
  });
  vi.stubGlobal('fetch', fetchBridge);

  return { hasFile, sentCommands, runServerCommand, getReset };
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('EventSource', Source);
});

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  while (cleanups.length) await cleanups.pop()!();
});

it('app room: server-emitted state renders board actions, allowed actions succeed through handleLine, and unavailable actions are hidden and refused (with legacy analysis board)', async () => {
  const { hasFile, sentCommands, runServerCommand, getReset } = await startFixture({
    roomType: 'app',
    initialFiles: {
      'discussions/2026-11-02-legacy-analysis/.analysis': 'analysis\n',
      'discussions/2026-11-02-legacy-analysis/notes.md': '# Legacy analysis\n',
      'discussions/2026-11-03-study/.research': 'research\n',
      'discussions/2026-11-03-study/quest.md': '# Study\n',
    },
  });

  // Start an open brainstorm through the real command handler.
  await runServerCommand('/brainstorm', false);
  const started = await runServerCommand('Explore caching', false);
  const brainstormName = started.reset.room.active.slice('brainstorms/'.length);

  render(<App version="one" refresh={() => {}} />);
  Source.current.send(await getReset());

  const boards = screen.getByLabelText('Boards');
  await waitFor(() => expect(within(boards).getByText('Analysis (1)')).toBeTruthy());

  // Legacy analysis board is visible, while creating a new analysis board is hidden in Boards and Actions.
  expect(within(boards).queryByRole('button', { name: 'New analysis' })).toBeNull();
  expect(within(boards).getByRole('button', { name: 'New sprint' })).toBeTruthy();

  const user = userEvent.setup();
  await user.click(screen.getByLabelText('Discussion actions'));
  expect(screen.queryByRole('button', { name: 'New analysis' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Turn into an analysis board' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Turn into a sprint' })).toBeTruthy();

  // Allowed action: convert the open brainstorm into a sprint through the browser control -> real handleLine.
  await user.click(screen.getByRole('button', { name: 'Turn into a sprint' }));
  await user.click(screen.getByRole('button', { name: 'Click again: it moves to discussions/' }));
  await waitFor(() => expect(sentCommands).toContain(`/convert brainstorms/${brainstormName}`));
  expect(hasFile(`discussions/${brainstormName}`)).toBe(true);
  expect(hasFile(`brainstorms/${brainstormName}`)).toBe(false);
  await waitFor(() => expect(screen.getByRole('tab', { name: /Worker/ })).toBeTruthy());

  // Unavailable actions in an app room: /analysis and converting research -> analysis are refused by handleLine.
  const analysisRefusal = await runServerCommand('/analysis', false);
  expect(analysisRefusal.events.some((e) => e.type === 'note' && e.error && /data-analysis rooms/i.test(e.text))).toBe(true);
  const convertRefusal = await runServerCommand('/convert discussions/2026-11-03-study analysis', false);
  expect(convertRefusal.events.some((e) => e.type === 'note' && e.error && /data-analysis rooms/i.test(e.text))).toBe(true);
  expect(hasFile('discussions/2026-11-03-study/.research')).toBe(true);
  expect(hasFile('discussions/2026-11-03-study/.analysis')).toBe(false);

  // Legacy analysis board in an app room: resume and close through the browser controls -> real handleLine.
  await user.click(within(boards).getByRole('button', { name: /legacy analysis/i }));
  await waitFor(() => expect(sentCommands).toContain('/resume 2026-11-02-legacy-analysis'));
  await waitFor(() => expect(screen.queryByRole('tab', { name: /Worker/ })).toBeNull());
  await user.click(screen.getByLabelText('Discussion actions'));
  await user.click(screen.getByRole('button', { name: 'Close' }));
  await user.click(screen.getByRole('button', { name: 'Click again: this analysis board closes (its agents stop)' }));
  await waitFor(() => expect(sentCommands).toContain('/close'));
  expect(hasFile('discussions/2026-11-02-legacy-analysis/closing-statement.md')).toBe(true);
});

it('data-analysis room: server-emitted state renders board actions, allowed actions succeed through handleLine, and unavailable actions are hidden and refused (with legacy sprint)', async () => {
  const { hasFile, sentCommands, runServerCommand, getReset } = await startFixture({
    roomType: 'data-analysis',
    initialFiles: {
      'discussions/2026-11-10-legacy-sprint/notes.md': '# Legacy sprint\n',
      'discussions/2026-11-12-da-study/.research': 'research\n',
      'discussions/2026-11-12-da-study/quest.md': '# Study\n',
    },
  });

  // Start an open brainstorm through the real command handler.
  await runServerCommand('/brainstorm', false);
  const started = await runServerCommand('Explore taxes', false);
  const brainstormName = started.reset.room.active.slice('brainstorms/'.length);

  render(<App version="one" refresh={() => {}} />);
  Source.current.send(await getReset());

  const boards = screen.getByLabelText('Boards');
  await waitFor(() => expect(within(boards).getByText('Sprints (1)')).toBeTruthy());

  // Legacy sprint is visible, while New sprint and New workbench are hidden in Boards and Actions.
  expect(within(boards).queryByRole('button', { name: 'New sprint' })).toBeNull();
  expect(within(boards).queryByRole('button', { name: 'New workbench' })).toBeNull();
  expect(within(boards).getByRole('button', { name: 'New analysis' })).toBeTruthy();

  const user = userEvent.setup();
  await user.click(screen.getByLabelText('Discussion actions'));
  expect(screen.queryByRole('button', { name: 'New workbench' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Turn into a sprint' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Turn into an analysis board' })).toBeTruthy();

  // Allowed action: convert the open brainstorm into an analysis board through the browser control -> real handleLine.
  await user.click(screen.getByRole('button', { name: 'Turn into an analysis board' }));
  await user.click(screen.getByRole('button', { name: 'Click again: it moves to discussions/ as an analysis board' }));
  await waitFor(() => expect(sentCommands).toContain(`/convert brainstorms/${brainstormName} analysis`));
  expect(hasFile(`discussions/${brainstormName}/.analysis`)).toBe(true);
  expect(hasFile(`brainstorms/${brainstormName}`)).toBe(false);
  await waitFor(() => expect(screen.queryByRole('tab', { name: /Worker/ })).toBeNull());

  // Unavailable actions in a data-analysis room: /new, /workbench, and converting research -> sprint are refused by handleLine.
  const newRefusal = await runServerCommand('/new', false);
  expect(newRefusal.events.some((e) => e.type === 'note' && e.error && /Sprints are not used in a data-analysis room/i.test(e.text))).toBe(true);
  const wbRefusal = await runServerCommand('/workbench', false);
  expect(wbRefusal.events.some((e) => e.type === 'note' && e.error && /Workbenches are not used in a data-analysis room/i.test(e.text))).toBe(true);
  const convertRefusal = await runServerCommand('/convert discussions/2026-11-12-da-study', false);
  expect(convertRefusal.events.some((e) => e.type === 'note' && e.error && /Sprints are not used in a data-analysis room/i.test(e.text))).toBe(true);
  expect(hasFile('discussions/2026-11-12-da-study/.research')).toBe(true);

  // Legacy sprint in a data-analysis room: resume through the browser control -> real handleLine, Worker tab appears, and Close succeeds.
  await user.click(within(boards).getByRole('button', { name: /legacy sprint/i }));
  await waitFor(() => expect(sentCommands).toContain('/resume 2026-11-10-legacy-sprint'));
  await waitFor(() => expect(screen.getByRole('tab', { name: /Worker/ })).toBeTruthy());
  await user.click(screen.getByLabelText('Discussion actions'));
  await user.click(screen.getByRole('button', { name: 'Close' }));
  await user.click(screen.getByRole('button', { name: 'Click again: this sprint closes (its agents stop)' }));
  await waitFor(() => expect(sentCommands).toContain('/close'));
  expect(hasFile('discussions/2026-11-10-legacy-sprint/closing-statement.md')).toBe(true);
});
