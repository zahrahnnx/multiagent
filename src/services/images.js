/**
 * Captures images that Codex generates with its own built-in image tool.
 *
 * Codex writes images into <your home folder>/.codex/generated_images.
 * That folder accumulates images from every past session, so simply reading it
 * would show old pictures. To avoid that we:
 *
 *   1. Take a "before" snapshot of the folder right before Codex runs.
 *   2. After Codex finishes, list the folder again.
 *   3. Keep only files that are new OR were modified after the step started.
 *   4. Copy those into this project's output/ folder and serve them from there.
 *
 * The app does the copying - Codex is never asked to write into our folder.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { OUTPUT_DIR } from '../config/paths.js';

/** Where Codex puts its generated images. */
export const CODEX_IMAGE_DIR = path.join(os.homedir(), '.codex', 'generated_images');

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

async function listImages(dir) {
  const out = new Map();
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out; // Folder does not exist yet - Codex has never generated an image.
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
    const full = path.join(dir, entry.name);
    try {
      const stat = await fs.stat(full);
      out.set(entry.name, { path: full, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch { /* file vanished between readdir and stat */ }
  }
  return out;
}

/** Step 1: snapshot before running Codex. */
export async function snapshotBefore() {
  return {
    takenAtMs: Date.now(),
    files: await listImages(CODEX_IMAGE_DIR),
  };
}

/**
 * Steps 2-4: find what is new since the snapshot and copy it into output/.
 * Returns descriptors the browser can display directly.
 */
export async function collectNewImages(snapshot, { runId = 'run', stepLabel = 'step' } = {}) {
  const after = await listImages(CODEX_IMAGE_DIR);
  const before = snapshot?.files ?? new Map();
  // Allow a small clock tolerance so an image written in the same millisecond
  // the step began is still counted as new.
  const startedAtMs = (snapshot?.takenAtMs ?? Date.now()) - 2000;

  const fresh = [];
  for (const [name, info] of after) {
    const previous = before.get(name);
    const isBrandNew = !previous;
    const wasRewritten = previous && (info.size !== previous.size || info.mtimeMs > previous.mtimeMs);
    const touchedDuringStep = info.mtimeMs >= startedAtMs;
    if ((isBrandNew || wasRewritten) && touchedDuringStep) fresh.push({ name, ...info });
  }

  if (fresh.length === 0) return [];

  // Newest last, so the room shows them in the order they were produced.
  fresh.sort((a, b) => a.mtimeMs - b.mtimeMs);

  const safeRun = String(runId).replace(/[^a-zA-Z0-9_-]/g, '');
  const destDir = path.join(OUTPUT_DIR, safeRun);
  await fs.mkdir(destDir, { recursive: true });

  const copied = [];
  for (const file of fresh) {
    // Use only the base name, so a malicious name cannot escape output/.
    const base = path.basename(file.name);
    const target = path.join(destDir, base);
    try {
      await fs.copyFile(file.path, target);
      copied.push({
        fileName: base,
        // The URL the browser uses. output/ is served read-only by the server.
        url: `/output/${safeRun}/${encodeURIComponent(base)}`,
        absolutePath: target,
        sourcePath: file.path,
        bytes: file.size,
        stepLabel,
      });
    } catch (err) {
      console.warn(`[images] Could not copy ${base}: ${err.message}`);
    }
  }
  return copied;
}

/** Does the Codex image folder exist? Used to enable/disable the feature in the UI. */
export async function imageDirExists() {
  try {
    const stat = await fs.stat(CODEX_IMAGE_DIR);
    return stat.isDirectory();
  } catch {
    return false;
  }
}
