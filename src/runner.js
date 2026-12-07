'use strict';
/**
 * Hybrid Desktop QA — Unified Regression Runner
 *
 * Usage:
 *   node src/runner.js --config config/suite.example.json
 *   node src/runner.js --phases=DEMO-PHASE-01,DEMO-PHASE-02
 *   node src/runner.js --only-scenario=SYNC-001
 *   node src/runner.js --rerun-failed
 *   node src/runner.js --dry-run
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const config = require('./core/config');
const proc = require('./core/process-manager');
const { sleep } = require('./core/file-utils');
const { SessionManager } = require('./core/session-manager');
const { FunctionRegistry } = require('./core/function-registry');
const { RegressionOrchestrator, redactSecrets } = require('./core/orchestrator');
const runState = require('./shared/run-state');
const framework = require('./framework');

const REPORTS_DIR = path.join(REPO_ROOT, 'reports');
const LOGS_DIR = path.join(REPO_ROOT, 'logs');

function loadCatalogFromConfig(configPath = framework.DEFAULT_CONFIG_PATH) {
  const suiteConfig = framework.loadSuiteConfig(configPath);
  const registry = new framework.ScenarioRegistry(suiteConfig);
  const catalog = (suiteConfig.requiredOrder || []).map((entry) => {
    const mod = require(path.resolve(REPO_ROOT, entry.modulePath));
    const item = {
      order: entry.order,
      id: entry.id,
      key: entry.feature,
      feature: entry.feature,
      name: entry.name,
      category: entry.category || entry.feature,
      purpose: entry.purpose || entry.name,
      mod,
      registerFn: entry.registerFn,
      runFn: entry.runFn,
      hardDependencies: [...(entry.hardDependencies || [])],
      softDependencies: [...(entry.softDependencies || [])]
    };
    registry.registerPhaseScenarios(item);
    return item;
  });
  return { suiteConfig, registry, catalog };
}

function extractReportVerdict(report) {
  if (!report || typeof report !== 'object') return 'FAIL';
  return (
    report.summary?.overallVerdict ||
    report.summary?.overallStatus ||
    report.overallVerdict ||
    'FAIL'
  );
}

function parseCliArgs(argv = []) {
  const opts = {
    phases: null,
    scenarios: null,
    excludeScenarios: null,
    configPath: null,
    restoreOnly: false,
    dryRun: false,
    coldLaunch: null,
    rerunFailed: false,
    maxFnAttempts: undefined,
    phaseRetries: undefined
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--restore-only') {
      opts.restoreOnly = true;
    } else if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--cold-launch') {
      opts.coldLaunch = true;
    } else if (a === '--no-cold-launch') {
      opts.coldLaunch = false;
    } else if (a === '--rerun-failed') {
      opts.rerunFailed = true;
    } else if (a.startsWith('--rerun-failed=')) {
      opts.rerunFailed = path.resolve(a.slice('--rerun-failed='.length));
    } else if (a === '--phases' && argv[i + 1]) {
      opts.phases = argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    } else if (a.startsWith('--phases=')) {
      opts.phases = a.slice('--phases='.length).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    } else if ((a === '--scenarios' || a === '--only-scenario') && argv[i + 1]) {
      opts.scenarios = argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    } else if (a.startsWith('--scenarios=')) {
      opts.scenarios = a.slice('--scenarios='.length).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    } else if (a.startsWith('--only-scenario=')) {
      opts.scenarios = a.slice('--only-scenario='.length).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    } else if (a === '--exclude-scenarios' && argv[i + 1]) {
      opts.excludeScenarios = argv[++i].split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    } else if (a.startsWith('--exclude-scenarios=')) {
      opts.excludeScenarios = a.slice('--exclude-scenarios='.length).split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    } else if (a === '--max-fn-attempts' && argv[i + 1]) {
      opts.maxFnAttempts = Math.max(1, parseInt(argv[++i], 10) || 3);
    } else if (a.startsWith('--max-fn-attempts=')) {
      opts.maxFnAttempts = Math.max(1, parseInt(a.slice('--max-fn-attempts='.length), 10) || 3);
    } else if (a === '--phase-retries' && argv[i + 1]) {
      opts.phaseRetries = Math.max(0, parseInt(argv[++i], 10) || 0);
    } else if (a.startsWith('--phase-retries=')) {
      opts.phaseRetries = Math.max(0, parseInt(a.slice('--phase-retries='.length), 10) || 0);
    } else if (a === '--config' && argv[i + 1]) {
      opts.configPath = path.resolve(argv[++i]);
    } else if (a.startsWith('--config=')) {
      opts.configPath = path.resolve(a.slice('--config='.length));
    }
  }
  return opts;
}

function resolveFailedScenariosFromReport(rerunOpt, reportsDir = REPORTS_DIR) {
  let targetPath = null;
  if (typeof rerunOpt === 'string' && rerunOpt.trim()) {
    targetPath = path.resolve(rerunOpt);
  } else if (fs.existsSync(reportsDir)) {
    const candidates = fs.readdirSync(reportsDir)
      .filter(f => /^unified-run-.*\.json$/i.test(f))
      .map(f => ({ name: f, full: path.join(reportsDir, f), mtime: fs.statSync(path.join(reportsDir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (candidates.length > 0) targetPath = candidates[0].full;
  }
  if (!targetPath || !fs.existsSync(targetPath)) {
    throw new Error(`--rerun-failed requested, but no prior report was found${targetPath ? ` at ${targetPath}` : ''}.`);
  }
  const rep = JSON.parse(fs.readFileSync(targetPath, 'utf8'));
  const failedIds = [];
  const badStatuses = new Set(['FAILED', 'FAIL', 'BLOCKED', 'NON_RETRYABLE']);
  if (rep.scenarios && typeof rep.scenarios === 'object') {
    for (const [id, info] of Object.entries(rep.scenarios)) {
      const st = String(info?.status || info?.verdict || '').toUpperCase();
      if (badStatuses.has(st)) failedIds.push(id.toUpperCase());
    }
  }
  return { reportPath: targetPath, scenarioIds: failedIds };
}

function buildFunctionRegistry(catalog) {
  const reg = new FunctionRegistry();
  for (const spec of catalog) {
    const fn = spec.mod[spec.registerFn];
    if (typeof fn !== 'function') {
      throw new Error(`Missing ${spec.registerFn} export on ${spec.name}`);
    }
    fn(reg);
  }
  return reg;
}

class UnifiedOrchestrator extends RegressionOrchestrator {
  validateAndOrderGraph() {
    const hardOrdered = super.validateAndOrderGraph();
    const inDegree = new Map();
    const adj = new Map();
    for (const id of hardOrdered) {
      inDegree.set(id, 0);
      adj.set(id, []);
    }
    for (const id of hardOrdered) {
      const phase = this.phases.get(id);
      const allDeps = new Set([...(phase.hardDependencies || []), ...(phase.softDependencies || [])]);
      for (const depId of allDeps) {
        if (!this.phases.has(depId)) continue;
        adj.get(depId).push(id);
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
    if (ordered.length !== hardOrdered.length) return hardOrdered;
    return ordered;
  }
}

function buildUnifiedOrchestrator(opts = {}) {
  const { suiteConfig, registry: scenarioRegistry, catalog } = loadCatalogFromConfig(opts.configPath || framework.DEFAULT_CONFIG_PATH);

  const plan = scenarioRegistry.resolveExecutionPlan({
    phases: opts.phases,
    scenarios: opts.scenarios,
    excludeScenarios: opts.excludeScenarios,
    restoreOnly: Boolean(opts.restoreOnly)
  });

  const selectedIds = new Set(plan.activePhases.map(p => p.id));
  const secrets = config.getKnownSecrets();
  const phaseRetries = opts.phaseRetries !== undefined
    ? Math.max(0, Number(opts.phaseRetries) || 0)
    : Math.max(0, Number(suiteConfig.retryPolicy?.phaseRetries ?? 0) || 0);
  const maxFnAttempts = opts.maxFnAttempts !== undefined
    ? Math.max(1, Number(opts.maxFnAttempts) || 3)
    : Math.max(1, Number(suiteConfig.retryPolicy?.maxFunctionAttempts ?? 3) || 3);

  const orch = new UnifiedOrchestrator({
    artifactDir: path.join(REPO_ROOT, 'reports'),
    knownSecrets: secrets,
    maxRetriesPerPhase: phaseRetries
  });

  const scenarioExecutor = new framework.ScenarioExecutor({
    maxAttempts: maxFnAttempts,
    knownSecrets: secrets,
    artifactDir: REPORTS_DIR,
    scenarioFilter: plan.scenarioFilter,
    excludeScenarios: plan.excludeScenarios,
    normalizeFn: opts.normalizeFn,
    recoverInfraFn: opts.recoverInfraFn || (async (phaseCtx, recMeta) => recoverCdpInfrastructure(phaseCtx, recMeta)),
    captureFailureFn: opts.captureFailureFn,
    checkProcStateFn: opts.checkProcStateFn
  });

  const phaseOutcomes = {};
  const shell = new framework.components.AppShell(suiteConfig.selectors || suiteConfig.selectorOverrides || null);

  for (const planSpec of plan.activePhases) {
    const spec = catalog.find(c => c.id === planSpec.id) || planSpec;
    let hardDeps = spec.hardDependencies.filter(d => selectedIds.has(d));
    const softDeps = spec.softDependencies.filter(d => selectedIds.has(d));
    if (opts.restoreOnly && spec.order === Math.max(...plan.activePhases.map(p => p.order))) {
      hardDeps = [];
    }

    const runnerFn = opts.phaseOverrides?.[spec.id] || spec.mod[spec.runFn];
    if (typeof runnerFn !== 'function') {
      throw new Error(`Missing ${spec.runFn} export on ${spec.name}`);
    }

    orch.registerPhase({
      id: spec.id,
      name: spec.name,
      category: spec.category,
      purpose: spec.purpose,
      hardDependencies: hardDeps,
      softDependencies: softDeps,
      idempotent: phaseRetries > 0,
      requiresSession: opts.requiresSession !== undefined ? Boolean(opts.requiresSession) : true,
      maxRetries: phaseRetries,
      preconditions: async (phaseCtx) => {
        if (opts.haltOnPriorAuthRejection !== false) {
          const priorRej = framework.getFirstAuthRejection(phaseCtx);
          if (priorRej) {
            throw framework.createAuthRejectedError(priorRej.email, `halting ${spec.id} after prior rejection (${priorRej.reason})`);
          }
        }
        return true;
      },
      execute: async (phaseCtx) => {
        const startTime = new Date().toISOString();
        phaseCtx.scenarioExecutor = scenarioExecutor;
        phaseCtx.runScenario = (meta, fn) => scenarioExecutor.runScenario(phaseCtx, { phaseId: spec.id, ...meta }, fn);
        phaseCtx.shouldRunScenario = (id) => scenarioExecutor.shouldRun(id);
        phaseCtx.shell = shell;

        const curPage = phaseCtx.getActivePage ? phaseCtx.getActivePage() : null;
        if (curPage && !(typeof curPage.isClosed === 'function' && curPage.isClosed())) {
          await shell.dismissPopups(curPage);
        }

        const rep = await runnerFn({
          ctx: phaseCtx,
          scenarioFilter: plan.scenarioFilter,
          excludeScenarios: plan.excludeScenarios,
          suiteConfig
        });
        const endTime = new Date().toISOString();
        let verdict = extractReportVerdict(rep);
        const scCounts = collectScenarioVerdicts(rep, spec.id, scenarioExecutor);
        if (verdict === 'PASS' && scCounts.recovered > 0 && scCounts.failed === 0 && scCounts.blocked === 0 && scCounts.nonRetryable === 0 && scCounts.partialPass === 0) {
          verdict = 'RECOVERED';
        }

        const authRej = framework.getFirstAuthRejection(phaseCtx);
        const featCfg = suiteConfig.features?.[spec.feature] || null;
        const outcomeInfo = authRej
          ? { classification: 'ENVIRONMENT_FAILURE', reason: `AUTH_REJECTED: ${authRej.reason}` }
          : framework.classifyScenarioOutcome(spec, {
              verdict,
              errorMessage: rep?.error || '',
              featureConfig: featCfg
            });

        phaseOutcomes[spec.id] = {
          order: spec.order,
          feature: spec.feature,
          name: spec.name,
          startTime,
          endTime,
          verdict,
          classification: outcomeInfo.classification,
          report: rep
        };

        if (verdict !== 'PASS' && verdict !== 'RECOVERED') {
          const prefix = authRej ? `AUTH_REJECTED (${authRej.email}): ` : '';
          const err = new Error(`${prefix}${spec.name} finished with verdict=${verdict}`);
          err.phaseReport = rep;
          err.classification = authRej
            ? 'ENVIRONMENT_FAILURE'
            : (verdict === 'BLOCKED' ? 'TEST_DATA_PRECONDITION_FAILURE' : outcomeInfo.classification);
          throw err;
        }
        return { phaseVerdict: verdict, report: rep };
      }
    });
  }

  const order = orch.validateAndOrderGraph();
  return { orch, order, selectedIds, phaseOutcomes, skippedPhases: plan.skippedPhases, suiteConfig, scenarioRegistry, catalog, scenarioExecutor, maxFnAttempts, phaseRetries };
}

function collectScenarioVerdicts(rep, phaseId = null, scenarioExecutor = null) {
  const counts = { total: 0, passed: 0, recovered: 0, partialPass: 0, failed: 0, blocked: 0, nonRetryable: 0, notVerified: 0 };

  if (scenarioExecutor && phaseId) {
    const execItems = Array.from(scenarioExecutor.results.values()).filter(r => r.phaseId === phaseId && String(r.status).toUpperCase() !== 'SKIPPED');
    if (execItems.length > 0) {
      for (const item of execItems) {
        const v = String(item.status || item.verdict || '').toUpperCase();
        counts.total++;
        if (v === 'PASS') counts.passed++;
        else if (v === 'RECOVERED') counts.recovered++;
        else if (v === 'PARTIAL PASS') counts.partialPass++;
        else if (v === 'BLOCKED') counts.blocked++;
        else if (v === 'NON_RETRYABLE') counts.nonRetryable++;
        else if (v === 'NOT VERIFIED') counts.notVerified++;
        else counts.failed++;
      }
      return counts;
    }
  }

  if (!rep || typeof rep !== 'object') return counts;
  const buckets = [];
  if (rep.scenarios && typeof rep.scenarios === 'object') buckets.push(...Object.values(rep.scenarios));
  if (rep.results && typeof rep.results === 'object') buckets.push(...Object.values(rep.results));
  if (Array.isArray(rep.operations)) buckets.push(...rep.operations);
  for (const item of buckets) {
    if (!item || typeof item !== 'object') continue;
    const v = String(item.verdict || item.status || '').toUpperCase();
    if (!v || v === 'SKIPPED') continue;
    counts.total++;
    if (v === 'PASS') counts.passed++;
    else if (v === 'RECOVERED') counts.recovered++;
    else if (v === 'PARTIAL PASS') counts.partialPass++;
    else if (v === 'BLOCKED') counts.blocked++;
    else if (v === 'NON_RETRYABLE') counts.nonRetryable++;
    else if (v === 'NOT VERIFIED') counts.notVerified++;
    else counts.failed++;
  }
  return counts;
}

function summarizeUnifiedReport(runId, order, orchReport, phaseOutcomes, durationMs, scenarioExecutor = null, catalog = []) {
  const phaseSummaries = {};
  let passed = 0;
  let recovered = 0;
  let partialPass = 0;
  let failed = 0;
  let blocked = 0;
  let nonRetryable = 0;
  let notVerified = 0;
  const scenarioTotals = { total: 0, passed: 0, recovered: 0, partialPass: 0, failed: 0, blocked: 0, nonRetryable: 0, notVerified: 0 };

  for (const pid of order) {
    const oRes = orchReport.phases?.[pid] || orchReport.results?.[pid] || {};
    let status = String(oRes.status || phaseOutcomes[pid]?.verdict || 'NOT VERIFIED').toUpperCase();
    const rawReport = phaseOutcomes[pid]?.report || null;
    const subVerdict = String(phaseOutcomes[pid]?.verdict || status).toUpperCase();
    const sc = collectScenarioVerdicts(rawReport, pid, scenarioExecutor);

    if (status === 'INCONCLUSIVE' && (subVerdict === 'FAIL' || subVerdict === 'PARTIAL PASS' || subVerdict === 'BLOCKED' || subVerdict === 'NON_RETRYABLE')) {
      status = subVerdict;
    }
    if (subVerdict === 'NON_RETRYABLE' || ((status === 'PARTIAL PASS' || status === 'FAIL') && sc.nonRetryable > 0)) {
      status = 'NON_RETRYABLE';
    } else if (status === 'PARTIAL PASS' && sc.failed > 0) {
      status = 'FAIL';
    }

    scenarioTotals.total += sc.total;
    scenarioTotals.passed += sc.passed;
    scenarioTotals.recovered += sc.recovered;
    scenarioTotals.partialPass += sc.partialPass;
    scenarioTotals.failed += sc.failed;
    scenarioTotals.blocked += sc.blocked;
    scenarioTotals.nonRetryable += sc.nonRetryable;
    scenarioTotals.notVerified += sc.notVerified;

    let effectiveVerdict = (status === 'PASS' || status === 'RECOVERED') ? subVerdict : status;
    if (effectiveVerdict === 'INCONCLUSIVE' || effectiveVerdict === 'NOT RUN' || effectiveVerdict === 'SKIPPED') {
      effectiveVerdict = 'NOT VERIFIED';
    }
    if ((effectiveVerdict === 'PASS' || effectiveVerdict === 'RECOVERED') && (sc.failed > 0 || sc.nonRetryable > 0 || sc.blocked > 0 || sc.notVerified > 0 || sc.partialPass > 0)) {
      effectiveVerdict = sc.nonRetryable > 0
        ? 'NON_RETRYABLE'
        : sc.failed > 0
          ? 'FAIL'
          : (sc.blocked > 0 ? 'BLOCKED' : (sc.notVerified > 0 ? 'NOT VERIFIED' : 'PARTIAL PASS'));
    } else if (effectiveVerdict === 'PASS' && sc.recovered > 0) {
      effectiveVerdict = 'RECOVERED';
    }

    const catalogSpec = catalog.find(c => c.id === pid);
    phaseSummaries[pid] = {
      order: phaseOutcomes[pid]?.order || catalogSpec?.order || null,
      name: phaseOutcomes[pid]?.name || catalogSpec?.name || pid,
      startTime: phaseOutcomes[pid]?.startTime || null,
      endTime: phaseOutcomes[pid]?.endTime || null,
      status,
      verdict: effectiveVerdict,
      classification: phaseOutcomes[pid]?.classification || oRes.classification || null,
      durationMs: oRes.durationMs || 0,
      blockedBy: oRes.blockedBy || null,
      error: oRes.error || null,
      scenarios: sc
    };

    if (effectiveVerdict === 'PASS') passed++;
    else if (effectiveVerdict === 'RECOVERED') recovered++;
    else if (effectiveVerdict === 'PARTIAL PASS') partialPass++;
    else if (effectiveVerdict === 'BLOCKED') blocked++;
    else if (effectiveVerdict === 'NON_RETRYABLE') nonRetryable++;
    else if (effectiveVerdict === 'NOT VERIFIED') notVerified++;
    else failed++;
  }

  let overallStatus = 'FAIL';
  if (
    order.length > 0 &&
    (passed + recovered) === order.length &&
    partialPass === 0 && failed === 0 && nonRetryable === 0 && blocked === 0 && notVerified === 0 &&
    scenarioTotals.failed === 0 && scenarioTotals.nonRetryable === 0 && scenarioTotals.blocked === 0 && scenarioTotals.notVerified === 0 && scenarioTotals.partialPass === 0
  ) {
    overallStatus = (recovered > 0 || scenarioTotals.recovered > 0) ? 'RECOVERED' : 'PASS';
  } else if (blocked === order.length && order.length > 0) {
    overallStatus = 'BLOCKED';
  } else if (notVerified === order.length && order.length > 0) {
    overallStatus = 'NOT VERIFIED';
  } else if ((passed + recovered > 0 || partialPass > 0) && failed === 0 && nonRetryable === 0 && scenarioTotals.failed === 0 && scenarioTotals.nonRetryable === 0 && blocked === 0 && notVerified === 0) {
    overallStatus = 'PARTIAL PASS';
  }

  return {
    suite: 'Hybrid Desktop QA (Unified Orchestrator)',
    runId,
    runTimestamp: new Date().toISOString(),
    totalDurationMs: durationMs,
    executionOrder: order,
    infraMetrics: scenarioExecutor ? scenarioExecutor.getInfraMetrics() : { appRelaunches: 0, cdpReconnects: 0 },
    summary: {
      total: order.length,
      passed,
      recovered,
      partialPass,
      failed,
      nonRetryable,
      blocked,
      notVerified,
      scenarios: scenarioTotals,
      overallStatus
    },
    phases: phaseSummaries,
    scenarios: scenarioExecutor ? scenarioExecutor.getScenarioReports() : {}
  };
}

async function recoverCdpInfrastructure(ctx, { expectedAccount = 'A' } = {}) {
  let relaunched = false;
  let reconnected = false;
  const st = await proc.getProcessState({ processName: null }).catch(() => ({ procCount: 0, portListening: false }));
  if (st.procCount === 0 || !st.portListening) {
    if (config.launchCommand) {
      relaunched = true;
      await proc.launchWithDebugPort().catch(() => {});
    }
  }
  if (ctx?.sessionManager) {
    await ctx.sessionManager.refreshActivePage(15000, true).catch(() => null);
    reconnected = true;
  }
  if (ctx?.shell && expectedAccount && expectedAccount !== 'LOGIN' && expectedAccount !== 'NONE') {
    const acct = config.accounts[expectedAccount];
    if (acct && acct.password) {
      await ctx.shell.ensureLoggedInAccount(ctx, acct).catch(() => {});
    }
  }
  return { relaunched, reconnected };
}

async function ensureSharedCdpSession(runId, reg, { suiteConfig, scenarioRegistry, coldLaunch = false } = {}) {
  if (coldLaunch && config.launchCommand) {
    await proc.launchWithDebugPort();
  }
  const targetPattern = config.targetUrlPattern
    ? new RegExp(config.targetUrlPattern, 'i')
    : /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i;
  const sessionManager = new SessionManager(config.cdp.url, { targetUrlRegex: targetPattern });
  await sessionManager.connect();
  const shell = new framework.components.AppShell(suiteConfig?.selectors || null);

  const ctx = {
    runId,
    registry: reg,
    suiteConfig,
    scenarioRegistry,
    sessionManager,
    config,
    shell,
    get page() {
      const p = sessionManager.getActivePage();
      if (!p) throw new Error('Active page closed.');
      return p;
    },
    getActivePage: () => sessionManager.getActivePage(),
    refreshActivePage: (ms = 15000, force = false) => sessionManager.refreshActivePage(ms, force),
    ensureActiveSession: async () => {
      const p = sessionManager.getActivePage();
      if (p && !(typeof p.isClosed === 'function' && p.isClosed())) return true;
      await sessionManager.refreshActivePage(15000, true);
      return Boolean(sessionManager.getActivePage());
    }
  };
  return { sessionManager, ctx };
}

async function runUnifiedSuite(cliOpts = {}) {
  const opts = typeof cliOpts === 'object' ? { ...cliOpts } : {};
  const runId = opts.runId || process.env.QA_RUN_ID || `QA-${Date.now()}`;
  process.env.QA_RUN_ID = runId;
  framework.resetAuthLockoutState({ runId });

  if (opts.rerunFailed) {
    const { reportPath, scenarioIds } = resolveFailedScenariosFromReport(opts.rerunFailed);
    if (scenarioIds.length === 0) {
      return {
        runId,
        rerunFailed: true,
        sourceReport: reportPath,
        summary: { total: 0, passed: 0, recovered: 0, partialPass: 0, failed: 0, nonRetryable: 0, blocked: 0, notVerified: 0, overallStatus: 'PASS' },
        phases: {},
        scenarios: {}
      };
    }
    opts.scenarios = scenarioIds;
  }

  const { orch, order, selectedIds, phaseOutcomes, skippedPhases, suiteConfig, scenarioRegistry, catalog, scenarioExecutor, maxFnAttempts, phaseRetries } = buildUnifiedOrchestrator(opts);
  const reg = buildFunctionRegistry(catalog);
  const hasExplicitScope = Boolean(opts.restoreOnly || (opts.phases && opts.phases.length) || (opts.scenarios && opts.scenarios.length));
  const effectiveColdLaunch = opts.coldLaunch !== null && opts.coldLaunch !== undefined
    ? Boolean(opts.coldLaunch)
    : !hasExplicitScope;

  if (opts.dryRun) {
    return {
      dryRun: true,
      runId,
      coldLaunch: effectiveColdLaunch,
      order,
      skippedPhases,
      maxFnAttempts,
      phaseRetries,
      registeredFunctions: reg.list().map(f => f.name),
      registeredScenarios: scenarioRegistry.list().map(s => ({ id: s.id, phaseId: s.phaseId, order: s.order, enabled: s.enabled }))
    };
  }

  config.requireCredentials();
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });

  runState.initUnifiedRunState(runId, {
    mode: selectedIds.size === catalog.length ? 'full-suite' : 'filtered',
    selectedPhases: order
  });

  const tStart = Date.now();
  const { sessionManager, ctx } = await ensureSharedCdpSession(runId, reg, { suiteConfig, scenarioRegistry, coldLaunch: effectiveColdLaunch });
  let orchReport;
  try {
    orchReport = await orch.runSuite(ctx);
  } finally {
    await sessionManager.detach().catch(() => {});
  }

  const unifiedReport = summarizeUnifiedReport(runId, order, orchReport, phaseOutcomes, Date.now() - tStart, scenarioExecutor, catalog);
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = path.join(REPORTS_DIR, `unified-run-${ts}.json`);
  fs.writeFileSync(outPath, redactSecrets(JSON.stringify(unifiedReport, null, 2), config.getKnownSecrets()));

  runState.updateRunState(st => {
    st.unifiedSummary = unifiedReport.summary;
    st.unifiedReportPath = outPath;
    return st;
  }, { runId });

  return { ...unifiedReport, reportPath: outPath };
}

if (require.main === module) {
  const cli = parseCliArgs(process.argv.slice(2));
  runUnifiedSuite(cli)
    .then(rep => {
      const st = rep.summary?.overallStatus;
      if (cli.dryRun) {
        console.log(`[DRY-RUN] runId=${rep.runId} order=${rep.order.join(' -> ')} scenarios=${rep.registeredScenarios.length}`);
        process.exit(0);
      }
      console.log(`[RUNNER] Overall=${st} | Report=${rep.reportPath}`);
      process.exit(st === 'PASS' || st === 'RECOVERED' ? 0 : 1);
    })
    .catch(err => {
      console.error(`[FATAL] ${err.message}`);
      process.exit(1);
    });
}

module.exports = {
  loadCatalogFromConfig,
  parseCliArgs,
  resolveFailedScenariosFromReport,
  extractReportVerdict,
  collectScenarioVerdicts,
  buildFunctionRegistry,
  UnifiedOrchestrator,
  buildUnifiedOrchestrator,
  summarizeUnifiedReport,
  runUnifiedSuite
};
