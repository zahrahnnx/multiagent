/**
 * Central place for every file path the app uses.
 * Keeping these in one file means nothing else has to guess where data lives.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The project root (the folder containing package.json). */
export const ROOT = path.resolve(here, '..', '..');

/**
 * Saved data. Override with DATA_DIR to run a second instance against its own
 * files - used to capture the README screenshots from a clean demo team
 * without touching the real one.
 */
export const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(ROOT, process.env.DATA_DIR)
  : path.join(ROOT, 'data');
export const OUTPUT_DIR = path.join(ROOT, 'output');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const ENV_FILE = path.join(ROOT, '.env');

/** Rotating server log. Override with LOG_DIR to keep logs outside the project. */
export const LOG_DIR = process.env.LOG_DIR
  ? path.resolve(ROOT, process.env.LOG_DIR)
  : path.join(ROOT, 'logs');
/** The live file. Rotated backups sit beside it as myteam.log.1 ... myteam.log.9 */
export const LOG_FILE = path.join(LOG_DIR, 'myteam.log');

/** One JSON file per kind of data, so a corrupt file never takes everything down. */
export const FILES = {
  settings: path.join(DATA_DIR, 'settings.json'),
  employees: path.join(DATA_DIR, 'employees.json'),
  workflows: path.join(DATA_DIR, 'workflows.json'),
  workspaces: path.join(DATA_DIR, 'workspaces.json'),
  history: path.join(DATA_DIR, 'history.json'),
};
