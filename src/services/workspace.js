/**
 * Workspace management and the folder security guard.
 *
 * Rule: every employee in a workflow works inside the SAME selected workspace
 * folder. Nothing may reach outside it unless you have explicitly approved that
 * other folder in Settings.
 *
 * The guard resolves paths to their real location on disk before comparing, so
 * tricks like "..\..\Windows" or a symbolic link pointing elsewhere are caught.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as store from '../config/store.js';
import { ROOT } from '../config/paths.js';

/** Resolve a path to its real location, following symbolic links. */
async function realPath(target) {
  try {
    return await fs.realpath(target);
  } catch {
    // The folder may not exist yet; fall back to a plain absolute path.
    return path.resolve(target);
  }
}

/** Case-insensitive on Windows, case-sensitive elsewhere. */
function normalise(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when `child` is inside `parent` (or is `parent` itself). */
export function isInside(parent, child) {
  const a = normalise(parent);
  const b = normalise(child);
  if (a === b) return true;
  const rel = path.relative(a, b);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function listWorkspaces() {
  return store.get('workspaces');
}

export async function getActiveWorkspace() {
  const [settings, workspaces] = await Promise.all([store.get('settings'), store.get('workspaces')]);
  if (!settings.activeWorkspaceId) return null;
  return workspaces.find((w) => w.id === settings.activeWorkspaceId) ?? null;
}

/**
 * Add an existing folder as a workspace. We refuse folders that do not exist,
 * are not folders, or are a drive root (too broad to be safe).
 */
export async function addWorkspace({ name, folderPath }) {
  if (!folderPath || typeof folderPath !== 'string') {
    throw Object.assign(new Error('Please provide the full path to an existing project folder.'), { statusCode: 400 });
  }

  const resolved = path.resolve(folderPath.trim());
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw Object.assign(
      new Error(`That folder does not exist: ${resolved}`),
      { statusCode: 400 },
    );
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error(`That path is a file, not a folder: ${resolved}`), { statusCode: 400 });
  }
  if (path.parse(resolved).root === resolved) {
    throw Object.assign(
      new Error('For safety, a whole drive (like C:\\) cannot be a workspace. Pick a specific project folder.'),
      { statusCode: 400 },
    );
  }

  const real = await realPath(resolved);
  const workspaces = await store.get('workspaces');
  const existing = workspaces.find((w) => normalise(w.path) === normalise(real));
  if (existing) return existing;

  const workspace = {
    id: randomUUID(),
    name: (name && name.trim()) || path.basename(real),
    path: real,
    createdAt: new Date().toISOString(),
  };

  await store.update('workspaces', (list) => { list.push(workspace); });

  // The first workspace you add becomes active automatically.
  const settings = await store.get('settings');
  if (!settings.activeWorkspaceId) {
    await store.update('settings', (s) => { s.activeWorkspaceId = workspace.id; });
  }
  return workspace;
}

export async function removeWorkspace(id) {
  await store.update('workspaces', (list) => {
    const index = list.findIndex((w) => w.id === id);
    if (index >= 0) list.splice(index, 1);
  });
  await store.update('settings', (s) => {
    if (s.activeWorkspaceId === id) s.activeWorkspaceId = null;
  });
}

export async function setActiveWorkspace(id) {
  const workspaces = await store.get('workspaces');
  if (id !== null && !workspaces.find((w) => w.id === id)) {
    throw Object.assign(new Error('That workspace does not exist.'), { statusCode: 404 });
  }
  await store.update('settings', (s) => { s.activeWorkspaceId = id; });
  return getActiveWorkspace();
}

/**
 * The guard every provider calls before it is allowed to run.
 * Returns the approved working directory, or throws with a clear explanation.
 */
export async function resolveWorkingDirectory() {
  const workspace = await getActiveWorkspace();
  if (!workspace) {
    throw Object.assign(
      new Error(
        'No workspace is selected. Open the Workspaces panel, add one of your project folders, ' +
        'and select it. Employees are only allowed to work inside the selected folder.',
      ),
      { statusCode: 400 },
    );
  }

  const real = await realPath(workspace.path);
  try {
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new Error('not a directory');
  } catch {
    throw Object.assign(
      new Error(`The active workspace folder is missing or unreadable: ${workspace.path}`),
      { statusCode: 400 },
    );
  }
  return real;
}

/**
 * Check whether a path an employee wants to touch is permitted.
 * Used by the Git panel and the "request permission" flow.
 */
export async function assertPathAllowed(target) {
  const [workspace, settings] = await Promise.all([getActiveWorkspace(), store.get('settings')]);
  const real = await realPath(target);

  const allowed = [];
  if (workspace) allowed.push(await realPath(workspace.path));
  // The app's own output folder is always readable so generated images display.
  allowed.push(path.join(ROOT, 'output'));
  for (const extra of settings.extraAllowedPaths ?? []) {
    allowed.push(await realPath(extra));
  }

  const ok = allowed.some((base) => isInside(base, real));
  if (!ok) {
    throw Object.assign(
      new Error(
        `Access to this folder is not allowed: ${real}\n` +
        `Employees may only work inside the active workspace. ` +
        `If you want to allow this folder, add it under Settings -> Allowed folders.`,
      ),
      { statusCode: 403 },
    );
  }
  return real;
}

/** Explicitly approve an extra folder (your decision, recorded in settings). */
export async function grantExtraPath(folderPath) {
  const real = await realPath(path.resolve(folderPath));
  const stat = await fs.stat(real).catch(() => null);
  if (!stat?.isDirectory()) {
    throw Object.assign(new Error(`Not an existing folder: ${real}`), { statusCode: 400 });
  }
  await store.update('settings', (s) => {
    s.extraAllowedPaths = s.extraAllowedPaths ?? [];
    if (!s.extraAllowedPaths.some((p) => normalise(p) === normalise(real))) {
      s.extraAllowedPaths.push(real);
    }
  });
  return real;
}

export async function revokeExtraPath(folderPath) {
  await store.update('settings', (s) => {
    s.extraAllowedPaths = (s.extraAllowedPaths ?? []).filter((p) => normalise(p) !== normalise(folderPath));
  });
}
