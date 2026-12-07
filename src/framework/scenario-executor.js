'use strict';
/**
 * Scenario / Function-Level Execution & Recovery Engine
 *
 * - Per-function retry budget (default N = 3: 1 initial + 2 retries)
 * - Normalized app-state cleanup before retries
 * - Controlled infrastructure relaunch on CDP/process drops (1 per scenario)
 * - NON_RETRYABLE evaluation BEFORE infra relaunch (protects auth rejections & committed mutations)
 * - Dependency-scoped BLOCKED cascades without penalizing unrelated scenarios
 */

const fs = require('fs');
const path = require('path');

const config = require('../core/config');
const proc = require('../core/process-manager');
const native = require('../core/native-dispatcher');
const { redactSecrets } = require('../core/orchestrator');

const ScenarioOutcome = Object.freeze({
  PASS: 'PASS',
  RECOVERED: 'RECOVERED',
  FAILED: 'FAILED',
  BLOCKED: 'BLOCKED',
  NON_RETRYABLE: 'NON_RETRYABLE',
  PARTIAL_PASS: 'PARTIAL PASS',
  SKIPPED: 'SKIPPED'
});

const INFRA_ERROR_RE = /Target page.*closed|Target closed|context or browser has been closed|Execution context was destroyed|ECONNREFUSED|Session closed|WebSocket is not open|Active page closed|browser has disconnected|CDP.*not.*ready/i;

function isPassingScenarioOutcome(outcome) {
  const v = String(outcome || '').toUpperCase();
  return v === ScenarioOutcome.PASS || v === ScenarioOutcome.RECOVERED;
}

function isBlockingScenarioOutcome(outcome) {
  const v = String(outcome || '').toUpperCase();
  return (
    v === ScenarioOutcome.FAILED ||
    v === ScenarioOutcome.BLOCKED ||
    v === ScenarioOutcome.NON_RETRYABLE ||
    v === 'FAIL'
  );
}

function isInfraError(errOrMsg, procState = null) {
  const msg = typeof errOrMsg === 'string' ? errOrMsg : (errOrMsg?.message || '');
  if (INFRA_ERROR_RE.test(msg)) return true;
  if (procState && (procState.procCount === 0 || procState.portListening === false)) return true;
  return false;
}

function extractVerdictFromResult(res) {
  if (!res || typeof res !== 'object') return 'FAIL';
  const raw = String(res.verdict || res.status || (res.pass === true ? 'PASS' : (res.pass === false ? 'FAIL' : ''))).toUpperCase();
  if (raw === 'PARTIAL PASS' || raw === 'PARTIAL_PASS') return ScenarioOutcome.PARTIAL_PASS;
  if (raw === 'RECOVERED') return ScenarioOutcome.RECOVERED;
  if (raw === 'NON_RETRYABLE') return ScenarioOutcome.NON_RETRYABLE;
  if (raw === 'BLOCKED') return ScenarioOutcome.BLOCKED;
  if (raw === 'PASS') return ScenarioOutcome.PASS;
  if (raw === 'SKIPPED') return ScenarioOutcome.SKIPPED;
  return ScenarioOutcome.FAILED;
}

function extractErrorFromResult(res) {
  if (!res || typeof res !== 'object') return '';
  return String(res.failReason || res.errorDetails || res.error || res.actualResult || '');
}

async function normalizeAppState(ctx, opts = {}) {
  const actions = [];
  if (!ctx) return actions;

  try {
    proc.killViewers();
    actions.push('killViewers');
  } catch (_) {}

  if (opts.closeNativeDialogs === true && process.platform === 'win32') {
    try {
      const closed = await native.closeNativeDialogs();
      if (closed > 0) actions.push(`closeNativeDialogs(${closed})`);
    } catch (_) {}
  }

  let page = null;
  try {
    page = (ctx.getActivePage && ctx.getActivePage()) || (ctx.refreshActivePage && await ctx.refreshActivePage(10000));
  } catch (_) {
    page = null;
  }

  if ((!page || (typeof page.isClosed === 'function' && page.isClosed())) && ctx.refreshActivePage) {
    page = await ctx.refreshActivePage(15000, true).catch(() => null);
    if (page) actions.push('refreshActivePage');
  }

  if (page && ctx.shell) {
    try {
      await ctx.shell.dismissPopups(page);
      await ctx.shell.waitOverlaysGone(page, 10000);
      actions.push('dismissAndSettle');
    } catch (_) {}
  }

  if (typeof ctx.normalizeHook === 'function') {
    try {
      await ctx.normalizeHook(ctx, page, opts);
      actions.push('normalizeHook');
    } catch (_) {}
  }

  return actions;
}

