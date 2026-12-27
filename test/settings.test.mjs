import test from 'node:test';
import assert from 'node:assert/strict';
import { planSettings } from '../src/settings.mjs';

const baseAgents = [
  { provider: 'claude', name: 'Ada', model: '' },
  { provider: 'codex', name: 'Linus', model: 'gpt-5' },
];
const baseWorker = { provider: 'claude', name: 'Worker', model: '' };
const baseLaunch = { agents: 'claude:Ada:,codex:Linus:gpt-5', worker: 'claude:Worker:' };
const baseDefaults = { agents: baseAgents, worker: baseWorker };
const baseCurrent = { agents: baseAgents, worker: baseWorker };

const makeInputs = (overrides = {}) => ({
  value: { agents: baseAgents, worker: baseWorker },
  started: false,
  current: structuredClone(baseCurrent),
  runningAgentNames: ['Ada', 'Linus'],
  launch: { ...baseLaunch },
  defaults: structuredClone(baseDefaults),
  previousWorkerSpec: 'claude:Worker:',
  ...overrides,
});

test('planSettings: scope work before start saves worker default and updates launch worker', () => {
  const newWorker = { provider: 'codex', name: 'Builder', model: 'o3' };
  const input = makeInputs({
    value: { agents: [{ provider: 'agy', name: 'Other', model: '' }], worker: newWorker, scope: 'work' },
    started: false,
  });
  const snapshot = structuredClone(input);

  const plan = planSettings(input);

  assert.equal(plan.applied, true);
  assert.equal(plan.writeFile, true);
  assert.deepEqual(plan.saved, { agents: baseAgents, worker: newWorker });
  assert.equal(plan.agentSpecs, 'agy:Other:');
  assert.equal(plan.workerSpec, 'codex:Builder:o3');
  assert.deepEqual(plan.launchUpdates, { worker: 'codex:Builder:o3' });
  assert.equal(plan.workerChanged, true);
  assert.equal(plan.freshWorker, true);
  assert.deepEqual(input, snapshot);
});

test('planSettings: scope work after start changes only this board worker and skips file/launch writes', () => {
  const futureAgents = [{ provider: 'claude', name: 'Future', model: '' }];
  const localWorker = { provider: 'agy', name: 'Future', model: 'm1' };
  const input = makeInputs({
    value: { agents: futureAgents, worker: localWorker, scope: 'work' },
    started: true,
    launch: { agents: 'claude:Future:', worker: 'claude:Worker:' },
    defaults: { agents: futureAgents, worker: baseWorker },
  });
  const snapshot = structuredClone(input);

  const plan = planSettings(input);

  assert.equal(plan.applied, false);
  assert.equal(plan.writeFile, false);
  assert.deepEqual(plan.saved, { agents: futureAgents, worker: baseWorker });
  assert.equal(plan.agentSpecs, 'claude:Ada:,codex:Linus:gpt-5');
  assert.equal(plan.workerSpec, 'agy:Future:m1');
  assert.deepEqual(plan.launchUpdates, {});
  assert.equal(plan.workerChanged, true);
  assert.equal(plan.freshWorker, true);
  assert.deepEqual(input, snapshot);

  // Model-only change keeps freshWorker false.
  const modelOnly = planSettings(makeInputs({
    value: { agents: futureAgents, worker: { ...baseWorker, model: 'opus' }, scope: 'work' },
    started: true,
    launch: { agents: 'claude:Future:', worker: 'claude:Worker:' },
    defaults: { agents: futureAgents, worker: baseWorker },
  }));
  assert.equal(modelOnly.workerChanged, true);
  assert.equal(modelOnly.freshWorker, false);
  assert.equal(modelOnly.writeFile, false);
});

test('planSettings: scope talk before start saves agents default and omits launch worker update', () => {
  const nextAgents = [{ provider: 'claude', name: 'Grace', model: 'opus' }];
  const nextWorker = { provider: 'codex', name: 'OtherW', model: '' };
  const input = makeInputs({
    value: { agents: nextAgents, worker: nextWorker, scope: 'talk' },
    started: false,
  });

  const plan = planSettings(input);

  assert.equal(plan.applied, true);
  assert.equal(plan.writeFile, true);
  assert.deepEqual(plan.saved, { agents: nextAgents, worker: baseWorker });
  assert.equal(plan.agentSpecs, 'claude:Grace:opus');
  assert.equal(plan.workerSpec, 'codex:OtherW:');
  assert.deepEqual(plan.launchUpdates, { agents: 'claude:Grace:opus' });
  assert.equal(plan.workerChanged, true);
  assert.equal(plan.freshWorker, true);
});

