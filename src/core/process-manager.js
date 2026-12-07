'use strict';
/**
 * Process & CDP Port Lifecycle Manager
 * Supports attaching to packaged WebView2 or Chromium instances started with
 * `--remote-debugging-port=<port>`.
 */
const cp = require('child_process');
const net = require('net');
const http = require('http');
const config = require('./config');
const { sleep } = require('./file-utils');

function ps(command, opts = {}) {
  return cp.execFileSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', command],
    { encoding: 'utf8', timeout: 15000, ...opts }
  );
}

function isPortOpen(port = config.cdp.port, host = config.cdp.host) {
  return new Promise(resolve => {
    const sock = new net.Socket();
    sock.setTimeout(2000);
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
    sock.connect(port, host);
  });
}

function cdpTargets(port = config.cdp.port, host = config.cdp.host) {
  return new Promise(resolve => {
    const req = http.get({ host, port, path: '/json/list', timeout: 3000 }, res => {
      let body = '';
      res.on('data', d => (body += d));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (_) { resolve([]); }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
}

function isTargetUrl(target, urlPattern = config.targetUrlPattern) {
  const url = String(target?.url || '');
  if (!url) return false;
  if (urlPattern) {
    return new RegExp(urlPattern, 'i').test(url);
  }
  return /^https?:\/\/127\.0\.0\.1(:\d+)?(\/|$)/.test(url);
}

function countProcesses(name = config.processName) {
  if (process.platform !== 'win32') return 0;
  try {
    return parseInt(ps(`(Get-Process ${name} -ErrorAction SilentlyContinue | Measure-Object).Count`).trim(), 10) || 0;
  } catch (_) {
    return 0;
  }
}

async function getProcessState(opts = {}) {
  const port = opts.port || config.cdp.port;
  const host = opts.host || config.cdp.host;
  const portListening = await isPortOpen(port, host);
  const procCount = opts.processName ? countProcesses(opts.processName) : (portListening ? 1 : 0);
  return { procCount, portListening };
}

function killViewers(viewers = config.viewerProcesses) {
  if (process.platform !== 'win32' || !Array.isArray(viewers) || viewers.length === 0) return;
  try {
    ps(`Stop-Process -Name ${viewers.join(',')} -Force -ErrorAction SilentlyContinue`);
  } catch (_) {}
}

function forceKillApp(name = config.processName) {
  if (process.platform !== 'win32' || !name) return;
  try {
    ps(`Stop-Process -Name ${name} -Force -ErrorAction SilentlyContinue`);
  } catch (_) {}
}

/**
 * Windows packaged-app debug-port launcher: opt-in only (`QA_ALLOW_USER_ENV_DEBUG_FLAG=1`
 * + non-empty `QA_DEBUG_PORT_ENV_VAR`). Scopes the User-env flag strictly to the
 * launch window and restores any previous User-env value in `finally`.
 */
async function launchWithDebugPort({ timeoutMs = 25000, launchCommand = config.launchCommand } = {}) {
  if (process.platform !== 'win32' || !launchCommand) {
    return isPortOpen();
  }
  const envName = config.debugPortEnvVar;
  if (!config.allowUserEnvDebugFlag || !envName) {
    ps(`Start-Process ${launchCommand}`);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await isPortOpen()) return true;
      await sleep(1000);
    }
    throw new Error(`CDP port ${config.cdp.port} did not open after launch (User-env debug flag opt-in is off).`);
  }

  const flag = `--remote-debugging-port=${config.cdp.port}`;
  let prior = ps(`[Environment]::GetEnvironmentVariable('${envName}','User')`).trim();
  if (prior === flag) {
    prior = '';
  }
  const setUserVar = val => (val === null || val === '')
    ? `[Environment]::SetEnvironmentVariable('${envName}',$null,'User')`
    : `[Environment]::SetEnvironmentVariable('${envName}','${val}','User')`;

  try {
    forceKillApp();
    ps(`${setUserVar(flag)}; Start-Process ${launchCommand}`);
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await isPortOpen()) return true;
      await sleep(1000);
    }
    throw new Error(`CDP port ${config.cdp.port} did not open after launch.`);
  } finally {
    if (!config.keepDebugPortEnv) {
      try { ps(setUserVar(prior)); } catch (_) {}
    }
  }
}

module.exports = {
  ps,
  isPortOpen,
  cdpTargets,
  isTargetUrl,
  countProcesses,
  getProcessState,
  killViewers,
  forceKillApp,
  launchWithDebugPort
};
