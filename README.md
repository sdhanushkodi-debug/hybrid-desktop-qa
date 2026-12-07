# hybrid-desktop-qa

A resilient Playwright (CDP) + Windows UIAutomation desktop/hybrid regression framework designed around DAG phase scheduling, scenario-level retries with normalized state recovery, run-scoped authentication lockout protection, and strict secret redaction.

---

## Problem Statement

End-to-end UI regression suites for desktop-hybrid applications (WebView2, packaged web shells, or Electron + native OS file pickers) fail in ways standard web test runners handle poorly:

1. **Coarse phase-level retries waste time and duplicate side effects:** Re-running an entire 15-minute module because one flaky UI step glitched re-runs healthy tests and risks repeating state-mutating operations (e.g. dispatching external messages).
2. **Naive auth retries lock test accounts:** Submitting rejected credentials across a retry loop or downstream login checks can trigger server-side account lockouts.
3. **Recycled WebView targets drop active page handles:** Sign-out, account switches, or child windows frequently destroy the previous WebView2 `Page` context over CDP (`Target page, context or browser has been closed`).
4. **Native `#32770` OS file pickers sit outside the browser DOM:** Playwright cannot drive Win32 common dialogs, and CI/agent shells running in Session 0 cannot see interactive desktop windows.

---

## Architecture

```mermaid
flowchart TD
    Launcher["scripts/run-with-credentials.ps1 (DPAPI Import-Clixml -> Process Env)"]
    Runner["src/runner.js (CLI: --phases, --only-scenario, --rerun-failed, --dry-run)"]
    Orchestrator["src/core/orchestrator.js (Kahn DAG + Hard/Soft Deps + Failure Classification)"]
    Registry["src/framework/scenario-registry.js (Config-Driven Feature & Scenario Plan)"]
    Executor["src/framework/scenario-executor.js (Per-Scenario Retry N=3, RECOVERED, NON_RETRYABLE)"]
    AuthGuard["src/framework/auth-guard.js (30s Sidebar/Alert Race + Per-Account AUTH_REJECTED Lockout Guard)"]
    Session["src/core/session-manager.js (Playwright connectOverCDP + Recycled Target Reacquisition)"]
    Native["src/core/native-dispatcher.js + scripts/win32/*.ps1 (Scheduled Task Session 0 -> Desktop IPC)"]
    State["src/shared/run-state.js (Atomic Write + runId Guarded Handoff Ledger)"]

    Launcher --> Runner
    Runner --> Registry
    Runner --> Orchestrator
    Runner --> Session
    Orchestrator --> Executor
    Executor --> AuthGuard
    Executor --> Session
    Executor --> Native
    Executor --> State
```

---

## Key Design Decisions

1. **Kahn Topological DAG Orchestration (`src/core/orchestrator.js`):** Phases declare `hardDependencies` and `softDependencies`. Cycle validation runs upfront; a hard-prerequisite failure cascades `BLOCKED` strictly to downstream dependents while keeping unrelated phases isolated.
2. **Scenario-Level Retry & Distinct Outcomes (`src/framework/scenario-executor.js`):** Phase-level retries default to `0`. Each scenario retries up to `N = 3` attempts with `normalizeAppState()` cleanup between attempts:
   - `PASS`: Succeeded on attempt `1`.
   - `RECOVERED`: Failed transiently, then succeeded on retry (`initialError` preserved for trend tracking, never flattened to `PASS`).
   - `NON_RETRYABLE`: Evaluated **before** infrastructure relaunch so committed mutations or rejected logins stop immediately (`0` retries).
   - `BLOCKED`: Skipped automatically when an upstream `dependsOn` scenario failed.
3. **Structured Failure Classification (`FailureClassification` & `classifyScenarioOutcome`):** Separates `ENVIRONMENT_FAILURE` (`AUTH_REJECTED`, CDP/process drops, timeouts) from `SELECTOR_CHANGED`, `AUTOMATION_DEFECT`, `TEST_DATA_PRECONDITION_FAILURE`, and `APPLICATION_DEFECT`.
4. **Run-Scoped Auth Lockout Guard (`src/framework/auth-guard.js`):** Replaces fixed post-submit sleeps with a `30s` race (`SIDEBAR` vs `ALERT` vs `TIMEOUT`). Once a positive login hits an auth rejection banner, `markAuthRejected()` marks that normalized email for the active `runId`; any later login path (`AppShell`, phase helpers) throws `AUTH_REJECTED` before touching the password input or submit button while leaving other accounts isolated.
5. **Defense-in-Depth Secret Redaction (`redactSecrets` & `EvidenceManager`):** Function contract traces (`FunctionRegistry`), scenario attempt histories, captured `meta.json`/`dom.html`, and unified JSON reports scrub runtime credential values before disk persistence.
6. **DPAPI Credential Launcher (`scripts/run-with-credentials.ps1`):** Loads encrypted per-user Windows DPAPI `Import-Clixml` secrets strictly into child process environment variables (`QA_PASSWORD_*`) and removes them inside `finally` (`Remove-Item Env:...`). No passwords touch `.env`, User/Machine environment scopes, or logs.
7. **Scheduled-Task Win32 Dialog Handoff (`src/core/native-dispatcher.js`, `scripts/win32/*.ps1`):** Bridges non-interactive Node runners to the interactive desktop session via `schtasks` (`QA_DIALOG_TASK`) + temp-file handshake (`"polling"` / `"done"`), automating `#32770` Open/Select dialogs with Win32 `WM_SETTEXT` / `BM_CLICK`.
8. **Opt-In User-Scope Debug Flag (`src/core/process-manager.js`):** Modifying `User`-scope environment variables is **disabled by default**. `launchWithDebugPort()` touches `User` scope only when both `QA_ALLOW_USER_ENV_DEBUG_FLAG=1` and `QA_DEBUG_PORT_ENV_VAR` are explicitly set, and restores the prior `User`-scope value inside `finally` (unless `QA_KEEP_DEBUG_PORT_ENV=1`).

