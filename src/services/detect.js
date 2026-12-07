/**
 * Finds the AI command-line tools installed on this computer.
 *
 * Order of search:
 *   1. A path you already saved in Settings (always wins - you are in control).
 *   2. The system PATH, via `where.exe` on Windows or `which` elsewhere.
 *   3. Known install locations. This matters because Codex is often installed
 *      by the ChatGPT editor extension into a folder that is NOT on the PATH,
 *      so step 2 alone would wrongly report "not installed".
 *
 * It also checks for API-key environment variables, because Claude Code and
 * Codex should use your existing subscriptions, not pay-per-use API billing.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as store from '../config/store.js';

const execFileAsync = promisify(execFile);
const isWindows = process.platform === 'win32';
const HOME = os.homedir();

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

/**
 * Ask the operating system where a command lives.
 *
 * On Windows this needs care. `where.exe claude` typically prints TWO results:
 *   C:\...\npm\claude       <- a shell script for Git Bash; Windows cannot run it directly
 *   C:\...\npm\claude.cmd   <- the real Windows launcher
 * Taking the first line would pick the unusable one, so we prefer a genuine
 * Windows executable extension and only fall back to the first result.
 */
async function whichCommand(name) {
  try {
    const cmd = isWindows ? 'where.exe' : 'which';
    const { stdout } = await execFileAsync(cmd, [name], { encoding: 'utf8', windowsHide: true });
    const results = stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (results.length === 0) return null;

    if (isWindows) {
      // Preference order: .cmd and .exe are directly runnable; .bat also works.
      for (const extension of ['.cmd', '.exe', '.bat']) {
        const match = results.find((p) => p.toLowerCase().endsWith(extension));
        if (match) return match;
      }
    }
    return results[0];
  } catch {
    return null; // Not on PATH. That is expected, not an error.
  }
}

/**
 * Fallback locations, checked only when the command is not on the PATH.
 * For Codex we scan the standalone-release folder because its name contains a
 * version number that changes with every update - we pick the newest.
 */
async function searchKnownLocations(tool) {
  const candidates = [];

  if (tool === 'claude') {
    candidates.push(
      path.join(HOME, 'AppData', 'Roaming', 'npm', isWindows ? 'claude.cmd' : 'claude'),
      path.join(HOME, '.claude', 'local', isWindows ? 'claude.exe' : 'claude'),
      '/usr/local/bin/claude',
      path.join(HOME, '.local', 'bin', 'claude'),
    );
  }

  if (tool === 'codex') {
    // Standalone releases: ~/.codex/packages/standalone/releases/<version>/bin/codex.exe
    const releasesDir = path.join(HOME, '.codex', 'packages', 'standalone', 'releases');
    try {
      const entries = await fs.readdir(releasesDir, { withFileTypes: true });
      const versions = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
      for (const version of versions) {
        candidates.push(path.join(releasesDir, version, 'bin', isWindows ? 'codex.exe' : 'codex'));
      }
    } catch { /* folder does not exist - fine */ }

    // Installed by the ChatGPT / Codex editor extension.
    for (const extRoot of [path.join(HOME, '.vscode', 'extensions'), path.join(HOME, '.cursor', 'extensions')]) {
      try {
        const entries = await fs.readdir(extRoot, { withFileTypes: true });
        const matches = entries
          .filter((e) => e.isDirectory() && /^openai\.(chatgpt|codex)/i.test(e.name))
          .map((e) => e.name)
          .sort()
          .reverse();
        for (const name of matches) {
          candidates.push(path.join(extRoot, name, 'bin', isWindows ? 'windows-x86_64' : 'linux-x86_64', isWindows ? 'codex.exe' : 'codex'));
        }
      } catch { /* no extensions folder */ }
    }

    candidates.push(
      path.join(HOME, 'AppData', 'Roaming', 'npm', isWindows ? 'codex.cmd' : 'codex'),
      path.join(HOME, '.cargo', 'bin', isWindows ? 'codex.exe' : 'codex'),
    );
  }

  if (tool === 'gh') {
    candidates.push(
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI', 'gh.exe'),
      '/usr/local/bin/gh',
      '/opt/homebrew/bin/gh',
    );
  }

  if (tool === 'lms') {
    candidates.push(path.join(HOME, '.lmstudio', 'bin', isWindows ? 'lms.exe' : 'lms'));
  }

  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return null;
}

