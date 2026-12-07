'use strict';
/**
 * Hybrid Desktop QA — Offline Unit & Framework Verification Suite
 * Zero live app or browser network calls required; runtime secrets generated ephemerally.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const runState = require('../src/shared/run-state');
const fw = require('../src/framework');
const runner = require('../src/runner');
const {
  RegressionOrchestrator,
  FailureClassification,
  redactSecrets
} = require('../src/core/orchestrator');
const { FunctionRegistry } = require('../src/core/function-registry');
const { runChecks, assertChecks } = require('../src/core/checks');

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: 'PASS', ms: Date.now() - t0 });
    console.log(`[PASS] ${name}`);
  } catch (err) {
    results.push({ name, status: 'FAIL', ms: Date.now() - t0, error: err.message });
    console.error(`[FAIL] ${name}: ${err.message}`);
  }
}

async function runAll() {
  const tmpState = path.join(os.tmpdir(), `hdqa-runstate-${process.pid}-${Date.now()}.json`);
  const prevRunId = process.env.QA_RUN_ID;

  try {
    await test('1. run-state atomic write, runId correlation, and stale handoff rejection', async () => {
      runState.initUnifiedRunState('RUN-100', { filePath: tmpState, selectedPhases: ['DEMO-PHASE-01'] });
      runState.updateRunState(st => {
        st.handoffs.marker = { value: 'MARKER-ABC', ok: true };
        return st;
      }, { runId: 'RUN-100', filePath: tmpState });

      const valid = runState.resolveHandoff('marker', { expectedRunId: 'RUN-100', filePath: tmpState });
      assert.strictEqual(valid.ok, true);
      assert.strictEqual(valid.handoff.value, 'MARKER-ABC');

      const stale = runState.resolveHandoff('marker', { expectedRunId: 'RUN-999', filePath: tmpState });
      assert.strictEqual(stale.ok, false);
    });

    await test('2. FunctionRegistry contract validation and trace input redaction', async () => {
      const reg = new FunctionRegistry();
      const synthToken = crypto.randomBytes(8).toString('hex');
      reg.register({
        name: 'sampleAction',
        description: 'Sample contract with secret input',
        inputs: { credential: { type: 'string', required: true }, label: { type: 'string', required: false } },
        run: async (_ctx, inputs) => ({ ok: true, label: inputs.label })
      });
      const ctx = {};
      const out = await reg.call('sampleAction', ctx, { credential: synthToken, label: 'alpha' });
      assert.strictEqual(out.ok, true);
      assert.strictEqual(ctx.evidence[0].inputs.credential, '[REDACTED]');
      assert.strictEqual(ctx.evidence[0].inputs.label, 'alpha');
      assert.throws(() => reg.validateInputs(reg.get('sampleAction'), {}), /missing required input/);
    });

    await test('3. Declarative checks engine reports exact pass and failure context', async () => {
      const mockPage = {
        locator: sel => ({
          count: async () => (sel === '#ok' ? 1 : 0),
          first: () => ({
            isVisible: async () => sel === '#ok',
            innerText: async () => 'Ready',
            getAttribute: async () => 'true',
            isEnabled: async () => true
          })
        })
      };
      const passRes = await runChecks(mockPage, [{ name: 'banner', sel: '#ok', text: 'Ready', attr: ['data-ready', 'true'] }]);
      assert.strictEqual(assertChecks('ok', passRes).checksPassed, 1);

      const failRes = await runChecks(mockPage, [{ name: 'missingNode', sel: '#missing', verified: true }]);
      assert.throws(() => assertChecks('bad', failRes), /missingNode \[#missing\] found 0/);
    });

    await test('4. DAG orchestrator cascade-blocks hard dependents while keeping independent phases isolated', async () => {
      const { orch, order, phaseOutcomes } = runner.buildUnifiedOrchestrator({
        requiresSession: false,
        phaseOverrides: {
          'DEMO-PHASE-01': async () => ({ summary: { overallVerdict: 'FAIL' } }),
          'DEMO-PHASE-02': async () => ({ summary: { overallVerdict: 'PASS' } }),
          'DEMO-PHASE-03': async () => ({ summary: { overallVerdict: 'PASS' } })
        }
      });
      const rep = await orch.runSuite({ runId: 'DAG-TEST-1' });
      const sum = runner.summarizeUnifiedReport('DAG-TEST-1', order, rep, phaseOutcomes, 5);
      assert.strictEqual(sum.phases['DEMO-PHASE-01'].status, 'FAIL');
      assert.strictEqual(sum.phases['DEMO-PHASE-02'].status, 'BLOCKED');
      assert.strictEqual(sum.phases['DEMO-PHASE-03'].status, 'BLOCKED');
    });

    await test('5. ScenarioRegistry feature lifecycle & failure outcome classification', async () => {
      const cfg = fw.loadSuiteConfig();
      const modded = JSON.parse(JSON.stringify(cfg));
      modded.features.mutationAndDependency = { enabled: false, optional: true, status: 'removed' };
      const reg = new fw.ScenarioRegistry(modded);
      const plan = reg.resolveExecutionPlan();
      assert.strictEqual(plan.skippedPhases.length, 1);
      assert.strictEqual(plan.skippedPhases[0].id, 'DEMO-PHASE-02');
      assert.strictEqual(plan.skippedPhases[0].classification, fw.OUTCOME_CLASSIFICATIONS.FEATURE_REMOVED);

      const selChanged = fw.classifyScenarioOutcome({ feature: 'demo' }, { verdict: 'FAIL', errorMessage: 'Timeout waiting for locator #btn' });
      assert.strictEqual(selChanged.classification, fw.OUTCOME_CLASSIFICATIONS.SELECTOR_CHANGED);
      const envAuth = fw.classifyScenarioOutcome({ feature: 'demo' }, { verdict: 'NON_RETRYABLE', errorMessage: 'AUTH_REJECTED: rejected' });
      assert.strictEqual(envAuth.classification, fw.OUTCOME_CLASSIFICATIONS.ENVIRONMENT_FAILURE);
    });

    await test('6. Function-level retry re-runs ONLY failing scenario and preserves RECOVERED + initialError', async () => {
      let normCalls = 0;
      const exec = new fw.ScenarioExecutor({
        maxAttempts: 3,
        normalizeFn: async () => { normCalls++; return ['dismiss']; },
        captureFailureFn: async () => null,
        checkProcStateFn: async () => ({ procCount: 1, portListening: true })
      });
      let s1Runs = 0;
      let s2Runs = 0;
      const r1 = await exec.runScenario({}, { phaseId: 'P1', id: 'S-01', retrySafety: 'SAFE' }, async () => {
        s1Runs++;
        return { verdict: 'PASS' };
      });
      const r2 = await exec.runScenario({}, { phaseId: 'P1', id: 'S-02', retrySafety: 'SAFE' }, async () => {
        s2Runs++;
        if (s2Runs < 3) return { verdict: 'FAIL', errorDetails: `Transient ${s2Runs}` };
        return { verdict: 'PASS' };
      });
      assert.strictEqual(s1Runs, 1);
      assert.strictEqual(s2Runs, 3);
      assert.strictEqual(normCalls, 2);
      assert.strictEqual(r1.status, 'PASS');
      assert.strictEqual(r2.status, 'RECOVERED');
      assert.ok(r2.initialError.includes('Transient 1'));
      const sum = fw.computePhaseSummary({ 'S-01': r1, 'S-02': r2 });
      assert.strictEqual(sum.recovered, 1);
      assert.strictEqual(sum.passed, 1);
      assert.strictEqual(sum.overallVerdict, 'RECOVERED');
    });

    await test('7. dependsOn marks dependent BLOCKED when upstream fails while unrelated executes', async () => {
      const exec = new fw.ScenarioExecutor({
        maxAttempts: 2,
        normalizeFn: async () => [],
        captureFailureFn: async () => null,
        checkProcStateFn: async () => ({ procCount: 1, portListening: true })
      });
      await exec.runScenario({}, { phaseId: 'P2', id: 'UP-01' }, async () => ({ verdict: 'FAIL', errorDetails: 'up fail' }));
      let depRan = false;
      const dep = await exec.runScenario({}, { phaseId: 'P2', id: 'DEP-01', dependsOn: ['UP-01'] }, async () => {
        depRan = true;
        return { verdict: 'PASS' };
      });
      const indep = await exec.runScenario({}, { phaseId: 'P2', id: 'IND-01' }, async () => ({ verdict: 'PASS' }));
      assert.strictEqual(depRan, false);
      assert.strictEqual(dep.status, 'BLOCKED');
      assert.strictEqual(dep.blockedBy, 'UP-01');
      assert.strictEqual(indep.status, 'PASS');
    });

    await test('8. NON_RETRYABLE pre-empts infra relaunch and stops at 1 attempt', async () => {
      let recoverCalled = false;
      const exec = new fw.ScenarioExecutor({
        maxAttempts: 3,
        normalizeFn: async () => [],
        captureFailureFn: async () => null,
        checkProcStateFn: async () => ({ procCount: 0, portListening: false }),
        recoverInfraFn: async () => { recoverCalled = true; return { relaunched: true }; }
      });
      let attempts = 0;
      const out = await exec.runScenario({}, {
        phaseId: 'P2',
        id: 'MUT-01',
        retrySafety: 'NON_RETRYABLE_AFTER_MUTATION',
        isNonRetryableError: r => Boolean(r?.committed)
      }, async () => {
        attempts++;
        return { verdict: 'FAIL', committed: true, errorDetails: 'Post-commit verify failed' };
      });
      assert.strictEqual(attempts, 1);
      assert.strictEqual(out.status, 'NON_RETRYABLE');
      assert.strictEqual(recoverCalled, false);
    });

    await test('9. Phase-level retries default to 0 on orchestrators and CLI filters resolve subsets', async () => {
      const base = new RegressionOrchestrator();
      assert.strictEqual(base.options.maxRetriesPerPhase, 0);

      const { orch } = runner.buildUnifiedOrchestrator({ requiresSession: false });
      assert.strictEqual(orch.options.maxRetriesPerPhase, 0);
      assert.strictEqual(orch.phases.get('DEMO-PHASE-01').maxRetries, 0);

      const parsed = runner.parseCliArgs(['--only-scenario=SYNC-001,MUT-002']);
      assert.deepStrictEqual(parsed.scenarios, ['SYNC-001', 'MUT-002']);

      const tmpRep = path.join(os.tmpdir(), `hdqa-rerun-${Date.now()}.json`);
      try {
        fs.writeFileSync(tmpRep, JSON.stringify({
          scenarios: {
            'AUTH-001': { status: 'PASS' },
            'SYNC-001': { status: 'FAILED' },
            'MUT-002': { status: 'BLOCKED' }
          }
        }), 'utf8');
        const res = runner.resolveFailedScenariosFromReport(tmpRep);
        assert.deepStrictEqual(res.scenarioIds, ['SYNC-001', 'MUT-002']);
      } finally {
        if (fs.existsSync(tmpRep)) fs.unlinkSync(tmpRep);
      }
    });

    await test('10. Infra recovery relaunches once and redactSecrets strips runtime secrets', async () => {
      const synthSecret = crypto.randomBytes(12).toString('hex');
      let relaunches = 0;
      let attempts = 0;
      const exec = new fw.ScenarioExecutor({
        maxAttempts: 3,
        knownSecrets: [synthSecret],
        normalizeFn: async () => [],
        captureFailureFn: async () => null,
        checkProcStateFn: async () => ({ procCount: 0, portListening: false }),
        recoverInfraFn: async () => { relaunches++; return { relaunched: true, reconnected: true }; }
      });
      const out = await exec.runScenario({}, { phaseId: 'P1', id: 'INFRA-01', retrySafety: 'SAFE' }, async () => {
        attempts++;
        if (attempts === 1) throw new Error(`Target closed while handling ${synthSecret}`);
        return { verdict: 'PASS' };
      });
      assert.strictEqual(relaunches, 1);
      assert.strictEqual(exec.infraMetrics.appRelaunches, 1);
      assert.strictEqual(out.status, 'RECOVERED');
      const json = JSON.stringify(out);
      assert.ok(!json.includes(synthSecret));
      assert.ok(json.includes('[REDACTED]'));
      assert.strictEqual(redactSecrets(`leak=${synthSecret}`, [synthSecret]), 'leak=[REDACTED]');
    });

    await test('11. AUTH_REJECTED zero-retry, per-account lockout guard & raceLoginOutcome TIMEOUT/ALERT/SIDEBAR', async () => {
      const orch = new RegressionOrchestrator();
      assert.strictEqual(orch.classifyFailure({ id: 'P1' }, new Error('AUTH_REJECTED: invalid')), FailureClassification.ENVIRONMENT_FAILURE);

      const ctx = { runId: `LOCK-${Date.now()}` };
      fw.resetAuthLockoutState(ctx);
      const dummyVal = crypto.randomBytes(8).toString('hex');
      try {
        fw.markAuthRejected('qa-primary@example.test', 'Wrong Password. Please try again.', ctx);
        let filled = false;
        let clicked = false;
        const mkLoc = () => {
          const obj = {
            first: () => obj,
            waitFor: async () => {},
            innerText: async () => '',
            inputValue: async () => '',
            getAttribute: async () => null,
            fill: async () => { filled = true; },
            click: async () => { clicked = true; },
            isVisible: async () => false
          };
          return obj;
        };
        const mockPage = { isClosed: () => false, locator: mkLoc, waitForSelector: async () => {} };
        const shell = new fw.components.AppShell();
        shell.waitOverlaysGone = async () => {};
        shell.dismissPopups = async () => {};
        shell.getActiveUser = async () => '';

        await assert.rejects(
          () => shell.ensureLoggedInAccount({ ...ctx, getActivePage: () => mockPage, refreshActivePage: async () => mockPage }, { email: 'qa-primary@example.test', password: dummyVal }),
          /AUTH_REJECTED/
        );
        assert.strictEqual(filled, false);
        assert.strictEqual(clicked, false);

        // Per-account isolation: secondary account must NOT be blocked when primary was rejected
        fw.assertCanAttemptLogin('qa-secondary@example.test', ctx);

        const makeRacePage = ({ alert = '', sidebar = false } = {}) => ({
          isClosed: () => false,
          locator: sel => ({
            first: () => ({
              innerText: async () => (sel.includes('alert') ? alert : ''),
              isVisible: async () => (sel.includes('sidebar') ? sidebar : false)
            })
          })
        });
        const tOut = await fw.raceLoginOutcome(ctx, makeRacePage(), { timeoutMs: 70, pollMs: 20 });
        assert.strictEqual(tOut.outcome, 'TIMEOUT');
        assert.strictEqual(tOut.isAuthRejection, false);

        const aOut = await fw.raceLoginOutcome(ctx, makeRacePage({ alert: 'Wrong Password. Please try again.' }), { timeoutMs: 150, pollMs: 20 });
        assert.strictEqual(aOut.outcome, 'ALERT');
        assert.strictEqual(aOut.isAuthRejection, true);

        const sOut = await fw.raceLoginOutcome(ctx, makeRacePage({ sidebar: true }), { timeoutMs: 150, pollMs: 20 });
        assert.strictEqual(sOut.outcome, 'SIDEBAR');
      } finally {
        fw.resetAuthLockoutState(ctx);
      }
    });

    await test('12. NON_RETRYABLE summary promotes unified phase status & blocks downstream phases cleanly', async () => {
      const sum = fw.computePhaseSummary({
        'AUTH-001': { status: 'PASS', verdict: 'PASS' },
        'AUTH-002': { status: 'NON_RETRYABLE', verdict: 'NON_RETRYABLE' }
      });
      assert.strictEqual(sum.overallVerdict, 'NON_RETRYABLE');

      const { orch, order, phaseOutcomes } = runner.buildUnifiedOrchestrator({
        requiresSession: false,
        phaseOverrides: {
          'DEMO-PHASE-01': async () => ({ summary: sum }),
          'DEMO-PHASE-02': async () => ({ summary: { overallVerdict: 'PASS' } }),
          'DEMO-PHASE-03': async () => ({ summary: { overallVerdict: 'PASS' } })
        }
      });
      const rep = await orch.runSuite({ runId: 'SUM-NR-CHECK' });
      const unified = runner.summarizeUnifiedReport('SUM-NR-CHECK', order, rep, phaseOutcomes, 5);
      assert.strictEqual(unified.phases['DEMO-PHASE-01'].verdict, 'NON_RETRYABLE');
      assert.strictEqual(unified.phases['DEMO-PHASE-02'].status, 'BLOCKED');
      assert.strictEqual(unified.phases['DEMO-PHASE-03'].status, 'BLOCKED');
    });
  } finally {
    if (fs.existsSync(tmpState)) fs.unlinkSync(tmpState);
    if (prevRunId === undefined) delete process.env.QA_RUN_ID;
    else process.env.QA_RUN_ID = prevRunId;
  }

  const passed = results.filter(r => r.status === 'PASS').length;
  const failed = results.filter(r => r.status === 'FAIL').length;
  console.log(`\nUNIT TEST SUMMARY: ${passed}/${results.length} PASS, ${failed} FAIL`);
  if (failed > 0) process.exit(1);
}

runAll().catch(err => {
  console.error('[FATAL]', err);
  process.exit(1);
});
