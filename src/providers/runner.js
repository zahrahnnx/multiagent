/**
 * Shared helper for running a command-line AI tool safely.
 *
 * Three rules this file enforces for every CLI provider:
 *
 *  1. The prompt ALWAYS goes in through stdin, never as a command-line
 *     argument. Command lines have length limits and mangle quotes, newlines
 *     and non-English characters (Persian, Arabic, emoji). stdin has none of
 *     those problems.
 *  2. Everything is UTF-8, in and out.
 *  3. Every step has a hard timeout (10 minutes by default). A hung CLI can
 *     never block the dashboard forever.
 */
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import * as bus from '../services/bus.js';

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Turn raw CLI output into something worth showing on an employee card.
 *
 * Tools that stream JSON (Claude Code with --output-format stream-json) produce
 * pages of machine data that mean nothing to a person. We keep only plain-text
 * lines, and pull the human-readable message out of JSON lines when there is
 * one, so the card shows the actual problem instead of a wall of braces.
 */
function humanReadableOutput(text, maxLength = 1200) {
  const useful = [];

  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      // Try to rescue a readable message from the JSON.
      try {
        const parsed = JSON.parse(trimmed);
        const message =
          parsed.error?.message ?? parsed.message ??
          (typeof parsed.result === 'string' ? parsed.result : null);
        if (message && !/^\{/.test(message)) useful.push(String(message));
      } catch { /* not parseable - skip it rather than show noise */ }
      continue;
    }
    useful.push(trimmed);
  }

  const joined = [...new Set(useful)].join('\n');
  return joined.length > maxLength ? `${joined.slice(0, maxLength)}\n...(output shortened)` : joined;
}

/**
 * Run a CLI, feed it `input` on stdin, and stream its output back.
 *
 * @param {object}   options
 * @param {string}   options.command        Full path to the executable.
 * @param {string[]} options.args           Command-line flags (never the prompt).
 * @param {string}   options.input          The prompt, sent via stdin.
 * @param {string}   options.cwd            Working directory (the workspace).
 * @param {number}   options.timeoutMs      Hard limit for this step.
 * @param {function} options.onStdout       Called with each chunk of stdout.
 * @param {function} options.onStderr       Called with each chunk of stderr.
 * @returns {Promise<{code:number, stdout:string, stderr:string, timedOut:boolean, killed:boolean}>}
 */
export function runCli({
  command,
  args = [],
  input = '',
  cwd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onStdout,
  onStderr,
  env: extraEnv = {},
}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        windowsHide: true,
        // `.cmd` / `.bat` wrappers (how npm installs claude on Windows) can only
        // be started through the shell. Node 20+ refuses them otherwise.
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(command),
        env: {
          ...process.env,
          // Force UTF-8 so non-English text survives the round trip.
          PYTHONIOENCODING: 'utf-8',
          LANG: process.env.LANG || 'en_US.UTF-8',
          LC_ALL: process.env.LC_ALL || 'en_US.UTF-8',
          // Ask tools not to emit colour escape codes - they would show up as
          // garbage characters in the chat bubbles.
          NO_COLOR: '1',
          FORCE_COLOR: '0',
          ...extraEnv,
        },
      });
    } catch (err) {
      reject(new Error(`Could not start "${command}": ${err.message}`));
      return;
    }

    bus.registerProcess(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killed = false;
    let settled = false;

    // A StringDecoder keeps multi-byte UTF-8 characters intact when a character
    // happens to be split across two network/pipe chunks.
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');

    const timer = setTimeout(() => {
      timedOut = true;
      hardKill();
    }, timeoutMs);

    function hardKill() {
      killed = true;
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
        } else {
          child.kill('SIGTERM');
          setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 3000);
        }
      } catch { /* already gone */ }
    }

    child.stdout?.on('data', (buffer) => {
      const text = outDecoder.write(buffer);
      if (!text) return;
      stdout += text;
      try { onStdout?.(text); } catch (err) { console.warn('[runner] onStdout handler failed:', err.message); }
    });

    child.stderr?.on('data', (buffer) => {
      const text = errDecoder.write(buffer);
      if (!text) return;
      stderr += text;
      try { onStderr?.(text); } catch (err) { console.warn('[runner] onStderr handler failed:', err.message); }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bus.unregisterProcess(child);
      reject(new Error(`Failed to run "${command}": ${err.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bus.unregisterProcess(child);
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      resolve({ code: code ?? -1, stdout, stderr, timedOut, killed });
    });

    // Send the prompt on stdin, then close it so the tool knows input is done.
    if (child.stdin) {
      child.stdin.on('error', (err) => {
        // EPIPE just means the tool exited before reading all input.
        if (err.code !== 'EPIPE') console.warn('[runner] stdin error:', err.message);
      });
      child.stdin.setDefaultEncoding('utf8');
      child.stdin.end(input, 'utf8');
    }
  });
}

/**
 * Turn a finished process into either text or a helpful error.
 * We always surface the tool's real stderr, because that is what tells you
 * what actually went wrong (expired login, bad model name, and so on).
 */
export function interpretResult(result, { label, timeoutMs }) {
  if (result.timedOut) {
    // Describe the limit in whichever unit reads naturally.
    const spent = timeoutMs >= 60000
      ? `${Math.round(timeoutMs / 60000)} minute(s)`
      : `${Math.round(timeoutMs / 1000)} second(s)`;
    const detail = humanReadableOutput(result.stderr) || humanReadableOutput(result.stdout);
    throw new Error(
      `${label} ran out of time after ${spent} and was stopped.\n` +
      `You can raise this limit in Settings (maximum 10 minutes per step).` +
      (detail ? `\n\nWhat it managed to say first:\n${detail}` : ''),
    );
  }
  // Check this BEFORE the exit-code check. When you press Stop, the process is
  // terminated from outside this function, so it reports a non-zero exit code
  // with no error text - which would otherwise be shown as a confusing
  // "exited with error code 1" message instead of the real reason.
  if (bus.isStopRequested()) {
    throw new Error(`${label} was stopped because you pressed Stop Execution.`);
  }
  if (result.code !== 0) {
    const detail = [humanReadableOutput(result.stderr), humanReadableOutput(result.stdout)]
      .filter(Boolean).join('\n');
    throw new Error(
      `${label} stopped with an error (exit code ${result.code}).\n\n` +
      (detail || 'The tool produced no output explaining the failure.'),
    );
  }
  return result;
}
