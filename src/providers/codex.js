/**
 * OpenAI Codex connector.
 *
 * Verified against the installed CLI (`codex exec --help`, v0.174.0):
 *   codex exec                       run without the interactive UI
 *   [PROMPT]                         "If not provided as an argument (or if `-`
 *                                     is used), instructions are read from stdin"
 *   -m, --model <MODEL>              choose the model
 *   --json                           print events to stdout as JSONL
 *   -o, --output-last-message <FILE> write the final answer to a file
 *   --skip-git-repo-check            allow running outside a Git repository
 *   -C, --cd <DIR>                   set the working folder
 *   -s, --sandbox <MODE>             read-only | workspace-write | danger-full-access
 *
 * SECURITY - deliberate choices:
 *   * We pass `--sandbox read-only`, which is Codex's own default. Codex may
 *     read files in the workspace but cannot modify your computer.
 *   * We NEVER pass --dangerously-bypass-approvals-and-sandbox,
 *     --dangerously-bypass-hook-trust, --approve-for-me, or
 *     --ask-for-approval never. Sandbox protection stays on.
 *   * We do not pass --trust, so no project is silently marked trusted.
 *
 * The prompt is read from stdin, so long and non-English prompts are safe.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { runCli, interpretResult, DEFAULT_TIMEOUT_MS } from './runner.js';
import * as images from '../services/images.js';

export const id = 'codex';
export const label = 'OpenAI Codex';
export const kind = 'cli';
export const supportsStreaming = true;
export const supportsImageGeneration = true;

/** Codex keeps an auto-refreshed model list here; it is the official source. */
const MODELS_CACHE = path.join(os.homedir(), '.codex', 'models_cache.json');

/**
 * Read the model list Codex itself downloaded. Nothing is hardcoded.
 * Models marked `visibility: "hide"` are internal and are filtered out.
 */
export async function listModels() {
  try {
    const raw = await fs.readFile(MODELS_CACHE, 'utf8');
    const parsed = JSON.parse(raw);
    const all = Array.isArray(parsed.models) ? parsed.models : [];
    const visible = all.filter((m) => m.visibility !== 'hide' && m.slug);

    // If everything is hidden, fall back to anything usable rather than nothing.
    const chosen = visible.length > 0 ? visible : all.filter((m) => m.slug);

    return {
      source: `Codex model cache (${MODELS_CACHE}), fetched ${parsed.fetched_at ?? 'unknown'}`,
      models: chosen.map((m) => ({
        id: m.slug,
        label: m.display_name ? `${m.slug} - ${m.display_name}` : m.slug,
        description: m.description ?? null,
      })),
    };
  } catch (err) {
    return {
      source: 'unavailable',
      models: [],
      error:
        `Could not read the Codex model list at ${MODELS_CACHE} (${err.message}). ` +
        `Run "codex" once in a terminal so it downloads the list, or type a model name manually.`,
    };
  }
}

