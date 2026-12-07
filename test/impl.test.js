import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../lib/core.js';
import { applyRoutingHeader, applyRoutingHeaderDetailed, measureStream, mount, publicRoute, publicSession, routingForRequest } from '../lib/impl.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fakeStore(value = 'ses_rotated') {
  return {
    routeFor(sessionId) {
      return sessionId === 's1' ? { value } : null;
    },
  };
}

test('routingForRequest only matches OpenCode Go DeepSeek sessions', () => {
  const config = normalizeConfig({});
  const store = fakeStore();
  assert.equal(routingForRequest({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 's1' }, config, store).value, 'ses_rotated');
  assert.equal(routingForRequest({ provider: 'opencode-go', model: 'DeepSeek-V4.1', sessionId: 's1' }, config, store).value, 'ses_rotated');
  assert.equal(routingForRequest({ provider: 'opencode-go', model: 'claude-haiku-5-5', sessionId: 's1' }, config, store), null);
  assert.equal(routingForRequest({ provider: 'opencode-go', model: 'kimi-k3', sessionId: 's1' }, config, store), null);
  assert.equal(routingForRequest({ provider: 'opencode-go', sessionId: 'other' }, config, store), null);
  assert.equal(routingForRequest({ provider: 'other', model: 'deepseek-v4.1-flash', sessionId: 's1' }, config, store), null);
  assert.equal(routingForRequest({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 's1' }, normalizeConfig({ enabled: false }), store), null);
  assert.equal(routingForRequest({ provider: 'opencode-go' }, config, store), null);
});

test('applyRoutingHeader sets and preserves the header as configured', () => {
  const config = normalizeConfig({});
  const request = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 's1' };
  const headers = new Headers();
  assert.equal(applyRoutingHeader(request, headers, config, fakeStore()), true);
  assert.equal(headers.get('x-opencode-session'), 'ses_rotated');

  const existing = new Headers({ 'x-opencode-session': 'ses_original' });
  const preserve = normalizeConfig({ overrideExistingHeader: false });
  assert.equal(applyRoutingHeader(request, existing, preserve, fakeStore()), false);
  assert.equal(existing.get('x-opencode-session'), 'ses_original');

  const otherProvider = new Headers();
  assert.equal(applyRoutingHeader({ provider: 'other', model: 'deepseek-v4.1-flash', sessionId: 's1' }, otherProvider, config, fakeStore()), false);
  assert.equal(otherProvider.get('x-opencode-session'), null);

  const otherModel = new Headers();
  assert.equal(applyRoutingHeader({ provider: 'opencode-go', model: 'claude-haiku-5-5', sessionId: 's1' }, otherModel, config, fakeStore()), false);
  assert.equal(otherModel.get('x-opencode-session'), null);
});

test('applyRoutingHeaderDetailed reports why a header was or was not set', () => {
  const config = normalizeConfig({});
  const request = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 's1' };
  const headers = new Headers();
  const applied = applyRoutingHeaderDetailed(request, headers, config, fakeStore());
  assert.equal(applied.applied, true);
  assert.equal(applied.reason, 'applied');
  assert.equal(applied.route.value, 'ses_rotated');
  assert.equal(headers.get('x-opencode-session'), 'ses_rotated');

  const noRoute = applyRoutingHeaderDetailed({ provider: 'other', model: 'deepseek-v4.1-flash', sessionId: 's1' }, new Headers(), config, fakeStore());
  assert.equal(noRoute.applied, false);
  assert.equal(noRoute.reason, 'not-target');

  const noTargetModel = applyRoutingHeaderDetailed({ provider: 'opencode-go', model: 'claude-haiku-5-5', sessionId: 's1' }, new Headers(), config, fakeStore());
  assert.equal(noTargetModel.applied, false);
  assert.equal(noTargetModel.reason, 'not-target');

  const disabled = applyRoutingHeaderDetailed(request, new Headers(), normalizeConfig({ enabled: false }), fakeStore());
  assert.equal(disabled.applied, false);
  assert.equal(disabled.reason, 'disabled');

  const preserve = normalizeConfig({ overrideExistingHeader: false });
  const existing = new Headers({ 'x-opencode-session': 'ses_original' });
  const kept = applyRoutingHeaderDetailed(request, existing, preserve, fakeStore());
  assert.equal(kept.applied, false);
  assert.equal(kept.reason, 'existing-header');
  assert.equal(existing.get('x-opencode-session'), 'ses_original');
});

