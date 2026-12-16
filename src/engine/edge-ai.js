// Caret's on-device check, using Microsoft Edge's built-in Prompt API.
//
// Why this exists. Edge now ships a small language model (Aion Instruct) that
// runs on the computer itself, reached through a global `LanguageModel`. When
// a machine has it, Caret can proofread with no network, no cost and no daily
// cap, and the text never leaves the device. Not every machine qualifies
// (it needs recent Windows or macOS, spare disk and a capable GPU), and the
// model has to be downloaded once, so this is never the only path: whenever
// it is missing or not ready, the caller falls back to Caret's server.
//
// This file is only the logic, written against any object shaped like
// `LanguageModel`, so it can be unit-tested with a fake and run wherever the
// real one lives: the extension runs it in the service worker via
// globalThis.LanguageModel. It does no network and holds no key.
//
// Output is constrained to a JSON schema (responseConstraint). That also means
// Edge does not add its invisible "AI-generated" watermark, which would
// otherwise land inside the JSON and break parsing.

import { SCHEMA, userPrompt } from '../shared/proofread.js';

/** The built-in model object, or null if this context has no Prompt API. */
export function edgeModel(lm) {
  if (lm) return lm;
  // eslint-disable-next-line no-undef
  return typeof LanguageModel !== 'undefined' ? LanguageModel : null;
}

/**
 * What the on-device model can do right now, as one word:
 *   'available'    ready to use immediately
 *   'downloadable' supported, but the model must be downloaded first
 *   'downloading'  the download is under way
 *   'unavailable'  this device cannot run it
 *   'absent'       this browser has no Prompt API at all (not Edge, or too old)
 */
export async function edgeAvailability({ lm } = {}) {
  const model = edgeModel(lm);
  if (!model || typeof model.availability !== 'function') return 'absent';
  try {
    const status = await model.availability();
    return ['available', 'downloadable', 'downloading', 'unavailable'].includes(status)
      ? status
      : 'unavailable';
  } catch (_) {
    return 'absent';
  }
}

// Base sessions, one per distinct system prompt, kept so the model is loaded
// once and reused. Each check clones its base session, so one check's text
// never bleeds into the next. Keyed by the system prompt string.
const bases = new Map();
const MAX_BASES = 6;
let chain = Promise.resolve();   // one prompt in flight at a time

async function baseSession(model, system) {
  const existing = bases.get(system);
  if (existing) {
    // Move it to the most-recent end of the map.
    bases.delete(system);
    bases.set(system, existing);
    return existing;
  }
  // No per-call signal here: this session is cached and shared across checks,
  // so it must not be tied to one check's timeout (which would abort and
  // destroy it when that check's 45s are up).
  const session = await model.create({
    initialPrompts: [{ role: 'system', content: system }],
  });
  bases.set(system, session);
  while (bases.size > MAX_BASES) {
    const oldest = bases.keys().next().value;
    const s = bases.get(oldest);
    bases.delete(oldest);
    try { s.destroy(); } catch (_) { /* already gone */ }
  }
  return session;
}

/** Throw away every cached session, e.g. when the model is turned off. */
export function resetEdge() {
  for (const s of bases.values()) {
    try { s.destroy(); } catch (_) { /* already gone */ }
  }
  bases.clear();
}

/**
 * Proofread once on the device. Returns the raw JSON string the model
 * produced (the same shape every provider returns, for parseCorrections).
 *
 * Runs only when the model is already `available`: it never kicks off the
 * big first download, so typing can never stall on a multi-gigabyte fetch.
 * Downloads are started on purpose by prepareEdge(), below.
 *
 * @throws {Error} with .code 'absent' | 'not-ready' | 'edge-failed'
 */
export async function runEdge(text, {
  system,
  schema = SCHEMA,
  lm,
  signal,
} = {}) {
  const model = edgeModel(lm);
  if (!model) throw Object.assign(new Error('No on-device model here.'), { code: 'absent' });

  const run = chain.then(async () => {
    const status = await edgeAvailability({ lm: model });
    if (status !== 'available') {
      throw Object.assign(new Error(`On-device model is ${status}.`), { code: 'not-ready' });
    }
    const base = await baseSession(model, system);
    // Clone so this check starts from the system prompt alone, with none of
    // the previous check's conversation. Fall back to a throwaway session if
    // the build has no clone().
    let session;
    let cloned = false;
    try {
      session = typeof base.clone === 'function' ? await base.clone({ signal }) : base;
      cloned = session !== base;
    } catch (_) {
      session = base;
    }
    try {
      const out = await session.prompt(userPrompt(text), { responseConstraint: schema, signal });
      return typeof out === 'string' ? out : String(out ?? '');
    } finally {
      if (cloned) { try { session.destroy(); } catch (_) { /* already gone */ } }
    }
  });
  // Keep the chain going whether this one worked or not.
  chain = run.then(() => {}, () => {});
  try {
    return await run;
  } catch (error) {
    if (error && (error.code === 'absent' || error.code === 'not-ready')) throw error;
    throw Object.assign(new Error(`On-device check failed: ${error && error.message}`), { code: 'edge-failed' });
  }
}

/**
 * Start downloading the model, on purpose, reporting progress. For a settings
 * toggle, never for typing. `onProgress(fraction 0..1)` is called as it loads.
 * Resolves to the final availability.
 *
 * @throws {Error} .code 'absent' when there is no Prompt API, 'unavailable'
 *   when the device cannot run it
 */
export async function prepareEdge({ lm, onProgress, signal } = {}) {
  const model = edgeModel(lm);
  if (!model) throw Object.assign(new Error('No on-device model here.'), { code: 'absent' });
  const status = await edgeAvailability({ lm: model });
  if (status === 'available') { if (onProgress) onProgress(1); return 'available'; }
  if (status === 'unavailable' || status === 'absent') {
    throw Object.assign(new Error('This device cannot run the on-device model.'), { code: status });
  }
  // 'downloadable' or 'downloading': creating a session with a monitor starts
  // (or joins) the download. Destroy it once ready; real checks make their own.
  const session = await model.create({
    monitor: (m) => {
      if (m && typeof m.addEventListener === 'function') {
        m.addEventListener('downloadprogress', (event) => {
          if (onProgress && event && event.total) onProgress(event.loaded / event.total);
        });
      }
    },
    signal,
  });
  try { session.destroy(); } catch (_) { /* fine */ }
  return edgeAvailability({ lm: model });
}
