import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)); }
}
const room = { folder: '/room', board: 'Live', active: 'discussions/2026-11-25-live', started: true, open: [], members: [], failedAgents: [] };
const ok = (body: unknown = {}) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
const fail = (text: string) => ({ ok: false, status: 400, json: async () => ({}), text: async () => text });
const tasks = [
  { id: 't1', kind: 'research', title: 'Market scan', board: 'discussions/2026-11-20-scan', date: '2026-12-01', time: '04:00', prompt: 'Scan the market', enabled: true, lastRun: null },
  { id: 't2', kind: 'recurring', title: '', time: '03:00', prompt: 'Daily check', enabled: false, lastRun: { at: '2026-11-25T03:00:00Z', status: 'skipped', reason: 'quota 20%' } },
  { id: 't3', kind: 'recurring', title: 'Busy', time: '05:00', prompt: 'Now', enabled: true, running: true }];
const schedule = { quotaFloor: 50, tasks };
let answer: (url: string, body: Record<string, unknown> | null) => unknown;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => url === '__health' ? new Promise(() => {}) : answer(url, init?.body ? JSON.parse(String(init.body)) : null));
const bodies = (path: string) => fetchMock.mock.calls.filter(([url, init]) => url === path && init?.body).map(([, init]) => JSON.parse(String(init?.body)));
const gets = (path: string) => fetchMock.mock.calls.filter(([url, init]) => url === path && !init?.body).length;
const reset = (extra: object = {}) => Source.current.send({ type: 'reset', room, messages: [], worker: [], input: true, ...extra });
const panel = () => screen.getByLabelText('Services panel');
beforeEach(() => { localStorage.clear(); fetchMock.mockClear(); vi.stubGlobal('EventSource', Source); vi.stubGlobal('fetch', fetchMock); answer = (url) => url === '__schedule' ? ok(schedule) : ok([]); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('shows the schedule: quota floor, tasks with their last runs, and refreshes on a schedule event only while open', async () => {
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  Source.current.send({ type: 'schedule' }); expect(gets('__schedule')).toBe(0);
  await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
  expect(await within(panel()).findByText('Scheduled tasks (3)')).toBeTruthy();
  expect((within(panel()).getByLabelText(/Minimum quota remaining/) as HTMLInputElement).value).toBe('50');
  const cards = [...panel().querySelectorAll('.sched-card')];
  expect(cards.map((c) => c.querySelector('.sched-time')?.textContent)).toEqual(['2026-12-01 04:00', '03:00 daily', '05:00 daily']);
  expect(cards.map((c) => c.querySelector('.sched-disc')?.textContent)).toEqual(['Market scan · discussions/2026-11-20-scan', 'Untitled research', 'Busy']);
  expect(cards.map((c) => [c.querySelector('.sched-last')?.className, c.querySelector('.sched-last')?.textContent?.replace(/: .* · /, ': … · ')]))
    .toEqual([['sched-last', 'Last run: never'], ['sched-last warn', 'Last run: … · skipped (quota 20%)'], ['sched-last warn', 'Running now…']]);
  expect((cards[0].querySelector('input[type=checkbox]') as HTMLInputElement).hidden).toBe(true);
  Source.current.send({ type: 'schedule' }); await waitFor(() => expect(gets('__schedule')).toBe(2));
  await user.click(within(panel()).getByRole('button', { name: 'Close services panel' }));
  Source.current.send({ type: 'schedule' }); expect(gets('__schedule')).toBe(2);
});

it('saves the floor, toggles, deletes after two clicks, and adds and edits tasks with their messages', async () => {
  answer = (url, body) => url === '__schedule' ? (body?.action === 'toggle' ? fail('Task not found.') : ok(schedule)) : ok([]);
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⏰ Schedule' })); await within(panel()).findByText('Scheduled tasks (3)');
  const status = () => within(panel()).getAllByRole('status').find((el) => el.className === 'settings-status')!;
  const floor = within(panel()).getByLabelText(/Minimum quota remaining/); await user.clear(floor); await user.type(floor, '40');
  await user.click(within(panel()).getByRole('button', { name: 'Save floor' }));
  await waitFor(() => expect(status().textContent).toBe('Quota floor saved (40%).'));
  await user.click(within(panel()).getByRole('checkbox', { name: 'Enable scheduled task for research' }));
  await waitFor(() => expect(status().textContent).toBe('Task not found.')); expect(status().style.color).not.toBe('');
  const del = within(panel()).getAllByRole('button', { name: 'Delete' })[0];
  await user.click(del); expect(bodies('__schedule').some((b) => b.action === 'delete')).toBe(false);
  await user.click(within(panel()).getByRole('button', { name: 'Confirm delete' }));
  await waitFor(() => expect(status().textContent).toBe('Task deleted.'));
  const add = within(panel()).getByRole('form', { name: 'Add scheduled task' });
  await user.type(within(add).getByLabelText('Research title (optional)'), 'New scan');
  await user.type(within(add).getByLabelText('Date (local)'), '2026-12-24');
  await user.type(within(add).getByLabelText('Saved prompt (posted as Scheduler)'), 'Look again');
  expect(within(add).getByLabelText('Enabled').closest('label')!.hidden).toBe(true);
  await user.click(within(add).getByRole('button', { name: 'Add task' }));
  await waitFor(() => expect(status().textContent).toBe('Task added.'));
  await user.click(within(panel()).getAllByRole('button', { name: 'Edit' })[1]);
  const edit = within(panel()).getByRole('form', { name: 'Edit scheduled task' });
  expect((within(edit).getByLabelText('Task type') as HTMLSelectElement).disabled).toBe(true);
  expect((within(edit).getByLabelText('Daily time (local)') as HTMLInputElement).value).toBe('03:00');
  await user.click(within(edit).getByLabelText('Enabled'));
  await user.click(within(edit).getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(status().textContent).toBe('Task updated.'));
  expect(bodies('__schedule')).toEqual([{ action: 'floor', quotaFloor: 40 }, { action: 'toggle', id: 't2', enabled: true }, { action: 'delete', id: 't1' },
    { action: 'add', researchKind: { deep: false, theoretical: false }, kind: 'research', title: 'New scan', date: '2026-12-24', time: '03:00', prompt: 'Look again' },
    { action: 'edit', id: 't2', researchKind: { deep: false, theoretical: false }, kind: 'recurring', title: '', time: '03:00', prompt: 'Daily check', enabled: true }]);
});

it('saves the Deep / Theoretical choice with a task, shows it, and locks it once the task has its board', async () => {
  const kinds = { ...schedule, tasks: [{ ...tasks[0], researchKind: { deep: true, theoretical: false } }, { ...tasks[1], researchKind: { deep: true, theoretical: true } }, tasks[2]] };
  answer = (url) => url === '__schedule' ? ok(kinds) : ok([]);
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⏰ Schedule' })); await within(panel()).findByText('Scheduled tasks (3)');
  expect([...panel().querySelectorAll('.sched-card')].map((c) => c.querySelector('.research-kind-badge')?.textContent ?? null)).toEqual(['Deep', 'Deep · Theoretical', null]);
  // A new task: both toggles start off, and each combination is sent.
  const add = within(panel()).getByRole('form', { name: 'Add scheduled task' });
  const toggle = (form: HTMLElement, name: string) => within(within(form).getByRole('group', { name: 'Research kind' })).getByRole('button', { name });
  for (const name of ['Deep', 'Theoretical']) expect(toggle(add, name).getAttribute('aria-pressed')).toBe('false');
  await user.click(toggle(add, 'Theoretical'));
  await user.type(within(add).getByLabelText('Date (local)'), '2026-12-24');
  await user.type(within(add).getByLabelText('Saved prompt (posted as Scheduler)'), 'Think');
  await user.click(within(add).getByRole('button', { name: 'Add task' }));
  await waitFor(() => expect(bodies('__schedule').at(-1)).toMatchObject({ action: 'add', researchKind: { deep: false, theoretical: true } }));
  // A task with no board yet: its toggles show its kind and can change it.
  await user.click(within(panel()).getAllByRole('button', { name: 'Edit' })[1]);
  let edit = within(panel()).getByRole('form', { name: 'Edit scheduled task' });
  expect([toggle(edit, 'Deep'), toggle(edit, 'Theoretical')].map((b) => [b.getAttribute('aria-pressed'), (b as HTMLButtonElement).disabled])).toEqual([['true', false], ['true', false]]);
  await user.click(toggle(edit, 'Deep'));
  await user.click(within(edit).getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(bodies('__schedule').at(-1)).toMatchObject({ action: 'edit', id: 't2', researchKind: { deep: false, theoretical: true } }));
  // A task linked to its board: the toggles are disabled, with the reason.
  await user.click(within(panel()).getAllByRole('button', { name: 'Edit' })[0]);
  edit = within(panel()).getByRole('form', { name: 'Edit scheduled task' });
  expect([toggle(edit, 'Deep'), toggle(edit, 'Theoretical')].map((b) => [b.getAttribute('aria-pressed'), (b as HTMLButtonElement).disabled])).toEqual([['true', true], ['false', true]]);
  expect(within(edit).getByText(/already exists: its kind was saved when it was created/)).toBeTruthy();
});

it('reports a schedule that cannot load', async () => {
  answer = (url) => url === '__schedule' ? fail('Schedule is unavailable in this room.') : ok([]);
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
  expect(await within(panel()).findByText("Couldn't load the schedule: Schedule is unavailable in this room.")).toBeTruthy();
});

it('shows the prompt catalog read-only, loaded once', async () => {
  answer = (url) => url === '__instructions' ? ok([{ type: 'Discussion agents', pieces: [{ id: 'citizenship.md', intent: 'Shared rules', when: 'at start', content: '# Rules' }] }]) : ok([]);
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '📜 Instructions' }));
  expect(await within(panel()).findByRole('heading', { name: 'Discussion agents' })).toBeTruthy();
  expect(within(panel()).getByText('citizenship.md').closest('summary')?.textContent).toBe('citizenship.mdat start');
  expect(within(panel()).getByText('# Rules').tagName).toBe('PRE'); expect(panel().querySelector('.instructions-pane')!.querySelector('textarea, input')).toBeNull();
  await user.click(within(panel()).getByRole('button', { name: 'Close services panel' }));
  await user.click(screen.getByRole('button', { name: '📜 Instructions' })); expect(gets('__instructions')).toBe(1);
  cleanup(); answer = (url) => url === '__instructions' ? fail('boom') : ok([]);
  render(<App version="one" refresh={() => {}} />); reset();
  await user.click(screen.getByRole('button', { name: '📜 Instructions' }));
  expect(await within(panel()).findByText("Couldn't load the instructions: boom")).toBeTruthy();
});

