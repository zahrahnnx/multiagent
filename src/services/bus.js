/**
 * The event bus and run manager.
 *
 * Everything that happens during a workflow (an employee starts, streams text,
 * finishes, fails) is published here as an event. The WebSocket layer forwards
 * those events to the browser, which is how the dashboard updates live without
 * you pressing refresh.
 *
 * It also owns "run state": at most one workflow runs at a time, and the Stop
 * button works by flipping a flag that every orchestrator checks between steps,
 * plus killing any process that is currently running.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import * as store from '../config/store.js';

export const bus = new EventEmitter();
// Many browser tabs plus internal listeners; the default limit of 10 is too low.
bus.setMaxListeners(100);

/** Employee status values shown on the cards. */
export const STATUS = {
  IDLE: 'idle',
  WORKING: 'working',
  COMPLETED: 'completed',
  ERROR: 'error',
};

/** Messages kept in memory for the collaboration room (also persisted to history). */
let roomMessages = [];

/** The currently active run, or null when nothing is running. */
let currentRun = null;

/** Processes that must be killed if the user presses Stop. */
const liveProcesses = new Set();

export function registerProcess(child) {
  liveProcesses.add(child);
}
export function unregisterProcess(child) {
  liveProcesses.delete(child);
}

export function isRunning() {
  return Boolean(currentRun && !currentRun.finished);
}

export function getRun() {
  return currentRun;
}

/** True once Stop has been pressed; orchestrators must not start new steps. */
export function isStopRequested() {
  return Boolean(currentRun?.stopRequested);
}

/**
 * Begin a run. Throws if one is already in progress, so two workflows can never
 * fight over the same employees and workspace.
 */
export function startRun({ mode, workspaceId, meta = {} }) {
  if (isRunning()) {
    const err = new Error('A workflow is already running. Stop it before starting another.');
    err.statusCode = 409;
    throw err;
  }
  currentRun = {
    id: randomUUID(),
    mode,
    workspaceId,
    meta,
    startedAt: new Date().toISOString(),
    stopRequested: false,
    finished: false,
  };
  emit('run:start', { run: publicRun() });
  return currentRun;
}

export function finishRun({ status = 'completed', error = null } = {}) {
  if (!currentRun) return null;
  currentRun.finished = true;
  currentRun.finishedAt = new Date().toISOString();
  currentRun.status = currentRun.stopRequested ? 'stopped' : status;
  currentRun.error = error;
  const snapshot = publicRun();
  emit('run:end', { run: snapshot });
  currentRun = null;
  return snapshot;
}

/**
 * Stop the current run. We ask nicely first, then force-kill, so a well-behaved
 * CLI gets the chance to flush its output before it dies.
 */
export function stopRun() {
  if (!currentRun) return { stopped: false, reason: 'Nothing is running.' };
  currentRun.stopRequested = true;
  emit('run:stopping', { run: publicRun() });

  for (const child of [...liveProcesses]) {
    try {
      if (process.platform === 'win32') {
        // On Windows a CLI often spawns child processes (node -> cmd -> exe).
        // /T kills the whole tree so nothing is left running in the background.
        spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000);
      }
    } catch (err) {
      console.warn('[bus] Could not stop a process:', err.message);
    }
  }
  return { stopped: true };
}

function publicRun() {
  if (!currentRun) return null;
  const { id, mode, workspaceId, meta, startedAt, finishedAt, status, error, stopRequested } = currentRun;
  return { id, mode, workspaceId, meta, startedAt, finishedAt, status, error, stopRequested };
}

/** Publish an event to every connected browser. */
export function emit(type, payload = {}) {
  bus.emit('event', { type, at: new Date().toISOString(), ...payload });
}

/** Longest error text we keep on an employee record, to stop the saved file
 *  growing without bound when a tool dumps a huge diagnostic. The full text is
 *  still shown in the collaboration room and the history file. */
const MAX_STORED_ERROR = 2000;

function trimError(text) {
  if (!text) return null;
  const value = String(text);
  return value.length > MAX_STORED_ERROR
    ? `${value.slice(0, MAX_STORED_ERROR)}\n...(message shortened - see the Collaboration Room for the full text)`
    : value;
}

/** Update one employee's status (and optional error text) everywhere at once. */
export async function setEmployeeStatus(employeeId, status, extra = {}) {
  await store.update('employees', (list) => {
    const employee = list.find((e) => e.id === employeeId);
    if (employee) {
      employee.status = status;
      employee.lastError = status === STATUS.ERROR
        ? (trimError(extra.error) ?? employee.lastError)
        : null;
      employee.updatedAt = new Date().toISOString();
      if (extra.currentTask !== undefined) employee.currentTask = extra.currentTask;
    }
  });
  emit('employee:status', { employeeId, status, ...extra });
}