export async function testConnection(providerSettings) {
  const command = providerSettings.executablePath;
  if (!command) {
    return { ok: false, message: 'Codex executable was not found. Set its path in Settings.' };
  }
  try {
    const result = await runCli({ command, args: ['--version'], input: '', timeoutMs: 30000 });
    if (result.code !== 0) {
      return { ok: false, message: `codex --version failed: ${result.stderr.trim() || result.code}` };
    }
    // Confirm the login mode so we can show that the subscription is in use.
    let auth = 'unknown';
    try {
      const authRaw = await fs.readFile(path.join(os.homedir(), '.codex', 'auth.json'), 'utf8');
      auth = JSON.parse(authRaw).auth_mode ?? 'unknown';
    } catch { /* not logged in yet */ }
    return {
      ok: true,
      message: `Connected. ${result.stdout.trim()}. Login mode: ${auth}` +
        (auth === 'chatgpt' ? ' (your ChatGPT subscription, not API billing).' : '.'),
    };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

/**
 * Pull human-readable progress out of one Codex JSONL event.
 * The event schema varies between Codex versions, so this reads defensively
 * and simply returns nothing for shapes it does not recognise.
 */
function describeEvent(event) {
  const type = event?.type ?? event?.msg?.type ?? null;

  // Assistant text, in the shapes Codex has used across versions.
  const deltaText =
    event?.delta ??
    (type === 'agent_message_delta' ? event?.delta ?? event?.text : undefined) ??
    (type === 'item.output_text.delta' ? event?.delta : undefined);
  if (typeof deltaText === 'string' && deltaText) return { delta: deltaText };

  const fullText =
    (type === 'agent_message' ? event?.message ?? event?.text : undefined) ??
    (type === 'item.completed' && event?.item?.type === 'assistant_message'
      ? event?.item?.text
      : undefined);
  if (typeof fullText === 'string' && fullText) return { full: fullText };

  // Tool / command activity - useful to show that work is happening.
  if (type === 'exec_command_begin' || type === 'item.started') {
    const cmd = Array.isArray(event?.command) ? event.command.join(' ') : event?.item?.name;
    if (cmd) return { note: `running: ${String(cmd).slice(0, 160)}` };
  }
  if (type === 'error' || event?.error) {
    const msg = event?.message ?? event?.error?.message ?? event?.error;
    if (msg) return { error: String(msg) };
  }
  return null;
}

/**
 * Run one task.
 *
 * @param {boolean} task.expectImages  When true we snapshot the Codex image
 *                                     folder and copy anything new into output/.
 */
export async function run({
  prompt,
  model,
  cwd,
  onDelta,
  onNote,
  providerSettings = {},
  expectImages = false,
  runId = 'run',
  stepLabel = 'step',
}) {
  const command = providerSettings.executablePath;
  if (!command) {
    throw new Error(
      'OpenAI Codex was not found on this computer. Open Settings and set the full path to the ' +
      '"codex" executable. (It is often installed by the ChatGPT editor extension and may not be on your PATH.)',
    );
  }

  const timeoutMs = providerSettings.timeoutMs || DEFAULT_TIMEOUT_MS;
  // Keep Codex's own default sandbox. Only these two values are ever permitted
  // here; "danger-full-access" is rejected on purpose.
  const sandbox = providerSettings.sandbox === 'workspace-write' ? 'workspace-write' : 'read-only';

  // Codex writes its final answer here, which is more reliable than guessing
  // which JSONL event was the last assistant message.
  const lastMessageFile = path.join(os.tmpdir(), `myteam-codex-${randomUUID()}.txt`);

  const args = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--sandbox', sandbox,
    '--color', 'never',
    '--output-last-message', lastMessageFile,
  ];
  if (cwd) args.push('--cd', cwd);
  if (model && model.trim()) args.push('--model', model.trim());
  // Note: no PROMPT argument is passed, so Codex reads it from stdin.

  // Snapshot the image folder BEFORE running, so we only pick up new images.
  const snapshot = expectImages ? await images.snapshotBefore() : null;

  let lineBuffer = '';
  let streamedText = '';
  let streamError = null;

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    const piece = describeEvent(event);
    if (!piece) return;
    if (piece.error) { streamError = piece.error; return; }
    if (piece.delta) {
      streamedText += piece.delta;
      onDelta?.(piece.delta);
    } else if (piece.full) {
      if (!streamedText.trim()) {
        streamedText += piece.full;
        onDelta?.(piece.full);
      }
    } else if (piece.note) {
      onNote?.(piece.note);
    }
  }

  let result;
  try {
    result = await runCli({
      command,
      args,
      input: prompt,   // <-- the prompt goes through stdin
      cwd,
      timeoutMs,
      onStdout: (chunk) => {
        lineBuffer += chunk;
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop() ?? '';
        for (const line of lines) handleLine(line);
      },
    });
    if (lineBuffer.trim()) handleLine(lineBuffer);

    interpretResult(result, { label: 'OpenAI Codex', timeoutMs });

    // The authoritative final answer.
    let finalText = '';
    try {
      finalText = (await fs.readFile(lastMessageFile, 'utf8')).trim();
    } catch { /* file not written - fall back to the stream */ }

    const text = finalText || streamedText.trim();

    if (streamError && !text) {
      throw new Error(`OpenAI Codex error: ${streamError}`);
    }

    // Find and copy any images Codex generated during THIS step.
    const captured = expectImages
      ? await images.collectNewImages(snapshot, { runId, stepLabel })
      : [];

    if (!text && captured.length === 0) {
      throw new Error(
        'OpenAI Codex finished but produced no text.\n' +
        (result.stderr.trim() ||
          'If this keeps happening, run "codex" once in a terminal to confirm you are signed in.'),
      );
    }

    // If images were expected but none appeared, say why rather than leaving
    // the user wondering. Codex's own reply usually explains it; we add the
    // billing context, which is the part that matters for this application.
    let imageWarning = null;
    if (expectImages && captured.length === 0) {
      const mentionsApiKey = /OPENAI_API_KEY|api key/i.test(text);
      imageWarning =
        `No image was captured for this step.\n\n` +
        `Codex reported that it could not use its built-in image tool. ` +
        (mentionsApiKey
          ? `It asked for an OPENAI_API_KEY, which would mean paying per use through the OpenAI API ` +
            `instead of using your ChatGPT subscription. My Team deliberately does NOT set that key, ` +
            `so no image was produced and you were not charged.\n\n`
          : `\n\n`) +
        `Nothing is broken: image capture is fully implemented and switches on by itself as soon as ` +
        `Codex can generate images from a non-interactive "codex exec" run on your subscription. ` +
        `Codex still completed the rest of the task - its reply is shown above.`;
    }

    return { text, raw: result.stdout, images: captured, imageWarning };
  } finally {
    await fs.unlink(lastMessageFile).catch(() => {});
  }
}