const models = { claude: [{ id: 'opus', label: 'Opus' }], codex: [], agy: [] };
const worker = { name: 'Worker', provider: 'claude', model: '' };
const agents = [{ name: 'Claude', provider: 'claude', model: '' }, { name: 'Codex', provider: 'codex', model: '' }];
const health = { cli: { claude: { path: '/bin/claude', version: '2.0', checked: '2026-11-25T08:00:00Z' }, codex: null, agy: null },
  login: { claude: { state: 'ok', checked: '2026-11-25T08:00:00Z' }, codex: null, agy: null }, errors: { cli: { codex: { path: '/bin/codex' } }, login: {}, leftovers: null },
  scheduledProviders: ['claude'], nextLogin: '2026-11-25T08:10:00Z', catalogs: { claude: { loaded: true, checked: null, models: [1, 2] }, codex: { loaded: false, checked: '2026-11-25T08:00:00Z', models: [] }, agy: { loaded: false, checked: null, models: [] } },
  configured: [{ room: '/room', board: 'live', agents: [{ role: 'member', name: 'Claude', provider: 'claude', model: 'opus', alignment: 'as saved', enabled: true }, { role: 'worker', name: 'Worker', provider: 'claude', model: '', alignment: 'as saved' }] }],
  defaults: null, promptRunning: [], promptResults: [{ provider: 'claude', model: 'opus', at: '2026-11-25T08:05:00Z', durationMs: 2400, outcome: 'answered', reply: 'OK' }],
  sessions: [{ room: '/room', board: 'live', agents: [{ role: 'member', name: 'Claude', provider: 'claude', id: 's1', lastTurn: null }] }],
  leftoversChecked: null, nextLeftovers: null, running: [], leftovers: [], quota: [{ room: '/room', reachable: true, measured: '2026-11-25 08:00', checked: null }] };

it('shows each provider\'s permission mode, or that it was not checked yet', async () => {
  const permissions = { claude: { launch: '--allowedTools Bash', state: 'problem', mode: 'plan', problems: ['permission mode plan: tools never run'], checked: '2026-11-25T08:00:00Z',
    config: { file: '/h/.claude/settings.json', found: true }, live: { mode: 'plan', at: '2026-11-25T08:01:00Z' } },
  codex: { launch: 'sandbox_mode="danger-full-access"', state: 'ok', mode: null, problems: [], checked: '2026-11-25T08:00:00Z', config: { file: '/h/.codex/config.toml', found: false }, live: null } };
  answer = (url) => url === '__provider-health' ? ok({ ...health, permissions }) : url === '__settings' ? ok({ settings: { agents, worker }, started: false, models }) : ok([]);
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⚙ Providers' }));
  await user.click(within(panel()).getByText(/^Provider health · all rooms on this server/));
  const report = await within(panel()).findByRole('status', { name: 'Provider health' });
  await waitFor(() => expect(report.textContent).toContain('Permission mode: problem (permission mode plan: tools never run) · launch: --allowedTools Bash · /h/.claude/settings.json: read · mode plan · live: plan (Test prompt, '));
  expect(report.textContent).toContain('Permission mode: ok · launch: sandbox_mode="danger-full-access" · /h/.codex/config.toml: not found, no local override');
  expect(report.textContent).toContain('Permission mode: not checked yet (Check now)');
});

