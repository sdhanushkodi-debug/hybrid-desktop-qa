'use strict';
/**
 * BasePage — Shared Page Object Base Class
 */
const { AppShell } = require('./app-shell');

class BasePage {
  constructor(page, { selectorOverrides = null } = {}) {
    this.page = page;
    this.shell = new AppShell(selectorOverrides);
    this.sel = this.shell.sel;
  }

  async openRoute(route, readySelector) {
    await this.shell.navTo(this.page, route, readySelector);
    await this.shell.waitOverlaysGone(this.page, 30000);
  }

  async toasts(dismiss = false) {
    return this.shell.collectToasts(this.page, dismiss);
  }
}

module.exports = { BasePage };
