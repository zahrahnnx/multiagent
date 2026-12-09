/**
 * A tiny JSON-file database.
 *
 * Why not SQLite? This app's data is small (a few dozen employees, workflows and
 * history entries). Plain JSON files need no native modules, no database server,
 * and you can open them in Notepad to see exactly what the app saved.
 *
 * Writes are atomic: we write to a temporary file and then rename it. A crash
 * mid-write therefore can never leave a half-written, unreadable file behind.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, OUTPUT_DIR, FILES } from './paths.js';

/** Defaults used the very first time the app ever runs. */
const DEFAULTS = {
  settings: {
    providers: {
      claude: {
        id: 'claude',
        label: 'Claude Code',
        kind: 'cli',
        enabled: true,
        // Filled in automatically by the CLI detector on first boot.
        executablePath: '',
        timeoutMs: 600000,
      },
      codex: {
        id: 'codex',
        label: 'OpenAI Codex',
        kind: 'cli',
        enabled: true,
        executablePath: '',
        timeoutMs: 600000,
        // Security: read-only is the Codex default and we keep it.
        sandbox: 'read-only',
      },
      lmstudio: {
        id: 'lmstudio',
        label: 'LM Studio',
        kind: 'openai-compatible',
        enabled: true,
        baseUrl: 'http://127.0.0.1:1234/v1',
        timeoutMs: 600000,
        // LM Studio's local server ignores the key, but the header must exist.
        apiKeyEnvVar: null,
      },
      openrouter: {
        id: 'openrouter',
        label: 'OpenRouter',
        kind: 'openai-compatible',
        enabled: true,
        baseUrl: 'https://openrouter.ai/api/v1',
        timeoutMs: 600000,
        // The key is read from this environment variable only - never stored here.
        apiKeyEnvVar: 'OPENROUTER_API_KEY',
      },
    },
    manager: {
      maxSteps: 6,
    },
    discussion: {
      defaultRounds: 3,
      maxRounds: 6,
    },
    room: {
      // When you press "Clear all", the rooms on screen are emptied but the
      // history file is kept - so instead of deleting anything we remember
      // when you cleared, and refuse to restore anything older. Null means
      // nothing has been cleared, so the whole history comes back.
      clearedAt: null,
    },
    activeWorkspaceId: null,
    // Folders the user has explicitly approved for this session, beyond the
    // active workspace. Starts empty every time the app is installed.
    extraAllowedPaths: [],
    // The Git & Pull Requests panel picks its own repository, independently of
    // which workspace the employees are working in. One repository at a time.
    // `repoPath: null` means "use the active workspace", which is how the panel
    // behaved before it had its own picker.
    git: {
      repoPath: null,
      // Previously selected repositories, most recent first, so switching
      // between projects is one click.
      recent: [],
    },
  },
  employees: [],
  workflows: [],
  workspaces: [],
  history: [],
};

/** In-memory copy so reads are instant; files are the durable backup. */
const cache = new Map();

async function ensureDirs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(OUTPUT_DIR, { recursive: true });
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Deep-merge saved settings over the defaults. This means when a future version
 * of the app adds a new setting, existing users get the new default instead of
 * `undefined` - their saved file does not need to be migrated by hand.
 */
function mergeDefaults(defaults, saved) {
  if (Array.isArray(defaults)) return Array.isArray(saved) ? saved : clone(defaults);
  if (defaults && typeof defaults === 'object') {
    const out = clone(defaults);
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [key, value] of Object.entries(saved)) {
        out[key] = key in defaults ? mergeDefaults(defaults[key], value) : value;
      }
    }
    return out;
  }
  return saved === undefined ? defaults : saved;
}

async function load(key) {
  const file = FILES[key];
  if (!file) throw new Error(`Unknown data file: ${key}`);
  try {
    const raw = await fs.readFile(file, 'utf8');
    return mergeDefaults(DEFAULTS[key], JSON.parse(raw));
  } catch (err) {
    if (err.code === 'ENOENT') return clone(DEFAULTS[key]);
    // A corrupt file should not stop the app. Keep a copy and start clean.
    console.warn(`[store] ${path.basename(file)} is unreadable (${err.message}).`);
    try {
      await fs.rename(file, `${file}.corrupt-${Date.now()}`);
      console.warn(`[store] Saved the damaged file aside and started from defaults.`);
    } catch { /* nothing more we can do */ }
    return clone(DEFAULTS[key]);
  }
}

/** Read a collection. Always returns the live in-memory object. */
export async function get(key) {
  if (!cache.has(key)) cache.set(key, await load(key));
  return cache.get(key);
}

/** Replace a collection and persist it to disk atomically. */
export async function set(key, value) {
  const file = FILES[key];
  if (!file) throw new Error(`Unknown data file: ${key}`);
  cache.set(key, value);
  await ensureDirs();
  const tmp = `${file}.tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await fs.rename(tmp, file);
  return value;
}

/** Read-modify-write helper: `await update('employees', list => { list.push(x); })` */
export async function update(key, mutator) {
  const current = await get(key);
  const result = mutator(current);
  await set(key, result === undefined ? current : result);
  return get(key);
}

/** Load every collection once at startup so the first request is fast. */
export async function init() {
  await ensureDirs();
  await Promise.all(Object.keys(FILES).map((k) => get(k)));
}

/** Append to execution history, keeping the file from growing without limit. */
const HISTORY_LIMIT = 2000;
export async function appendHistory(entry) {
  await update('history', (list) => {
    list.push(entry);
    if (list.length > HISTORY_LIMIT) list.splice(0, list.length - HISTORY_LIMIT);
  });
  return entry;
}