it('saves the default providers through the shared queue, with the legacy texts', async () => {
  answer = (url, body) => url === '__settings' ? (body ? ok({ applied: false }) : ok({ settings: { agents, worker }, defaults: { agents, worker }, started: true, models })) : ok([]);
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⚙ Providers' }));
  const form = await within(panel()).findByRole('form', { name: 'Default providers' });
  expect(await within(form).findByText(/^Defaults for new boards, in this room and every other\. This board has started/)).toBeTruthy();
  await user.selectOptions(within(form).getByLabelText('Worker model'), 'opus');
  await waitFor(() => expect(within(form).getByRole('status').textContent).toBe('Saved as the defaults for new boards.'));
  expect(bodies('__settings')).toEqual([{ agents, worker: { ...worker, model: 'opus' }, scope: 'defaults' }]);
  await user.selectOptions(within(form).getByLabelText('Agent 1 model'), 'Custom…');
  expect(within(form).getByRole('status').textContent).toBe('Enter a custom model ID to save this choice.');
  await user.click(within(form).getByRole('button', { name: 'Go to the discussion' })); expect(screen.queryByRole('form', { name: 'Default providers' })).toBeNull();
});

it('shows provider health, checks now, runs a prompt test, and opens from a provider name in the header', async () => {
  answer = (url, body) => url === '__provider-health' ? ok(health) : url === '__prompt-test' ? (body?.provider === 'codex' ? fail('busy') : ok()) : url === '__settings' ? ok({ settings: { agents, worker }, started: false, models }) : ok([]);
  render(<App version="one" refresh={() => {}} />);
  reset({ quota: [{ provider: 'claude', label: '5h', used: 10, resets: null }], quotaAt: null, monitor: { claude: { login: { state: 'out' }, running: 0, leftovers: [], inRoom: true } } });
  const user = userEvent.setup();
  await user.click(within(screen.getByLabelText('Subscription usage')).getByRole('button', { name: /^claude/ }));
  const report = await within(panel()).findByRole('status', { name: 'Provider health' });
  await waitFor(() => expect(report.textContent).toContain('CLAUDE · CLI: /bin/claude · 2.0 · last success'));
  expect(within(panel()).getByText('⚠')).toBeTruthy(); expect(report.textContent).toContain('CODEX · CLI: found at /bin/codex, version unavailable');
  expect(report.textContent).toContain('CODEX model list · models_cache.json · unavailable · 0 models');
  expect(report.textContent).toContain('CLAUDE · opus · '); expect(report.textContent).toContain(' · 2.4 s · answered · reply: OK');
  expect(within(report).getAllByRole('table')[0].textContent).toContain('Summary · Claude');
  await user.click(within(panel()).getByRole('button', { name: 'Check now' }));
  await waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === '__provider-health' && init?.method === 'POST')).toBe(true));
  const [claudeTest, codexTest] = within(report).getAllByRole('button', { name: 'Test prompt (uses quota)' });
  await user.selectOptions(within(report).getAllByRole('combobox')[0], 'opus'); await user.click(claudeTest);
  await waitFor(() => expect(bodies('__prompt-test')).toEqual([{ provider: 'claude', model: 'opus' }]));
  await user.click(codexTest);
  expect(await within(report).findByText(/Could not run test: busy/)).toBeTruthy();
  cleanup(); answer = (url) => url === '__provider-health' ? fail('Provider health is unavailable.') : ok({ settings: { agents, worker }, started: false, models });
  render(<App version="one" refresh={() => {}} />); reset();
  await user.click(screen.getByRole('button', { name: '⚙ Providers' }));
  await user.click(within(panel()).getByText(/^Provider health · all rooms on this server/));
  expect(await within(panel()).findByText('Could not load provider health: Provider health is unavailable.')).toBeTruthy();
});

it('describes ⚙ Providers with this board\'s CLI sessions, following room updates, or its usual text without them', async () => {
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  const button = () => screen.getByRole('button', { name: '⚙ Providers' });
  expect(button().getAttribute('title')).toBe('Default providers and models for new boards, and provider health');
  expect(document.getElementById('providers-tip')).toBeNull();
  const cliSessions = { agents: [{ name: 'Claude', provider: 'claude', id: null }, { name: 'Codex', provider: 'codex', id: null }], worker: { name: 'Worker', provider: 'claude', id: null } };
  Source.current.send({ type: 'room', room: { ...room, cliSessions } });
  const lines = () => [...document.getElementById('providers-tip')!.children].map((el) => el.textContent);
  expect(lines()).toEqual(["This room's sessions", 'Claude · claude · No session yet', 'Codex · codex · No session yet']);
  expect(button().getAttribute('title')).toBeNull(); expect(button().getAttribute('aria-describedby')).toBe('providers-tip');
  Source.current.send({ type: 'room', room: { ...room, cliSessions: { ...cliSessions, agents: [{ ...cliSessions.agents[0], id: '0123456789abcdef' }, cliSessions.agents[1]], worker: { ...cliSessions.worker, id: 'fedcba9876543210' } } } });
  expect(lines()).toEqual(["This room's sessions", 'Claude · claude · 01234567…', 'Codex · codex · No session yet', 'Worker · claude · fedcba98…']);
  expect(document.getElementById('providers-tip')!.textContent).not.toContain('0123456789abcdef');
  await user.click(button()); expect(button().getAttribute('aria-pressed')).toBe('true');
  Source.current.send({ type: 'room', room: { ...room, cliSessions: null } });
  expect(document.getElementById('providers-tip')).toBeNull(); expect(button().getAttribute('title')).toContain('Default providers');
});

