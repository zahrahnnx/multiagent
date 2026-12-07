/**
 * Claude Code connector.
 *
 * Verified against the installed CLI (`claude --help`, v2.0.11):
 *   -p, --print                      run without the interactive UI
 *   --model <model>                  pick the model ('sonnet', 'opus', or a full id)
 *   --output-format stream-json      emit one JSON object per line as it works
 *   --include-partial-messages       include token-by-token text deltas
 *   --add-dir <dir>                  extra readable folders (we do NOT use it)
 *
 * The prompt is sent on stdin, so long or non-English prompts are safe.
 *
 * Security: we never pass --dangerously-skip-permissions or
 * --permission-mode bypassPermissions. Claude runs with its normal
 * permission checks, inside the active workspace folder only.
 */
import { runCli, interpretResult, DEFAULT_TIMEOUT_MS } from './runner.js';

export const id = 'claude';
export const label = 'Claude Code';
export const kind = 'cli';
export const supportsStreaming = true;
export const supportsImageGeneration = false;

/**
 * Model options for Claude Code.
 *
 * Claude Code has no "list models" command, so this list comes from the two
 * authoritative sources: the installed CLI's own `--help` (which documents that
 * `--model` accepts "an alias for the latest model (e.g. 'sonnet' or 'opus') or
 * a model's full name") and Anthropic's published model ids.
 *
 * IMPORTANT, AND THE REASON FULL IDS COME FIRST:
 * The short aliases are resolved by the CLI itself, and an older CLI resolves
 * them to whatever was current when it was released. On the version installed
 * here (2.0.11) the aliases resolve to models that have since been retired, so
 * `--model haiku` fails with "404 not_found_error: model: claude-3-5-haiku-...".
 * Full model ids are sent through unchanged and therefore keep working. Each id
 * below was verified to run successfully against this installation.
 *
 * "Enter model name manually" is always available in the UI for anything new.
 */
export async function listModels() {
  return {
    source:
      'Anthropic published model ids (verified working on this installation) ' +
      'plus the aliases documented by the installed CLI\'s --help',
    models: [
      // --- Verified working here. Safe to pick. ---
      { id: 'claude-opus-5', label: 'claude-opus-5 - most capable (recommended)', group: 'Current models (recommended)' },
      { id: 'claude-sonnet-5', label: 'claude-sonnet-5 - fast and strong, good default', group: 'Current models (recommended)' },
      { id: 'claude-opus-4-8', label: 'claude-opus-4-8 - previous Opus', group: 'Current models (recommended)' },
      { id: 'claude-sonnet-4-6', label: 'claude-sonnet-4-6 - previous Sonnet', group: 'Current models (recommended)' },
      { id: 'claude-haiku-4-5', label: 'claude-haiku-4-5 - cheapest and fastest', group: 'Current models (recommended)' },

      // --- Resolved by the CLI; may point at a retired model on older CLIs. ---
      {
        id: 'opus', label: 'opus - alias, resolved by your CLI version', group: 'Aliases (may be out of date)',
        description: 'Convenient, but an older Claude Code can resolve this to a retired model and fail with a 404.',
      },
      {
        id: 'sonnet', label: 'sonnet - alias, resolved by your CLI version', group: 'Aliases (may be out of date)',
        description: 'Convenient, but an older Claude Code can resolve this to a retired model and fail with a 404.',
      },
      {
        id: 'haiku', label: 'haiku - alias, resolved by your CLI version', group: 'Aliases (may be out of date)',
        description: 'Convenient, but an older Claude Code can resolve this to a retired model and fail with a 404.',
      },
    ],
  };
}

