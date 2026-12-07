'use strict';
/**
 * Capability Function Registry.
 * Registers executable automation capabilities with explicit input/output
 * contracts, retry-safety flags, and automatic secret redaction in trace logs.
 */
const REQUIRED = ['name', 'description', 'run'];
const TYPES = new Set(['string', 'number', 'boolean', 'object']);

class FunctionRegistry {
  constructor() {
    this.fns = new Map();
  }

  register(def) {
    for (const k of REQUIRED) {
      if (!def[k]) throw new Error(`Function definition missing "${k}": ${def.name || '(unnamed)'}`);
    }
    if (this.fns.has(def.name)) throw new Error(`Duplicate function: ${def.name}`);
    for (const [k, spec] of Object.entries(def.inputs || {})) {
      if (!TYPES.has(spec.type)) throw new Error(`${def.name}.${k}: invalid input type "${spec.type}"`);
    }
    this.fns.set(def.name, {
      inputs: {},
      outputs: {},
      preconditions: [],
      postconditions: [],
      sideEffects: [],
      retrySafety: 'CONDITIONAL', // SAFE | CONDITIONAL | UNSAFE | NON_RETRYABLE
      runsOn: 'local-agent',
      ...def
    });
  }

  /** Compact registration for read-mostly UI checks. */
  define(name, description, run, o = {}) {
    this.register({
      name,
      description,
      run,
      inputs: o.inputs || {},
      outputs: o.outputs || {},
      preconditions: o.pre || ['Authenticated session'],
      postconditions: o.post || ['All checks passed'],
      sideEffects: o.effects || ['None (UI inspection only)'],
      retrySafety: o.retry || 'SAFE',
      runsOn: 'local-agent',
      coverage: o.coverage || 'FUNCTIONAL'
    });
  }

  has(name) {
    return this.fns.has(name);
  }

  get(name) {
    const f = this.fns.get(name);
    if (!f) throw new Error(`Unknown function: ${name}`);
    return f;
  }

  /** Export capability metadata without implementation closures. */
  list() {
    return [...this.fns.values()].map(({ run, ...contract }) => contract);
  }

  validateInputs(def, inputs) {
    for (const [k, spec] of Object.entries(def.inputs)) {
      const v = inputs[k];
      if (v === undefined || v === null) {
        if (spec.required) throw new Error(`${def.name}: missing required input "${k}"`);
        continue;
      }
      if (typeof v !== spec.type) {
        throw new Error(`${def.name}: input "${k}" must be ${spec.type}, got ${typeof v}`);
      }
    }
  }

  async call(name, ctx, inputs = {}) {
    const def = this.get(name);
    this.validateInputs(def, inputs);
    const entry = { function: name, inputs: redact(inputs), startedAt: new Date().toISOString() };
    const t0 = Date.now();
    (ctx.evidence = ctx.evidence || []).push(entry);
    try {
      const out = await def.run(ctx, inputs);
      entry.status = 'PASS';
      entry.output = out;
      return out;
    } catch (err) {
      entry.status = 'FAIL';
      entry.error = err.message;
      if (ctx.diagnostics) {
        try { await ctx.diagnostics.capture(ctx, name, err); } catch (_) {}
      }
      throw err;
    } finally {
      entry.durationMs = Date.now() - t0;
    }
  }
}

function redact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = /pass|secret|token|cvv|card|cred/i.test(k) ? '[REDACTED]' : v;
  }
  return out;
}

module.exports = { FunctionRegistry };
