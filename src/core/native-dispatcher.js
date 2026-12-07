'use strict';
/**
 * Native Desktop IPC Dispatcher (Windows-Only Scheduled Task Pattern)
 *
 * Bridges non-interactive runner contexts (e.g. Session 0 / CI agents) to the
 * interactive desktop session via `schtasks` + temp-file handshake (`"polling"` / `"done"`).
 */
const cp = require('child_process');
const fs = require('fs');
const config = require('./config');
const { sleep } = require('./file-utils');

const psQuote = s => `'${String(s).replace(/'/g, "''")}'`;

function dispatchTask(scriptBody) {
  fs.writeFileSync(config.paths.taskScript, scriptBody, 'utf8');
  try {
    cp.execFileSync('schtasks', ['/end', '/tn', config.scheduledTask], { timeout: 3000, stdio: 'ignore' });
  } catch (_) {}
  cp.execFileSync('schtasks', ['/run', '/tn', config.scheduledTask], { timeout: 5000, stdio: 'ignore' });
}

/**
 * Arm the native Win32 dialog handler BEFORE clicking the app button that opens
 * a `#32770` Open/Save dialog. Resolves true once the handler logs `"polling"`.
 */
async function runDialogHandler(targetFilePath) {
  fs.writeFileSync(config.paths.dialogTarget, targetFilePath, 'utf8');
  try { fs.unlinkSync(config.paths.dialogLog); } catch (_) {}
  dispatchTask(
`$targetFilePath = (Get-Content -LiteralPath ${psQuote(config.paths.dialogTarget)} -Raw).Trim()
& ${psQuote(config.paths.dialogScript)} -FilePath $targetFilePath -LogPath ${psQuote(config.paths.dialogLog)} -TimeoutSeconds 30
`
  );
  console.log('[DIALOG] Dispatched scheduled task:', config.scheduledTask);
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(config.paths.dialogLog) && fs.readFileSync(config.paths.dialogLog, 'utf8').includes('polling')) {
      console.log('[DIALOG] Native dialog handler active and polling.');
      return true;
    }
    await sleep(150);
  }
  console.warn('[DIALOG WARNING] Handler did not confirm "polling" within 3s.');
  return false;
}

const logLines = () => {
  try {
    return fs.readFileSync(config.paths.dialogLog, 'utf8').split(/\r?\n/).filter(Boolean).length;
  } catch (_) {
    return 0;
  }
};

/** Wait until the native handler writes additional log activity beyond `baseline`. */
async function waitHandlerActivity(baseline, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (logLines() > baseline) return true;
    await sleep(250);
  }
  return false;
}

/** Safety net: post WM_CLOSE to any stranded `#32770` dialog owned by `processName`. */
async function closeNativeDialogs(processName = config.processName) {
  if (process.platform !== 'win32') return 0;
  const log = config.paths.dialogLog.replace('file_dialog_action_log', 'close_dialogs_log');
  try { fs.unlinkSync(log); } catch (_) {}
  dispatchTask(`& ${psQuote(config.paths.closeDialogsScript)} -ProcessName ${psQuote(processName)} -LogPath ${psQuote(log)}\n`);
  for (let i = 0; i < 20; i++) {
    if (fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('done')) {
      return (fs.readFileSync(log, 'utf8').match(/closed (\d+)/) || [0, '0'])[1] | 0;
    }
    await sleep(250);
  }
  return 0;
}

module.exports = {
  runDialogHandler,
  logLines,
  waitHandlerActivity,
  closeNativeDialogs
};
