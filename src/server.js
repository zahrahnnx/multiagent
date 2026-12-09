/**
 * My Team - server entry point.
 *
 * Start with:  npm start
 * Then open:   http://localhost:4318
 *
 * What happens on startup:
 *   1. Load the .env file (so OPENROUTER_API_KEY becomes available).
 *   2. Load saved data (employees, workflows, workspaces, settings).
 *   3. Search the computer for the Claude Code and Codex executables.
 *   4. Warn - loudly - if ANTHROPIC_API_KEY or OPENAI_API_KEY is set, because
 *      those could switch the CLIs from your subscription to API billing.
 *   5. Serve the dashboard and open a WebSocket for live updates.
 */
import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import path from 'node:path';
import fs from 'node:fs/promises';

import { PUBLIC_DIR, OUTPUT_DIR, ROOT } from './config/paths.js';
import * as store from './config/store.js';
import * as detect from './services/detect.js';
import * as bus from './services/bus.js';
import { attachConsole, closeLog, describeLog, getLogger } from './services/logger.js';
import { router as apiRouter } from './routes/api.js';

// Before anything prints, so the log file holds the whole session including
// the startup banner and any failure that happens during boot.
attachConsole();
const log = getLogger('server');

const PORT = Number(process.env.PORT) || 4318;
// Bind to loopback only. The dashboard can run AI tools on your machine, so it
// must never be reachable from the local network or the internet.
const HOST = '127.0.0.1';

const app = express();

// Accept large bodies: a pull-request diff sent for review can be sizeable.
app.use(express.json({ limit: '12mb' }));

// If a request body is not valid JSON, reply with JSON rather than Express's
// default HTML error page - the dashboard always expects JSON back.
app.use((err, req, res, next) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: `The request body was not valid JSON: ${err.message}` });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That request was too large to process.' });
  }
  return next(err);
});

// Basic hardening. Everything the page needs is served from this origin, so a
// strict policy costs nothing and blocks injected third-party scripts.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "connect-src 'self' ws://127.0.0.1:* ws://localhost:*",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; '),
  );
  next();
});

app.use('/api', apiRouter);

// Generated images, served read-only from the project's output folder.
app.use('/output', express.static(OUTPUT_DIR, {
  index: false,
  dotfiles: 'deny',
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-store'),
}));

// Note: the Pull Request flowchart and graph are drawn with our own SVG code
// (public/diagram.js). No charting library is loaded, so the app works fully
// offline and needs no relaxation of the Content-Security-Policy above.

app.use(express.static(PUBLIC_DIR, { index: 'index.html', dotfiles: 'deny' }));

// Anything unmatched returns the dashboard, so refreshing a sub-view works.
app.use((req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Unknown API endpoint.' });
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

const server = http.createServer(app);

// ---------------------------------------------------------------------------
// WebSocket: pushes every event to every open browser tab.
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ server, path: '/ws' });

// Without this listener, a server-level failure (such as the port already
// being in use) is re-thrown by the WebSocket server as an uncaught exception,
// and the user sees a stack trace instead of our clear explanation below.
wss.on('error', (err) => {
  if (err.code === 'EADDRINUSE') return; // handled by server.on('error')
  console.warn('[ws] server error:', err.message);
});

wss.on('connection', (socket, request) => {
  // Reject connections that did not come from this machine.
  const origin = request.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    socket.close(1008, 'Only local connections are allowed.');
    return;
  }

  socket.isAlive = true;
  socket.on('pong', () => { socket.isAlive = true; });

  // Send the current state so a tab opened mid-run catches up immediately.
  send(socket, {
    type: 'hello',
    at: new Date().toISOString(),
    messages: bus.getMessages(),
    run: bus.getRun(),
  });

  socket.on('error', (err) => console.warn('[ws] socket error:', err.message));
});

function send(socket, payload) {
  if (socket.readyState !== 1) return;
  try {
    socket.send(JSON.stringify(payload));
  } catch (err) {
    console.warn('[ws] send failed:', err.message);
  }
}

// Forward every bus event to all connected tabs.
bus.bus.on('event', (event) => {
  for (const socket of wss.clients) send(socket, event);
});

