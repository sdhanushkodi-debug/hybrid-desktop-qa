'use strict';
/**
 * Config-Driven Scenario Registry & Outcome Classifier
 * Distinguishes removed/unavailable features from selector regressions and app defects.
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '../../config/suite.example.json');

const OUTCOME_CLASSIFICATIONS = {
  FEATURE_REMOVED: 'FEATURE_REMOVED',
  FEATURE_TEMPORARILY_UNAVAILABLE: 'FEATURE_TEMPORARILY_UNAVAILABLE',
  SELECTOR_CHANGED: 'SELECTOR_CHANGED',
  AUTOMATION_DEFECT: 'AUTOMATION_DEFECT',
  APPLICATION_DEFECT: 'APPLICATION_DEFECT',
  ENVIRONMENT_FAILURE: 'ENVIRONMENT_FAILURE',
  PASS: 'PASS'
};

function loadSuiteConfig(configPath = DEFAULT_CONFIG_PATH) {
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

function classifyScenarioOutcome(scenarioMeta, { verdict, errorMessage = '', featureConfig = null } = {}) {
  const v = String(verdict || '').toUpperCase();
  if (v === 'PASS' || v === 'RECOVERED' || v === 'PARTIAL PASS') {
    return { classification: OUTCOME_CLASSIFICATIONS.PASS, reason: null };
  }

  if (featureConfig) {
    if (featureConfig.status === 'removed') {
      return {
        classification: OUTCOME_CLASSIFICATIONS.FEATURE_REMOVED,
        reason: `Feature "${scenarioMeta?.feature || 'unknown'}" marked removed in suite config.`
      };
    }
    if (featureConfig.status === 'temporarily_unavailable') {
      return {
        classification: OUTCOME_CLASSIFICATIONS.FEATURE_TEMPORARILY_UNAVAILABLE,
        reason: `Feature "${scenarioMeta?.feature || 'unknown'}" marked temporarily_unavailable in suite config.`
      };
    }
  }

  const msg = String(errorMessage || '');
  if (/AUTH_REJECTED|ECONNREFUSED|Target closed|TIMEOUT:/i.test(msg)) {
    return {
      classification: OUTCOME_CLASSIFICATIONS.ENVIRONMENT_FAILURE,
      reason: msg
    };
  }
  if (/Timeout.*waiting for locator|selector.*not found|did not open|is not visible|strict mode violation/i.test(msg)) {
    return {
      classification: OUTCOME_CLASSIFICATIONS.SELECTOR_CHANGED,
      reason: `UI locator did not appear: ${msg}`
    };
  }
  if (/TypeError:|ReferenceError:|SyntaxError:|Cannot read propert|not a function/i.test(msg)) {
    return {
      classification: OUTCOME_CLASSIFICATIONS.AUTOMATION_DEFECT,
      reason: `Automation script error: ${msg}`
    };
  }
  return {
    classification: OUTCOME_CLASSIFICATIONS.APPLICATION_DEFECT,
    reason: msg || 'Application assertion or expected state check failed.'
  };
}

class ScenarioRegistry {
  constructor(suiteConfig = null) {
    this.config = suiteConfig || loadSuiteConfig();
    this.scenarios = new Map();
  }

  registerPhaseScenarios(phaseSpec) {
    const rawList = Array.isArray(phaseSpec.mod?.SCENARIOS) ? phaseSpec.mod.SCENARIOS : [];
    for (let idx = 0; idx < rawList.length; idx++) {
      const item = rawList[idx];
      if (typeof item === 'string') {
        this._registerOne(phaseSpec, item, item, { order: phaseSpec.order * 100 + idx });
      } else if (item && typeof item === 'object') {
        const id = item.id || item.scenarioId || item.code;
        this._registerOne(phaseSpec, id, item.name || item.title || id, { ...item, order: phaseSpec.order * 100 + idx });
      }
    }
  }

  _registerOne(phaseSpec, id, name, extra = {}) {
    if (!id) return;
    const feat = extra.feature || phaseSpec.feature;
    this.scenarios.set(id, {
      id,
      name: name || id,
      phaseId: phaseSpec.id,
      phaseName: phaseSpec.name,
      order: extra.order ?? phaseSpec.order * 100,
      feature: feat,
      dependsOn: Array.isArray(extra.dependsOn) ? [...extra.dependsOn] : [],
      retrySafety: extra.retrySafety || 'CONDITIONAL',
      optional: Boolean(extra.optional),
      enabled: this.isScenarioEnabled(id, feat)
    });
  }

  isFeatureActive(featureKey) {
    const f = this.config.features?.[featureKey];
    if (!f) return true;
    return f.enabled !== false && f.status !== 'removed' && f.status !== 'temporarily_unavailable';
  }

  isScenarioEnabled(scenarioId, featureKey) {
    if (!this.isFeatureActive(featureKey)) return false;
    const disabled = new Set((this.config.disabledScenarios || []).map(s => String(s).toUpperCase()));
    return !disabled.has(String(scenarioId).toUpperCase());
  }

  list({ phaseId = null, onlyEnabled = false } = {}) {
    let items = Array.from(this.scenarios.values());
    if (phaseId) items = items.filter(s => s.phaseId === phaseId);
    if (onlyEnabled) items = items.filter(s => s.enabled);
    return items.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }

  resolveExecutionPlan({ phases = null, scenarios = null, excludeScenarios = null, restoreOnly = false } = {}) {
    const catalog = [...(this.config.requiredOrder || [])].sort((a, b) => a.order - b.order);
    const excludeSet = new Set((excludeScenarios || []).map(s => s.toUpperCase()));
    const scenarioSet = scenarios && scenarios.length ? new Set(scenarios.map(s => s.toUpperCase())) : null;

    let selectedPhaseIds = null;
    if (restoreOnly) {
      const last = catalog[catalog.length - 1];
      selectedPhaseIds = new Set(last ? [last.id] : []);
    } else if (phases && phases.length) {
      selectedPhaseIds = new Set(phases.map(p => p.toUpperCase()));
    } else if (scenarioSet) {
      selectedPhaseIds = new Set();
      for (const s of this.scenarios.values()) {
        if (scenarioSet.has(s.id.toUpperCase()) && !excludeSet.has(s.id.toUpperCase())) {
          selectedPhaseIds.add(s.phaseId);
        }
      }
    }

    const activePhases = [];
    const skippedPhases = [];
    for (const spec of catalog) {
      if (selectedPhaseIds && !selectedPhaseIds.has(spec.id)) continue;
      const featCfg = this.config.features?.[spec.feature];
      if (featCfg && featCfg.enabled === false) {
        if (featCfg.optional || featCfg.status === 'removed' || featCfg.status === 'temporarily_unavailable') {
          skippedPhases.push({
            id: spec.id,
            feature: spec.feature,
            classification: featCfg.status === 'removed'
              ? OUTCOME_CLASSIFICATIONS.FEATURE_REMOVED
              : OUTCOME_CLASSIFICATIONS.FEATURE_TEMPORARILY_UNAVAILABLE
          });
          continue;
        }
        throw new Error(`Required feature "${spec.feature}" for ${spec.id} cannot be disabled in default full configuration.`);
      }
      activePhases.push(spec);
    }

    return {
      activePhases,
      skippedPhases,
      scenarioFilter: scenarioSet ? Array.from(scenarioSet) : null,
      excludeScenarios: Array.from(excludeSet)
    };
  }
}

module.exports = {
  DEFAULT_CONFIG_PATH,
  OUTCOME_CLASSIFICATIONS,
  loadSuiteConfig,
  classifyScenarioOutcome,
  ScenarioRegistry
};
