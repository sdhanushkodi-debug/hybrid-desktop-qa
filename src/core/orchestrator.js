'use strict';
/**
 * Hybrid Desktop QA — DAG Regression Orchestrator
 *
 * Features:
 * - Deterministic Kahn topological DAG scheduling with cycle detection
 * - Hard vs soft dependency semantics and isolated failure cascades
 * - Structured failure classification and secret redaction
 * - Resource ledger protecting pre-existing state from blind cleanup
 * - Atomic report serialization with non-zero status signaling
 */

const fs = require('fs');
const path = require('path');

const TestStatus = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  BLOCKED: 'BLOCKED',
  NOT_RUN: 'NOT RUN',
  SKIPPED: 'SKIPPED',
  INCONCLUSIVE: 'INCONCLUSIVE',
  ERROR: 'ERROR',
  RECOVERED: 'RECOVERED',
  NON_RETRYABLE: 'NON_RETRYABLE'
});

const CleanupStatus = Object.freeze({
  NOT_REQUIRED: 'NOT_REQUIRED',
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  INCONCLUSIVE: 'INCONCLUSIVE'
});

const FailureClassification = Object.freeze({
  APPLICATION_DEFECT: 'APPLICATION_DEFECT',
  AUTOMATION_DEFECT: 'AUTOMATION_DEFECT',
  ENVIRONMENT_FAILURE: 'ENVIRONMENT_FAILURE',
  TEST_DATA_PRECONDITION_FAILURE: 'TEST_DATA_PRECONDITION_FAILURE',
  INCONCLUSIVE: 'INCONCLUSIVE'
});

const DependencyType = Object.freeze({
  HARD: 'HARD',
  SOFT: 'SOFT'
});

function redactSecrets(text, extraSecrets = []) {
  if (typeof text !== 'string') return text;
  let masked = text;
  const secrets = [
    process.env.QA_PASSWORD_A,
    process.env.QA_PASSWORD_B,
    ...extraSecrets
  ].filter(Boolean);

  for (const secret of secrets) {
    if (secret.length >= 3) {
      masked = masked.split(secret).join('[REDACTED]');
    }
  }
  return masked;
}

class ResourceLedger {
  constructor() {
    this.entries = new Map();
  }

  recordResource({ id, type, existedBefore = false, createdByCurrentRun = true, owningPhase, cleanupObligation = true }) {
    if (!id) throw new Error('Resource must have a unique identifier');
    this.entries.set(id, {
      id,
      type: type || 'Generic',
      existedBefore: Boolean(existedBefore),
      createdByCurrentRun: Boolean(createdByCurrentRun),
      owningPhase: owningPhase || 'Unknown',
      cleanupObligation: Boolean(cleanupObligation),
      cleanupResult: null,
      registeredAt: new Date().toISOString()
    });
    return this.entries.get(id);
  }

  getResource(id) {
    return this.entries.get(id) || null;
  }

  hasResource(id) {
    return this.entries.has(id);
  }

  updateCleanupResult(id, result) {
    const entry = this.entries.get(id);
    if (entry) entry.cleanupResult = result;
  }

  getCleanupTargets(owningPhase = null) {
    const targets = [];
    for (const res of this.entries.values()) {
      if (res.createdByCurrentRun && !res.existedBefore && res.cleanupObligation) {
        if (!owningPhase || res.owningPhase === owningPhase) targets.push(res);
      }
    }
    return targets;
  }

  getAllEntries() {
    return Array.from(this.entries.values());
  }
}

class RegressionOrchestrator {
  constructor(options = {}) {
    this.options = {
      keepAppAliveOnFailure: true,
      maxRetriesPerPhase: 0,
      artifactDir: options.artifactDir || path.resolve(__dirname, '../../reports'),
      knownSecrets: [],
      modalDismissSelectors: require('../../config/suite.example.json').selectors.shell.modalClosers,
      ...options
    };

    this.phases = new Map();
    this.results = new Map();
    this.executionHistory = [];
    this.resourceLedger = new ResourceLedger();
    this.sessionState = {
      appLaunched: false,
      activeAccount: null,
      resourceLedger: this.resourceLedger
    };
  }