/** Quick health check for the Settings panel. */
export async function testConnection(providerSettings) {
  const command = providerSettings.executablePath;
  if (!command) {
    return { ok: false, message: 'Claude Code executable was not found. Set its path in Settings.' };
  }
  try {
    const result = await runCli({
      command,
      args: ['--version'],
      input: '',
      timeoutMs: 30000,
    });
    if (result.code !== 0) {
      return { ok: false, message: `claude --version failed: ${result.stderr.trim() || result.code}` };
    }
    return { ok: true, message: `Connected. Version ${result.stdout.trim()}` };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

/**
 * Parse one line of Claude's stream-json output.
 * We extract only the visible assistant text; everything else is bookkeeping.
 */
function extractText(event) {
  // Token-by-token deltas (because of --include-partial-messages).
  if (event.type === 'stream_event') {
    const inner = event.event;
    if (inner?.type === 'content_block_delta' && inner.delta?.type === 'text_delta') {
      return { delta: inner.delta.text ?? '' };
    }
    return null;
  }
  // A complete assistant message.
  if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
    const text = event.message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    return text ? { full: text } : null;
  }
  // The final summary line, which carries the authoritative result.
  if (event.type === 'result') {
    if (event.is_error) {
      return { error: event.result || event.error || 'Claude Code reported an error.' };
    }
    return { final: typeof event.result === 'string' ? event.result : '' };
  }
  return null;
}

/**
 * Run one task.
 *
 * @param {object} task
 * @param {string} task.prompt      The full instruction (sent on stdin).
 * @param {string} task.model       Model id or alias.
 * @param {string} task.cwd         Approved workspace folder.
 * @param {function} task.onDelta   Called with each new piece of text.
 */
export async function run({ prompt, model, cwd, onDelta, providerSettings = {} }) {
  const command = providerSettings.executablePath;
  if (!command) {
    throw new Error(
      'Claude Code was not found on this computer. Open Settings and set the full path to the ' +
      '"claude" executable, or install it with: npm install -g @anthropic-ai/claude-code',
    );
  }

  const timeoutMs = providerSettings.timeoutMs || DEFAULT_TIMEOUT_MS;

  const args = [
    '-p',                                // non-interactive
    '--output-format', 'stream-json',    // machine-readable progress
    '--include-partial-messages',        // live text as it is written
    '--verbose',                         // required by the CLI for stream-json
  ];
  if (model && model.trim()) {
    args.push('--model', model.trim());
  }

  // Streaming JSON arrives in arbitrary chunks, so we buffer until each newline.
  let lineBuffer = '';
  let streamedText = '';
  let finalText = null;
  let streamError = null;

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return; // Not JSON (e.g. a stray warning). Ignore it.
    }
    const piece = extractText(event);
    if (!piece) return;

    if (piece.error) { streamError = piece.error; return; }
    if (piece.delta) {
      streamedText += piece.delta;
      onDelta?.(piece.delta);
    } else if (piece.full) {
      // If we did not receive deltas, show the whole message at once.
      if (!streamedText) {
        streamedText = piece.full;
        onDelta?.(piece.full);
      }
    } else if (piece.final !== undefined) {
      finalText = piece.final;
    }
  }

  const result = await runCli({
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

  interpretResult(result, { label: 'Claude Code', timeoutMs });

  if (streamError) {
    // A 404 on the model name is the single most common failure, and the raw
    // JSON is meaningless to a beginner. Explain it and say how to fix it.
    const notFound = /not_found_error|404/.test(streamError) && /model/i.test(streamError);
    if (notFound) {
      throw new Error(
        `The model "${model}" was rejected by Claude: it does not exist or is no longer available.\n\n` +
        `This usually happens when a short alias such as "opus", "sonnet" or "haiku" is used with an ` +
        `older Claude Code version, because the alias is resolved to a model that has since been retired.\n\n` +
        `HOW TO FIX: edit this employee and pick a model from the ` +
        `"Current models (recommended)" group, for example claude-sonnet-5 or claude-haiku-4-5. ` +
        `You can also update the CLI with:  claude update\n\n` +
        `Original message from Claude: ${streamError}`,
      );
    }
    throw new Error(`Claude Code error: ${streamError}`);
  }

  // Prefer the final result line; fall back to what we streamed.
  const text = (finalText && finalText.trim()) ? finalText : streamedText;

  if (!text.trim()) {
    throw new Error(
      'Claude Code finished but produced no text.\n' +
      (result.stderr.trim() || 'If this keeps happening, run "claude" once in a terminal to check you are logged in.'),
    );
  }

  return { text: text.trim(), raw: result.stdout, images: [] };
}
