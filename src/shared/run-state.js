'use strict';
/**
 * Shared Atomic Run-State Handoff Ledger
 * Persists cross-phase handoffs atomically (write temp + rename with Windows
 * retry backoff) and enforces runId matching to reject stale handoff state.
 */
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const RUN_STATE_PATH = path.join(REPO_ROOT, 'run-state.json');

function createEmptyRunState(runId, mode = 'standalone') {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    runId: runId || `QA-${Date.now()}`,
    mode,
    startedAt: now,
    updatedAt: now,
    phases: {},
    handoffs: {}
  };
}

function readRunState(filePath = RUN_STATE_PATH) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function writeRunStateAtomic(state, filePath = RUN_STATE_PATH) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const copy = { ...state, schemaVersion: 1, updatedAt: new Date().toISOString() };
  const json = JSON.stringify(copy, null, 2) + '\n';
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, json, { encoding: 'utf8' });

  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      return copy;
    } catch (e) {
      lastErr = e;
      if (attempt < 4) {
        const until = Date.now() + 50;
        while (Date.now() < until) {}
      }
    }
  }
  try {
    fs.copyFileSync(tmpPath, filePath);
    fs.unlinkSync(tmpPath);
    return copy;
  } catch (_) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw lastErr;
  }
}

function initUnifiedRunState(runId, optsOrPath = RUN_STATE_PATH, maybePath = RUN_STATE_PATH) {
  let opts = {};
  let filePath = maybePath;
  if (typeof optsOrPath === 'string') {
    filePath = optsOrPath;
  } else if (optsOrPath && typeof optsOrPath === 'object') {
    opts = optsOrPath;
    filePath = opts.filePath || maybePath;
  }
  const st = createEmptyRunState(runId, opts.mode || 'unified');
  if (Array.isArray(opts.selectedPhases)) st.selectedPhases = [...opts.selectedPhases];
  return writeRunStateAtomic(st, filePath);
}

function updateRunState(mutator, { runId = null, filePath = RUN_STATE_PATH } = {}) {
  const existing = readRunState(filePath);
  const base = existing && (!runId || existing.runId === runId)
    ? existing
    : createEmptyRunState(runId, existing?.mode || 'standalone');
  const next = mutator(base) || base;
  if (runId) next.runId = runId;
  return writeRunStateAtomic(next, filePath);
}

function resolveHandoff(key, { expectedRunId = null, filePath = RUN_STATE_PATH } = {}) {
  const st = readRunState(filePath);
  if (!st || !st.handoffs || !st.handoffs[key]) {
    return { ok: false, error: `Missing handoff "${key}" in run-state.json` };
  }
  if (expectedRunId && st.runId !== expectedRunId) {
    return { ok: false, error: `Stale run-state runId "${st.runId}" != "${expectedRunId}"` };
  }
  return { ok: true, handoff: st.handoffs[key] };
}

module.exports = {
  RUN_STATE_PATH,
  createEmptyRunState,
  readRunState,
  writeRunStateAtomic,
  initUnifiedRunState,
  updateRunState,
  resolveHandoff
};