  registerPhase(phaseConfig) {
    if (!phaseConfig || typeof phaseConfig !== 'object') {
      throw new Error('Phase configuration must be an object');
    }
    if (!phaseConfig.id || typeof phaseConfig.id !== 'string') {
      throw new Error('Phase must have a non-empty string id');
    }
    if (this.phases.has(phaseConfig.id)) {
      throw new Error(`Duplicate phase ID registration rejected: ${phaseConfig.id}`);
    }
    if (!phaseConfig.name || typeof phaseConfig.name !== 'string') {
      throw new Error(`Phase ${phaseConfig.id} must have a valid name`);
    }
    if (typeof phaseConfig.execute !== 'function') {
      throw new Error(`Phase ${phaseConfig.id} must implement an execute() function`);
    }

    const phase = {
      id: phaseConfig.id,
      name: phaseConfig.name,
      category: phaseConfig.category || 'general',
      purpose: phaseConfig.purpose || phaseConfig.name,
      hardDependencies: Array.isArray(phaseConfig.hardDependencies) ? [...phaseConfig.hardDependencies] : [],
      softDependencies: Array.isArray(phaseConfig.softDependencies) ? [...phaseConfig.softDependencies] : [],
      idempotent: Boolean(phaseConfig.idempotent),
      requiresSession: phaseConfig.requiresSession !== undefined ? Boolean(phaseConfig.requiresSession) : true,
      maxRetries: typeof phaseConfig.maxRetries === 'number'
        ? phaseConfig.maxRetries
        : (phaseConfig.idempotent ? this.options.maxRetriesPerPhase : 0),
      preconditions: typeof phaseConfig.preconditions === 'function' ? phaseConfig.preconditions : (async () => true),
      execute: phaseConfig.execute,
      recovery: typeof phaseConfig.recovery === 'function' ? phaseConfig.recovery : null,
      cleanup: typeof phaseConfig.cleanup === 'function' ? phaseConfig.cleanup : null
    };

    this.phases.set(phase.id, phase);
    this.results.set(phase.id, {
      id: phase.id,
      name: phase.name,
      status: TestStatus.NOT_RUN,
      attempts: 0,
      durationMs: 0,
      error: null,
      initialError: null,
      classification: null,
      cleanupStatus: CleanupStatus.NOT_REQUIRED,
      blockedBy: null,
      evidence: [],
      details: {}
    });
    return this;
  }

  validateAndOrderGraph() {
    for (const [id, phase] of this.phases.entries()) {
      for (const dep of [...phase.hardDependencies, ...phase.softDependencies]) {
        if (!this.phases.has(dep)) {
          throw new Error(`Graph Validation Error: Phase '${id}' depends on unregistered phase '${dep}'`);
        }
        if (dep === id) {
          throw new Error(`Graph Validation Error: Phase '${id}' cannot depend on itself`);
        }
      }
    }

    const VISITING = 1;
    const VISITED = 2;
    const state = new Map();
    const stack = [];

    const dfs = (curr) => {
      state.set(curr, VISITING);
      stack.push(curr);
      const p = this.phases.get(curr);
      for (const dep of p.hardDependencies) {
        const st = state.get(dep) || 0;
        if (st === VISITING) {
          throw new Error(`Graph Validation Error: Dependency cycle detected: ${stack.slice(stack.indexOf(dep)).concat(dep).join(' -> ')}`);
        }
        if (st === 0) dfs(dep);
      }
      stack.pop();
      state.set(curr, VISITED);
    };

    for (const id of this.phases.keys()) {
      if (!state.has(id)) dfs(id);
    }

    const inDegree = new Map();
    const adj = new Map();
    for (const id of this.phases.keys()) {
      inDegree.set(id, 0);
      adj.set(id, []);
    }
    for (const [id, phase] of this.phases.entries()) {
      for (const dep of phase.hardDependencies) {
        adj.get(dep).push(id);
        inDegree.set(id, inDegree.get(id) + 1);
      }
    }

    const queue = [];
    for (const [id, deg] of inDegree.entries()) {
      if (deg === 0) queue.push(id);
    }

    const ordered = [];
    while (queue.length > 0) {
      const curr = queue.shift();
      ordered.push(curr);
      for (const next of adj.get(curr)) {
        inDegree.set(next, inDegree.get(next) - 1);
        if (inDegree.get(next) === 0) queue.push(next);
      }
    }

    if (ordered.length !== this.phases.size) {
      throw new Error('Graph Validation Error: Cycle prevented full topological ordering.');
    }
    return ordered;
  }

  evaluateEligibility(phaseId) {
    const phase = this.phases.get(phaseId);
    for (const depId of phase.hardDependencies) {
      const depRes = this.results.get(depId);
      if (depRes.status !== TestStatus.PASS && depRes.status !== TestStatus.RECOVERED) {
        return {
          eligible: false,
          reason: `Hard prerequisite '${depId}' (${depRes.name}) ended with status '${depRes.status}'`,
          failedDependency: depId
        };
      }
    }
    return { eligible: true };
  }

  getSoftDependencyOutcomes(phase) {
    const outcomes = {};
    for (const depId of phase.softDependencies) {
      const res = this.results.get(depId);
      if (res) {
        outcomes[depId] = { status: res.status, details: res.details, error: res.error };
      }
    }
    return outcomes;
  }