---

## How to Run

### Prerequisites
- **Node.js** `>= 18.0.0`
- **Playwright Chromium** (for `npm run demo`)

### Setup & Validation
```bash
npm install
npx playwright install chromium
```

### Run Offline Unit Tests (`12` test groups covering orchestrator, retry engine, auth guard, redaction)
```bash
npm test
```

### Run Live CDP Demo Suite (ephemeral local app + headless Chromium over `--remote-debugging-port`)
```bash
npm run demo
```
The demo generates runtime-only credentials (`crypto.randomBytes`), boots `demo-app/server.js`, attaches Playwright over CDP (`SessionManager`), and executes scenarios covering `PASS`, window-recycle target reacquisition, `RECOVERED`, `NON_RETRYABLE`, `BLOCKED` dependency cascade, `AUTH_REJECTED`, and `authGuard` lockout prevention.

> **Note:** `NON_RETRYABLE`, `BLOCKED`, and `AUTH_REJECTED` outcomes shown by `npm run demo` (`MUT-001`, `MUT-002`, `AUTH-002`, `AUTH-003`, `DEMO-PHASE-02`, `DEMO-PHASE-03`) are **intentional framework demonstrations**, not test bugs. `run-demo.js` verifies every scenario against its expected outcome and exits `0` with `ALL OUTCOMES MATCH EXPECTATIONS` when all scenarios match.

### Filtered CLI Examples
```bash
node src/runner.js --config config/suite.example.json --dry-run
node src/runner.js --config config/suite.example.json --phases=DEMO-PHASE-01,DEMO-PHASE-02
node src/runner.js --config config/suite.example.json --only-scenario=SYNC-001
```

### Windows-Only Reference Integration (`QA_DIALOG_TASK`)
`scripts/run-with-credentials.ps1`, `scripts/run-suite.ps1`, and `scripts/win32/*.ps1` (`#32770` P/Invoke dialog handler and DPAPI `Import-Clixml` loader) are **Windows-only reference scripts** shipped to illustrate real desktop-automation patterns; none of them are invoked by `npm test` or `npm run demo`.

To use the interactive dialog dispatcher on Windows (`src/core/native-dispatcher.js`), pre-create a Windows Scheduled Task named `QA_DIALOG_TASK` (or override `QA_DIALOG_TASK` in `.env`) configured to execute `$env:TEMP\run_native_task.ps1` (or `$env:QA_IPC_DIR\run_native_task.ps1`) in the logged-on interactive user's session:
```powershell
schtasks /create /tn "QA_DIALOG_TASK" /tr "powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"$env:TEMP\run_native_task.ps1\"" /sc ONCE /st 00:00 /ru "$env:USERNAME" /it
```
At runtime, `NativeDispatcher` writes the PowerShell wrapper to `run_native_task.ps1` in `QA_IPC_DIR` (default `os.tmpdir()`), triggers `schtasks /run /tn QA_DIALOG_TASK`, and polls `file_dialog_action_log.txt` until the interactive handler reports `"polling"` / `"done"`.

---

## Scope and Limitations

- **Origin vs. Showcase Target:** The CDP reconnection, WebView target reacquisition, Win32 dialog automation, and auth lockout patterns were developed against a real Windows desktop application. To keep this public repository portable and runnable offline without proprietary binaries or credentials, `npm run demo` exercises a self-contained local HTTP demo app (`demo-app/server.js`) over Chromium CDP.
- **Platform-Specific Windows Scripts:** `scripts/run-with-credentials.ps1`, `scripts/run-suite.ps1`, and `scripts/win32/*.ps1` are Windows-only reference code and are not exercised by `npm run demo`.
- **Environment Variable Hygiene:** `User`-scope environment mutation in `src/core/process-manager.js` is opt-in only (`QA_ALLOW_USER_ENV_DEBUG_FLAG=1` + non-empty `QA_DEBUG_PORT_ENV_VAR`) and automatically restores the previous value on exit. `Machine`-scope environment variables are never read or modified anywhere in the repository.
- **Development Attribution:** AI-assisted tooling was used during implementation and refactoring; the author designed, directed, and reviewed the architecture and validation suite.
