/**
 * Rotating file log.
 *
 * Why this exists: until now the only thing written to disk was
 * data/history.json, which records finished MESSAGES. Anything that failed
 * before a run started - a `gh` call that could not reach GitHub, a bad PR
 * number, a provider that would not launch - went to the terminal and nowhere
 * else. A review that died in pre-flight therefore left no trace at all, and
 * the only way to date the failure was the mtime of data/settings.json.
 *
 * Two ways in, on purpose:
 *   1. getLogger('git').info('...')  - for new code, with a named scope.
 *   2. console.log / warn / error     - mirrored into the file by attachConsole(),
 *      so the 57 console calls already in the codebase (and the startup banner)
 *      are captured without rewriting a single one.
 *
 * Node has no logging.handlers.RotatingFileHandler, so rotation is done here:
 * when the current file would pass LOG_MAX_BYTES it is renamed to .1, the old
 * .1 becomes .2, and so on until the oldest is dropped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';
import { threadId } from 'node:worker_threads';

import { LOG_DIR, LOG_FILE } from '../config/paths.js';

/** DEBUG < INFO < WARN < ERROR. Anything below LOG_LEVEL is dropped. */
const LEVELS = { DEBUG: 10, INFO: 20, WARN: 30, ERROR: 40 };

const MAX_BYTES = Number(process.env.LOG_MAX_BYTES) || 50 * 1024 * 1024; // 50MB per file
/** Total files kept: the live one plus MAX_FILES-1 rotated backups. 10 x 50MB caps the folder at 500MB. */
const MAX_FILES = Number(process.env.LOG_MAX_FILES) || 10;
const THRESHOLD = LEVELS[(process.env.LOG_LEVEL || 'DEBUG').toUpperCase()] ?? LEVELS.DEBUG;

/** Open handle to the live file, and the byte count that decides when to rotate. */
let fd = null;
let written = 0;
/** Set while we are writing, so a failure inside the writer cannot re-enter the patched console. */
let inWrite = false;
let disabled = false;

function openFile() {
  if (fd !== null || disabled) return;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fd = fs.openSync(LOG_FILE, 'a');
    written = fs.fstatSync(fd).size;
  } catch (err) {
    // A log that cannot open must never take the server down with it.
    disabled = true;
    process.stderr.write(`[logger] file logging disabled: ${err.message}\n`);
  }
}

/**
 * Shuffle the backups along and start a fresh file.
 *
 * The handle is closed first because Windows refuses to rename a file that is
 * still open - on Linux the rename would quietly succeed and every later write
 * would land in the renamed file, so closing is required either way.
 */
function rotate() {
  try {
    if (fd !== null) { fs.closeSync(fd); fd = null; }

    const oldest = `${LOG_FILE}.${MAX_FILES - 1}`;
    if (fs.existsSync(oldest)) fs.rmSync(oldest, { force: true });

    for (let i = MAX_FILES - 2; i >= 1; i -= 1) {
      const from = `${LOG_FILE}.${i}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${LOG_FILE}.${i + 1}`);
    }
    if (fs.existsSync(LOG_FILE)) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch (err) {
    process.stderr.write(`[logger] rotation failed: ${err.message}\n`);
  } finally {
    written = 0;
    openFile();
  }
}

/**
 * Append one already-formatted line.
 *
 * Writes are synchronous. The volume here is small (a handful of lines per
 * run), and in exchange a line is on disk before the next statement executes -
 * so a crash or a Ctrl+C cannot swallow the entry that explains it.
 */
function writeLine(line) {
  if (disabled) return;
  openFile();
  if (fd === null) return;

  const buffer = Buffer.from(line, 'utf8');
  if (written + buffer.length > MAX_BYTES) rotate();
  if (fd === null) return;

  try {
    fs.writeSync(fd, buffer);
    written += buffer.length;
  } catch (err) {
    disabled = true;
    process.stderr.write(`[logger] write failed, file logging disabled: ${err.message}\n`);
  }
}

/**
 * One line, same shape every time, so the file can be grepped and sorted.
 *
 *   2026-12-09T10:17:24.109Z - [pid:20100|t0] - ERROR - api    - [review] ...
 *
 * pid and thread carry their weight even though the dashboard is one process:
 * it spawns Claude Code and Codex as children, and a second instance started
 * on another port appends to this same file. Without the pid an interleaved
 * log cannot tell those apart.
 */
function compose(level, scope, message) {
  const at = new Date().toISOString();
  return `${at} - [pid:${process.pid}|t${threadId}] - ${level.padEnd(5)} - ${String(scope).padEnd(8)} - ${message}\n`;
}

function emit(level, scope, args) {
  if (LEVELS[level] < THRESHOLD) return;
  if (inWrite) return; // re-entered from inside the writer; drop it rather than loop
  inWrite = true;
  try {
    writeLine(compose(level, scope, format(...args)));
  } finally {
    inWrite = false;
  }
}

/**
 * A named logger, the way `Log('intent_logger', ...)` gives you one.
 *
 * The scope replaces the ad-hoc '[git]' / '[api]' prefixes already used around
 * the codebase: it lands in its own column, so `findstr " git " myteam.log`
 * finds every Git line and nothing else.
 */
export function getLogger(scope) {
  return {
    debug: (...args) => emit('DEBUG', scope, args),
    info: (...args) => emit('INFO', scope, args),
    warn: (...args) => emit('WARN', scope, args),
    error: (...args) => emit('ERROR', scope, args),
  };
}

/**
 * Mirror console output into the file, keeping the terminal exactly as it was.
 *
 * Call once, at startup, before anything else prints. The console still writes
 * to the terminal unchanged - the startup banner stays readable - and a copy
 * goes to disk, which is what makes the file COMPLETE rather than only holding
 * whatever new code remembered to log.
 */
export function attachConsole() {
  const original = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
    debug: console.debug.bind(console),
  };

  const wrap = (name, level) => (...args) => {
    original[name](...args);
    emit(level, 'console', args);
  };

  console.log = wrap('log', 'INFO');
  console.info = wrap('info', 'INFO');
  console.warn = wrap('warn', 'WARN');
  console.error = wrap('error', 'ERROR');
  console.debug = wrap('debug', 'DEBUG');

  return original;
}

/** Flush and release the handle on shutdown. */
export function closeLog() {
  if (fd === null) return;
  try { fs.closeSync(fd); } catch { /* already gone */ }
  fd = null;
}

/** Where the log is and how big it has grown - shown by the startup banner. */
export function describeLog() {
  return { file: LOG_FILE, dir: LOG_DIR, maxBytes: MAX_BYTES, maxFiles: MAX_FILES, bytes: written };
}