  classifyFailure(phase, error) {
    const msg = error?.message || String(error);
    const fullText = `${msg}\n${error?.stack || ''}`;

    if (/Target.*does not exist|Precondition failed|Missing required test fixture/i.test(fullText)) {
      return FailureClassification.TEST_DATA_PRECONDITION_FAILURE;
    }

    if (
      fullText.includes('ECONNREFUSED') ||
      fullText.includes('browser has been closed') ||
      fullText.includes('Target closed') ||
      fullText.includes('AUTH_REJECTED') ||
      fullText.includes('TIMEOUT:') ||
      fullText.includes('Session Precondition Failure') ||
      fullText.includes('Failed to resolve active page') ||
      fullText.includes('Target page, context or browser has been closed')
    ) {
      return FailureClassification.ENVIRONMENT_FAILURE;
    }

    if (
      fullText.includes('waiting for locator') ||
      fullText.includes('Timeout') ||
      fullText.includes('strict mode violation') ||
      fullText.includes('intercepts pointer events') ||
      fullText.includes('TypeError:') ||
      fullText.includes('ReferenceError:')
    ) {
      return FailureClassification.AUTOMATION_DEFECT;
    }

    if (/verification failed|expected|mismatch|assertion failed|Wrong Password\. Please try again\./i.test(fullText)) {
      return FailureClassification.APPLICATION_DEFECT;
    }

    return FailureClassification.INCONCLUSIVE;
  }

  cascadeBlocks(failedPhaseId) {
    const queue = [failedPhaseId];
    const blockedPhases = [];
    while (queue.length > 0) {
      const curr = queue.shift();
      for (const [id, phase] of this.phases.entries()) {
        if (phase.hardDependencies.includes(curr)) {
          const res = this.results.get(id);
          if (res.status === TestStatus.NOT_RUN) {
            res.status = TestStatus.BLOCKED;
            res.blockedBy = curr;
            res.error = `Blocked because prerequisite ${curr} failed`;
            blockedPhases.push(id);
            queue.push(id);
          }
        }
      }
    }
    return blockedPhases;
  }

  async safeDismissHarmlessModals(page) {
    if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return;
    for (const sel of this.options.modalDismissSelectors || []) {
      try {
        const loc = page.locator(sel).first();
        if (await loc.isVisible({ timeout: 200 }).catch(() => false)) {
          await loc.click().catch(() => {});
        }
      } catch (_) {}
    }
  }

