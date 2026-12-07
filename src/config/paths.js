/**
 * Central place for every file path the app uses.
 * Keeping these in one file means nothing else has to guess where data lives.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The project root (the folder containing package.json). */
export const ROOT = path.resolve(here, '..', '..');

export const DATA_DIR = path.join(ROOT, 'data');
export const OUTPUT_DIR = path.join(ROOT, 'output');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const ENV_FILE = path.join(ROOT, '.env');

/** One JSON file per kind of data, so a corrupt file never takes everything down. */
export const FILES = {
  settings: path.join(DATA_DIR, 'settings.json'),
  employees: path.join(DATA_DIR, 'employees.json'),
  workflows: path.join(DATA_DIR, 'workflows.json'),
  workspaces: path.join(DATA_DIR, 'workspaces.json'),
  history: path.join(DATA_DIR, 'history.json'),
};