class ScenarioExecutor {
  constructor(options = {}) {
    this.maxAttempts = Math.max(1, parseInt(options.maxAttempts || '3', 10) || 3);
    this.knownSecrets = Array.isArray(options.knownSecrets) ? options.knownSecrets.filter(Boolean) : [];
    this.artifactDir = options.artifactDir || path.resolve(__dirname, '../../reports');
    this.scenarioFilter = options.scenarioFilter && options.scenarioFilter.length
      ? new Set(options.scenarioFilter.map(s => String(s).toUpperCase()))
      : null;
    this.excludeScenarios = options.excludeScenarios && options.excludeScenarios.length
      ? new Set(options.excludeScenarios.map(s => String(s).toUpperCase()))
      : new Set();
    this.normalizeFn = typeof options.normalizeFn === 'function' ? options.normalizeFn : normalizeAppState;
    this.recoverInfraFn = typeof options.recoverInfraFn === 'function' ? options.recoverInfraFn : null;
    this.captureFailureFn = typeof options.captureFailureFn === 'function' ? options.captureFailureFn : null;
    this.checkProcStateFn = typeof options.checkProcStateFn === 'function'
      ? options.checkProcStateFn
      : (() => proc.getProcessState({ processName: null }));

    this.results = new Map();
    this.infraMetrics = { appRelaunches: 0, cdpReconnects: 0 };
  }

  redact(text) {
    return redactSecrets(String(text || ''), [...this.knownSecrets, ...config.getKnownSecrets()]);
  }

  shouldRun(scenarioId) {
    const id = String(scenarioId || '').toUpperCase();
    if (this.excludeScenarios.has(id)) return false;
    if (this.scenarioFilter && !this.scenarioFilter.has(id)) return false;
    return true;
  }

  async _captureFailureArtifact(ctx, phaseId, scenarioId, attempt) {
    if (this.captureFailureFn) {
      return this.captureFailureFn(ctx, phaseId, scenarioId, attempt).catch(() => null);
    }
    const page = ctx?.getActivePage ? ctx.getActivePage() : ctx?.page;
    if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return null;
    try {
      fs.mkdirSync(this.artifactDir, { recursive: true });
      const fileName = `fail_${phaseId}_${scenarioId}_attempt${attempt}.png`;
      await page.screenshot({ path: path.join(this.artifactDir, fileName) });
      return fileName;
    } catch (_) {
      return null;
    }
  }