test('planSettings: scope talk after start updates defaults and launch agents while keeping active worker', () => {
  const nextAgents = [{ provider: 'claude', name: 'Grace', model: 'opus' }];
  const localWorker = { provider: 'agy', name: 'LocalW', model: 'm1' };
  const input = makeInputs({
    value: { agents: nextAgents, worker: baseWorker, scope: 'talk' },
    started: true,
    current: { agents: baseAgents, worker: localWorker },
    previousWorkerSpec: 'agy:LocalW:m1',
  });

  const plan = planSettings(input);

  assert.equal(plan.applied, false);
  assert.equal(plan.writeFile, true);
  assert.deepEqual(plan.saved, { agents: nextAgents, worker: baseWorker });
  assert.equal(plan.agentSpecs, 'claude:Grace:opus');
  assert.equal(plan.workerSpec, 'agy:LocalW:m1');
  assert.deepEqual(plan.launchUpdates, { agents: 'claude:Grace:opus' });
  assert.equal(plan.workerChanged, false);
  assert.equal(plan.freshWorker, false);
});

test('planSettings: no scope before start saves and updates both agents and worker', () => {
  const nextAgents = [{ provider: 'codex', name: 'Grace', model: '' }];
  const nextWorker = { provider: 'agy', name: 'Builder', model: 'm2' };
  const input = makeInputs({
    value: { agents: nextAgents, worker: nextWorker },
    started: false,
  });

  const plan = planSettings(input);

  assert.equal(plan.applied, true);
  assert.equal(plan.writeFile, true);
  assert.deepEqual(plan.saved, { agents: nextAgents, worker: nextWorker });
  assert.equal(plan.agentSpecs, 'codex:Grace:');
  assert.equal(plan.workerSpec, 'agy:Builder:m2');
  assert.deepEqual(plan.launchUpdates, { agents: 'codex:Grace:', worker: 'agy:Builder:m2' });
  assert.equal(plan.workerChanged, true);
  assert.equal(plan.freshWorker, true);
});

test('planSettings: no scope after start saves agent defaults only and applies worker locally', () => {
  const nextWorker = { provider: 'codex', name: 'Builder', model: '' };
  const workerOnly = planSettings(makeInputs({
    value: { agents: baseAgents, worker: nextWorker },
    started: true,
  }));
  assert.equal(workerOnly.applied, false);
  assert.equal(workerOnly.writeFile, false);
  assert.deepEqual(workerOnly.saved, baseDefaults);
  assert.equal(workerOnly.workerSpec, 'codex:Builder:');
  assert.deepEqual(workerOnly.launchUpdates, { agents: 'claude:Ada:,codex:Linus:gpt-5' });
  assert.equal(workerOnly.workerChanged, true);
  assert.equal(workerOnly.freshWorker, true);

  const nextAgents = [{ provider: 'claude', name: 'Grace', model: '' }];
  const withAgents = planSettings(makeInputs({
    value: { agents: nextAgents, worker: nextWorker },
    started: true,
  }));
  assert.equal(withAgents.applied, false);
  assert.equal(withAgents.writeFile, true);
  assert.deepEqual(withAgents.saved, { agents: nextAgents, worker: baseWorker });
  assert.deepEqual(withAgents.launchUpdates, { agents: 'claude:Grace:' });
  assert.equal(withAgents.workerSpec, 'codex:Builder:');
});

test('planSettings: rejects duplicate names in settings and worker colliding with running agent', () => {
  assert.throws(
    () => planSettings(makeInputs({
      value: {
        agents: [{ provider: 'claude', name: 'Ada', model: '' }, { provider: 'codex', name: 'ada', model: '' }],
        worker: baseWorker,
      },
      started: false,
    })),
    /Each agent and the worker need a different name\./,
  );

  assert.throws(
    () => planSettings(makeInputs({
      value: {
        agents: [{ provider: 'claude', name: 'Grace', model: '' }],
        worker: { provider: 'codex', name: 'ada', model: '' },
      },
      started: true,
      runningAgentNames: ['Ada', 'Linus'],
    })),
    /The worker needs a different name from the running discussion agents\./,
  );
});