test('the status payload redacts digests and samples, including lastPool', () => {
  const route = {
    value: 'ses_pooled',
    digest: ['a1b2c3d4e5f60718', '1122334455667788'],
    samples: [{ ttftMs: 1000, tps: 80 }],
    digestChars: 1024,
  };
  const session = publicSession({
    sessionId: 's1',
    route,
    lastPool: { action: 'kept', route, donor: route },
  });
  assert.equal(session.route.digest, undefined);
  assert.equal(session.route.samples, undefined);
  assert.equal(session.route.digestChunks, 2);
  assert.equal(session.route.poolSamples, 1);
  assert.equal(session.lastPool.route.digest, undefined);
  assert.equal(session.lastPool.route.digestChunks, 2);
  assert.equal(session.lastPool.donor.samples, undefined);
  assert.equal(publicRoute(null), null);
});

test('measureStream records TTFT, throughput and finish', async () => {
  const samples = [];
  const notes = [];
  const state = {
    startedAt: Date.now() - 1000,
    sessionId: 's1',
    config: { maxSamples: 20 },
    store: { recordSample(sessionId, sample) { samples.push({ sessionId, sample }); } },
    monitor: { noteRequestFinished(sessionId) { notes.push(sessionId); } },
    logger: quiet,
  };
  async function* source() {
    yield { type: 'block-start' };
    await delay(2);
    yield { type: 'reasoning-delta' };
    await delay(10);
    yield { type: 'usage', usage: { outputTokens: 100 } };
    yield { type: 'finish' };
  }
  const seen = [];
  for await (const chunk of measureStream(source(), state)) seen.push(chunk.type);
  assert.deepEqual(seen, ['block-start', 'reasoning-delta', 'usage', 'finish']);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].sessionId, 's1');
  assert.equal(samples[0].sample.outputTokens, 100);
  assert.ok(samples[0].sample.ttftMs >= 0);
  assert.ok(samples[0].sample.tps > 0);
  assert.deepEqual(notes, ['s1']);
});

test('typed failure and cancellation preserve chunks and the monitor nudge without recording partial usage', async () => {
  for (const kind of ['stop', 'error', 'aborted']) {
    const samples = [];
    const notes = [];
    const chunks = [
      { type: 'text-delta', delta: 'partial text' },
      { type: 'usage', usage: { inputTokens: 30, outputTokens: 6, cacheReadTokens: 70 } },
      { type: 'finish', reason: { kind } },
    ];
    const state = {
      startedAt: Date.now() - 1000,
      sessionId: 's1',
      config: { maxSamples: 20 },
      store: { recordSample(id, sample) { samples.push({ id, sample }); } },
      monitor: { noteRequestFinished(id) { notes.push(id); } },
      logger: quiet,
    };
    async function* source() {
      yield chunks[0];
      await delay(10);
      yield chunks[1];
      yield chunks[2];
    }
    const seen = [];
    for await (const chunk of measureStream(source(), state)) seen.push(chunk);
    assert.deepEqual(seen, chunks, kind);
    assert.deepEqual(notes, ['s1'], kind);
    assert.equal(samples.length, kind === 'stop' ? 1 : 0, kind);
  }
});

test('measureStream ignores a stream without finish or usage', async () => {
  const samples = [];
  const state = {
    startedAt: Date.now(),
    sessionId: 's1',
    config: { maxSamples: 20 },
    store: { recordSample(sessionId, sample) { samples.push(sample); } },
    monitor: { noteRequestFinished() {} },
    logger: quiet,
  };
  async function* noFinish() {
    yield { type: 'text-delta' };
  }
  for await (const chunk of measureStream(noFinish(), state)) void chunk;
  assert.equal(samples.length, 0);

  async function* noOutput() {
    yield { type: 'text-delta' };
    yield { type: 'usage', usage: { outputTokens: 0 } };
    yield { type: 'finish' };
  }
  for await (const chunk of measureStream(noOutput(), state)) void chunk;
  assert.equal(samples.length, 0);
});

test('measureStream does not swallow source errors', async () => {
  const state = {
    startedAt: Date.now(),
    sessionId: 's1',
    config: { maxSamples: 20 },
    store: { recordSample() {} },
    monitor: { noteRequestFinished() {} },
    logger: quiet,
  };
  async function* broken() {
    yield { type: 'text-delta' };
    throw new Error('upstream failed');
  }
  await assert.rejects(async () => {
    for await (const chunk of measureStream(broken(), state)) void chunk;
  }, /upstream failed/);
});