  async runScenario(ctx, meta = {}, fn) {
    const phaseId = meta.phaseId || 'UNKNOWN';
    const scenarioId = meta.scenarioId || meta.id;
    const name = meta.name || scenarioId;
    const dependsOn = Array.isArray(meta.dependsOn) ? [...meta.dependsOn] : [];
    const retrySafety = String(meta.retrySafety || 'CONDITIONAL').toUpperCase();
    const allowPartialPass = Boolean(meta.allowPartialPass);
    const localMaxAttempts = meta.maxAttempts !== undefined
      ? Math.max(1, parseInt(meta.maxAttempts, 10) || this.maxAttempts)
      : this.maxAttempts;

    if (!this.shouldRun(scenarioId)) {
      const skipped = {
        phaseId,
        scenarioId,
        id: scenarioId,
        name,
        status: ScenarioOutcome.SKIPPED,
        verdict: ScenarioOutcome.SKIPPED,
        attempts: 0,
        initialError: null,
        finalError: null,
        classification: null,
        dependsOn,
        blockedBy: null,
        evidencePaths: [],
        attemptHistory: []
      };
      this.results.set(scenarioId, skipped);
      return skipped;
    }

    for (const depId of dependsOn) {
      const depRes = this.results.get(depId);
      if (depRes && isBlockingScenarioOutcome(depRes.status || depRes.verdict)) {
        const msg = `Blocked because prerequisite ${depId} finished with ${depRes.status || depRes.verdict}`;
        const blockedRec = {
          phaseId,
          scenarioId,
          id: scenarioId,
          name,
          status: ScenarioOutcome.BLOCKED,
          verdict: ScenarioOutcome.BLOCKED,
          attempts: 0,
          durationMs: 0,
          initialError: null,
          finalError: msg,
          actualResult: msg,
          errorDetails: msg,
          classification: 'TEST_DATA_PRECONDITION_FAILURE',
          dependsOn,
          blockedBy: depId,
          evidencePaths: [],
          attemptHistory: []
        };
        this.results.set(scenarioId, blockedRec);
        return blockedRec;
      }
    }

    const tScenarioStart = Date.now();
    const attemptHistory = [];
    const failureArtifacts = [];
    let initialError = null;
    let lastError = '';
    let lastRawResult = null;
    let lastClassification = null;
    let infraRecoveredCount = 0;

    for (let attempt = 1; attempt <= localMaxAttempts; attempt++) {
      if (attempt > 1) {
        try {
          await this.normalizeFn(ctx, {
            phaseId,
            scenarioId,
            expectedAccount: meta.expectedAccount !== undefined ? meta.expectedAccount : 'A',
            closeNativeDialogs: Boolean(meta.closeNativeDialogs)
          });
        } catch (_) {}

        if (typeof meta.restoreBeforeRetry === 'function') {
          try {
            await meta.restoreBeforeRetry(ctx, attempt, lastError, lastRawResult);
          } catch (_) {}
        }
      }

      if (typeof meta.checkPrecondition === 'function') {
        const pre = await meta.checkPrecondition(ctx, attempt).catch(e => ({ ok: false, reason: e.message }));
        if (pre === false || (pre && pre.ok === false)) {
          const reason = this.redact((pre && pre.reason) || `Precondition failed for ${scenarioId}`);
          if (attempt === 1) initialError = reason;
          lastError = reason;
          lastClassification = 'TEST_DATA_PRECONDITION_FAILURE';
          attemptHistory.push({ attempt, verdict: ScenarioOutcome.FAILED, error: reason, classification: lastClassification });
          continue;
        }
      }

      const tAttemptStart = Date.now();
      let rawOut = null;
      let thrownErr = null;
      try {
        rawOut = await fn({ attempt, isRetry: attempt > 1, previousError: lastError, lastResult: lastRawResult });
      } catch (e) {
        thrownErr = e;
      }

      const attemptMs = Date.now() - tAttemptStart;
      if (!thrownErr && rawOut && typeof rawOut === 'object') {
        lastRawResult = rawOut;
      }

      const outVerdict = thrownErr ? ScenarioOutcome.FAILED : extractVerdictFromResult(rawOut);
      const passed = outVerdict === ScenarioOutcome.PASS || (allowPartialPass && outVerdict === ScenarioOutcome.PARTIAL_PASS);

      if (passed) {
        const finalStatus = attempt === 1
          ? (outVerdict === ScenarioOutcome.PARTIAL_PASS ? ScenarioOutcome.PARTIAL_PASS : ScenarioOutcome.PASS)
          : ScenarioOutcome.RECOVERED;

        attemptHistory.push({ attempt, verdict: outVerdict, durationMs: attemptMs, error: null });

        const record = {
          phaseId,
          scenarioId,
          id: scenarioId,
          name,
          status: finalStatus,
          verdict: finalStatus,
          attempts: attempt,
          durationMs: Date.now() - tScenarioStart,
          initialError: initialError ? this.redact(initialError) : null,
          finalError: null,
          classification: finalStatus === ScenarioOutcome.RECOVERED ? (lastClassification || 'RECOVERED_ON_RETRY') : 'PASS',
          dependsOn,
          blockedBy: null,
          evidencePaths: [
            ...(Array.isArray(rawOut?.evidencePaths) ? rawOut.evidencePaths : []),
            ...failureArtifacts
          ],
          attemptHistory
        };
        this.results.set(scenarioId, record);

        if (rawOut && typeof rawOut === 'object') {
          rawOut.verdict = finalStatus;
          rawOut.status = finalStatus;
          rawOut.attempts = attempt;
          rawOut.initialError = record.initialError;
          rawOut.attemptHistory = attemptHistory;
        }
        return rawOut && typeof rawOut === 'object' ? rawOut : record;
      }

      const rawErrMsg = thrownErr
        ? thrownErr.message
        : (extractErrorFromResult(rawOut) || `${scenarioId} finished with verdict=${outVerdict}`);
      const safeErrMsg = this.redact(rawErrMsg);
      if (attempt === 1) initialError = safeErrMsg;
      lastError = safeErrMsg;

      const ss = await this._captureFailureArtifact(ctx, phaseId, scenarioId, attempt);
      if (ss) failureArtifacts.push(ss);

      // Evaluate NON_RETRYABLE / AUTH_REJECTED BEFORE infra relaunch so rejected logins or committed mutations never resubmit.
      const runtimeNonRetryable = Boolean(
        thrownErr?.authRejected ||
        rawOut?.authRejected ||
        (typeof meta.isNonRetryableError === 'function' && meta.isNonRetryableError(rawOut, thrownErr, attempt))
      );
      if (retrySafety === 'NON_RETRYABLE' || runtimeNonRetryable) {
        lastClassification = thrownErr?.classification || rawOut?.classification || meta.nonRetryableClassification || 'NON_RETRYABLE_OPERATION';
        attemptHistory.push({ attempt, verdict: ScenarioOutcome.NON_RETRYABLE, durationMs: attemptMs, error: safeErrMsg, classification: lastClassification });
        const nonRetRecord = {
          phaseId,
          scenarioId,
          id: scenarioId,
          name,
          status: ScenarioOutcome.NON_RETRYABLE,
          verdict: ScenarioOutcome.NON_RETRYABLE,
          attempts: attempt,
          durationMs: Date.now() - tScenarioStart,
          initialError: this.redact(initialError),
          finalError: safeErrMsg,
          classification: lastClassification,
          dependsOn,
          blockedBy: null,
          evidencePaths: [
            ...(Array.isArray(rawOut?.evidencePaths) ? rawOut.evidencePaths : []),
            ...failureArtifacts
          ],
          attemptHistory
        };
        this.results.set(scenarioId, nonRetRecord);
        if (rawOut && typeof rawOut === 'object') {
          rawOut.verdict = ScenarioOutcome.NON_RETRYABLE;
          rawOut.status = ScenarioOutcome.NON_RETRYABLE;
          rawOut.attempts = attempt;
          rawOut.classification = lastClassification;
          rawOut.initialError = nonRetRecord.initialError;
          rawOut.finalError = safeErrMsg;
          rawOut.attemptHistory = attemptHistory;
          return rawOut;
        }
        return nonRetRecord;
      }

      const procState = await this.checkProcStateFn();
      const infraHit = isInfraError(thrownErr || rawErrMsg, procState);
      if (infraHit) {
        lastClassification = 'ENVIRONMENT_FAILURE';
        attemptHistory.push({ attempt, verdict: ScenarioOutcome.FAILED, durationMs: attemptMs, error: safeErrMsg, classification: 'ENVIRONMENT_FAILURE' });
        if (this.recoverInfraFn && infraRecoveredCount < 1 && attempt < localMaxAttempts) {
          infraRecoveredCount++;
          try {
            const recRes = await this.recoverInfraFn(ctx, {
              phaseId,
              scenarioId,
              expectedAccount: meta.expectedAccount !== undefined ? meta.expectedAccount : 'A'
            });
            if (recRes && recRes.relaunched) this.infraMetrics.appRelaunches++;
            if (recRes && recRes.reconnected) this.infraMetrics.cdpReconnects++;
            if (!recRes || (recRes.relaunched === undefined && recRes.reconnected === undefined)) {
              this.infraMetrics.appRelaunches++;
            }
          } catch (_) {}
        }
        continue;
      }

      lastClassification = rawOut?.classification || (/timeout|locator|selector|not visible/i.test(safeErrMsg) ? 'SELECTOR_CHANGED' : 'APPLICATION_DEFECT');
      attemptHistory.push({ attempt, verdict: outVerdict || ScenarioOutcome.FAILED, durationMs: attemptMs, error: safeErrMsg, classification: lastClassification });
    }

    const finalStatus = ScenarioOutcome.FAILED;
    const finalRec = {
      phaseId,
      scenarioId,
      id: scenarioId,
      name,
      status: finalStatus,
      verdict: finalStatus,
      attempts: attemptHistory.length,
      durationMs: Date.now() - tScenarioStart,
      initialError: this.redact(initialError),
      finalError: this.redact(lastError),
      classification: lastClassification || 'APPLICATION_DEFECT',
      dependsOn,
      blockedBy: null,
      evidencePaths: [
        ...(Array.isArray(lastRawResult?.evidencePaths) ? lastRawResult.evidencePaths : []),
        ...failureArtifacts
      ],
      attemptHistory
    };
    this.results.set(scenarioId, finalRec);

    if (lastRawResult && typeof lastRawResult === 'object') {
      lastRawResult.verdict = finalStatus;
      lastRawResult.status = finalStatus;
      lastRawResult.attempts = finalRec.attempts;
      lastRawResult.initialError = finalRec.initialError;
      lastRawResult.finalError = finalRec.finalError;
      lastRawResult.attemptHistory = attemptHistory;
      if (failureArtifacts.length) {
        lastRawResult.evidencePaths = [...(lastRawResult.evidencePaths || []), ...failureArtifacts];
      }
      return lastRawResult;
    }
    return finalRec;
  }