it('groups provider health under headings and shows Check now diagnostics: never checked, found, nothing found, and a failed rerun with the previous result', async () => {
  const at = '2026-11-27T10:00:00Z', later = '2026-11-27T11:00:00Z';
  const never = { executables: {}, configFolder: {}, env: {}, authMode: {} };
  const diagnostics = { processes: { result: [{ pid: 101, provider: 'claude', elapsed: '01:02', owner: 'agent-room', evidence: 'recorded program' }, { pid: 202, provider: 'codex', elapsed: '00:05', owner: 'external', evidence: 'has a terminal; agent-room starts CLIs without one' }], checked: at, error: { message: 'ps: denied', at: later } },
    launch: { claude: { executables: { result: ['/a/claude', '/b/claude'], checked: at }, configFolder: { result: { path: '/h/.claude', exists: true }, checked: at }, env: { result: ['ANTHROPIC_API_KEY'], checked: at }, authMode: { result: 'claude.ai (firstParty)', checked: at } },
      codex: { executables: { result: [], checked: at }, configFolder: { result: { path: '/h/.codex', exists: false }, checked: at }, env: { result: [], checked: at }, authMode: { error: { message: 'login status not read', at } } }, agy: never } };
  answer = (url, body) => url === '__provider-health' ? ok({ ...health, diagnostics: body ? diagnostics : null }) : url === '__settings' ? ok({ settings: { agents, worker }, started: false, models }) : ok([]);
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⚙ Providers' }));
  await user.click(within(panel()).getByText(/^Provider health · all rooms on this server/));
  const report = await within(panel()).findByRole('status', { name: 'Provider health' });
  await waitFor(() => expect(report.textContent).toContain('CLAUDE · executables on PATH: never checked'));
  expect([...report.querySelectorAll('h4')].map((h) => h.textContent)).toEqual(['Providers', 'Launch environment', 'Model lists', 'Configured models', 'Prompt tests', 'Capabilities', 'Operations', 'Sessions', 'Programs agent-room started', 'CLI processes visible to this server', 'Quota meter']);
  expect(report.textContent).toContain('CLI processes: never checked'); expect(report.textContent).toContain('AGY · auth mode: not monitored');
  await user.click(within(panel()).getByRole('button', { name: 'Check now' }));
  await waitFor(() => expect(report.textContent).toContain('CLAUDE · executables on PATH: found: /a/claude (agent-room runs this one), /b/claude · checked '));
  const text = report.textContent!;
  expect(text).toContain('CLAUDE · config folder: found: /h/.claude · checked ');
  expect(text).toContain('CLAUDE · auth and config variables set: found: ANTHROPIC_API_KEY · checked ');
  expect(text).toContain('CLAUDE · auth mode (claude auth status --json): found: claude.ai (firstParty) · checked ');
  expect(text).toContain('CODEX · executables on PATH: nothing found · checked ');
  expect(text).toContain('CODEX · config folder: nothing found: /h/.codex (not present) · checked ');
  expect(text).toContain("CODEX · auth mode (codex login status): couldn't check: login status not read (");
  expect(text).toContain('AGY · config folder: never checked');
  expect(text).toMatch(/CLI processes: couldn't check: ps: denied \(.*\) · previous result: found: 2 processes · checked /);
  const rows = [...report.querySelectorAll('table')].at(-1)!.querySelectorAll('tr');
  expect([...rows].map((r) => [...r.children].map((c) => c.textContent))).toEqual([['PID', 'Provider', 'Elapsed', 'Owner', 'Evidence'], ['101', 'claude', '01:02', 'agent-room', 'recorded program'], ['202', 'codex', '00:05', 'external', 'has a terminal; agent-room starts CLIs without one']]);
});

it('shows capability results and not-given rows, runs Test capabilities (uses quota) one run at a time, and reports failures', async () => {
  const notGiven = [
    { provider: 'claude', capability: 'computer', outcome: 'not_given' },
    { provider: 'codex', capability: 'browser', outcome: 'not_given' },
    { provider: 'codex', capability: 'computer', outcome: 'not_given' },
    { provider: 'agy', capability: 'browser', outcome: 'not_given' },
    { provider: 'agy', capability: 'computer', outcome: 'not_given' },
  ];
  let currentCaps: object = { running: false, checked: null, results: [{ provider: 'claude', capability: 'browser', outcome: 'not_tested' }, ...notGiven] };
  let finishCap: (() => void) | null = null;
  let capFail = false;
  answer = (url) => {
    if (url === '__provider-health') return ok({ ...health, capabilities: currentCaps });
    if (url === '__capability-test') {
      if (capFail) return fail('A capability test is already running.');
      return new Promise((resolve) => {
        finishCap = () => {
          currentCaps = { running: false, checked: '2026-11-28T18:10:00Z',
            results: [{ provider: 'claude', capability: 'browser', outcome: 'passed', at: '2026-11-28T18:10:00Z', durationMs: 4200 }, ...notGiven] };
          resolve(ok(currentCaps));
        };
      });
    }
    return url === '__settings' ? ok({ settings: { agents, worker }, started: false, models }) : ok([]);
  };
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⚙ Providers' }));
  await user.click(within(panel()).getByText(/^Provider health · all rooms on this server/));
  const report = await within(panel()).findByRole('status', { name: 'Provider health' });
  await waitFor(() => expect(report.textContent).toContain('CLAUDE · Browser use: not tested yet'));
  expect(report.textContent).toContain('CLAUDE · Computer use (desktop control): not given by agent-room');
  expect(report.textContent).toContain('CODEX · Browser use: not given by agent-room');
  expect(report.textContent).toContain('CODEX · Computer use (desktop control): not given by agent-room');
  expect(report.textContent).toContain('AGY · Browser use: not given by agent-room');
  expect(report.textContent).toContain('AGY · Computer use (desktop control): not given by agent-room');
  const btn = within(report).getByRole('button', { name: 'Test capabilities (uses quota)' }) as HTMLButtonElement;
  await user.click(btn);
  expect(btn.disabled).toBe(true);
  expect(report.textContent).toContain('Running…');
  await act(async () => { finishCap!(); });
  await waitFor(() => expect(report.textContent).toContain('CLAUDE · Browser use: passed · '));
  expect(report.textContent).toContain('4.2 s');
  expect(btn.disabled).toBe(false);
  capFail = true;
  await user.click(btn);
  expect(await within(report).findByText(/Could not run test: A capability test is already running\./)).toBeTruthy();
  // Also shows failed and couldn't verify outcomes including Network from the shell (local/public).
  currentCaps = { running: false, checked: '2026-11-28T18:12:00Z',
    results: [
      { provider: 'claude', capability: 'browser', outcome: 'failed', error: 'page opened, button not clicked', at: '2026-11-28T18:12:00Z', durationMs: 90000 },
      { provider: 'codex', capability: 'network', scope: 'local', outcome: 'passed', at: '2026-11-28T18:12:00Z', durationMs: 3100 },
      { provider: 'codex', capability: 'network', scope: 'public', outcome: 'could_not_verify', error: 'IP mismatch: agent saw 198.51.100.7, server saw 203.0.113.10', at: '2026-11-28T18:12:00Z', durationMs: 3100 },
      { provider: 'agy', capability: 'network', scope: 'local', outcome: 'failed', error: 'local probe URL was never fetched', at: '2026-11-28T18:12:00Z', durationMs: 5000 },
      { provider: 'agy', capability: 'network', scope: 'public', outcome: 'passed', at: '2026-11-28T18:12:00Z', durationMs: 5000 },
      ...notGiven,
    ] };
  await user.click(within(panel()).getByRole('button', { name: 'Check now' }));
  await waitFor(() => expect(report.textContent).toContain('CLAUDE · Browser use: failed (page opened, button not clicked) · '));
  expect(report.textContent).toContain('CODEX · Network from the shell (local): passed · ');
  expect(report.textContent).toContain("CODEX · Network from the shell (public): couldn't verify (IP mismatch: agent saw 198.51.100.7, server saw 203.0.113.10) · ");
  expect(report.textContent).toContain('AGY · Network from the shell (local): failed (local probe URL was never fetched) · ');
  expect(report.textContent).toContain('AGY · Network from the shell (public): passed · ');
});

it('refreshes capability state in a second tab when a monitor event signals a run finished', async () => {
  let currentCaps: object = { running: true, checked: null, results: [{ provider: 'claude', capability: 'browser', outcome: 'not_tested' }] };
  answer = (url) => url === '__provider-health' ? ok({ ...health, capabilities: currentCaps })
    : url === '__settings' ? ok({ settings: { agents, worker }, started: false, models }) : ok([]);
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⚙ Providers' }));
  await user.click(within(panel()).getByText(/^Provider health · all rooms on this server/));
  const report = await within(panel()).findByRole('status', { name: 'Provider health' });
  const btn = await within(report).findByRole('button', { name: 'Test capabilities (uses quota)' }) as HTMLButtonElement;
  await waitFor(() => expect(btn.disabled).toBe(true));
  // Run finishes on the server and broadcasts a monitor event.
  currentCaps = { running: false, checked: '2026-11-28T18:20:00Z',
    results: [{ provider: 'claude', capability: 'browser', outcome: 'passed', at: '2026-11-28T18:20:00Z', durationMs: 2500 }] };
  act(() => { Source.current.send({ type: 'monitor', monitor: {} }); });
  await waitFor(() => expect(btn.disabled).toBe(false));
  expect(report.textContent).toContain('CLAUDE · Browser use: passed · ');
});

it('ignores a superseded start-of-run health response that resolves after a finish-of-run response', async () => {
  const initialCaps = { running: false, checked: null, results: [{ provider: 'claude', capability: 'browser', outcome: 'not_tested' }] };
  const runningCaps = { running: true, checked: null, results: [{ provider: 'claude', capability: 'browser', outcome: 'not_tested' }] };
  const finishedCaps = { running: false, checked: '2026-11-28T18:25:00Z',
    results: [{ provider: 'claude', capability: 'browser', outcome: 'passed', at: '2026-11-28T18:25:00Z', durationMs: 1800 }] };
  let healthCalls = 0;
  let resolveStart!: (res: ReturnType<typeof ok>) => void;
  let resolveFinish!: (res: ReturnType<typeof ok>) => void;
  answer = (url) => {
    if (url === '__provider-health') {
      healthCalls++;
      if (healthCalls === 1) return ok({ ...health, capabilities: initialCaps });
      if (healthCalls === 2) return new Promise<ReturnType<typeof ok>>((resolve) => { resolveStart = resolve; });
      return new Promise<ReturnType<typeof ok>>((resolve) => { resolveFinish = resolve; });
    }
    return url === '__settings' ? ok({ settings: { agents, worker }, started: false, models }) : ok([]);
  };
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⚙ Providers' }));
  await user.click(within(panel()).getByText(/^Provider health · all rooms on this server/));
  const report = await within(panel()).findByRole('status', { name: 'Provider health' });
  const btn = await within(report).findByRole('button', { name: 'Test capabilities (uses quota)' }) as HTMLButtonElement;
  await waitFor(() => expect(report.textContent).toContain('CLAUDE · Browser use: not tested yet'));

  // Start-of-run monitor event starts request #2, then finish-of-run starts request #3.
  act(() => { Source.current.send({ type: 'monitor', monitor: {} }); });
  await waitFor(() => expect(healthCalls).toBe(2));
  act(() => { Source.current.send({ type: 'monitor', monitor: {} }); });
  await waitFor(() => expect(healthCalls).toBe(3));

  // Finish-of-run response (#3) resolves first.
  await act(async () => { resolveFinish(ok({ ...health, capabilities: finishedCaps })); });
  await waitFor(() => expect(report.textContent).toContain('CLAUDE · Browser use: passed · '));
  expect(btn.disabled).toBe(false);

  // Superseded start-of-run response (#2) resolves later and must not overwrite state or disable the button.
  await act(async () => { resolveStart(ok({ ...health, capabilities: runningCaps })); });
  expect(btn.disabled).toBe(false);
  expect(report.textContent).toContain('CLAUDE · Browser use: passed · ');
});

it('shows scheduled queued boards in Schedule with state, reason, Cancel for active and Remove for finished/stopped/failed/skipped', async () => {
  let queued = [
    {
      id: '2026-12-13-wb.md',
      title: 'Fix typo',
      startAt: '2026-12-13T21:00:00Z',
      approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-alpha', body: 'Fix the README typo.' },
      state: 'waiting',
      reason: 'codex 5h has 10% remaining (below 20% floor)',
      running: false,
      lastRun: null,
      delegated: { board: 'discussions/2026-12-12-alpha', boardTitle: 'Alpha' },
    },
    {
      id: '2026-12-13-done.md',
      title: 'Finished sprint',
      startAt: '2026-12-13T20:00:00Z',
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: '', body: 'Already ran.' },
      state: 'done',
      reason: null,
      running: false,
      lastRun: { at: '2026-12-13T20:05:00Z', status: 'ran', reason: null, board: 'discussions/2026-12-13-finished-sprint' },
    },
    {
      id: '2026-12-13-skipped.md',
      title: 'Changed board',
      startAt: '2026-12-13T19:00:00Z',
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: '', body: 'Old text.' },
      state: 'needs-reapproval',
      reason: 'Queued board changed since it was scheduled.',
      running: false,
      lastRun: { at: '2026-12-13T19:00:00Z', status: 'skipped', reason: 'Queued board changed since it was scheduled.' },
    },
  ];
  answer = (url, body) => {
    if (url === '__schedule') {
      if (body?.action === 'cancelQueued') queued = queued.filter((q) => q.id !== body.queueId);
      return ok({ quotaFloor: 20, tasks: [], queued });
    }
    return ok([]);
  };
  render(<App version="one" refresh={() => {}} />); reset(); const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
  expect(await within(panel()).findByText('Scheduled queued boards (3)')).toBeTruthy();
  const cards = [...panel().querySelectorAll('.sched-queued-card')] as HTMLElement[];
  expect(cards[0].textContent).toContain('Fix typo');
  expect(cards[0].textContent).toContain('Scheduled by agreement on Alpha');
  expect(cards[0].textContent).toContain('From: discussions/2026-12-12-alpha');
  expect(cards[0].textContent).toContain('Fix the README typo.');
  expect(cards[0].textContent).toContain('Waiting · codex 5h has 10% remaining (below 20% floor)');
  expect(cards[1].querySelector('.sched-last')?.textContent).toMatch(/^Scheduled run completed · /);
  expect(cards[1].querySelector('.sched-last')?.textContent).not.toContain('Finished:');
  expect(within(cards[1]).queryByRole('button', { name: "See board's current state" })).toBeNull();
  expect(cards[1].querySelector('.sched-board-ref')?.textContent).toBe('discussions/2026-12-13-finished-sprint');
  expect(within(cards[0]).getByRole('button', { name: 'Cancel' })).toBeTruthy();
  expect(within(cards[1]).getByRole('button', { name: 'Remove' })).toBeTruthy();
  expect(within(cards[2]).getByRole('button', { name: 'Remove' })).toBeTruthy();

  await user.click(within(cards[0]).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(bodies('__schedule')).toEqual([{ action: 'cancelQueued', queueId: '2026-12-13-wb.md' }]));
  await user.click(within(panel().querySelectorAll('.sched-queued-card')[0] as HTMLElement).getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(bodies('__schedule')).toEqual([
    { action: 'cancelQueued', queueId: '2026-12-13-wb.md' },
    { action: 'cancelQueued', queueId: '2026-12-13-done.md' },
  ]));
});

