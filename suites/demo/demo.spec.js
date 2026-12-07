'use strict';
/**
 * Runnable Demo Suite (Playwright over CDP against demo-app/server.js)
 *
 * Demonstrates:
 *  - AUTH-001 (PASS): CDP attach + positive login + 30s sidebar/alert race
 *  - PAGE-001 (PASS): Window replacement/recycle + SessionManager page reacquisition
 *  - SYNC-001 (RECOVERED): Transient first-attempt failure recovered on retry
 *  - MUT-001  (NON_RETRYABLE): State-mutating step aborted cleanly with 0 retries
 *  - MUT-002  (BLOCKED): dependsOn cascade when MUT-001 finishes NON_RETRYABLE
 *  - AUTH-002 (NON_RETRYABLE / AUTH_REJECTED): Positive login wrong-password rejection (0 retries, ENVIRONMENT_FAILURE)
 *  - AUTH-003 (NON_RETRYABLE / AUTH_REJECTED): Subsequent login attempt blocked by run-level authGuard before submit
 */

const config = require('../../src/core/config');
const suiteConfig = require('../../config/suite.example.json');
const DEMO_SEL = suiteConfig.selectors.demo;
const { pollUntil, sleep } = require('../../src/core/file-utils');
const {
  createPhaseScenarioRunner,
  computePhaseSummary,
  authGuard
} = require('../../src/framework');

const SCENARIOS = [
  { id: 'AUTH-001', phaseId: 'DEMO-PHASE-01', name: 'CDP Positive Login & Sidebar Race', retrySafety: 'SAFE', dependsOn: [] },
  { id: 'PAGE-001', phaseId: 'DEMO-PHASE-01', name: 'Recycled Window Target Reacquisition', retrySafety: 'SAFE', dependsOn: ['AUTH-001'] },
  { id: 'SYNC-001', phaseId: 'DEMO-PHASE-01', name: 'Transient Error Retry & Recovery', retrySafety: 'SAFE', dependsOn: ['AUTH-001'] },
  { id: 'MUT-001', phaseId: 'DEMO-PHASE-02', name: 'Non-Retryable State-Mutating Operation', retrySafety: 'NON_RETRYABLE_AFTER_MUTATION', dependsOn: [] },
  { id: 'MUT-002', phaseId: 'DEMO-PHASE-02', name: 'Downstream Verification Blocked by Mutation Failure', retrySafety: 'SAFE', dependsOn: ['MUT-001'] },
  { id: 'AUTH-002', phaseId: 'DEMO-PHASE-03', name: 'Rejected Positive Login Stops With 0 Retries', retrySafety: 'SAFE', dependsOn: [] },
  { id: 'AUTH-003', phaseId: 'DEMO-PHASE-03', name: 'Lockout Guard Blocks Subsequent Submission', retrySafety: 'SAFE', dependsOn: [] }
];

async function runDemoPhase1({ ctx, scenarioFilter, excludeScenarios }) {
  const runScenario = createPhaseScenarioRunner(ctx, 'DEMO-PHASE-01', { scenarioFilter, excludeScenarios });
  const scenarios = {};

  scenarios['AUTH-001'] = await runScenario(
    { id: 'AUTH-001', name: SCENARIOS[0].name, retrySafety: 'SAFE' },
    async () => {
      const page = await ctx.shell.ensureLoggedInAccount(ctx, config.accounts.A);
      const user = await ctx.shell.getActiveUser(page);
      if (!user || user.toLowerCase() !== config.accounts.A.email.toLowerCase()) {
        throw new Error(`Expected active user ${config.accounts.A.email}, got "${user}"`);
      }
      return { verdict: 'PASS', activeUser: user };
    }
  );

  scenarios['PAGE-001'] = await runScenario(
    { id: 'PAGE-001', name: SCENARIOS[1].name, retrySafety: 'SAFE', dependsOn: ['AUTH-001'] },
    async () => {
      const oldPage = ctx.getActivePage();
      await oldPage.locator(DEMO_SEL.recycleWindowBtn).click();
      await sleep(350);
      const newPage = await ctx.refreshActivePage(15000, true);
      if (newPage === oldPage && !oldPage.isClosed()) {
        throw new Error('Expected recycled window to replace previous page handle');
      }
      const badge = await newPage.locator(DEMO_SEL.recycleBadge).innerText();
      if (!badge.includes('RECYCLED_SESSION_ACTIVE')) {
        throw new Error(`Expected RECYCLED_SESSION_ACTIVE badge, got "${badge}"`);
      }
      return { verdict: 'PASS', reacquiredUrl: newPage.url(), badge };
    }
  );

  scenarios['SYNC-001'] = await runScenario(
    { id: 'SYNC-001', name: SCENARIOS[2].name, retrySafety: 'SAFE', dependsOn: ['AUTH-001'] },
    async () => {
      const page = ctx.getActivePage() || await ctx.refreshActivePage(10000);
      await page.locator(DEMO_SEL.syncItemBtn).click();
      const statusText = await pollUntil(async () => {
        const txt = await page.locator(DEMO_SEL.opStatus).innerText().catch(() => '');
        return txt.includes('{') ? txt : false;
      }, { timeout: 5000, interval: 150 });
      const parsed = statusText ? JSON.parse(statusText) : { ok: false };
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Sync failed');
      }
      return { verdict: 'PASS', syncAttempt: parsed.attempt };
    }
  );

  const summary = computePhaseSummary(scenarios);
  return { phase: 'DEMO-PHASE-01', summary, scenarios };
}

