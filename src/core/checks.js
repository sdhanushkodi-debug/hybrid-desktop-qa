'use strict';
/**
 * Declarative presence/behavior assertion engine for Playwright pages.
 * Check schema: { name, sel, min?, visible?, text?, attr?, enabled?, absent?, soft?, verified? }
 */
async function runChecks(page, checks, scope) {
  const failures = [];
  const findings = [];
  const passed = [];
  for (const c of checks) {
    const loc = (scope || page).locator(c.sel);
    let reason = null;
    try {
      const n = await loc.count();
      if (c.absent) {
        if (n > 0 && (await loc.first().isVisible().catch(() => false))) reason = 'expected absent but visible';
      } else if (n < (c.min ?? 1)) {
        reason = `found ${n}, expected >= ${c.min ?? 1}`;
      } else if (c.visible !== false && !(await loc.first().isVisible({ timeout: 3000 }).catch(() => false))) {
        reason = 'not visible';
      } else if (c.text) {
        const t = (await loc.first().innerText().catch(() => '')) || '';
        const ok = c.text instanceof RegExp ? c.text.test(t) : t.toLowerCase().includes(String(c.text).toLowerCase());
        if (!ok) reason = `text "${t.replace(/\s+/g, ' ').slice(0, 80)}" does not match ${c.text}`;
      }
      if (!reason && c.attr) {
        const v = await loc.first().getAttribute(c.attr[0]);
        if (c.attr.length > 1 ? v !== c.attr[1] : v === null) reason = `attribute ${c.attr[0]} = ${v}`;
      }
      if (!reason && c.enabled !== undefined) {
        const e = await loc.first().isEnabled().catch(() => false);
        if (e !== c.enabled) reason = `enabled=${e}`;
      }
    } catch (e) {
      reason = String(e.message || e).split('\n')[0];
    }
    if (!reason) passed.push(c.name);
    else (c.soft ? findings : failures).push({ name: c.name, sel: c.sel, reason, verified: !!c.verified });
  }
  return { passed, failures, findings };
}

function assertChecks(label, result) {
  if (result.failures.length) {
    throw new Error(
      `${label}: ${result.failures.length} check(s) failed: ` +
      result.failures.map(f => `${f.name} [${f.sel}] ${f.reason}${f.verified ? '' : ' (unverified selector)'}`).join(' | ')
    );
  }
  return { checksPassed: result.passed.length, findings: result.findings };
}

module.exports = { runChecks, assertChecks };
