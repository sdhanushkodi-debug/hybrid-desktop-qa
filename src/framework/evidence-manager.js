'use strict';
/**
 * EvidenceManager — Secret-Masked Evidence & Telemetry Capture
 * Captures step screenshots, DOM snapshots, and redacted metadata JSON.
 */
const fs = require('fs');
const path = require('path');
const config = require('../core/config');

class EvidenceManager {
  constructor(evidenceRoot, logFile = null, extraSecrets = []) {
    this.evidenceRoot = evidenceRoot;
    this.logFile = logFile;
    this.extraSecrets = Array.isArray(extraSecrets) ? extraSecrets.filter(Boolean) : [];
    if (evidenceRoot) fs.mkdirSync(evidenceRoot, { recursive: true });
    if (logFile) fs.mkdirSync(path.dirname(logFile), { recursive: true });
  }

  maskSecrets(text) {
    let s = String(text || '');
    const secrets = [
      process.env.QA_PASSWORD_A,
      process.env.QA_PASSWORD_B,
      ...config.getKnownSecrets(),
      ...this.extraSecrets
    ].filter(Boolean);
    for (const sec of secrets) {
      if (sec.length >= 3) s = s.split(sec).join('[REDACTED]');
    }
    return s;
  }

  log(level, msg) {
    const line = `[${new Date().toISOString()}] [${level}] ${this.maskSecrets(msg)}`;
    console.log(line);
    if (this.logFile) {
      try { fs.appendFileSync(this.logFile, line + '\n'); } catch (_) {}
    }
  }

  async capture(page, scenarioId, stepSlug, notes = {}) {
    if (!this.evidenceRoot) return null;
    const slug = String(stepSlug || 'step').replace(/[^a-z0-9._-]+/gi, '-').slice(0, 64);
    const dir = path.join(this.evidenceRoot, scenarioId, slug);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const meta = {
        scenarioId,
        step: stepSlug,
        capturedAt: new Date().toISOString(),
        url: page && typeof page.url === 'function' ? page.url() : '',
        notes: JSON.parse(this.maskSecrets(JSON.stringify(notes || {})))
      };
      fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
      if (page && !(typeof page.isClosed === 'function' && page.isClosed())) {
        await page.screenshot({ path: path.join(dir, 'screen.png'), fullPage: false }).catch(() => {});
        const html = await page.content().catch(() => '');
        if (html) fs.writeFileSync(path.join(dir, 'dom.html'), this.maskSecrets(html));
      }
      return dir;
    } catch (_) {
      return null;
    }
  }
}

module.exports = { EvidenceManager };
