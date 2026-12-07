'use strict';
/**
 * Bounded & Observable CDP Session Manager
 * Attaches to Chromium or WebView2 via CDP, handles SPA/page replacement
 * (frame detachments / recycled windows), and reacquires live page targets.
 */

let chromium;
try {
  chromium = require('playwright').chromium;
} catch (_) {
  // Optional in offline unit tests where browser is mocked
}

class SessionManager {
  constructor(cdpUrl = 'http://127.0.0.1:9223', options = {}) {
    this.cdpUrl = cdpUrl;
    this.browser = null;
    this.currentPage = null;
    this.options = {
      connectTimeoutMs: 15000,
      reacquireTimeoutMs: 15000,
      pollIntervalMs: 300,
      targetUrlRegex: options.targetUrlRegex || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i,
      ignoreSelector: options.ignoreSelector || null,
      ...options
    };
  }

  setChromium(customChromium) {
    chromium = customChromium;
  }

  async connect() {
    if (!chromium) {
      throw new Error('Playwright chromium runtime not available for CDP attachment.');
    }
    this.browser = await chromium.connectOverCDP(this.cdpUrl, {
      timeout: this.options.connectTimeoutMs
    });
    const page = await this.refreshActivePage(this.options.connectTimeoutMs, false);
    if (!page) {
      throw new Error(`No matching target page found over CDP at ${this.cdpUrl}`);
    }
    return page;
  }

  getActivePage() {
    if (!this.currentPage) return null;
    if (typeof this.currentPage.isClosed === 'function' && this.currentPage.isClosed()) {
      return null;
    }
    return this.currentPage;
  }

  async acquireCandidateFromBrowser(browser) {
    if (!browser || (typeof browser.isConnected === 'function' && !browser.isConnected())) {
      return null;
    }
    const contexts = typeof browser.contexts === 'function' ? browser.contexts() : [];
    const fallbackPages = [];
    for (const ctx of contexts) {
      const pages = typeof ctx.pages === 'function' ? ctx.pages() : [];
      for (const page of pages) {
        if (!page || (typeof page.isClosed === 'function' && page.isClosed())) continue;
        const url = typeof page.url === 'function' ? page.url() : '';
        if (this.options.targetUrlRegex.test(url)) {
          if (this.options.ignoreSelector && typeof page.evaluate === 'function') {
            const ignored = await page.evaluate(
              sel => Boolean(document.querySelector(sel)),
              this.options.ignoreSelector
            ).catch(() => false);
            if (ignored) continue;
          }
          fallbackPages.push(page);
        }
      }
    }
    // Prefer the most recently opened live matching target when pages are replaced/recycled.
    return fallbackPages.length > 0 ? fallbackPages[fallbackPages.length - 1] : null;
  }

  /**
   * Re-acquire a live page handle after navigation, page close/replacement,
   * or execution-context destruction.
   */
  async refreshActivePage(timeoutMs = this.options.reacquireTimeoutMs, forceReacquire = false) {
    if (!forceReacquire) {
      const existing = this.getActivePage();
      if (existing) return existing;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.browser || (typeof this.browser.isConnected === 'function' && !this.browser.isConnected())) {
        try {
          if (!chromium) throw new Error('Playwright chromium missing');
          this.browser = await chromium.connectOverCDP(this.cdpUrl, { timeout: 5000 });
        } catch (_) {
          // Wait briefly and retry attach until timeout
        }
      }
      const candidate = await this.acquireCandidateFromBrowser(this.browser);
      if (candidate) {
        this.currentPage = candidate;
        return candidate;
      }
      await new Promise(r => setTimeout(r, this.options.pollIntervalMs));
    }

    throw new Error(`Failed to resolve active page over CDP within ${timeoutMs}ms (${this.cdpUrl})`);
  }

  async detach() {
    this.currentPage = null;
    if (this.browser && typeof this.browser.close === 'function') {
      try {
        await this.browser.close();
      } catch (_) {}
    }
    this.browser = null;
  }
}

module.exports = { SessionManager };
