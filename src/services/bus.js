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

export function clearMessages() {
  roomMessages = [];
  emit('messages:cleared', {});
}