it('describes scheduled runs accurately, keeps failed runs failed when a board is later finished, and navigates via See board\'s current state', async () => {
  localStorage.setItem('agent-room:list-collapsed', '1');
  const finishedBoard = 'discussions/2026-12-13-manual-finish';
  const archivedBoard = 'discussions/2026-12-13-moved-archive';
  const deferredBoard = 'discussions/2026-12-13-moved-deferred';
  const missingBoard = 'discussions/2026-12-13-nowhere';
  const queued = [
    {
      id: '2026-12-13-failed.md',
      title: 'Fix scheduler wording',
      startAt: '2026-12-13T18:00:00Z',
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: '', body: 'Run sprint.' },
      state: 'failed',
      reason: 'worker crashed',
      running: false,
      lastRun: { at: '2026-12-13T18:05:00Z', status: 'failed', reason: 'worker crashed', board: finishedBoard },
    },
    {
      id: '2026-12-13-stopped.md',
      title: 'Archived follow-up',
      startAt: '2026-12-13T17:00:00Z',
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: '', body: 'Stop early.' },
      state: 'stopped',
      reason: 'quota dropped below 20%',
      running: false,
      lastRun: { at: '2026-12-13T17:05:00Z', status: 'stopped', reason: 'quota dropped below 20%', board: archivedBoard },
    },
    {
      id: '2026-12-13-skipped.md',
      title: 'Deferred follow-up',
      startAt: '2026-12-13T16:00:00Z',
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: '', body: 'Skipped run.' },
      state: 'done',
      reason: null,
      running: false,
      lastRun: { at: '2026-12-13T16:05:00Z', status: 'skipped', reason: 'round already running', board: deferredBoard },
    },
    {
      id: '2026-12-13-gone.md',
      title: 'Unlocated board',
      startAt: '2026-12-13T15:00:00Z',
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: '', body: 'Ran earlier.' },
      state: 'done',
      reason: null,
      running: false,
      lastRun: { at: '2026-12-13T15:05:00Z', status: 'ran', reason: null, board: missingBoard },
    },
  ];
  answer = (url) => {
    if (url === '__schedule') return ok({ quotaFloor: 20, tasks: [], queued });
    if (url === '__files?detail=1') {
      return ok({
        files: [
          `${finishedBoard}/transcripts/001.md`,
          'discussions/archive/2026-12-13-moved-archive/transcripts/001.md',
          'discussions/deferred/2026-12-13-moved-deferred/transcripts/001.md',
        ],
        unviewable: [],
      });
    }
    return ok([]);
  };
  render(<App version="one" refresh={() => {}} />);
  reset({
    room: {
      ...room,
      board: 'Fix scheduler wording',
      active: finishedBoard,
      closedBoards: ['2026-12-13-moved-archive'],
      open: [{ active: finishedBoard, title: 'Fix scheduler wording', url: '/__room?b=1', current: true, started: true, finished: true }],
      boardPolicy: {
        current: { kind: 'sprint', hasAgents: true, hasWorkerTab: true, hasWorker: true, allowsWorkReady: true, canSummarize: true, canClose: true, canCancel: false, conversions: [] },
        kinds: { sprint: { label: 'sprint', possessive: 'sprint’s', hasAgents: true, hasWorkerTab: true, hasWorker: true, allowsWorkReady: true } },
        creatable: ['sprint'],
        rows: {},
      },
    },
  });
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
  expect(await within(panel()).findByText('Scheduled queued boards (4)')).toBeTruthy();

  const cards = [...panel().querySelectorAll('.sched-queued-card')] as HTMLElement[];
  expect(cards[0].querySelector('.sched-last')?.textContent).toMatch(/^Scheduled run failed: worker crashed · /);
  expect(cards[0].textContent).not.toMatch(/\bfinished\b/i);
  expect(cards[1].querySelector('.sched-last')?.textContent).toMatch(/^Scheduled run stopped by the quota guard: quota dropped below 20% · /);
  expect(cards[2].querySelector('.sched-last')?.textContent).toMatch(/^Scheduled run skipped: round already running · /);
  expect(cards[3].querySelector('.sched-last')?.textContent).toMatch(/^Scheduled run completed · /);

  // Unlocatable board shows saved reference as plain text with no action button and no claim about what happened.
  expect(within(cards[3]).queryByRole('button', { name: "See board's current state" })).toBeNull();
  expect(cards[3].querySelector('.sched-board-ref')?.textContent).toBe(missingBoard);
  expect(cards[3].textContent).not.toMatch(/deleted|missing|removed|not found/i);

  // Original scenario: current board is already active & finished, Boards list was collapsed before Schedule opened.
  await user.click(within(cards[0]).getByRole('button', { name: "See board's current state" }));
  expect(panel().hidden).toBe(true);
  const boardsAside = screen.getByLabelText('Boards');
  expect(within(boardsAside).getByText('Fix scheduler wording')).toBeTruthy();
  const row = within(boardsAside).getByText('Fix scheduler wording').closest('.board-row') as HTMLElement;
  expect(row.textContent).toContain('finished');
  expect(localStorage.getItem('agent-room:list-collapsed')).toBe('0');

  // Reopen Schedule and click a board that was moved to archive/ (closed -> read-only /peek).
  await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
  const cardsAfter = [...panel().querySelectorAll('.sched-queued-card')] as HTMLElement[];
  const archiveBtn = within(cardsAfter[1]).getByRole('button', { name: "See board's current state" });
  expect(archiveBtn.getAttribute('title')).toBe('discussions/archive/2026-12-13-moved-archive');
  await user.click(archiveBtn);
  expect(panel().hidden).toBe(true);
  expect(bodies('__say')).toContainEqual({ text: '/peek archive/2026-12-13-moved-archive' });
  expect(within(screen.getByLabelText('Boards')).getByText('moved archive')).toBeTruthy();

  // Reopen Schedule and click a board moved to deferred/ (not closed -> read-only file peek).
  await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
  const cardsDeferred = [...panel().querySelectorAll('.sched-queued-card')] as HTMLElement[];
  const deferBtn = within(cardsDeferred[2]).getByRole('button', { name: "See board's current state" });
  expect(deferBtn.getAttribute('title')).toBe('discussions/deferred/2026-12-13-moved-deferred');
  await user.click(deferBtn);
  expect(panel().hidden).toBe(true);
  expect(within(screen.getByLabelText('Boards')).getByText('moved deferred')).toBeTruthy();
});