test('mount wires request headers and stream hooks through a fake cordis context', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-router-mount-'));
  const statePath = path.join(dir, 'state.json');
  fs.writeFileSync(statePath, JSON.stringify({
    version: 1,
    updatedAt: Date.now(),
    routes: {
      s1: { value: 'ses_mounted', rotatedAt: Date.now(), foldSeq: 3, reason: 'test' },
    },
    metrics: {},
  }), 'utf8');

  const listeners = new Map();
  const disposers = [];
  const ctx = {
    logger: quiet,
    on(event, fn) { listeners.set(event, fn); },
    inject(_names, cb) { cb({}); },
    effect(fn) {
      const disposer = fn();
      if (typeof disposer === 'function') disposers.push(disposer);
      return disposer;
    },
  };

  await mount(ctx, {
    enabled: true,
    statePath,
    pollIntervalMs: 60000,
    biliSessionsDir: path.join(dir, 'missing-sessions'),
  });

  const onHeaders = listeners.get('llm-pi-ai/request-headers');
  assert.equal(typeof onHeaders, 'function');
  const headers = new Headers({ 'x-opencode-session': 'ses_original' });
  const returned = onHeaders(
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 's1' },
    headers,
    () => headers,
  );
  assert.equal(returned, headers);
  assert.equal(headers.get('x-opencode-session'), 'ses_mounted');
  const liveStatus = globalThis.__opencodeRouter.status();
  assert.equal(liveStatus.routing.checks, 1);
  assert.equal(liveStatus.routing.applications, 1);
  assert.equal(liveStatus.routing.lastAppliedSessionId, 's1');
  assert.equal(liveStatus.routing.lastAppliedValue, 'ses_mounted');
  assert.equal(liveStatus.eligibility.modelPrefix, 'deepseek');
  assert.equal(liveStatus.billionContext.detected, false);
  assert.equal(typeof liveStatus.billionContext.root, 'string');
  assert.equal(liveStatus.statistics.requests.total, 0);
  assert.deepEqual(liveStatus.requests, []);
  assert.deepEqual(liveStatus.poolEvents, []);
  assert.equal(Array.isArray(liveStatus.history), true);
  assert.equal(liveStatus.history.length, 1);
  assert.equal(liveStatus.history[0].backfilled, true);
  assert.equal(liveStatus.history[0].value, 'ses_mounted');
  assert.equal(liveStatus.sessions.find((session) => session.sessionId === 's1').targetActive, true);

  const nonTargetHeaders = new Headers({ 'x-opencode-session': 'ses_original' });
  onHeaders(
    { provider: 'opencode-go', model: 'claude-haiku-5-5', sessionId: 's1' },
    nonTargetHeaders,
    () => nonTargetHeaders,
  );
  assert.equal(nonTargetHeaders.get('x-opencode-session'), 'ses_original');
  const afterNonTarget = globalThis.__opencodeRouter.status();
  assert.equal(afterNonTarget.routing.checks, 2);
  assert.equal(afterNonTarget.routing.applications, 1);
  assert.equal(afterNonTarget.routing.lastReason, 'not-target');
  assert.equal(afterNonTarget.sessions.find((session) => session.sessionId === 's1').targetActive, false);

  onHeaders(
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 's1' },
    new Headers(),
    () => new Headers(),
  );
  assert.equal(globalThis.__opencodeRouter.status().sessions.find((session) => session.sessionId === 's1').targetActive, true);

  const onStream = listeners.get('llm/stream');
  assert.equal(typeof onStream, 'function');
  async function* source() {
    yield { type: 'text-delta' };
    await delay(2);
    yield { type: 'usage', usage: { outputTokens: 12 } };
    yield { type: 'finish' };
  }
  const chunks = [];
  for await (const chunk of onStream(
    { provider: 'opencode-go', model: 'deepseek-v4.1-flash', sessionId: 's1' },
    () => source(),
  )) chunks.push(chunk.type);
  assert.deepEqual(chunks, ['text-delta', 'usage', 'finish']);
  const afterStream = globalThis.__opencodeRouter.status();
  assert.equal(afterStream.statistics.requests.total, 1);
  assert.equal(afterStream.requests.length, 1);
  assert.equal(afterStream.requests[0].sessionId, 's1');

  const pending = disposers.map((disposer) => disposer());
  assert.ok(
    pending.every((value) => value && typeof value.then === 'function'),
    'the dispose hook must return a promise so the host can await the state flush',
  );
  await Promise.all(pending);
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(persisted.requests.length, 1, 'the last request must reach the state file on dispose');
  fs.rmSync(dir, { recursive: true, force: true });
});