  getScenarioReports() {
    const out = {};
    for (const [id, rec] of this.results.entries()) out[id] = rec;
    return out;
  }

  getInfraMetrics() {
    return { ...this.infraMetrics };
  }
}

function createPhaseScenarioRunner(ctx, phaseId, opts = {}) {
  if (ctx && typeof ctx.runScenario === 'function') {
    return (meta, fn) => ctx.runScenario({ phaseId, ...meta }, fn);
  }
  const localExec = new ScenarioExecutor({
    maxAttempts: opts.maxAttempts || 3,
    knownSecrets: opts.knownSecrets || config.getKnownSecrets(),
    artifactDir: opts.artifactDir,
    scenarioFilter: opts.scenarioFilter || null,
    excludeScenarios: opts.excludeScenarios || null
  });
  return (meta, fn) => localExec.runScenario(ctx, { phaseId, ...meta }, fn);
}

function computePhaseSummary(scenariosObj) {
  const list = Array.isArray(scenariosObj) ? scenariosObj : Object.values(scenariosObj || {});
  const ran = list.filter(s => s && String(s.status || s.verdict || '').toUpperCase() !== ScenarioOutcome.SKIPPED);
  const counts = {
    total: ran.length,
    passed: 0,
    recovered: 0,
    partialPass: 0,
    failed: 0,
    nonRetryable: 0,
    blocked: 0
  };
  for (const s of ran) {
    const v = String(s.verdict || s.status || '').toUpperCase();
    if (v === ScenarioOutcome.PASS) counts.passed++;
    else if (v === ScenarioOutcome.RECOVERED) counts.recovered++;
    else if (v === ScenarioOutcome.PARTIAL_PASS) counts.partialPass++;
    else if (v === ScenarioOutcome.BLOCKED) counts.blocked++;
    else if (v === ScenarioOutcome.NON_RETRYABLE) counts.nonRetryable++;
    else counts.failed++;
  }
  let overallVerdict = 'FAIL';
  if (ran.length > 0 && counts.passed === ran.length && counts.recovered === 0) overallVerdict = 'PASS';
  else if (ran.length > 0 && (counts.passed + counts.recovered) === ran.length && counts.recovered > 0) overallVerdict = 'RECOVERED';
  else if (ran.length > 0 && counts.blocked === ran.length) overallVerdict = 'BLOCKED';
  else if (counts.nonRetryable > 0) overallVerdict = 'NON_RETRYABLE';
  else if (counts.passed > 0 || counts.recovered > 0 || counts.partialPass > 0) overallVerdict = 'PARTIAL PASS';
  else if (ran.length === 0 && list.length > 0) overallVerdict = 'PASS';
  return { ...counts, overallVerdict };
}

module.exports = {
  ScenarioOutcome,
  ScenarioExecutor,
  normalizeAppState,
  isInfraError,
  isPassingScenarioOutcome,
  isBlockingScenarioOutcome,
  extractVerdictFromResult,
  extractErrorFromResult,
  createPhaseScenarioRunner,
  computePhaseSummary
};
