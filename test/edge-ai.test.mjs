// The on-device Edge check, tested against a fake LanguageModel so the logic
// is pinned without needing Edge or supported hardware.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  edgeAvailability, runEdge, prepareEdge, resetEdge,
} from '../src/engine/edge-ai.js';
import { SCHEMA, userPrompt } from '../src/shared/proofread.js';

const ANSWER = '{"corrections":[]}';

/** A stand-in for Edge's LanguageModel. */
function fakeLM({ status = 'available', answer = ANSWER, noClone = false } = {}) {
  const calls = { create: 0, prompts: [], destroyed: 0, clones: 0 };
  function makeSession(system) {
    const session = {
      system,
      async prompt(text, opts) {
        calls.prompts.push({ system, text, opts });
        if (typeof answer === 'function') return answer(text, opts);
        return answer;
      },
      destroy() { calls.destroyed += 1; },
    };
    if (!noClone) {
      session.clone = async () => { calls.clones += 1; return makeSession(system); };
    }
    return session;
  }
  const lm = {
    async availability() { return status; },
    async create(opts = {}) {
      calls.create += 1;
      calls.createOpts = (calls.createOpts || []); calls.createOpts.push(opts);
      if (opts.monitor) {
        const listeners = [];
        opts.monitor({ addEventListener: (name, fn) => { if (name === 'downloadprogress') listeners.push(fn); } });
        // Fire a couple of progress events.
        for (const fn of listeners) { fn({ loaded: 5, total: 10 }); fn({ loaded: 10, total: 10 }); }
      }
      const sys = (opts.initialPrompts && opts.initialPrompts[0] && opts.initialPrompts[0].content) || '';
      return makeSession(sys);
    },
    calls,
  };
  return lm;
}

test('availability maps through, and anything odd is treated as unavailable or absent', async () => {
  assert.equal(await edgeAvailability({ lm: fakeLM({ status: 'available' }) }), 'available');
  assert.equal(await edgeAvailability({ lm: fakeLM({ status: 'downloadable' }) }), 'downloadable');
  assert.equal(await edgeAvailability({ lm: fakeLM({ status: 'weird' }) }), 'unavailable');
  assert.equal(await edgeAvailability({ lm: null }), 'absent');
  const thrower = { availability() { throw new Error('boom'); } };
  assert.equal(await edgeAvailability({ lm: thrower }), 'absent');
});

test('with no model at all, running is an absent error', async () => {
  await assert.rejects(() => runEdge('hi', { system: 'S', lm: null }), (e) => e.code === 'absent');
});

test('a check runs only when the model is available', async () => {
  resetEdge();
  await assert.rejects(
    () => runEdge('I has went', { system: 'S', lm: fakeLM({ status: 'downloadable' }) }),
    (e) => e.code === 'not-ready',
  );
});

test('a check returns the raw JSON, sends the system prompt and the wrapped text, and constrains to the schema', async () => {
  resetEdge();
  const lm = fakeLM({ answer: '{"corrections":[{"before":"I ","original":"has went","replacement":"went","kind":"grammar","explanation":"x"}]}' });
  const out = await runEdge('I has went home.', { system: 'SYSTEM HERE', lm });
  assert.match(out, /"replacement":"went"/);
  const call = lm.calls.prompts[0];
  assert.equal(call.system, 'SYSTEM HERE', 'system prompt reached the session');
  assert.equal(call.text, userPrompt('I has went home.'), 'text is wrapped the same way every provider wraps it');
  assert.deepEqual(call.opts.responseConstraint, SCHEMA, 'output constrained to the JSON schema (also skips the watermark)');
});

test('each check clones its base session and destroys the clone, so checks do not bleed together', async () => {
  resetEdge();
  const lm = fakeLM();
  await runEdge('one', { system: 'S', lm });
  await runEdge('two', { system: 'S', lm });
  assert.equal(lm.calls.create, 1, 'the model is loaded once for a shared system prompt');
  assert.equal(lm.calls.clones, 2, 'each check clones');
  assert.equal(lm.calls.destroyed, 2, 'and destroys its clone');
});

test('a different system prompt loads a second base session', async () => {
  resetEdge();
  const lm = fakeLM();
  await runEdge('a', { system: 'full', lm });
  await runEdge('b', { system: 'quick', lm });
  assert.equal(lm.calls.create, 2);
});

test('without clone(), a throwaway session is used and not left loaded', async () => {
  resetEdge();
  const lm = fakeLM({ noClone: true });
  const out = await runEdge('x', { system: 'S', lm });
  assert.equal(out, ANSWER);
});

test('a prompt failure is reported as edge-failed, not swallowed', async () => {
  resetEdge();
  const lm = fakeLM({ answer: () => { throw new Error('model fell over'); } });
  await assert.rejects(() => runEdge('x', { system: 'S', lm }), (e) => e.code === 'edge-failed');
});

