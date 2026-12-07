'use strict';
/**
 * Shared Application Shell Component
 * Encapsulates navigation, overlays, popup/modal dismissal, toast collection,
 * and positive authentication guarded by `authGuard`.
 */
const authGuard = require('./auth-guard');
const suiteConfig = require('../../config/suite.example.json');

const DEFAULT_SELECTORS = suiteConfig.selectors;

function mergeSelectors(overrides) {
  if (!overrides || typeof overrides !== 'object') return DEFAULT_SELECTORS;
  return {
    auth: { ...DEFAULT_SELECTORS.auth, ...(overrides.auth || {}) },
    shell: { ...DEFAULT_SELECTORS.shell, ...(overrides.shell || {}) }
  };
}

function sameEmail(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
}

class AppShell {
  constructor(selectorOverrides = null) {
    this.sel = mergeSelectors(selectorOverrides);
  }

  async waitOverlaysGone(page, timeoutMs = 30000) {
    if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return;
    await page.waitForSelector(this.sel.shell.fullpageLoader, { state: 'detached', timeout: timeoutMs }).catch(() => {});
  }

  async dismissPopups(page) {
    if (!page || (typeof page.isClosed === 'function' && page.isClosed())) return;
    for (const sel of this.sel.shell.modalClosers || []) {
      const btn = page.locator(sel).first();
      if (await btn.isVisible({ timeout: 150 }).catch(() => false)) {
        await btn.click({ force: true }).catch(() => {});
      }
    }
  }

  async navTo(page, route, readySelector) {
    await this.dismissPopups(page);
    const origin = new URL(page.url()).origin;
    const cleanRoute = route.startsWith('/') ? route : `/${route}`;
    await page.goto(`${origin}${cleanRoute}`, { waitUntil: 'domcontentloaded' });
    if (readySelector) {
      await page.locator(readySelector).first().waitFor({ state: 'visible', timeout: 15000 });
    }
    await this.dismissPopups(page);
  }

  async getActiveUser(page) {
    const loc = page.locator(this.sel.shell.userName).first();
    if (!(await loc.isVisible({ timeout: 500 }).catch(() => false))) return '';
    return (await loc.innerText().catch(() => '')).trim();
  }

  async collectToasts(page, dismiss = false) {
    const captured = await page.evaluate(
      sel => Array.from(document.querySelectorAll(sel)).map(e => (e.innerText || '').trim()).filter(Boolean),
      this.sel.shell.toastItems
    ).catch(() => []);

    if (dismiss && captured.length) {
      const btns = page.locator(this.sel.shell.toastCloseButtons);
      const count = await btns.count().catch(() => 0);
      for (let i = count - 1; i >= 0; i--) {
        await btns.nth(i).click().catch(() => {});
      }
    }
    return captured;
  }

  /**
   * Positive login helper:
   * - Never runs if `targetAccount.email` already triggered AUTH_REJECTED in this run.
   * - Races authenticated sidebar vs login rejection banner over 30s.
   */
  async ensureLoggedInAccount(ctx, targetAccount, { timeoutMs = 30000 } = {}) {
    let page = ctx.getActivePage ? (ctx.getActivePage() || await ctx.refreshActivePage(15000)) : ctx.page;
    await this.waitOverlaysGone(page, timeoutMs);
    await this.dismissPopups(page);

    const active = await this.getActiveUser(page).catch(() => '');
    if (active && sameEmail(active, targetAccount.email)) {
      return page;
    }

    // Check run-level lockout guard BEFORE signing out any other session or filling credentials
    authGuard.assertCanAttemptLogin(targetAccount.email, ctx);

    if (active && !sameEmail(active, targetAccount.email)) {
      const signOutBtn = page.locator(this.sel.shell.signOutButton).first();
      await signOutBtn.waitFor({ state: 'visible', timeout: 8000 });
      await signOutBtn.click();
      await page.locator(this.sel.auth.passwordInput).first().waitFor({ state: 'visible', timeout: 15000 });
    }

    const emailBox = page.locator(this.sel.auth.emailInput).first();
    if (await emailBox.isVisible({ timeout: 500 }).catch(() => false)) {
      const ro = await emailBox.getAttribute('readonly').catch(() => null);
      if (ro === null) {
        await emailBox.fill(targetAccount.email);
      }
    }

    const pwBox = page.locator(this.sel.auth.passwordInput).first();
    await pwBox.waitFor({ state: 'visible', timeout: 20000 });
    await pwBox.fill(targetAccount.password);
    await page.locator(this.sel.auth.submitButton).first().click();

    const outcome = await authGuard.raceLoginOutcome(ctx, page, {
      timeoutMs,
      sidebarSelector: this.sel.shell.navLinks,
      alertSelector: this.sel.auth.loginAlert
    });
    page = outcome.page || page;

    if (outcome.outcome === 'ALERT') {
      if (outcome.isAuthRejection) {
        authGuard.markAuthRejected(targetAccount.email, outcome.alertText, ctx);
        throw authGuard.createAuthRejectedError(targetAccount.email, outcome.alertText);
      }
      throw new Error(`Login rejected with alert: ${outcome.alertText}`);
    }
    if (outcome.outcome === 'TIMEOUT') {
      throw new Error(`TIMEOUT: Neither sidebar nor login alert appeared within ${timeoutMs}ms after login submit for ${targetAccount.email}`);
    }

    await this.waitOverlaysGone(page, timeoutMs);
    await this.dismissPopups(page);
    return page;
  }
}

module.exports = { AppShell, DEFAULT_SELECTORS, sameEmail };