it('shows tests failed chip on Schedule cards from lastRun.tested only, caps tooltip at 5, and opens the Worker reply', async () => {
  const wbBoard = 'discussions/2026-12-15-nightly-wb';
  const queued = [
    {
      id: 'wb-with-names.md',
      title: 'Nightly with names',
      startAt: '2026-12-15T02:00:00.000Z',
      state: 'done',
      reason: null,
      approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/a', body: 'Run check' },
      lastRun: {
        at: '2026-12-15T02:05:00.000Z',
        status: 'ran',
        reason: null,
        board: wbBoard,
        tested: {
          result: 'failed',
          failed: ['a.test.mjs: 1', 'b.test.mjs: 2', 'c.test.mjs: 3', 'd.test.mjs: 4', 'e.test.mjs: 5', 'f.test.mjs: 6'],
          replyId: 'sched-rep-1',
        },
      },
    },
    {
      id: 'wb-bare.md',
      title: 'Nightly without names',
      startAt: '2026-12-15T02:30:00.000Z',
      state: 'done',
      reason: null,
      approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/a', body: 'Run check 2' },
      lastRun: {
        at: '2026-12-15T02:35:00.000Z',
        status: 'ran',
        reason: null,
        board: wbBoard,
        tested: { result: 'failed' },
      },
    },
    {
      id: 'wb-old.md',
      title: 'Old run without tested field',
      startAt: '2026-12-14T02:00:00.000Z',
      state: 'done',
      reason: null,
      approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/a', body: 'Old run' },
      lastRun: { at: '2026-12-14T02:05:00.000Z', status: 'ran', reason: null, board: wbBoard },
    },
  ];
  answer = (url) => {
    if (url === '__schedule') return ok({ quotaFloor: 20, tasks: [], queued });
    if (url === '__files?detail=1') return ok({ files: [`${wbBoard}/worker.md`], unviewable: [] });
    return ok([]);
  };
  const scrollIntoView = vi.fn();
  const origScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    render(<App version="one" refresh={() => {}} />);
    reset({
      room: {
        ...room,
        board: 'Nightly WB',
        active: wbBoard,
        open: [{ active: wbBoard, title: 'Nightly WB', url: '/__room?b=1', current: true, started: true }],
        boardPolicy: {
          current: { kind: 'sprint', hasAgents: true, hasWorkerTab: true, hasWorker: true, allowsWorkReady: true, canSummarize: true, canClose: true, canCancel: false, conversions: [] },
          kinds: { sprint: { label: 'sprint', possessive: 'sprint’s', hasAgents: true, hasWorkerTab: true, hasWorker: true, allowsWorkReady: true } },
          creatable: ['sprint'],
          rows: {},
        },
      },
      worker: [{ id: 'sched-rep-1', speaker: 'Worker', html: '<p>Original failing run</p>', error: false }],
      workerInfo: { lines: [], testFailures: {} },
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
    expect(await within(panel()).findByText('Scheduled queued boards (3)')).toBeTruthy();

    const cards = [...panel().querySelectorAll('.sched-queued-card')] as HTMLElement[];
    const chip0 = within(cards[0]).getByRole('button', { name: 'tests failed' });
    expect(chip0.getAttribute('title')).toBe('a.test.mjs: 1\nb.test.mjs: 2\nc.test.mjs: 3\nd.test.mjs: 4\ne.test.mjs: 5\n1 more listed in the reply');

    const chip1 = within(cards[1]).getByRole('button', { name: 'tests failed' });
    expect(chip1.getAttribute('title')).toBe('tests failed');

    // Old run without lastRun.tested shows no chip.
    expect(within(cards[2]).queryByText('tests failed')).toBeNull();

    // Clicking the chip closes Schedule, opens the Worker tab, and scrolls to the recorded reply.
    await user.click(chip0);
    expect(panel().hidden).toBe(true);
    expect(screen.getByRole('tab', { name: 'Worker' }).getAttribute('aria-selected')).toBe('true');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  } finally {
    Element.prototype.scrollIntoView = origScrollIntoView;
  }
});

it('clicking a Scheduler tests-failed chip from another board opens a closed sprint’s own Worker messages and never shows the current board’s Worker messages', async () => {
  const currentBoard = 'discussions/2026-12-15-current-sprint';
  const closedWithWorker = 'discussions/archive/2026-12-14-closed-sprint';
  const closedNoWorker = 'discussions/archive/2026-12-13-old-sprint';
  const queued = [
    {
      id: 'closed-sprint-run.md',
      title: 'Closed sprint run',
      startAt: '2026-12-14T02:00:00.000Z',
      state: 'done',
      reason: null,
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/a', body: 'Run sprint' },
      lastRun: {
        at: '2026-12-14T02:05:00.000Z',
        status: 'ran',
        reason: null,
        board: closedWithWorker,
        tested: { result: 'failed', failed: ['test/closed.test.mjs: boom'], replyId: 'closed-rep-1' },
      },
    },
    {
      id: 'old-sprint-run.md',
      title: 'Old sprint without saved worker',
      startAt: '2026-12-13T02:00:00.000Z',
      state: 'done',
      reason: null,
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/a', body: 'Old sprint' },
      lastRun: {
        at: '2026-12-13T02:05:00.000Z',
        status: 'ran',
        reason: null,
        board: closedNoWorker,
        tested: { result: 'failed', failed: ['test/old.test.mjs: err'], replyId: 'old-rep-1' },
      },
    },
  ];
  answer = (url) => {
    if (url === '__schedule') return ok({ quotaFloor: 20, tasks: [], queued });
    if (url === '__files?detail=1') return ok({ files: [`${currentBoard}/notes.md`, `${closedWithWorker}/notes.md`, `${closedNoWorker}/notes.md`], unviewable: [] });
    return ok([]);
  };
  const boardPolicy = {
    current: { kind: 'sprint', hasAgents: true, hasWorkerTab: true, hasWorker: true, allowsWorkReady: true, canSummarize: true, canClose: true, canCancel: false, conversions: [] },
    kinds: { sprint: { label: 'sprint', possessive: 'sprint’s', hasAgents: true, hasWorkerTab: true, hasWorker: true, allowsWorkReady: true } },
    creatable: ['sprint'],
    rows: {},
  };
  const baseRoom = {
    ...room,
    board: 'Current Sprint',
    active: currentBoard,
    closedBoards: ['2026-12-14-closed-sprint', '2026-12-13-old-sprint'],
    open: [{ active: currentBoard, title: 'Current Sprint', url: '/__room?b=1', current: true, started: true }],
    boardPolicy,
  };
  const scrollIntoView = vi.fn();
  const origScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    render(<App version="one" refresh={() => {}} />);
    reset({
      room: baseRoom,
      worker: [{ id: 'current-rep-1', speaker: 'Worker', html: '<p>Current board worker reply</p>', error: false }],
      workerInfo: { lines: [], testFailures: {} },
    });

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
    expect(await within(panel()).findByText('Scheduled queued boards (2)')).toBeTruthy();

    // 1. Click chip for closed sprint whose peek loads its own saved Worker messages.
    const cards = [...panel().querySelectorAll('.sched-queued-card')] as HTMLElement[];
    await user.click(within(cards[0]).getByRole('button', { name: 'tests failed' }));
    expect(bodies('__say')).toContainEqual({ text: '/peek archive/2026-12-14-closed-sprint' });

    const closedWorker = [{ id: 'closed-rep-1', speaker: 'Worker', html: '<p>Closed sprint failing reply</p>', error: false }];
    reset({
      room: baseRoom,
      peek: { name: '2026-12-14-closed-sprint', ref: 'archive/2026-12-14-closed-sprint', path: closedWithWorker, kind: 'sprint', title: 'Closed Sprint', messages: [], worker: closedWorker, doc: null },
      worker: closedWorker,
      workerInfo: { lines: [], testFailures: {} },
    });

    expect(screen.getByRole('tab', { name: 'Worker' }).getAttribute('aria-selected')).toBe('true');
    const wchat = document.getElementById('wchat')!;
    expect(wchat.textContent).toContain('Closed sprint failing reply');
    expect(wchat.textContent).not.toContain('Current board worker reply');
    expect(wchat.querySelector('[data-reply-id="closed-rep-1"]')).toBeTruthy();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // 2. Click chip for a closed sprint whose peek cannot show its own Worker messages (no peek.worker):
    // opens the board without switching to a Worker tab showing another board's messages.
    await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
    const cards2 = [...panel().querySelectorAll('.sched-queued-card')] as HTMLElement[];
    await user.click(within(cards2[1]).getByRole('button', { name: 'tests failed' }));
    expect(bodies('__say')).toContainEqual({ text: '/peek archive/2026-12-13-old-sprint' });

    reset({
      room: baseRoom,
      peek: { name: '2026-12-13-old-sprint', ref: 'archive/2026-12-13-old-sprint', path: closedNoWorker, kind: 'sprint', title: 'Old Sprint', messages: [{ speaker: 'Claude', html: '<p>Old sprint discussion</p>', error: false }], doc: null },
      worker: [],
      workerInfo: { lines: [], testFailures: {} },
    });

    expect(screen.getByRole('tab', { name: 'Worker' }).getAttribute('aria-selected')).toBe('false');
    expect(screen.getByRole('tab', { name: 'Discussion' }).getAttribute('aria-selected')).toBe('true');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  } finally {
    Element.prototype.scrollIntoView = origScrollIntoView;
  }
});