// Drop dead connections so they do not leak.
const heartbeat = setInterval(() => {
  for (const socket of wss.clients) {
    if (!socket.isAlive) { socket.terminate(); continue; }
    socket.isAlive = false;
    try { socket.ping(); } catch { /* already closing */ }
  }
}, 30000);
heartbeat.unref();

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
async function main() {
  console.log('');
  console.log('  My Team - starting up');
  console.log('  ---------------------');

  await store.init();
  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  // Anyone marked "working" in a previous session is not working now.
  await bus.resetAllStatuses();
  // Bring the previous session's rooms back, so reviews and debates survive a
  // restart instead of appearing to have been lost.
  const restored = await bus.restoreMessages();
  if (restored > 0) console.log(`  Restored ${restored} message(s) from the saved history.`);

  // --- Security check: API keys that would bypass your subscription ---------
  const keyWarnings = detect.checkApiKeyEnvironment();
  if (keyWarnings.length > 0) {
    console.log('');
    console.log('  ****************************** WARNING ******************************');
    for (const warning of keyWarnings) {
      console.log(`  ${warning.variable} is set on this computer.`);
      console.log(`  ${warning.message}`);
    }
    console.log('');
    console.log('  My Team itself never reads or sends these keys. However the CLI tools');
    console.log('  may prefer an API key over your logged-in subscription. To be sure you');
    console.log('  are billed through your subscription, unset the variable and restart.');
    console.log('  *********************************************************************');
    console.log('');
  } else {
    console.log('  Checked for API keys: none set. Claude Code and Codex will use');
    console.log('  your existing subscription logins.');
  }

  // --- Find the installed CLI tools ----------------------------------------
  const found = await detect.detectAll();

  const describe = (result, name) => {
    if (!result.found) return `  ${name.padEnd(14)} NOT FOUND`;
    const warn = result.runnable === false ? '  (found but did not run)' : '';
    return `  ${name.padEnd(14)} ${result.version ?? 'unknown version'}${warn}\n` +
           `                 ${result.executablePath}  [via ${result.source}]`;
  };

  console.log('');
  console.log('  Installed AI tools:');
  console.log(describe(found.claude, 'Claude Code'));
  console.log(describe(found.codex, 'Codex'));
  console.log(`  ${'LM Studio'.padEnd(14)} ${found.lms.found ? 'CLI present' : 'CLI not found'} - the dashboard talks to its server over HTTP`);
  console.log(`  ${'OpenRouter'.padEnd(14)} ${found.openrouterConfigured ? 'API key found in .env' : 'no API key yet (add OPENROUTER_API_KEY to .env)'}`);
  console.log(`  ${'GitHub CLI'.padEnd(14)} ${found.gh.found ? found.gh.version : 'not found - Pull Request features will use local Git only'}`);

  // Tell the user plainly if a tool they expect is missing.
  const missing = [];
  if (!found.claude.found) missing.push('Claude Code');
  if (!found.codex.found) missing.push('OpenAI Codex');
  if (missing.length > 0) {
    console.log('');
    console.log(`  NOTE: ${missing.join(' and ')} could not be located.`);
    console.log('  Employees using that provider will show a clear error instead of running.');
    console.log('  You can set the exact path yourself in the dashboard under Settings.');
  }

  const logInfo = describeLog();
  console.log('');
  console.log(`  Logging to    ${logInfo.file}`);
  console.log(`                ${Math.round(logInfo.maxBytes / 1024 / 1024)}MB per file, ${logInfo.maxFiles} files kept.`);

  server.listen(PORT, HOST, () => {
    console.log('');
    console.log('  =====================================================');
    console.log(`   My Team is ready:  http://localhost:${PORT}`);
    console.log('  =====================================================');
    console.log('');
    console.log('   Press Ctrl+C to stop the server.');
    console.log('');
  });
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('');
    console.error(`  Port ${PORT} is already in use.`);
    console.error(`  Either close the other program, or start on a different port:`);
    console.error(`    PORT=4400 npm start        (macOS / Linux / Git Bash)`);
    console.error(`    $env:PORT=4400; npm start  (Windows PowerShell)`);
    console.error('');
    process.exit(1);
  }
  console.error('[server]', err);
  process.exit(1);
});

// Shut down tidily, killing any AI process still running.
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n  Shutting down...');
    try { bus.stopRun(); } catch { /* nothing running */ }
    clearInterval(heartbeat);
    for (const socket of wss.clients) socket.close(1001, 'Server shutting down');
    log.info(`shutting down on ${signal}`);
    server.close(() => { closeLog(); process.exit(0); });
    // Do not hang forever if a socket refuses to close.
    setTimeout(() => { closeLog(); process.exit(0); }, 4000).unref();
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('[unhandled rejection]', reason);
});

main().catch((err) => {
  console.error('  Failed to start:', err);
  process.exit(1);
});