/**
 * Run `<tool> --version` to confirm the file we found actually works.
 *
 * Windows detail: a `.cmd` or `.bat` file is a batch script, not a real
 * executable, so it can only be started through the command interpreter.
 * Without `shell: true` Node refuses to run it and we would wrongly conclude
 * the tool is broken. (npm installs Claude Code as `claude.cmd`.)
 */
async function probeVersion(executablePath, args = ['--version']) {
  const needsShell = isWindows && /\.(cmd|bat)$/i.test(executablePath);
  try {
    const { stdout, stderr } = needsShell
      // Quote the path: it often contains spaces, e.g. "C:\Program Files\...".
      ? await execFileAsync(`"${executablePath}" ${args.join(' ')}`, {
          encoding: 'utf8', windowsHide: true, timeout: 25000,
          maxBuffer: 1024 * 1024, shell: true,
        })
      : await execFileAsync(executablePath, args, {
          encoding: 'utf8', windowsHide: true, timeout: 25000,
          maxBuffer: 1024 * 1024,
        });
    return (stdout || stderr || '').trim().split(/\r?\n/)[0] || 'unknown';
  } catch {
    return null;
  }
}

/**
 * Locate one tool and verify it actually runs.
 *
 * We try each candidate in order of trust and RUN it before accepting it. A
 * path that exists but cannot be executed (a Git Bash shell script on Windows,
 * for example) is skipped rather than reported as working - otherwise the
 * dashboard would claim the tool is ready and then fail at the worst moment.
 */
export async function detectTool(tool, savedPath = '') {
  const candidates = [];

  if (savedPath) candidates.push({ path: savedPath, source: 'settings' });

  const onPath = await whichCommand(tool);
  if (onPath) candidates.push({ path: onPath, source: 'PATH' });

  const known = await searchKnownLocations(tool);
  if (known) candidates.push({ path: known, source: 'known install location' });

  let firstExisting = null;

  for (const candidate of candidates) {
    if (!(await exists(candidate.path))) continue;
    if (!firstExisting) firstExisting = candidate;

    const version = await probeVersion(candidate.path);
    if (version !== null) {
      return {
        tool,
        found: true,
        runnable: true,
        executablePath: candidate.path,
        version,
        source: candidate.source,
      };
    }
  }

  // Nothing ran. Report the file we found (if any) so the user can see what
  // was tried, but mark it clearly as not runnable.
  if (firstExisting) {
    return {
      tool,
      found: true,
      runnable: false,
      executablePath: firstExisting.path,
      version: null,
      source: firstExisting.source,
    };
  }

  return { tool, found: false, runnable: false, executablePath: null, version: null, source: null };
}

/**
 * Check for API keys that would bypass your subscription.
 * We only ever report whether a variable is SET - never its value.
 */
export function checkApiKeyEnvironment() {
  const warnings = [];
  for (const name of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) {
    if (process.env[name] && process.env[name].trim() !== '') {
      warnings.push({
        variable: name,
        message:
          `The environment variable ${name} is set on this computer. ` +
          `${name === 'ANTHROPIC_API_KEY' ? 'Claude Code' : 'Codex'} may use pay-per-use API billing ` +
          `instead of your existing subscription. If you did not intend that, unset the variable and restart.`,
      });
    }
  }
  return warnings;
}

/**
 * Detect everything and save the discovered paths into settings, so later runs
 * do not have to search the disk again.
 */
export async function detectAll() {
  const settings = await store.get('settings');

  const [claude, codex, gh, lms] = await Promise.all([
    detectTool('claude', settings.providers.claude.executablePath),
    detectTool('codex', settings.providers.codex.executablePath),
    detectTool('gh'),
    detectTool('lms'),
  ]);

  await store.update('settings', (s) => {
    if (claude.found) s.providers.claude.executablePath = claude.executablePath;
    if (codex.found) s.providers.codex.executablePath = codex.executablePath;
    s.providers.claude.available = Boolean(claude.found && claude.runnable);
    s.providers.codex.available = Boolean(codex.found && codex.runnable);
    s.providers.claude.version = claude.version;
    s.providers.codex.version = codex.version;
    s.tools = {
      gh: { found: gh.found, path: gh.executablePath, version: gh.version },
      lms: { found: lms.found, path: lms.executablePath, version: lms.version },
    };
  });

  return {
    claude,
    codex,
    gh,
    lms,
    apiKeyWarnings: checkApiKeyEnvironment(),
    openrouterConfigured: Boolean(process.env.OPENROUTER_API_KEY?.trim()),
  };
}