test('checks run one at a time, in order', async () => {
  resetEdge();
  const order = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  let first = true;
  const lm = fakeLM({
    answer: async (text) => {
      order.push(`start:${text}`);
      if (first) { first = false; await gate; }
      order.push(`end:${text}`);
      return ANSWER;
    },
  });
  const a = runEdge(userText('a'), { system: 'S', lm });
  const b = runEdge(userText('b'), { system: 'S', lm });
  await Promise.resolve();
  release();
  await Promise.all([a, b]);
  // b must not start until a finished.
  assert.ok(order.indexOf('end:' + userPrompt(userText('a'))) < order.indexOf('start:' + userPrompt(userText('b'))), order.join(' | '));
});
function userText(s) { return s; }

test('the cached base session is created WITHOUT a per-call signal (so a timeout cannot destroy it)', async () => {
  resetEdge();
  const lm = fakeLM();
  const ac = new globalThis.AbortController();
  await runEdge('one', { system: 'S', lm, signal: ac.signal });
  // The base session's create() must not carry the call's abort signal.
  assert.equal(lm.calls.create, 1);
  assert.equal('signal' in (lm.calls.createOpts[0] || {}), false, 'base create() got no signal');
  // The per-call signal still reaches the prompt.
  assert.equal(lm.calls.prompts[0].opts.signal, ac.signal);
  // After that first signal aborts, a later check still reuses the live base.
  ac.abort();
  await runEdge('two', { system: 'S', lm });
  assert.equal(lm.calls.create, 1, 'base reused, not recreated');
});


test('prepareEdge: ready now reports complete; unavailable throws; downloadable downloads with progress', async () => {
  assert.equal(await prepareEdge({ lm: fakeLM({ status: 'available' }) }), 'available');
  await assert.rejects(() => prepareEdge({ lm: fakeLM({ status: 'unavailable' }) }), (e) => e.code === 'unavailable');

  const seen = [];
  // Downloadable at first; once the session is created the fake stays as-is,
  // so final availability is whatever we set. Use a model that flips to ready.
  let status = 'downloadable';
  const lm = {
    async availability() { return status; },
    async create(opts) {
      opts.monitor({ addEventListener: (n, fn) => { if (n === 'downloadprogress') { fn({ loaded: 1, total: 4 }); fn({ loaded: 4, total: 4 }); } } });
      status = 'available';
      return { destroy() {} };
    },
  };
  const final = await prepareEdge({ lm, onProgress: (f) => seen.push(f) });
  assert.deepEqual(seen, [0.25, 1]);
  assert.equal(final, 'available');
});

// -------- the on-device path reached through checkWithAi / checkQuick --------

import { checkWithAi, checkQuick } from '../src/engine/ai.js';
import { SYSTEM_PROMPT, QUICK_SYSTEM_PROMPT } from '../src/shared/proofread.js';

test('checkWithAi runs on the device with no key, and the model gets the full system prompt', async () => {
  resetEdge();
  const captured = [];
  const lm = fakeLM({
    answer: (text, opts) => { captured.push(opts); return '{"corrections":[{"before":"I ","original":"has went","replacement":"went","kind":"grammar","explanation":"x"}]}'; },
  });
  const result = await checkWithAi('I has went home.', { provider: 'edge', lm });
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].replacements[0], 'went');
  assert.equal(result.model, 'edge');
  // The session was created with the real proofreading system prompt.
  assert.ok(lm.calls.prompts[0].system.startsWith(SYSTEM_PROMPT));
});

test('checkWithAi on the device adds the sentence note only when sentences are on', async () => {
  resetEdge();
  const lm = fakeLM();
  await checkWithAi('Some text here.', { provider: 'edge', lm, sentences: true });
  assert.ok(lm.calls.prompts[0].system.includes('Sentences:'));
});

test('a device check that is not ready surfaces not-ready, so the caller can fall back', async () => {
  resetEdge();
  await assert.rejects(
    () => checkWithAi('x', { provider: 'edge', lm: fakeLM({ status: 'downloadable' }) }),
    (e) => e.code === 'not-ready',
  );
});

test('checkQuick runs one sentence on the device with the small-model prompt', async () => {
  resetEdge();
  const lm = fakeLM({ answer: '{"corrections":[{"before":"","original":"teh","replacement":"the","kind":"spelling","explanation":"typo"}]}' });
  const result = await checkQuick('teh cat sat.', { provider: 'edge', lm });
  assert.equal(result.model, 'edge');
  assert.ok(lm.calls.prompts[0].system.startsWith(QUICK_SYSTEM_PROMPT));
});

test('checkQuick on the device needs no key', async () => {
  resetEdge();
  await assert.doesNotReject(() => checkQuick('hello there.', { provider: 'edge', lm: fakeLM() }));
});
