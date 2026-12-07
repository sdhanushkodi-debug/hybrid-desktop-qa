'use strict';
/**
 * Demo Runner Entrypoint (`npm run demo`)
 *
 * 1. Generates ephemeral runtime credentials (zero literal passwords in repo).
 * 2. Starts the self-contained local demo-app HTTP server.
 * 3. Launches headless Chromium with `--remote-debugging-port` and attaches over CDP
 *    via SessionManager inside `runner.runUnifiedSuite()`.
 * 4. Verifies expected PASS / RECOVERED / NON_RETRYABLE / BLOCKED / AUTH_REJECTED
 *    counts and prints the outcome table.
 */

const crypto = require('crypto');
const net = require('net');
const path = require('path');
const { chromium } = require('playwright');

const { startDemoServer } = require('../demo-app/server');
const { runUnifiedSuite } = require('../src/runner');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function main() {
  // Ephemeral runtime secrets — never stored in code or disk configs
  const pwA = crypto.randomBytes(16).toString('hex');
  const pwB = crypto.randomBytes(16).toString('hex');
  const badPwB = crypto.randomBytes(16).toString('hex');

  process.env.QA_EMAIL_A = 'qa-primary@example.test';
  process.env.QA_EMAIL_B = 'qa-secondary@example.test';
  process.env.QA_PASSWORD_A = pwA;
  process.env.QA_PASSWORD_B = pwB;
  process.env.QA_DEMO_BAD_PASSWORD_B = badPwB;

  const cdpPort = await getFreePort();
  process.env.QA_CDP_HOST = '127.0.0.1';
  process.env.QA_CDP_PORT = String(cdpPort);

  const demoSrv = await startDemoServer({
    accounts: {
      'qa-primary@example.test': pwA,
      'qa-secondary@example.test': pwB
    }
  });
  process.env.QA_BASE_URL = demoSrv.baseUrl;

  const browser = await chromium.launch({
    headless: true,
    args: [`--remote-debugging-port=${cdpPort}`]
  });

  try {
    const ctx = browser.contexts()[0] || await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(demoSrv.baseUrl, { waitUntil: 'domcontentloaded' });

    const rep = await runUnifiedSuite({
      configPath: path.resolve(__dirname, '../config/suite.example.json'),
      coldLaunch: false
    });

    const expectedByScenario = {
      'AUTH-001': 'PASS',
      'PAGE-001': 'PASS',
      'SYNC-001': 'RECOVERED',
      'MUT-001': 'NON_RETRYABLE',
      'MUT-002': 'BLOCKED',
      'AUTH-002': 'NON_RETRYABLE',
      'AUTH-003': 'NON_RETRYABLE'
    };

    const metrics = demoSrv.getMetrics();
    const scenarios = Object.values(rep.scenarios || {});
    const rows = scenarios.map(s => {
      const id = s.scenarioId || s.id;
      const expected = expectedByScenario[id] || 'UNKNOWN';
      const actual = s.status;
      const match = actual === expected;
      return { id, name: s.name, expected, actual, attempts: s.attempts, blockedBy: s.blockedBy, match };
    });

    const counts = {
      PASS: scenarios.filter(s => s.status === 'PASS').length,
      RECOVERED: scenarios.filter(s => s.status === 'RECOVERED').length,
      NON_RETRYABLE: scenarios.filter(s => s.status === 'NON_RETRYABLE').length,
      BLOCKED: scenarios.filter(s => s.status === 'BLOCKED').length,
      AUTH_REJECTED: scenarios.filter(s => String(s.finalError || '').includes('AUTH_REJECTED')).length
    };

    console.log('\n=================================================================================');
    console.log('HYBRID DESKTOP QA — LIVE CDP DEMO OUTCOME TABLE');
    console.log('=================================================================================');
    console.log('Scenario  | Expected      | Actual        | Attempts | Match    | Description');
    console.log('----------+---------------+---------------+----------+----------+------------------------');
    for (const r of rows) {
      console.log(
        `${r.id.padEnd(9)} | ${r.expected.padEnd(13)} | ${String(r.actual).padEnd(13)} | ${String(r.attempts).padEnd(8)} | ${(r.match ? 'MATCH' : 'MISMATCH').padEnd(8)} | ${r.name}${r.blockedBy ? ` [blockedBy=${r.blockedBy}]` : ''}`
      );
    }
    console.log('---------------------------------------------------------------------------------');
    console.log(`COUNTS: PASS=${counts.PASS} | RECOVERED=${counts.RECOVERED} | NON_RETRYABLE=${counts.NON_RETRYABLE} | BLOCKED=${counts.BLOCKED} | AUTH_REJECTED=${counts.AUTH_REJECTED}`);
    console.log(`SERVER VERIFICATION: auditDispatchCount=${metrics.auditDispatchCount} (expected 1), secondaryLoginHttpPosts=${metrics.authAttemptsByEmail['qa-secondary@example.test'] || 0} (expected 1)`);

    const everyScenarioMatched = rows.length === Object.keys(expectedByScenario).length && rows.every(r => r.match);
    const serverInvariantsOk = (
      counts.PASS === 2 &&
      counts.RECOVERED === 1 &&
      counts.NON_RETRYABLE === 3 &&
      counts.BLOCKED === 1 &&
      counts.AUTH_REJECTED === 2 &&
      metrics.auditDispatchCount === 1 &&
      (metrics.authAttemptsByEmail['qa-secondary@example.test'] || 0) === 1
    );
    const allMatched = everyScenarioMatched && serverInvariantsOk;
    if (allMatched) {
      console.log('ALL OUTCOMES MATCH EXPECTATIONS');
    } else {
      console.log('OUTCOME VERIFICATION FAILED (mismatch detected)');
    }
    console.log('=================================================================================\n');

    if (!allMatched) {
      throw new Error(`Demo showcase expectation check failed: rows=${JSON.stringify(rows)}, metrics=${JSON.stringify(metrics)}`);
    }
  } finally {
    await browser.close().catch(() => {});
    await demoSrv.close().catch(() => {});
    delete process.env.QA_PASSWORD_A;
    delete process.env.QA_PASSWORD_B;
    delete process.env.QA_DEMO_BAD_PASSWORD_B;
  }
}

main().catch(err => {
  console.error('[DEMO ERROR]', err.message);
  process.exit(1);
});