/** Reset everyone to Idle - used at the end of a run and on startup. */
export async function resetAllStatuses() {
  await store.update('employees', (list) => {
    for (const employee of list) {
      if (employee.status === STATUS.WORKING) {
        employee.status = STATUS.IDLE;
        employee.currentTask = null;
      }
    }
  });
  emit('employees:reset', {});
}

/**
 * Add a message to the collaboration room. Every message records who sent it,
 * who it was addressed to, and when - which is what the room UI displays.
 */
export async function addMessage(message) {
  const full = {
    id: randomUUID(),
    runId: currentRun?.id ?? null,
    mode: currentRun?.mode ?? message.mode ?? null,
    at: new Date().toISOString(),
    from: message.from ?? 'System',
    fromId: message.fromId ?? null,
    to: message.to ?? 'Team',
    toId: message.toId ?? null,
    role: message.role ?? 'message',
    status: message.status ?? null,
    text: message.text ?? '',
    images: message.images ?? [],
    meta: message.meta ?? {},
  };
  roomMessages.push(full);
  if (roomMessages.length > 1000) roomMessages.splice(0, roomMessages.length - 1000);
  emit('message', { message: full });
  await store.appendHistory(full);
  return full;
}

/**
 * Create or update a streaming message. While an employee is typing we keep
 * patching the same message instead of adding hundreds of new ones.
 */
export function streamMessage(id, chunk) {
  const message = roomMessages.find((m) => m.id === id);
  if (message) message.text += chunk;
  emit('message:chunk', { id, chunk });
}

export function getMessages() {
  return roomMessages;
}

/**
 * Record a step's final state - its text, status and timing - and flush it.
 *
 * This exists because a message is saved to history the moment it is created,
 * while it is still an empty placeholder with status "working". The streamed
 * text was then patched into the in-memory object only. Because the history
 * cache holds the very same objects, the completed text reached the file only
 * if some LATER message happened to trigger a write - so the last step of a
 * run, which is usually the one you actually wanted, came back blank after a
 * restart. Writing here makes that deterministic instead of incidental.
 */
export async function finalizeMessage(id, { meta = {}, ...patch }) {
  const message = roomMessages.find((m) => m.id === id);
  if (!message) return null;

  Object.assign(message, patch);
  message.meta = { ...message.meta, ...meta };

  // The history entry IS this object, so it is already up to date in memory;
  // this rewrites the file so the final state survives a restart.
  await store.update('history', () => {});
  return message;
}

/**
 * How many past messages come back after a restart.
 *
 * The history file keeps far more than this, but every restored message is
 * sent to each browser that connects and rendered into a room, so the limit
 * is about keeping the dashboard quick to open - not about what is kept.
 */
const RESTORE_LIMIT = 400;

/**
 * Reload the rooms from the history file at startup.
 *
 * Without this the messages were saved to disk faithfully and then never read
 * back, so every restart looked like the reviews had been lost when in fact
 * they were sitting in data/history.json the whole time.
 */
export async function restoreMessages() {
  const [history, settings] = await Promise.all([store.get('history'), store.get('settings')]);
  const clearedAt = settings.room?.clearedAt ?? null;

  const kept = clearedAt ? history.filter((m) => m.at > clearedAt) : history;

  roomMessages = kept.slice(-RESTORE_LIMIT).map((message) => (
    // A step that was mid-flight when the process died is not still running.
    // Left as "working" it would show a spinner that never resolves.
    message.status === 'working'
      ? {
          ...message,
          status: 'error',
          meta: {
            ...message.meta,
            error: 'The app was restarted while this step was running, so its result was never saved.',
            // Tells the room to offer a retry. It is not the same as a step
            // that genuinely failed: nothing went wrong with the work, it was
            // simply cut off, so running it again is expected to succeed.
            interrupted: true,
          },
        }
      : message
  ));

  return roomMessages.length;
}

/**
 * Empty the rooms on screen.
 *
 * The history file is deliberately left alone - it is the record of what your
 * employees actually did. Clearing only moves the watermark, so the cleared
 * conversations stay on disk but do not come back on the next restart.
 */
export async function clearMessages() {
  roomMessages = [];
  await store.update('settings', (settings) => {
    settings.room = { ...settings.room, clearedAt: new Date().toISOString() };
  });
  emit('messages:cleared', {});
}
