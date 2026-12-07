'use strict';
/**
 * Run-Level Authentication Lockout Guard & Login Outcome Race
 *
 * 1. Tracks per-account positive-login rejections (`AUTH_REJECTED`) per runId.
 *    Once an account fails positive auth, any subsequent attempt for that account
 *    in the same run throws AUTH_REJECTED before touching password/submit controls.
 * 2. Races sidebar mounting vs login error alert over a single 30s timeout budget;
 *    returns TIMEOUT if neither appears (never misclassified as auth rejection).
 */

const suiteConfig = require('../../config/suite.example.json');

const AUTH_REJECTION_RE = /wrong password|incorrect password|invalid password|incorrect credentials|invalid credentials/i;
const DEFAULT_SIDEBAR_SELECTOR = suiteConfig.selectors.shell.navLinks;
const DEFAULT_ALERT_SELECTOR = suiteConfig.selectors.auth.loginAlert;

const rejectionsByRun = new Map();

function normalizeEmailKey(email) {
  return String(email || '').trim().toLowerCase();
}

function getRunKey(ctx = null) {
  return String(ctx?.runId || process.env.QA_RUN_ID || '__DEFAULT_RUN__');
}

function getRunMap(ctx = null) {
  const key = getRunKey(ctx);
  if (!rejectionsByRun.has(key)) rejectionsByRun.set(key, new Map());
  return rejectionsByRun.get(key);
}

function isAuthRejectionText(text) {
  return AUTH_REJECTION_RE.test(String(text || ''));
}

function createAuthRejectedError(email, reason) {
  const err = new Error(`AUTH_REJECTED: Positive login rejected for ${email || 'account'} (${reason || 'Invalid credentials'})`);
  err.authRejected = true;
  err.classification = 'ENVIRONMENT_FAILURE';
  return err;
}

function resetAuthLockoutState(ctx = null) {
  if (ctx === '*') {
    rejectionsByRun.clear();
    return;
  }
  rejectionsByRun.delete(getRunKey(ctx));
  if (ctx && ctx._authRejectedAccounts instanceof Map) {
    ctx._authRejectedAccounts.clear();
  }
}

function markAuthRejected(email, reason, ctx = null) {
  const eKey = normalizeEmailKey(email);
  if (!eKey) return null;
  const entry = {
    email: String(email || '').trim(),
    reason: String(reason || 'Invalid credentials').trim(),
    timestamp: new Date().toISOString()
  };
  getRunMap(ctx).set(eKey, entry);
  if (ctx && typeof ctx === 'object') {
    if (!(ctx._authRejectedAccounts instanceof Map)) {
      ctx._authRejectedAccounts = new Map();
    }
    ctx._authRejectedAccounts.set(eKey, entry);
  }
  return entry;
}

function getAuthRejection(email, ctx = null) {
  const eKey = normalizeEmailKey(email);
  if (!eKey) return null;
  if (ctx && ctx._authRejectedAccounts instanceof Map && ctx._authRejectedAccounts.has(eKey)) {
    return ctx._authRejectedAccounts.get(eKey);
  }
  const runMap = getRunMap(ctx);
  return runMap.has(eKey) ? runMap.get(eKey) : null;
}

function hasAnyAuthRejection(ctx = null) {
  if (ctx && ctx._authRejectedAccounts instanceof Map && ctx._authRejectedAccounts.size > 0) return true;
  return getRunMap(ctx).size > 0;
}

function getFirstAuthRejection(ctx = null) {
  if (ctx && ctx._authRejectedAccounts instanceof Map && ctx._authRejectedAccounts.size > 0) {
    return Array.from(ctx._authRejectedAccounts.values())[0];
  }
  const runMap = getRunMap(ctx);
  return runMap.size > 0 ? Array.from(runMap.values())[0] : null;
}

function assertCanAttemptLogin(email, ctx = null) {
  const prior = getAuthRejection(email, ctx);
  if (prior) {
    throw createAuthRejectedError(prior.email || email, `already rejected earlier in this run: ${prior.reason}`);
  }
}

async function raceLoginOutcome(ctx, page, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 30000;
  const pollMs = Number.isFinite(opts.pollMs) ? opts.pollMs : 250;
  const sidebarSelector = opts.sidebarSelector || DEFAULT_SIDEBAR_SELECTOR;
  const alertSelector = opts.alertSelector || DEFAULT_ALERT_SELECTOR;
  const deadline = Date.now() + timeoutMs;

  let curPage = page;
  while (true) {
    if ((!curPage || (typeof curPage.isClosed === 'function' && curPage.isClosed())) && ctx) {
      curPage = (ctx.getActivePage && ctx.getActivePage()) ||
        (ctx.refreshActivePage && await ctx.refreshActivePage(3000, false).catch(() => null));
    }

    if (curPage && !(typeof curPage.isClosed === 'function' && curPage.isClosed())) {
      const alertText = await curPage.locator(alertSelector).first()
        .innerText({ timeout: 200 })
        .then(t => t.trim().replace(/\s+/g, ' '))
        .catch(() => '');
      if (alertText) {
        return {
          outcome: 'ALERT',
          alertText,
          isAuthRejection: isAuthRejectionText(alertText),
          page: curPage
        };
      }

      const sidebarVisible = await curPage.locator(sidebarSelector).first().isVisible().catch(() => false);
      if (sidebarVisible) {
        return {
          outcome: 'SIDEBAR',
          alertText: '',
          isAuthRejection: false,
          page: curPage
        };
      }
    }

    if (Date.now() >= deadline) {
      return {
        outcome: 'TIMEOUT',
        alertText: '',
        isAuthRejection: false,
        page: curPage
      };
    }

    await new Promise(r => setTimeout(r, Math.min(pollMs, Math.max(50, deadline - Date.now()))));
    if (ctx && typeof ctx.getActivePage === 'function') {
      const latest = ctx.getActivePage();
      if (latest && !(typeof latest.isClosed === 'function' && latest.isClosed())) {
        curPage = latest;
      }
    }
  }
}

module.exports = {
  AUTH_REJECTION_RE,
  isAuthRejectionText,
  createAuthRejectedError,
  resetAuthLockoutState,
  markAuthRejected,
  getAuthRejection,
  hasAnyAuthRejection,
  getFirstAuthRejection,
  assertCanAttemptLogin,
  raceLoginOutcome
};