  async runSuite(context = {}) {
    const tSuiteStart = Date.now();
    const executionOrder = this.validateAndOrderGraph();

    for (const phaseId of executionOrder) {
      const phase = this.phases.get(phaseId);
      const result = this.results.get(phaseId);

      if (result.status === TestStatus.BLOCKED || result.status === TestStatus.SKIPPED) {
        continue;
      }

      const eligibility = this.evaluateEligibility(phaseId);
      if (!eligibility.eligible) {
        result.status = TestStatus.BLOCKED;
        result.blockedBy = eligibility.failedDependency;
        result.error = eligibility.reason;
        this.cascadeBlocks(phaseId);
        continue;
      }

      const phaseCtx = Object.defineProperties({}, Object.getOwnPropertyDescriptors(context));
      phaseCtx.softDependencyOutcomes = this.getSoftDependencyOutcomes(phase);
      phaseCtx.resourceLedger = this.resourceLedger;
      if (!Object.getOwnPropertyDescriptor(phaseCtx, 'page')) {
        Object.defineProperty(phaseCtx, 'page', {
          get() { return context.page; },
          configurable: true,
          enumerable: true
        });
      }

      if (context.ensureActiveSession && phase.requiresSession !== false) {
        let ready = false;
        try {
          ready = await context.ensureActiveSession(phaseCtx);
        } catch (sErr) {
          ready = false;
          result.error = redactSecrets(sErr.message, this.options.knownSecrets);
        }
        if (!ready) {
          result.status = TestStatus.FAIL;
          result.classification = FailureClassification.ENVIRONMENT_FAILURE;
          result.error = result.error || 'Session Precondition Failure: Active CDP session unavailable';
          this.cascadeBlocks(phaseId);
          continue;
        }
      }

      const tPhaseStart = Date.now();
      result.attempts++;

      try {
        let activePage = null;
        try { activePage = context.page; } catch (_) {}
        if (activePage) await this.safeDismissHarmlessModals(activePage);

        const precondOk = await phase.preconditions(phaseCtx, this.sessionState);
        if (!precondOk) {
          result.classification = FailureClassification.TEST_DATA_PRECONDITION_FAILURE;
          throw new Error(`Precondition check returned false for phase ${phaseId}`);
        }

        const phaseData = await phase.execute(phaseCtx, this.sessionState);
        const phaseVerdict = String(phaseData?.phaseVerdict || '').toUpperCase();
        result.status = phaseVerdict === TestStatus.RECOVERED ? TestStatus.RECOVERED : TestStatus.PASS;
        result.durationMs = Date.now() - tPhaseStart;
        if (phaseData && typeof phaseData === 'object') {
          result.details = { ...result.details, ...phaseData };
        }
        this.executionHistory.push({ phaseId, status: result.status, attempt: result.attempts, durationMs: result.durationMs });
      } catch (err) {
        result.durationMs = Date.now() - tPhaseStart;
        result.initialError = redactSecrets(err.message, this.options.knownSecrets);
        result.error = result.initialError;
        result.stack = redactSecrets(err.stack, this.options.knownSecrets);
        result.classification = err.classification || result.classification || this.classifyFailure(phase, err);

        let capturePage = null;
        try { capturePage = context.page; } catch (_) {}
        if (capturePage && typeof capturePage.isClosed === 'function' && !capturePage.isClosed()) {
          try {
            fs.mkdirSync(this.options.artifactDir, { recursive: true });
            const ssName = `fail_${phase.id}_attempt${result.attempts}.png`;
            await capturePage.screenshot({ path: path.join(this.options.artifactDir, ssName) }).catch(() => {});
            result.evidence.push(ssName);
          } catch (_) {}
        }

        let recovered = false;
        if (phase.idempotent && phase.maxRetries >= result.attempts && result.classification === FailureClassification.AUTOMATION_DEFECT) {
          result.attempts++;
          const tRetry = Date.now();
          try {
            if (phase.recovery) await phase.recovery(phaseCtx, err, this.sessionState);
            const retryData = await phase.execute(phaseCtx, this.sessionState);
            result.status = TestStatus.RECOVERED;
            result.durationMs += Date.now() - tRetry;
            if (retryData && typeof retryData === 'object') result.details = { ...result.details, ...retryData };
            recovered = true;
          } catch (retryErr) {
            result.error = `Initial failure: ${result.initialError} | Retry failure: ${redactSecrets(retryErr.message, this.options.knownSecrets)}`;
          }
        }

        if (!recovered) {
          result.status = result.classification === FailureClassification.INCONCLUSIVE ? TestStatus.INCONCLUSIVE : TestStatus.FAIL;
          this.executionHistory.push({ phaseId, status: result.status, attempt: result.attempts, error: result.error, classification: result.classification });
          this.cascadeBlocks(phaseId);
        }
      } finally {
        if (phase.cleanup) {
          try {
            const cleanRes = await phase.cleanup(phaseCtx, this.sessionState, result);
            result.cleanupStatus = cleanRes?.status || CleanupStatus.SUCCESS;
          } catch (_) {
            result.cleanupStatus = CleanupStatus.FAILED;
          }
        }
      }
    }

    return this.buildReport(Date.now() - tSuiteStart, executionOrder);
  }

  buildReport(totalDurationMs, executionOrder) {
    const summary = {
      totalPhases: executionOrder.length,
      passed: 0,
      recovered: 0,
      failed: 0,
      blocked: 0,
      skipped: 0,
      inconclusive: 0,
      overallStatus: 'PASS'
    };

    const phases = {};
    for (const id of executionOrder) {
      const res = this.results.get(id);
      phases[id] = res;
      if (res.status === TestStatus.PASS) summary.passed++;
      else if (res.status === TestStatus.RECOVERED) summary.recovered++;
      else if (res.status === TestStatus.FAIL || res.status === TestStatus.ERROR) summary.failed++;
      else if (res.status === TestStatus.BLOCKED) summary.blocked++;
      else if (res.status === TestStatus.SKIPPED) summary.skipped++;
      else summary.inconclusive++;
    }

    const hasFailures = summary.failed > 0 || summary.blocked > 0 || summary.inconclusive > 0;
    summary.overallStatus = hasFailures ? 'FAIL' : (summary.recovered > 0 ? 'RECOVERED' : 'PASS');

    return {
      suite: 'Hybrid Desktop QA — Regression Orchestrator',
      timestamp: new Date().toISOString(),
      summary,
      totalDurationMs,
      phases,
      executionHistory: this.executionHistory,
      resourceLedger: this.resourceLedger.getAllEntries()
    };
  }

  writeReportAtomically(targetPath, reportData) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tempPath = `${targetPath}.tmp_${Date.now()}`;
    const jsonStr = redactSecrets(JSON.stringify(reportData, null, 2), this.options.knownSecrets);
    fs.writeFileSync(tempPath, jsonStr, 'utf8');
    fs.renameSync(tempPath, targetPath);
  }
}

module.exports = {
  RegressionOrchestrator,
  ResourceLedger,
  TestStatus,
  CleanupStatus,
  FailureClassification,
  DependencyType,
  redactSecrets
};
