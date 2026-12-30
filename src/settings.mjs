// Validate agent and worker choices, determine where changes apply, and read and write shared defaults.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

// Shared defaults are read only at startup; explicit CLI choices take precedence.
export const defaultsFile = () => join(homedir(), '.config', 'agent-room', 'defaults.json');
export const primaryRoomFile = () => join(homedir(), '.config', 'agent-room', 'primary-room.json');

export const parseSpec = (spec, worker = false) => {
  const [provider, name = worker ? 'Worker' : provider[0].toUpperCase() + provider.slice(1), model = ''] = spec.trim().split(':');
  return { provider, name, model };
};

export const specFor = ({ provider, name, model }) => `${provider}:${name}:${model}`;

export function validateSettings(value) {
  if (!value || !Array.isArray(value.agents) || !value.agents.length || value.agents.length > 8)
    throw new Error('Choose between 1 and 8 discussion agents.');
  const names = new Set();
  const agent = (a, isWorker = false) => {
    const allowed = isWorker ? ['claude', 'codex', 'agy', 'hermes'] : ['claude', 'codex', 'agy'];
    if (!a || !allowed.includes(a.provider)) throw new Error(isWorker ? 'Choose Claude, Codex, Agy or Hermes.' : 'Choose Claude, Codex or Agy.');
    if (typeof a.name !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(a.name)) throw new Error('Names must use letters, numbers, underscores or hyphens.');
    if (names.has(a.name.toLowerCase())) throw new Error('Each agent and the worker need a different name.');
    names.add(a.name.toLowerCase());
    if (typeof a.model !== 'string' || !/^[A-Za-z0-9._/[\]()-]*$/.test(a.model) || a.model.length > 150) throw new Error('Invalid model ID.');
    return { provider: a.provider, name: a.name, model: a.model };
  };
  return { agents: value.agents.map((a) => agent(a, false)), worker: agent(value.worker, true) };
}

export function readDefaults(file = defaultsFile()) {
  try { return validateSettings(JSON.parse(readFileSync(file, 'utf8'))); }
  catch (err) {
    if (err.code !== 'ENOENT') console.error(`Could not read agent defaults (${file}): ${err.message}. Using CLI defaults.`);
    return null;
  }
}

export function writeDefaults(settings, file = defaultsFile()) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, file);
}

export function readPrimaryRoom(file = primaryRoomFile()) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.hasOwn(parsed, 'folder'))
      throw new Error('Expected an object with a folder field.');
    if (parsed.folder === null) return null;
    if (typeof parsed.folder !== 'string' || !parsed.folder.trim() || !isAbsolute(parsed.folder))
      throw new Error('Invalid primary room path.');
    return parsed.folder;
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`Could not read primary room (${file}): ${err.message}.`);
    return null;
  }
}

export function writePrimaryRoom(folder, file = primaryRoomFile()) {
  if (folder === null) {
    try { unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    return;
  }
  if (typeof folder !== 'string' || !folder.trim() || !isAbsolute(folder))
    throw new Error('Invalid primary room path.');
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ folder }, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, file);
}

export function planSettings({ value, started, current, runningAgentNames, launch, defaults, previousWorkerSpec }) {
  const applied = !started;
  const scope = value?.scope;
  // Once work has started, the worker tab validates against the running agents, not future defaults.
  const settings = validateSettings(!applied && scope === 'work' ? { ...value, agents: current.agents } : value);
  const worker = !applied && scope === 'talk' ? current.worker : settings.worker;
  if (!applied && runningAgentNames.some((name) => name.toLowerCase() === worker.name.toLowerCase()))
    throw new Error('The worker needs a different name from the running discussion agents.');
  // Discussion changes still save as defaults. A started discussion's worker changes do not.
  const saved = validateSettings({
    agents: scope === 'work' ? defaults.agents : settings.agents,
    worker: applied && scope !== 'talk' ? worker : defaults.worker,
  });
  const agentSpecs = settings.agents.map(specFor).join(',');
  const workerSpec = specFor(worker);
  const workerChanged = workerSpec !== previousWorkerSpec;
  const previous = parseSpec(previousWorkerSpec, true);
  const freshWorker = previous.provider !== worker.provider || previous.name !== worker.name;
  // The two launch defaults must also form a valid room when a panel updates one of them.
  validateSettings({
    agents: scope !== 'work' ? settings.agents : launch.agents.split(',').map((s) => parseSpec(s)),
    worker: applied && scope !== 'talk' ? worker : parseSpec(launch.worker, true),
  });
  const writeFile = applied || JSON.stringify(saved) !== JSON.stringify(defaults);
  const launchUpdates = {};
  if (scope !== 'work') launchUpdates.agents = agentSpecs;
  if (applied && scope !== 'talk') launchUpdates.worker = workerSpec;
  return {
    applied,
    saved,
    writeFile,
    agentSpecs,
    workerSpec,
    worker,
    launchUpdates,
    workerChanged,
    freshWorker,
  };
}