it('shows send-back status on Schedule appointment cards for resolved, missing, and unresolved sources', async () => {
  const schedReply = {
    quotaFloor: 20,
    tasks: [],
    queued: [
      {
        id: 'resolved.md',
        title: 'Resolved parent',
        startAt: '2026-12-31T10:00:00Z',
        approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-31-alpha', body: 'Do work', sendBack: true },
        source: { status: 'available', from: 'discussions/2026-12-31-alpha', ref: 'discussions/2026-12-31-alpha', title: 'Alpha', kind: 'sprint', url: null, peekRef: '2026-12-31-alpha' },
        state: 'scheduled',
        reason: null,
        running: false,
        lastRun: null,
      },
      {
        id: 'missing.md',
        title: 'Missing from',
        startAt: '2026-12-31T11:00:00Z',
        approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: '', body: 'Do work', sendBack: true },
        state: 'scheduled',
        reason: null,
        running: false,
        lastRun: null,
      },
      {
        id: 'unresolved.md',
        title: 'Unresolved from',
        startAt: '2026-12-31T12:00:00Z',
        approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-31-gone', body: 'Do work', sendBack: true },
        source: { status: 'unavailable', from: 'discussions/2026-12-31-gone' },
        state: 'scheduled',
        reason: null,
        running: false,
        lastRun: null,
      },
    ],
  };
  answer = (url) => (url === '__schedule' ? ok(schedReply) : ok([]));
  const user = userEvent.setup();
  render(<App version="one" refresh={() => {}} />);
  reset();
  await user.click(screen.getByRole('button', { name: '⏰ Schedule' }));
  expect(await within(panel()).findByText('Scheduled queued boards (3)')).toBeTruthy();
  const cards = [...panel().querySelectorAll('.sched-queued-card')] as HTMLElement[];
  expect(cards[0].textContent).toContain('Sends its result back to Alpha. Starts one round there if that board is open, idle and above the quota floor. If it has unmerged work, its worker first catches up and reruns the tests.');
  expect(cards[1].textContent).toContain('No source board is set, so no result will be sent back.');
  expect(cards[2].textContent).toContain('sending the result back depends on resolving it at launch.');
});
