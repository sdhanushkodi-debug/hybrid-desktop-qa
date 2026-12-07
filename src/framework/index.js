'use strict';
/**
 * Hybrid Desktop QA Framework Facade
 */
const { AppShell, DEFAULT_SELECTORS, sameEmail } = require('./app-shell');
const { EvidenceManager } = require('./evidence-manager');
const { BasePage } = require('./base-page');
const authGuard = require('./auth-guard');
const scenarioRegistry = require('./scenario-registry');
const scenarioExecutor = require('./scenario-executor');

module.exports = {
  DEFAULT_SELECTORS,
  sameEmail,
  components: {
    AppShell,
    EvidenceManager
  },
  BasePage,
  authGuard,
  ...authGuard,
  ...scenarioRegistry,
  ...scenarioExecutor
};
