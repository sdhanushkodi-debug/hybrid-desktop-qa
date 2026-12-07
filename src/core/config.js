'use strict';
/**
 * Central Configuration (Environment-First)
 * Reads paths, target URLs, CDP settings, and test accounts dynamically from
 * process.env with safe local/example defaults. Zero secrets or local user paths
 * are hardcoded.
 */
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_IPC_DIR = os.tmpdir();

const config = {
  get baseUrl() {
    return process.env.QA_BASE_URL || 'http://127.0.0.1:0/';
  },
  cdp: {
    get host() { return process.env.QA_CDP_HOST || '127.0.0.1'; },
    get port() { return parseInt(process.env.QA_CDP_PORT || '9223', 10) || 9223; },
    get url() { return `http://${this.host}:${this.port}`; }
  },
  get targetUrlPattern() {
    return process.env.QA_TARGET_URL_REGEX || '';
  },
  get processName() {
    return process.env.QA_PROCESS_NAME || 'chrome';
  },
  get launchCommand() {
    return process.env.QA_LAUNCH_COMMAND || '';
  },
  get debugPortEnvVar() {
    return process.env.QA_DEBUG_PORT_ENV_VAR || '';
  },
  get allowUserEnvDebugFlag() {
    return process.env.QA_ALLOW_USER_ENV_DEBUG_FLAG === '1';
  },
  get keepDebugPortEnv() {
    return process.env.QA_KEEP_DEBUG_PORT_ENV === '1';
  },
  get ipcDir() {
    return process.env.QA_IPC_DIR || DEFAULT_IPC_DIR;
  },
  get evidenceDir() {
    return process.env.QA_EVIDENCE_DIR || path.join(REPO_ROOT, 'evidence');
  },
  get killPortOwner() {
    return process.env.QA_KILL_PORT_OWNER === '1';
  },
  paths: {
    get dialogScript() {
      return process.env.QA_DIALOG_SCRIPT || path.join(REPO_ROOT, 'scripts', 'win32', 'handle-file-dialog.ps1');
    },
    get closeDialogsScript() {
      return path.join(REPO_ROOT, 'scripts', 'win32', 'close-native-dialogs.ps1');
    },
    get dialogTarget() {
      return path.join(config.ipcDir, 'target_file_to_open.txt');
    },
    get dialogLog() {
      return path.join(config.ipcDir, 'file_dialog_action_log.txt');
    },
    get taskScript() {
      return path.join(config.ipcDir, 'run_native_task.ps1');
    }
  },
  get scheduledTask() {
    return process.env.QA_DIALOG_TASK || 'QA_DIALOG_TASK';
  },
  viewerProcesses: ['vlc', 'Photos'],
  accounts: {
    A: {
      key: 'A',
      tier: 'Primary',
      get email() { return process.env.QA_EMAIL_A || 'qa-primary@example.test'; },
      get password() { return process.env.QA_PASSWORD_A || ''; }
    },
    B: {
      key: 'B',
      tier: 'Secondary',
      get email() { return process.env.QA_EMAIL_B || 'qa-secondary@example.test'; },
      get password() { return process.env.QA_PASSWORD_B || ''; }
    }
  },
  getKnownSecrets() {
    return [config.accounts.A.password, config.accounts.B.password].filter(Boolean);
  },
  requireCredentials() {
    const missing = [];
    if (!config.accounts.A.password) missing.push('QA_PASSWORD_A');
    if (!config.accounts.B.password) missing.push('QA_PASSWORD_B');
    if (missing.length) {
      throw new Error(`Preflight Failure: Missing required credential environment variable(s): ${missing.join(', ')}.`);
    }
  },
  account(key) {
    const acct = config.accounts[key];
    if (!acct) throw new Error(`Unknown account key: ${key}`);
    return acct;
  }
};

module.exports = config;
