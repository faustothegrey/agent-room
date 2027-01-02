import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { startBoardContractFixture } from '../../test/helpers/board-contract-fixture.mjs';

// The page on a real server's state and commands (as in BoardActionsContract.test.tsx).
class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(value: object) { act(() => this.onmessage?.({ data: JSON.stringify(value) } as MessageEvent)); }
}
const realFetch = globalThis.fetch;
let stop: (() => Promise<void>) | null = null;
beforeEach(() => { localStorage.clear(); vi.stubGlobal('EventSource', Source); });
afterEach(async () => { cleanup(); vi.unstubAllGlobals(); await stop?.(); stop = null; });

for (const roomType of ['app', 'data-analysis']) {
  it(`${roomType} room: the Porch's row is first and always there, opens it, and its map appears after the first message without a reload`, async () => {
    const fixture = await startBoardContractFixture({ roomType, initialFiles: {} });
    stop = fixture.stop;
    const sent: string[] = [], types: string[] = [];
    const say = async (text: string): Promise<void> => {
      sent.push(text);
      const data: { navigated: boolean; reset: object; events: { type: string }[] } = await (await realFetch(`${fixture.origin}/__fixture/handle`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })).json();
      types.length = 0;
      for (const event of data.navigated ? [{ type: 'reset', ...data.reset }] : data.events) { types.push(event.type); Source.current.send(event); }
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit): Promise<unknown> => {
      if (url === '__say') { await say(JSON.parse(String(init!.body)).text); return { ok: true, status: 204, text: async () => '' }; }
      if (url.startsWith('__files')) return realFetch(fixture.roomBase + url, { headers: { origin: fixture.origin } });
      return { ok: true, status: 200, text: async () => '', json: async () => ({}) };
    }));
    render(<App version="one" refresh={() => {}} />);
    Source.current.send(await (await realFetch(`${fixture.origin}/__fixture/reset`)).json());

    const list = document.getElementById('board-list')!;
    const row = within(list).getByRole('button', { name: '🪑 The Porch' });
    expect(list.firstElementChild!.contains(row)).toBe(true);
    expect(within(list.firstElementChild as HTMLElement).queryByLabelText(/Board actions/)).toBeNull();

    await userEvent.setup().click(row);
    await waitFor(() => expect(within(list).getByRole('button', { name: '🪑 The Porch' }).getAttribute('aria-current')).toBe('true'));
    expect(sent).toEqual(['/porch']);
    expect(fixture.hasFile('porch')).toBe(false);
    expect(screen.getByRole('heading', { name: /The Porch/ })).toBeTruthy();
    for (const name of ['Summarize', 'Cancel', 'Turn into a sprint', 'Turn into research', 'Close']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByRole('tab', { name: /Worker/ })).toBeNull();

    await act(() => say('hello there'));
    expect(types).not.toContain('reset');
    expect(fixture.hasFile('porch/map.md')).toBe(true);
    await waitFor(() => expect([...document.querySelectorAll('iframe')].some((f) => f.getAttribute('src')?.includes('porch/map.md'))).toBe(true));
    expect(document.title).toContain('The Porch · map.md');

    // New conversation takes a second click, shows its visible note, then the chat starts over with a link to the old one.
    const user = userEvent.setup();
    expect(screen.getByPlaceholderText(/Message to the agents/).getAttribute('placeholder')).not.toContain('/summary');
    expect(screen.getByText('Checks the map, then starts a fresh chat from it. This chat stays in the transcript.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'New conversation' }));
    expect(sent).not.toContain('/fresh porch');
    await user.click(screen.getByRole('button', { name: /^Click again: the map is updated/ }));
    await waitFor(() => expect(screen.queryByText('hello there')).toBeNull());
    expect(sent.at(-1)).toBe('/fresh porch');
    await waitFor(() => expect(screen.getByLabelText('Conversation').querySelector('a.mention')?.getAttribute('data-file')).toMatch(/^porch\/transcripts\/session-/));
    const again = screen.getByRole('button', { name: 'New conversation', hidden: true }) as HTMLButtonElement;
    expect([again.disabled, again.title]).toEqual([true, expect.stringContaining('have not written')]);

    // From another board the row is a link to the open Porch, and the Porch is listed nowhere else.
    await act(() => say('/brainstorm'));
    expect(screen.queryByRole('button', { name: 'New conversation', hidden: true })).toBeNull();
    const link = within(list).getByRole('link', { name: '🪑 The Porch' });
    expect(link.getAttribute('href')).toMatch(/^\/r\/.*\/__room$/);
    expect(within(list).getAllByText(/Porch/).length).toBe(1);
  }, 20000);
}
