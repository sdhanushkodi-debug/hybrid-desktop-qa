'use strict';
/**
 * Self-Contained Offline Demo Web App (127.0.0.1 ephemeral port)
 * Exercises real CDP attachment, page replacement/recycling, transient failure recovery,
 * non-retryable mutation semantics, and server auth-rejection tracking.
 */
const http = require('http');

function startDemoServer(options = {}) {
  const accounts = options.accounts || {
    [process.env.QA_EMAIL_A || 'qa-primary@example.test']: process.env.QA_PASSWORD_A || '',
    [process.env.QA_EMAIL_B || 'qa-secondary@example.test']: process.env.QA_PASSWORD_B || ''
  };

  let activeUser = null;
  let syncAttempts = 0;
  let auditDispatchCount = 0;
  const authAttemptsByEmail = new Map();

  function parseJsonBody(req) {
    return new Promise(resolve => {
      let data = '';
      req.on('data', chunk => (data += chunk));
      req.on('end', () => {
        try { resolve(JSON.parse(data || '{}')); } catch (_) { resolve({}); }
      });
    });
  }

  function renderHtml(isRecycled = false) {
    const safeUser = activeUser ? activeUser.replace(/[<>&"]/g, '') : '';
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Hybrid Desktop QA — Demo Target</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; color: #1f2937; }
    .hidden { display: none; }
    .login-alert { background: #fee2e2; color: #991b1b; padding: 8px 12px; margin: 8px 0; border-radius: 6px; }
    #app-sidebar { border: 1px solid #d1d5db; padding: 16px; border-radius: 8px; }
    .toast-stack { margin-top: 12px; }
    .toast-item { background: #ecfdf5; border: 1px solid #10b981; padding: 8px 10px; border-radius: 6px; margin-bottom: 6px; }
    .toast-item.error { background: #fef2f2; border-color: #ef4444; color: #991b1b; }
    button { margin-right: 8px; padding: 6px 12px; cursor: pointer; }
  </style>
</head>
<body>
  <section id="login-view" class="${safeUser ? 'hidden' : ''}">
    <h1>Workspace Sign In</h1>
    <div id="login-alert" role="alert" class="login-alert hidden"></div>
    <div>
      <label>Email <input id="email-input" type="email" autocomplete="off" /></label>
    </div>
    <div style="margin-top:8px;">
      <label>Password <input id="password-input" type="password" /></label>
    </div>
    <div style="margin-top:12px;">
      <button id="login-submit" type="button">Log in</button>
    </div>
  </section>

  <aside id="app-sidebar" class="${safeUser ? '' : 'hidden'}">
    <nav><a href="/dashboard">Dashboard</a></nav>
    <p>Signed in as: <strong id="active-user-email">${safeUser}</strong></p>
    <p id="recycle-badge">${isRecycled ? 'RECYCLED_SESSION_ACTIVE' : 'INITIAL_SESSION'}</p>
    <button id="recycle-window-btn" type="button">Recycle Window</button>
    <button id="sync-item-btn" type="button">Sync Workspace</button>
    <button id="dispatch-audit-btn" type="button">Dispatch Audit Notice</button>
    <button id="sign-out-btn" type="button">Sign Out</button>
    <div class="toast-stack" id="toast-stack"></div>
    <pre id="op-status"></pre>
  </aside>

  <script>
    const loginView = document.getElementById('login-view');
    const sidebar = document.getElementById('app-sidebar');
    const alertBox = document.getElementById('login-alert');
    const toastStack = document.getElementById('toast-stack');
    const opStatus = document.getElementById('op-status');

    function addToast(msg, isErr) {
      const div = document.createElement('div');
      div.className = 'toast-item' + (isErr ? ' error' : '');
      div.textContent = msg;
      toastStack.appendChild(div);
    }

    document.getElementById('login-submit').addEventListener('click', async () => {
      alertBox.classList.add('hidden');
      alertBox.textContent = '';
      const email = document.getElementById('email-input').value;
      const password = document.getElementById('password-input').value;
      const r = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await r.json();
      if (!r.ok) {
        alertBox.textContent = data.error || 'Wrong Password. Please try again.';
        alertBox.classList.remove('hidden');
        return;
      }
      document.getElementById('active-user-email').textContent = data.email;
      loginView.classList.add('hidden');
      sidebar.classList.remove('hidden');
    });

    document.getElementById('sign-out-btn').addEventListener('click', async () => {
      await fetch('/api/logout', { method: 'POST' });
      document.getElementById('email-input').value = '';
      document.getElementById('password-input').value = '';
      document.getElementById('active-user-email').textContent = '';
      sidebar.classList.add('hidden');
      loginView.classList.remove('hidden');
    });

    document.getElementById('recycle-window-btn').addEventListener('click', () => {
      window.open('/dashboard?recycled=1', '_blank');
      setTimeout(() => window.close(), 150);
    });

    document.getElementById('sync-item-btn').addEventListener('click', async () => {
      opStatus.textContent = '';
      const r = await fetch('/api/sync', { method: 'POST' });
      const data = await r.json();
      opStatus.textContent = JSON.stringify(data);
      addToast(data.message || data.error, !r.ok);
    });

    document.getElementById('dispatch-audit-btn').addEventListener('click', async () => {
      opStatus.textContent = '';
      const r = await fetch('/api/dispatch-audit', { method: 'POST' });
      const data = await r.json();
      opStatus.textContent = JSON.stringify(data);
    });
  </script>
</body>
</html>`;
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && (reqUrl.pathname === '/' || reqUrl.pathname === '/dashboard')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHtml(reqUrl.searchParams.get('recycled') === '1'));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/login') {
      const body = await parseJsonBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      authAttemptsByEmail.set(email, (authAttemptsByEmail.get(email) || 0) + 1);
      const expected = accounts[email];
      if (!expected || password !== expected) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Wrong Password. Please try again.' }));
        return;
      }
      activeUser = email;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, email }));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/logout') {
      activeUser = null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/sync') {
      syncAttempts++;
      if (syncAttempts === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Transient backend timeout on attempt 1', attempt: syncAttempts }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, message: 'Workspace synchronized', attempt: syncAttempts }));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/dispatch-audit') {
      auditDispatchCount++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, committed: true, dispatchCount: auditDispatchCount }));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/metrics') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        syncAttempts,
        auditDispatchCount,
        authAttemptsByEmail: Object.fromEntries(authAttemptsByEmail.entries())
      }));
      return;
    }

    res.writeHead(404);
    res.end('Not Found');
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/`,
        getMetrics: () => ({
          syncAttempts,
          auditDispatchCount,
          authAttemptsByEmail: Object.fromEntries(authAttemptsByEmail.entries())
        }),
        close: () => new Promise(r => server.close(() => r()))
      });
    });
  });
}

module.exports = { startDemoServer };