async function runDemoPhase2({ ctx, scenarioFilter, excludeScenarios }) {
  const runScenario = createPhaseScenarioRunner(ctx, 'DEMO-PHASE-02', { scenarioFilter, excludeScenarios });
  const scenarios = {};

  scenarios['MUT-001'] = await runScenario(
    {
      id: 'MUT-001',
      name: SCENARIOS[3].name,
      retrySafety: 'NON_RETRYABLE_AFTER_MUTATION',
      nonRetryableClassification: 'APPLICATION_DEFECT',
      isNonRetryableError: out => Boolean(out?.mutationCommitted)
    },
    async () => {
      const page = ctx.getActivePage() || await ctx.refreshActivePage(10000);
      await page.locator(DEMO_SEL.dispatchAuditBtn).click();
      const txt = await pollUntil(async () => {
        const raw = await page.locator(DEMO_SEL.opStatus).innerText().catch(() => '');
        return raw.includes('committed') ? raw : false;
      }, { timeout: 5000, interval: 150 });
      const parsed = txt ? JSON.parse(txt) : { committed: false };
      return {
        verdict: 'FAIL',
        mutationCommitted: Boolean(parsed.committed),
        errorDetails: 'Post-commit audit receipt check failed (cannot retry without duplicate dispatch)'
      };
    }
  );

  scenarios['MUT-002'] = await runScenario(
    { id: 'MUT-002', name: SCENARIOS[4].name, retrySafety: 'SAFE', dependsOn: ['MUT-001'] },
    async () => ({ verdict: 'PASS' })
  );

  const summary = computePhaseSummary(scenarios);
  return { phase: 'DEMO-PHASE-02', summary, scenarios };
}

async function runDemoPhase3({ ctx, scenarioFilter, excludeScenarios }) {
  const runScenario = createPhaseScenarioRunner(ctx, 'DEMO-PHASE-03', { scenarioFilter, excludeScenarios });
  const scenarios = {};

  const secondaryWithBadRuntimePassword = {
    email: config.accounts.B.email,
    password: process.env.QA_DEMO_BAD_PASSWORD_B || 'mismatched-runtime-demo-token'
  };

  scenarios['AUTH-002'] = await runScenario(
    {
      id: 'AUTH-002',
      name: SCENARIOS[5].name,
      retrySafety: 'SAFE',
      nonRetryableClassification: 'ENVIRONMENT_FAILURE',
      isNonRetryableError: (out, err) => Boolean(out?.authRejected || err?.authRejected)
    },
    async () => {
      await ctx.shell.ensureLoggedInAccount(ctx, secondaryWithBadRuntimePassword);
      return { verdict: 'PASS' };
    }
  );

  scenarios['AUTH-003'] = await runScenario(
    {
      id: 'AUTH-003',
      name: SCENARIOS[6].name,
      retrySafety: 'SAFE',
      nonRetryableClassification: 'ENVIRONMENT_FAILURE',
      isNonRetryableError: (out, err) => Boolean(out?.authRejected || err?.authRejected)
    },
    async () => {
      // Attempt second login for the same rejected account: authGuard must throw before filling or clicking!
      await ctx.shell.ensureLoggedInAccount(ctx, secondaryWithBadRuntimePassword);
      return { verdict: 'PASS' };
    }
  );

  const summary = computePhaseSummary(scenarios);
  const authRejectedCount = Object.values(scenarios).filter(s => authGuard.isAuthRejectionText(s?.finalError) || String(s?.finalError || '').includes('AUTH_REJECTED')).length;
  return { phase: 'DEMO-PHASE-03', summary, authRejectedCount, scenarios };
}

function registerDemoPhase1(reg) {
  reg.define('demoAuthAndRecovery', SCENARIOS[0].name, async (ctx = {}) => runDemoPhase1({ ctx }), {
    ids: ['AUTH-001', 'PAGE-001', 'SYNC-001']
  });
}
function registerDemoPhase2(reg) {
  reg.define('demoMutationCascade', SCENARIOS[3].name, async (ctx = {}) => runDemoPhase2({ ctx }), {
    ids: ['MUT-001', 'MUT-002']
  });
}
function registerDemoPhase3(reg) {
  reg.define('demoAuthLockoutGuard', SCENARIOS[5].name, async (ctx = {}) => runDemoPhase3({ ctx }), {
    ids: ['AUTH-002', 'AUTH-003']
  });
}

module.exports = {
  SCENARIOS,
  registerDemoPhase1,
  runDemoPhase1,
  registerDemoPhase2,
  runDemoPhase2,
  registerDemoPhase3,
  runDemoPhase3
};
