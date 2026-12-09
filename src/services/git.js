/**
 * Git and Pull Request information for ONE selected repository.
 *
 * This panel picks its own repository, independently of the workspace the
 * employees are working in. You inspect one repository at a time, and it can
 * live anywhere on disk - it does not have to be the active workspace.
 *
 * That wider reach is safe precisely because of the rule below.
 *
 * SAFETY: this module is READ-ONLY by design. It runs only inspection commands
 * (status, log, branch, diff) plus read-only GitHub queries. There is no code
 * here that can merge, push, commit, reset, checkout or delete anything, so the
 * dashboard physically cannot modify your repository.
 *
 * Pull Request data comes from the GitHub CLI (`gh`) when it is installed and
 * authenticated. When it is not, the app falls back to comparing a branch
 * against the default branch, which still produces a real flowchart and graph.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import * as workspace from './workspace.js';
import * as store from '../config/store.js';

const execFileAsync = promisify(execFile);

/** How many previously-selected repositories we remember. */
const RECENT_LIMIT = 12;

/** Commands we are willing to run. Anything else is rejected outright. */
const ALLOWED_GIT = new Set([
  'rev-parse', 'status', 'branch', 'log', 'diff', 'show',
  'remote', 'symbolic-ref', 'merge-base', 'config', 'rev-list',
]);

/** Run a git command inside the selected repository. */
async function git(args, { cwd, maxBuffer = 12 * 1024 * 1024 } = {}) {
  if (!ALLOWED_GIT.has(args[0])) {
    throw Object.assign(
      new Error(`The git command "${args[0]}" is not permitted. This panel is read-only.`),
      { statusCode: 403 },
    );
  }
  const folder = cwd ?? (await resolveRepoPath());
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: folder,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer,
      timeout: 60000,
    });
    return stdout;
  } catch (err) {
    const detail = (err.stderr || err.message || '').trim();
    throw Object.assign(new Error(detail || `git ${args[0]} failed`), {
      statusCode: 400,
      gitError: true,
    });
  }
}

// ===========================================================================
// Which repository are we looking at?
//
// The panel shows ONE repository at a time. You either pick it explicitly
// (any folder on disk), or leave it unset and it follows the active workspace.
// ===========================================================================

/** Case-insensitive on Windows, case-sensitive elsewhere. */
function normalise(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function realPath(target) {
  try {
    return await fs.realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/**
 * The folder every git command in this module runs in.
 * Explicit choice wins; otherwise we fall back to the active workspace.
 */
export async function resolveRepoPath() {
  const settings = await store.get('settings');
  const chosen = settings.git?.repoPath;
  if (!chosen) return workspace.resolveWorkingDirectory();

  const stat = await fs.stat(chosen).catch(() => null);
  if (!stat?.isDirectory()) {
    throw Object.assign(
      new Error(
        `The selected repository folder is missing or unreadable: ${chosen}\n` +
        `Pick another repository in the Git panel.`,
      ),
      { statusCode: 400 },
    );
  }
  return chosen;
}

/** Is this folder a git repository? Returns its top level, or null. */
async function gitTopLevel(folder) {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: folder, encoding: 'utf8', windowsHide: true, timeout: 20000,
    });
    const top = stdout.trim();
    return top ? path.resolve(top) : null;
  } catch {
    return null;
  }
}

/** What the Git panel's repository picker needs to render itself. */
export async function getRepoSelection() {
  const settings = await store.get('settings');
  const active = await workspace.getActiveWorkspace();
  return {
    // null means "following the active workspace".
    selectedPath: settings.git?.repoPath ?? null,
    followingWorkspace: !settings.git?.repoPath,
    workspacePath: active?.path ?? null,
    workspaceName: active?.name ?? null,
    recent: settings.git?.recent ?? [],
  };
}

/**
 * Point the panel at a repository. Any folder on disk is allowed - this module
 * can only read, so there is nothing here that could damage the repository.
 * If you pass a subfolder, we snap to the repository's top level.
 */
export async function selectRepo(folderPath) {
  if (!folderPath || typeof folderPath !== 'string') {
    throw Object.assign(
      new Error('Please provide the full path to a Git repository folder.'),
      { statusCode: 400 },
    );
  }

  const resolved = path.resolve(folderPath.trim());
  const stat = await fs.stat(resolved).catch(() => null);
  if (!stat) {
    throw Object.assign(new Error(`That folder does not exist: ${resolved}`), { statusCode: 400 });
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error(`That path is a file, not a folder: ${resolved}`), { statusCode: 400 });
  }

  const real = await realPath(resolved);
  const topLevel = await gitTopLevel(real);
  if (!topLevel) {
    throw Object.assign(
      new Error(
        `That folder is not a Git repository (no .git found): ${real}\n` +
        `Pick the folder that contains the project's .git folder.`,
      ),
      { statusCode: 400 },
    );
  }

  await store.update('settings', (s) => {
    s.git = s.git ?? { repoPath: null, recent: [] };
    s.git.repoPath = topLevel;
    const recent = (s.git.recent ?? []).filter((r) => normalise(r.path) !== normalise(topLevel));
    recent.unshift({ path: topLevel, name: path.basename(topLevel), lastUsedAt: new Date().toISOString() });
    s.git.recent = recent.slice(0, RECENT_LIMIT);
  });

  return getRepoInfo();
}

/** Stop using an explicit repository and follow the active workspace again. */
export async function followWorkspace() {
  await store.update('settings', (s) => {
    s.git = s.git ?? { repoPath: null, recent: [] };
    s.git.repoPath = null;
  });
  return getRepoSelection();
}

/** Forget one entry in the recent list. Does not touch the repository itself. */
export async function forgetRecentRepo(folderPath) {
  await store.update('settings', (s) => {
    s.git = s.git ?? { repoPath: null, recent: [] };
    s.git.recent = (s.git.recent ?? []).filter((r) => normalise(r.path) !== normalise(folderPath));
  });
  return getRepoSelection();
}

/**
 * Look inside a parent folder and report which of its children are Git
 * repositories. Saves typing full paths when your projects sit side by side.
 */
export async function scanForRepos(parentPath) {
  if (!parentPath || typeof parentPath !== 'string') {
    throw Object.assign(new Error('Please provide a folder to scan.'), { statusCode: 400 });
  }
  const parent = path.resolve(parentPath.trim());
  const stat = await fs.stat(parent).catch(() => null);
  if (!stat?.isDirectory()) {
    throw Object.assign(new Error(`That folder does not exist: ${parent}`), { statusCode: 400 });
  }

  const entries = await fs.readdir(parent, { withFileTypes: true });
  const candidates = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.'));

  const found = [];
  // The parent itself may be a repository too.
  if (await fs.stat(path.join(parent, '.git')).catch(() => null)) {
    found.push({ path: parent, name: path.basename(parent) });
  }
  for (const entry of candidates) {
    const child = path.join(parent, entry.name);
    if (await fs.stat(path.join(child, '.git')).catch(() => null)) {
      found.push({ path: child, name: entry.name });
    }
  }

  return { parent, repos: found };
}

// ===========================================================================
// Reading the selected repository
// ===========================================================================

/** Is the selected folder a git repository at all? */
export async function getRepoInfo() {
  const selection = await getRepoSelection();
  let cwd;
  try {
    cwd = await resolveRepoPath();
  } catch (err) {
    return { isRepo: false, reason: err.message, path: null, selection };
  }

  try {
    await git(['rev-parse', '--git-dir'], { cwd });
  } catch {
    return {
      isRepo: false,
      path: cwd,
      selection,
      reason: selection.followingWorkspace
        ? `The active workspace is not a Git repository: ${cwd}`
        : `This folder is not a Git repository: ${cwd}`,
    };
  }

  const [branch, remotes, defaultBranch] = await Promise.all([
    git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd }).then((s) => s.trim()).catch(() => 'HEAD'),
    git(['remote', '-v'], { cwd }).catch(() => ''),
    detectDefaultBranch(cwd),
  ]);

  const originLine = remotes.split(/\r?\n/).find((l) => l.startsWith('origin'));
  const originUrl = originLine ? originLine.split(/\s+/)[1] : null;

  return {
    isRepo: true,
    path: cwd,
    selection,
    currentBranch: branch,
    defaultBranch,
    originUrl,
    githubRepo: parseGitHubRepo(originUrl),
  };
}

/** Work out the repository's main branch without assuming it is called "main". */
async function detectDefaultBranch(cwd) {
  // Best source: what the remote says its HEAD points at.
  try {
    const ref = (await git(['symbolic-ref', 'refs/remotes/origin/HEAD'], { cwd })).trim();
    const name = ref.split('/').pop();
    if (name) return name;
  } catch { /* no remote HEAD configured */ }

  // Next best: the configured init default.
  try {
    const configured = (await git(['config', 'init.defaultBranch'], { cwd })).trim();
    if (configured) {
      const exists = await branchExists(configured, cwd);
      if (exists) return configured;
    }
  } catch { /* not configured */ }

  for (const candidate of ['main', 'master', 'develop', 'trunk']) {
    if (await branchExists(candidate, cwd)) return candidate;
  }
  return null;
}

async function branchExists(name, cwd) {
  try {
    await git(['rev-parse', '--verify', `refs/heads/${name}`], { cwd });
    return true;
  } catch {
    return false;
  }
}

function parseGitHubRepo(url) {
  if (!url) return null;
  const match = url.match(/github\.com[:/]+([^/]+)\/([^/.\s]+)(?:\.git)?/i);
  return match ? { owner: match[1], repo: match[2], slug: `${match[1]}/${match[2]}` } : null;
}

/** Working-tree status, parsed into something the UI can render. */
export async function getStatus() {
  const cwd = await resolveRepoPath();
  const raw = await git(['status', '--porcelain=v1', '--branch'], { cwd });

  const lines = raw.split(/\r?\n/).filter(Boolean);
  const files = [];
  let branchLine = '';
  let ahead = 0;
  let behind = 0;

  for (const line of lines) {
    if (line.startsWith('##')) {
      branchLine = line.slice(2).trim();
      const a = branchLine.match(/ahead (\d+)/);
      const b = branchLine.match(/behind (\d+)/);
      if (a) ahead = Number(a[1]);
      if (b) behind = Number(b[1]);
      continue;
    }
    const code = line.slice(0, 2);
    const filePath = line.slice(3);
    files.push({
      path: filePath,
      staged: code[0] !== ' ' && code[0] !== '?',
      unstaged: code[1] !== ' ',
      untracked: code === '??',
      code: code.trim(),
      label: describeStatusCode(code),
    });
  }

  return { branchLine, ahead, behind, files, clean: files.length === 0 };
}

function describeStatusCode(code) {
  if (code === '??') return 'new file (untracked)';
  const map = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'conflict' };
  const staged = map[code[0]];
  const unstaged = map[code[1]];
  if (staged && unstaged) return `${staged} (staged), ${unstaged} (unstaged)`;
  if (staged) return `${staged} (staged)`;
  if (unstaged) return `${unstaged} (not staged)`;
  return 'changed';
}

// The subject is last on purpose: it is free text, so nothing may follow it.
const BRANCH_FORMAT =
  '--format=%(refname:short)%09%(objectname:short)%09%(committerdate:iso8601)%09%(upstream:short)'
  + '%09%(authorname)%09%(authoremail)%09%(committername)%09%(contents:subject)';

function parseBranchLines(raw) {
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, sha, date, upstream, author, email, committer, subject] = line.split('\t');
      return {
        name,
        sha,
        lastCommitDate: date || null,
        upstream: upstream || null,
        // Who wrote the branch tip, and who applied it. On most branches these
        // are the same person; they differ after a cherry-pick or a rebase.
        lastCommitAuthor: author || null,
        lastCommitEmail: (email || '').replace(/^<|>$/g, '') || null,
        lastCommitCommitter: committer || null,
        lastCommitSubject: subject || '',
      };
    });
}

const byNewest = (a, b) => new Date(b.lastCommitDate ?? 0) - new Date(a.lastCommitDate ?? 0);

/**
 * Every branch in the repository, newest activity first.
 *
 * Local branches are only part of the picture: a repository that has been
 * cloned but not fully checked out can have a handful of local branches and
 * hundreds on the remote. We list both, and hide a remote branch when you
 * already have a local branch of the same name, so nothing appears twice.
 *
 * Remote branches are whatever your last `git fetch` brought down. This panel
 * is read-only and never fetches, so a brand-new branch pushed by a colleague
 * appears here only after you fetch or pull in your own terminal.
 */
export async function getBranches() {
  const cwd = await resolveRepoPath();
  const info = await getRepoInfo();

  const [localRaw, remoteRaw] = await Promise.all([
    git(['branch', '--list', BRANCH_FORMAT], { cwd }),
    git(['branch', '--remotes', BRANCH_FORMAT], { cwd }).catch(() => ''),
  ]);

  const locals = parseBranchLines(localRaw)
    .map((b) => ({
      ...b,
      isRemote: false,
      remote: null,
      shortName: b.name,
      isCurrent: b.name === info.currentBranch,
      isDefault: b.name === info.defaultBranch,
    }))
    .sort(byNewest);

  const localNames = new Set(locals.map((b) => b.name));

  const remotes = parseBranchLines(remoteRaw)
    // "origin/HEAD" is a pointer to the default branch, not a branch itself.
    .filter((b) => !b.name.endsWith('/HEAD'))
    .map((b) => {
      const slash = b.name.indexOf('/');
      return {
        ...b,
        isRemote: true,
        remote: slash > 0 ? b.name.slice(0, slash) : null,
        shortName: slash > 0 ? b.name.slice(slash + 1) : b.name,
      };
    })
    // Skip anything you already have locally - it would just be a duplicate row.
    .filter((b) => !localNames.has(b.shortName))
    .map((b) => ({
      ...b,
      isCurrent: false,
      isDefault: b.shortName === info.defaultBranch,
    }))
    .sort(byNewest);

  // Your own branches first, then everything that only exists on the remote.
  const branches = [...locals, ...remotes];

  return branches;
}

/** Recent commits, optionally for one branch. */
export async function getCommits({ branch = null, limit = 40 } = {}) {
  const cwd = await resolveRepoPath();
  const safeLimit = Math.min(Math.max(1, Number(limit) || 40), 300);
  // SEP and END below are the ASCII "unit separator" (0x1F) and "record
  // separator" (0x1E) control characters. A commit message can contain any
  // ordinary punctuation but never these, so splitting on them is always safe.
  const SEP = '';
  const END = '';

  const args = [
    'log',
    `--max-count=${safeLimit}`,
    `--pretty=format:%H${SEP}%h${SEP}%an${SEP}%ae${SEP}%aI${SEP}%s${SEP}%P${END}`,
  ];
  if (branch) args.push(branch);

  const raw = await git(args, { cwd });

  return raw
    .split(END)
    .map((chunk) => chunk.replace(/^\r?\n/, ''))
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      const [sha, shortSha, author, email, date, subject, parents] = chunk.split(SEP);
      return {
        sha,
        shortSha,
        author,
        email,
        date,
        subject,
        parents: (parents || '').trim().split(/\s+/).filter(Boolean),
        isMerge: (parents || '').trim().split(/\s+/).filter(Boolean).length > 1,
      };
    });
}

/** Files changed between two refs (or in the working tree). */
export async function getChangedFiles({ base = null, head = null } = {}) {
  const cwd = await resolveRepoPath();
  const args = ['diff', '--numstat'];
  if (base && head) args.push(`${base}...${head}`);
  else if (base) args.push(base);

  const raw = await git(args, { cwd });

  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [added, removed, path] = line.split('\t');
      return {
        path,
        additions: added === '-' ? null : Number(added),
        deletions: removed === '-' ? null : Number(removed),
        binary: added === '-',
      };
    });
}

/** The actual code difference. Capped so a huge diff cannot freeze the browser. */
export async function getDiff({ base = null, head = null, filePath = null, maxBytes = 400000 } = {}) {
  const cwd = await resolveRepoPath();
  const args = ['diff', '--no-color'];
  if (base && head) args.push(`${base}...${head}`);
  else if (base) args.push(base);
  if (filePath) {
    // `--` tells git everything after is a path, never a flag.
    args.push('--', filePath);
  }

  let diff = await git(args, { cwd });
  let truncated = false;
  if (diff.length > maxBytes) {
    diff = diff.slice(0, maxBytes);
    truncated = true;
  }
  return { diff, truncated };
}

// ===========================================================================
// GitHub Pull Requests (read-only, via the gh CLI)
// ===========================================================================

async function ghAvailable() {
  const settings = await store.get('settings');
  return Boolean(settings.tools?.gh?.found);
}

async function ghPath() {
  const settings = await store.get('settings');
  return settings.tools?.gh?.path || 'gh';
}

/**
 * Run a read-only `gh` command and parse its JSON output.
 *
 * GitHub's API answers 502 or 503 now and then under load. Those are not our
 * mistake and they succeed on a second try, so we retry briefly rather than
 * showing the user an error they can do nothing about.
 */
async function gh(args, { attempts = 3 } = {}) {
  const cwd = await resolveRepoPath();
  const exe = await ghPath();

  let lastDetail = '';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const { stdout } = await execFileAsync(exe, args, {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
        timeout: 120000,
      });
      return stdout.trim() ? JSON.parse(stdout) : null;
    } catch (err) {
      lastDetail = (err.stderr || err.message || '').trim();

      if (/not logged|authentication|gh auth login/i.test(lastDetail)) {
        throw Object.assign(
          new Error(
            'GitHub CLI is installed but not signed in. Add a token under Settings -> GitHub, ' +
            'or run  gh auth login  in a terminal. Then click Refresh here.',
          ),
          { statusCode: 401, needsAuth: true },
        );
      }

      const transient = /HTTP 50[0234]|bad gateway|timeout|timed out|EAI_AGAIN|ECONNRESET/i.test(lastDetail);
      if (!transient || attempt === attempts) break;
      // Back off a little before trying again: 1s, then 2s.
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }

  throw Object.assign(
    new Error(
      /HTTP 50\d|bad gateway/i.test(lastDetail)
        ? `GitHub is not responding right now (${lastDetail.split('\n')[0]}). Press Refresh to try again.`
        : lastDetail || 'The gh command failed.',
    ),
    { statusCode: 400 },
  );
}

/**
 * Run `gh` with something on standard input.
 *
 * Used for signing in. The token is written to the child's stdin and never
 * appears as a command-line argument, because arguments are visible to anyone
 * who can list processes on this machine. It is also never logged or returned.
 */
function ghWithInput(args, input) {
  return new Promise(async (resolve, reject) => {
    const exe = await ghPath();
    const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    const timer = setTimeout(() => {
      child.kill();
      reject(Object.assign(new Error('Signing in to GitHub timed out.'), { statusCode: 504 }));
    }, 60000);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`Could not run the GitHub CLI: ${err.message}`), { statusCode: 500 }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });

    child.stdin.on('error', () => { /* the child may exit before we finish writing */ });
    child.stdin.end(input);
  });
}

/**
 * Sign in to GitHub with a personal access token.
 *
 * We hand the token straight to `gh`, which stores it in the operating
 * system's credential store. This application never writes the token to its
 * own settings, never logs it, and never sends it back to the browser.
 *
 * The sign-in is per GitHub account, not per folder: one successful sign-in
 * covers every repository that account can read, in every workspace.
 */
export async function ghSignIn(token, { hostname = 'github.com' } = {}) {
  if (!(await ghAvailable())) {
    throw Object.assign(
      new Error('GitHub CLI (gh) is not installed. Install it from https://cli.github.com and re-scan for tools.'),
      { statusCode: 400 },
    );
  }
  const value = typeof token === 'string' ? token.trim() : '';
  if (!value) {
    throw Object.assign(new Error('Paste a GitHub personal access token first.'), { statusCode: 400 });
  }
  if (/\s/.test(value)) {
    throw Object.assign(
      new Error('That does not look like a token - it contains spaces or line breaks. Copy it again from GitHub.'),
      { statusCode: 400 },
    );
  }

  const { code, stderr } = await ghWithInput(
    ['auth', 'login', '--hostname', hostname, '--with-token'],
    `${value}\n`,
  );

  if (code !== 0) {
    const detail = (stderr || '').trim();
    throw Object.assign(
      new Error(
        /scope/i.test(detail)
          ? `GitHub rejected that token: ${detail}\nThe token needs at least the "repo" scope (and "read:org" for organisation repositories).`
          : detail || 'GitHub rejected that token.',
      ),
      { statusCode: 400 },
    );
  }

  return ghStatus();
}

/** Sign out, removing the stored credentials from this machine. */
export async function ghSignOut({ hostname = 'github.com' } = {}) {
  if (!(await ghAvailable())) {
    throw Object.assign(new Error('GitHub CLI (gh) is not installed.'), { statusCode: 400 });
  }
  const exe = await ghPath();
  try {
    await execFileAsync(exe, ['auth', 'logout', '--hostname', hostname], {
      encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
  } catch (err) {
    const detail = (err.stderr || err.message || '').trim();
    // Being signed out already is the outcome we wanted, not a failure.
    if (!/not logged in|no accounts/i.test(detail)) {
      throw Object.assign(new Error(detail || 'Could not sign out.'), { statusCode: 400 });
    }
  }
  return ghStatus();
}

/**
 * GitHub scopes are hierarchical: granting a broad one silently grants the
 * narrower ones beneath it. A token with "admin:org" really does have
 * "read:org", and GitHub reports only the broad name. Checking for the exact
 * string would warn about a scope the token already has.
 */
const SCOPE_IMPLIES = {
  repo: ['repo:status', 'repo_deployment', 'public_repo', 'repo:invite', 'security_events'],
  'admin:org': ['write:org', 'read:org'],
  'write:org': ['read:org'],
  'admin:public_key': ['write:public_key', 'read:public_key'],
  'write:public_key': ['read:public_key'],
  'admin:repo_hook': ['write:repo_hook', 'read:repo_hook'],
  'write:repo_hook': ['read:repo_hook'],
  'admin:gpg_key': ['write:gpg_key', 'read:gpg_key'],
  'write:gpg_key': ['read:gpg_key'],
  'write:packages': ['read:packages'],
  'write:discussion': ['read:discussion'],
  'admin:enterprise': ['manage_billing:enterprise', 'read:enterprise'],
  user: ['read:user', 'user:email', 'user:follow'],
  project: ['read:project'],
};

/** Every scope a token effectively has, following the hierarchy above. */
function expandScopes(granted) {
  const all = new Set(granted);
  // Repeat until nothing new appears, so chains like admin:org -> write:org
  // -> read:org are followed all the way down.
  let added = true;
  while (added) {
    added = false;
    for (const scope of [...all]) {
      for (const implied of SCOPE_IMPLIES[scope] ?? []) {
        if (!all.has(implied)) { all.add(implied); added = true; }
      }
    }
  }
  return all;
}

/** Pull the account name and token scopes out of `gh auth status` output. */
function parseAuthStatus(text) {
  const account = text.match(/account\s+(\S+)/i)?.[1] ?? null;
  const scopeLine = text.match(/Token scopes:\s*(.+)/i)?.[1] ?? '';
  const scopes = scopeLine
    .split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
  return { account, scopes };
}

export async function ghStatus() {
  const available = await ghAvailable();
  if (!available) {
    return {
      available: false,
      authenticated: false,
      account: null,
      scopes: [],
      missingScopes: [],
      message: 'GitHub CLI (gh) is not installed, so real Pull Requests cannot be listed.',
    };
  }
  try {
    const exe = await ghPath();
    const cwd = await resolveRepoPath().catch(() => undefined);
    // gh prints the account summary on stdout and, on some versions, stderr.
    const { stdout, stderr } = await execFileAsync(exe, ['auth', 'status'], {
      cwd, encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    const { account, scopes } = parseAuthStatus(`${stdout}\n${stderr}`);

    // Reading pull requests needs "repo"; organisation repositories also need
    // "read:org". We report what is missing rather than failing mysteriously.
    // A broader scope counts: "admin:org" already covers "read:org".
    const needed = ['repo', 'read:org'];
    const effective = expandScopes(scopes);
    const missingScopes = scopes.length === 0
      ? []
      : needed.filter((s) => !effective.has(s));

    return {
      available: true,
      authenticated: true,
      account,
      scopes,
      missingScopes,
      message: account
        ? `Signed in to github.com as ${account}.`
        : 'GitHub CLI is installed and signed in.',
    };
  } catch (err) {
    return {
      available: true,
      authenticated: false,
      account: null,
      scopes: [],
      missingScopes: [],
      message: 'GitHub CLI is installed but not signed in. Add a token in Settings, or run: gh auth login',
    };
  }
}

/**
 * One page of pull requests, straight from GitHub.
 *
 * This is paginated on GitHub's side, not ours. We ask for one page at a time
 * and GitHub hands back a cursor for the next one, so a repository with 50
 * pull requests and one with 5,000 cost exactly the same to open. Nothing is
 * downloaded that you are not looking at.
 *
 * Searching and the Open/Merged/Closed filter are also GitHub's: both are part
 * of the query, so they search the whole repository rather than whatever
 * happened to be fetched.
 */
const PR_PAGE_QUERY = `
query($q:String!,$first:Int!,$after:String){
  search(query:$q, type:ISSUE, first:$first, after:$after){
    issueCount
    pageInfo{ hasNextPage endCursor }
    nodes{
      ... on PullRequest {
        number title url state isDraft
        createdAt updatedAt mergedAt closedAt
        additions deletions changedFiles
        baseRefName headRefName reviewDecision
        author{ login }
        labels(first:5){ nodes{ name } }
        assignees(first:3){ nodes{ login } }
        commits(last:1){ nodes{ commit{ statusCheckRollup{
          state
          contexts(first:100){
            totalCount
            nodes{ __typename ... on CheckRun{ conclusion } ... on StatusContext{ state } }
          }
        } } } }
      }
    }
  }
}`;

const PR_COUNTS_QUERY = `
query($owner:String!,$name:String!){
  repository(owner:$owner,name:$name){
    open:   pullRequests(states:OPEN){ totalCount }
    merged: pullRequests(states:MERGED){ totalCount }
    closed: pullRequests(states:CLOSED){ totalCount }
  }
}`;

/** Run a GraphQL query through the GitHub CLI, reusing its retry behaviour. */
async function ghGraphql(query, variables = {}) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [key, value] of Object.entries(variables)) {
    if (value === undefined || value === null) continue;
    // -F types the value (numbers stay numbers); -f always sends a string.
    args.push(typeof value === 'number' ? '-F' : '-f', `${key}=${value}`);
  }
  const result = await gh(args);
  if (result?.errors?.length) {
    throw Object.assign(new Error(result.errors[0].message), { statusCode: 400 });
  }
  return result?.data ?? null;
}

/** Turn the Open/Merged/Closed choice plus a search box into a GitHub query. */
function buildSearchQuery({ slug, state, search }) {
  const parts = [`repo:${slug}`, 'is:pr'];
  if (state === 'open') parts.push('is:open');
  // GitHub counts a merged pull request as closed, so "closed" on its own
  // would include merged ones. is:unmerged keeps the two columns apart.
  else if (state === 'closed') parts.push('is:closed', 'is:unmerged');
  else if (state === 'merged') parts.push('is:merged');

  const term = (search ?? '').trim();
  if (term) parts.push(term);
  parts.push('sort:created-desc');
  return parts.join(' ');
}

/** The exact Open / Merged / Closed totals, as GitHub reports them. */
export async function getPullRequestCounts() {
  const info = await getRepoInfo();
  if (!info.githubRepo) return null;
  const data = await ghGraphql(PR_COUNTS_QUERY, {
    owner: info.githubRepo.owner,
    name: info.githubRepo.repo,
  });
  const repo = data?.repository;
  if (!repo) return null;
  return {
    open: repo.open.totalCount,
    merged: repo.merged.totalCount,
    closed: repo.closed.totalCount,
    total: repo.open.totalCount + repo.merged.totalCount + repo.closed.totalCount,
  };
}

/**
 * One page of pull requests.
 *
 * @param {object}  options
 * @param {string}  options.state     open | merged | closed | all
 * @param {string}  options.search    free text, or any GitHub search qualifier
 * @param {number}  options.perPage   how many to fetch (1-50)
 * @param {string}  options.after     cursor from a previous page's pageInfo
 * @param {boolean} options.withCounts  also fetch the exact state totals
 */
export async function listPullRequests({
  state = 'open', search = '', perPage = 25, after = null, withCounts = false,
} = {}) {
  if (!(await ghAvailable())) {
    return { available: false, pullRequests: [], pageInfo: null, counts: null };
  }

  const info = await getRepoInfo();
  if (!info.isRepo) {
    throw Object.assign(new Error(info.reason), { statusCode: 400 });
  }
  if (!info.githubRepo) {
    return {
      available: false,
      reason: 'This repository has no GitHub remote, so it has no pull requests. '
            + 'The Branches tab still compares branches using local Git.',
      pullRequests: [], pageInfo: null, counts: null,
    };
  }

  const safeState = ['open', 'closed', 'merged', 'all'].includes(state) ? state : 'open';
  const first = Math.min(Math.max(1, Number(perPage) || 25), 50);
  const q = buildSearchQuery({ slug: info.githubRepo.slug, state: safeState, search });

  const [data, counts] = await Promise.all([
    ghGraphql(PR_PAGE_QUERY, { q, first, after: after || undefined }),
    // Counts only change when you switch repository, so the browser asks for
    // them on the first page and keeps them while you page through.
    withCounts ? getPullRequestCounts().catch(() => null) : Promise.resolve(null),
  ]);

  const result = data?.search;
  const pullRequests = (result?.nodes ?? [])
    // A search can return an issue that is not a pull request; those have no
    // number field of their own here and are simply skipped.
    .filter((node) => node && typeof node.number === 'number')
    .map((node) => ({
      number: node.number,
      title: node.title,
      url: node.url,
      state: node.state,
      isDraft: node.isDraft,
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
      mergedAt: node.mergedAt,
      closedAt: node.closedAt,
      additions: node.additions,
      deletions: node.deletions,
      changedFiles: node.changedFiles,
      baseRefName: node.baseRefName,
      headRefName: node.headRefName,
      reviewDecision: node.reviewDecision,
      author: node.author ? { login: node.author.login } : null,
      labels: (node.labels?.nodes ?? []).map((l) => ({ name: l.name })),
      assignees: (node.assignees?.nodes ?? []).map((a) => ({ login: a.login })),
      checks: summariseRollup(node.commits?.nodes?.[0]?.commit?.statusCheckRollup),
    }));

  return {
    available: true,
    pullRequests,
    counts,
    // issueCount is how many match the query in total, across every page.
    matching: result?.issueCount ?? pullRequests.length,
    pageInfo: {
      hasNextPage: result?.pageInfo?.hasNextPage ?? false,
      endCursor: result?.pageInfo?.endCursor ?? null,
    },
    perPage: first,
    state: safeState,
    search: (search ?? '').trim(),
  };
}

/** The check runs on a pull request, boiled down to the numbers a badge needs. */
function summariseRollup(rollup) {
  const contexts = rollup?.contexts?.nodes;
  const total = rollup?.contexts?.totalCount ?? 0;
  if (!rollup || total === 0) return null;

  // A CheckRun reports `conclusion`; an older StatusContext reports `state`.
  const list = Array.isArray(contexts) ? contexts : [];
  const passed = list.filter(
    (c) => c.conclusion === 'SUCCESS' || c.state === 'SUCCESS',
  ).length;
  const failed = list.filter(
    (c) => (c.conclusion && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion))
        || c.state === 'FAILURE' || c.state === 'ERROR',
  ).length;

  return {
    total,
    passed,
    failed,
    running: Math.max(0, total - passed - failed),
    state: rollup.state ?? null,
  };
}

/**
 * Everything about one pull request, including the data that drives the
 * flowchart and the graph.
 */
export async function getPullRequest(number) {
  const prNumber = Number(number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw Object.assign(new Error('Pull request number must be a positive whole number.'), { statusCode: 400 });
  }
  if (!(await ghAvailable())) {
    throw Object.assign(
      new Error('GitHub CLI (gh) is not installed, so Pull Request details cannot be fetched.'),
      { statusCode: 400 },
    );
  }

  const pr = await gh([
    'pr', 'view', String(prNumber),
    '--json', 'number,title,body,author,state,isDraft,createdAt,updatedAt,mergedAt,closedAt,' +
              'headRefName,baseRefName,url,additions,deletions,changedFiles,files,commits,' +
              'reviews,reviewDecision,mergeable,mergeStateStatus,labels,assignees,comments,statusCheckRollup',
  ]);

  if (!pr) throw Object.assign(new Error(`Pull request #${prNumber} was not found.`), { statusCode: 404 });

  return {
    pullRequest: pr,
    flow: buildFlow(pr),
    graph: buildGraph(pr),
  };
}

/** The PR diff, for employees to review. */
export async function getPullRequestDiff(number, { maxBytes = 500000 } = {}) {
  const prNumber = Number(number);
  const cwd = await resolveRepoPath();
  const exe = await ghPath();
  try {
    const { stdout } = await execFileAsync(exe, ['pr', 'diff', String(prNumber)], {
      cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 20 * 1024 * 1024, timeout: 90000,
    });
    let diff = stdout;
    let truncated = false;
    if (diff.length > maxBytes) { diff = diff.slice(0, maxBytes); truncated = true; }
    return { diff, truncated };
  } catch (err) {
    throw Object.assign(new Error((err.stderr || err.message || '').trim() || 'Could not fetch the PR diff.'), {
      statusCode: 400,
    });
  }
}

/**
 * ---------------------------------------------------------------------------
 * PR FLOW: the lifecycle flowchart.
 *
 * We work out which stage each step is in so the diagram can colour them:
 *   done | current | blocked | pending | skipped
 * ---------------------------------------------------------------------------
 */
function buildFlow(pr) {
  const isMerged = pr.state === 'MERGED';
  const isClosed = pr.state === 'CLOSED' && !isMerged;
  const isDraft = pr.isDraft === true;

  const reviews = Array.isArray(pr.reviews) ? pr.reviews : [];
  const approvals = reviews.filter((r) => r.state === 'APPROVED').length;
  const changesRequested = reviews.filter((r) => r.state === 'CHANGES_REQUESTED').length;
  const decision = pr.reviewDecision ?? null;

  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
  const failingChecks = checks.filter(
    (c) => c.conclusion && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion),
  );
  const pendingChecks = checks.filter((c) => !c.conclusion || c.status === 'IN_PROGRESS');
  const checksDone = checks.length > 0 && pendingChecks.length === 0;

  const hasConflicts = pr.mergeable === 'CONFLICTING';

  function stage(id, label, status, detail) {
    return { id, label, status, detail };
  }

  const steps = [];

  steps.push(stage('branch', `Branch created\n${pr.headRefName}`, 'done',
    `Work happens on "${pr.headRefName}", separate from "${pr.baseRefName}".`));

  steps.push(stage('commits', `${(pr.commits ?? []).length} commit(s) pushed`, 'done',
    `${pr.additions ?? 0} lines added, ${pr.deletions ?? 0} removed across ${pr.changedFiles ?? 0} file(s).`));

  steps.push(stage(
    'opened',
    isDraft ? 'Opened as draft' : 'Pull request opened',
    isDraft ? 'current' : 'done',
    isDraft
      ? 'A draft PR signals the work is not finished. Reviewers usually wait.'
      : `Opened by ${pr.author?.login ?? 'unknown'} to merge into "${pr.baseRefName}".`,
  ));

  steps.push(stage(
    'checks',
    checks.length === 0 ? 'Automated checks\n(none configured)' : `Automated checks (${checks.length})`,
    checks.length === 0 ? 'skipped'
      : failingChecks.length > 0 ? 'blocked'
      : checksDone ? 'done' : 'current',
    checks.length === 0
      ? 'This repository has no automated tests wired to pull requests.'
      : failingChecks.length > 0
        ? `${failingChecks.length} check(s) are failing: ${failingChecks.map((c) => c.name ?? c.context).join(', ')}`
        : checksDone ? 'All checks passed.' : `${pendingChecks.length} check(s) still running.`,
  ));

  steps.push(stage(
    'review',
    changesRequested > 0 ? `Changes requested (${changesRequested})`
      : approvals > 0 ? `Approved (${approvals})`
      : 'Awaiting review',
    changesRequested > 0 ? 'blocked'
      : decision === 'APPROVED' || approvals > 0 ? 'done'
      : isMerged || isClosed ? 'skipped' : 'current',
    changesRequested > 0
      ? 'A reviewer asked for changes. The author must push fixes.'
      : approvals > 0 ? `${approvals} approval(s) received.`
      : 'No one has reviewed this yet. You can ask an AI employee to review it below.',
  ));

  steps.push(stage(
    'conflicts',
    hasConflicts ? 'Merge conflicts' : 'No merge conflicts',
    hasConflicts ? 'blocked' : (pr.mergeable === 'MERGEABLE' ? 'done' : 'pending'),
    hasConflicts
      ? `"${pr.headRefName}" and "${pr.baseRefName}" changed the same lines. They must be reconciled.`
      : pr.mergeable === 'MERGEABLE' ? 'Git can combine the branches automatically.'
      : 'GitHub has not finished calculating mergeability yet.',
  ));

  steps.push(stage(
    'merge',
    isMerged ? 'Merged' : isClosed ? 'Closed without merging' : 'Ready to merge',
    isMerged ? 'done' : isClosed ? 'blocked' : (decision === 'APPROVED' && !hasConflicts && !failingChecks.length ? 'current' : 'pending'),
    isMerged ? `Merged on ${new Date(pr.mergedAt).toLocaleString()}.`
      : isClosed ? 'This PR was closed and its changes were not merged.'
      : 'Merging is always your decision - this dashboard never merges anything by itself.',
  ));

  return {
    steps,
    summary: {
      state: pr.state,
      isDraft,
      approvals,
      changesRequested,
      failingChecks: failingChecks.length,
      pendingChecks: pendingChecks.length,
      hasConflicts,
      reviewDecision: decision,
    },
  };
}

/**
 * ---------------------------------------------------------------------------
 * PR GRAPH: nodes and edges showing how the PR relates to branches, commits,
 * changed files, reviews and checks. Rendered as an interactive diagram.
 * ---------------------------------------------------------------------------
 */
function buildGraph(pr) {
  const nodes = [];
  const edges = [];

  const add = (node) => { nodes.push(node); return node.id; };
  const link = (from, to, label = '', kind = 'flow') => edges.push({ from, to, label, kind });

  const baseId = add({
    id: 'base', type: 'branch', label: pr.baseRefName,
    sublabel: 'target branch', tone: 'base',
  });
  const headId = add({
    id: 'head', type: 'branch', label: pr.headRefName,
    sublabel: 'source branch', tone: 'head',
  });
  const prId = add({
    id: 'pr', type: 'pr', label: `PR #${pr.number}`,
    sublabel: pr.title, tone: pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'open',
  });

  link(baseId, headId, 'branched from', 'branch');
  link(headId, prId, 'proposes', 'flow');
  link(prId, baseId, pr.state === 'MERGED' ? 'merged into' : 'wants to merge into', 'merge');

  // Commits (cap the display so a 300-commit PR stays readable).
  const commits = Array.isArray(pr.commits) ? pr.commits : [];
  const shownCommits = commits.slice(-8);
  let previous = headId;
  shownCommits.forEach((commit, index) => {
    const id = `commit-${index}`;
    add({
      id, type: 'commit',
      label: (commit.oid ?? '').slice(0, 7) || `c${index + 1}`,
      sublabel: (commit.messageHeadline ?? '').slice(0, 70),
      tone: 'commit',
      meta: { author: commit.authors?.[0]?.login ?? commit.authors?.[0]?.name ?? null },
    });
    link(previous, id, index === 0 ? 'commits' : '', 'commit');
    previous = id;
  });
  if (commits.length > shownCommits.length) {
    add({
      id: 'commits-more', type: 'note',
      label: `+${commits.length - shownCommits.length} earlier commit(s)`,
      tone: 'note',
    });
  }

  // Changed files, grouped by top-level folder so the graph stays legible.
  const files = Array.isArray(pr.files) ? pr.files : [];
  const groups = new Map();
  for (const file of files) {
    const top = (file.path ?? '').split('/')[0] || '(root)';
    const entry = groups.get(top) ?? { count: 0, additions: 0, deletions: 0 };
    entry.count += 1;
    entry.additions += file.additions ?? 0;
    entry.deletions += file.deletions ?? 0;
    groups.set(top, entry);
  }
  [...groups.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 8)
    .forEach(([folder, stats], index) => {
      const id = `files-${index}`;
      add({
        id, type: 'files', label: folder,
        sublabel: `${stats.count} file(s)  +${stats.additions} / -${stats.deletions}`,
        tone: 'files',
      });
      link(prId, id, 'changes', 'files');
    });

  // Reviews.
  const reviews = Array.isArray(pr.reviews) ? pr.reviews : [];
  const byReviewer = new Map();
  for (const review of reviews) {
    const who = review.author?.login ?? 'reviewer';
    byReviewer.set(who, review.state); // keep the latest state per reviewer
  }
  [...byReviewer.entries()].slice(0, 6).forEach(([who, state], index) => {
    const id = `review-${index}`;
    add({
      id, type: 'review', label: who,
      sublabel: state.replace(/_/g, ' ').toLowerCase(),
      tone: state === 'APPROVED' ? 'approved' : state === 'CHANGES_REQUESTED' ? 'rejected' : 'neutral',
    });
    link(id, prId, 'reviewed', 'review');
  });

  // Automated checks, summarised.
  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
  if (checks.length > 0) {
    const passed = checks.filter((c) => c.conclusion === 'SUCCESS').length;
    const failed = checks.filter((c) => c.conclusion && !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion)).length;
    const running = checks.length - passed - failed;
    const id = add({
      id: 'checks', type: 'checks', label: 'Automated checks',
      sublabel: `${passed} passed, ${failed} failed, ${running} running`,
      tone: failed > 0 ? 'rejected' : running > 0 ? 'neutral' : 'approved',
    });
    link(id, prId, 'validates', 'check');
  }

  return { nodes, edges };
}

/**
 * When `gh` is unavailable, build an equivalent "PR-like" view by comparing a
 * branch against the default branch using local git only. This keeps the
 * flowchart and graph working with no GitHub account at all.
 */
export async function getLocalBranchComparison(branchName) {
  const cwd = await resolveRepoPath();
  const info = await getRepoInfo();
  if (!info.isRepo) throw Object.assign(new Error(info.reason), { statusCode: 400 });

  const base = info.defaultBranch;
  if (!base) {
    throw Object.assign(
      new Error('Could not work out the main branch of this repository, so a comparison is not possible.'),
      { statusCode: 400 },
    );
  }
  const head = branchName || info.currentBranch;
  if (head === base) {
    throw Object.assign(
      new Error(`"${head}" is the main branch, so there is nothing to compare it against. Pick a feature branch.`),
      { statusCode: 400 },
    );
  }

  const [commits, files] = await Promise.all([
    getCommits({ branch: `${base}..${head}`, limit: 100 }).catch(() => []),
    getChangedFiles({ base, head }).catch(() => []),
  ]);

  const additions = files.reduce((sum, f) => sum + (f.additions ?? 0), 0);
  const deletions = files.reduce((sum, f) => sum + (f.deletions ?? 0), 0);

  // Shape it like a gh PR object so the same flow/graph builders can be reused.
  const pseudo = {
    number: 0,
    title: `Local comparison: ${head} into ${base}`,
    body: 'This view is built from your local Git history because the GitHub CLI is not available.',
    author: { login: commits[0]?.author ?? 'local' },
    state: 'OPEN',
    isDraft: false,
    createdAt: commits[commits.length - 1]?.date ?? new Date().toISOString(),
    updatedAt: commits[0]?.date ?? new Date().toISOString(),
    headRefName: head,
    baseRefName: base,
    url: null,
    additions,
    deletions,
    changedFiles: files.length,
    files: files.map((f) => ({ path: f.path, additions: f.additions ?? 0, deletions: f.deletions ?? 0 })),
    commits: commits.map((c) => ({ oid: c.sha, messageHeadline: c.subject, authors: [{ name: c.author }] })),
    reviews: [],
    reviewDecision: null,
    mergeable: 'UNKNOWN',
    statusCheckRollup: [],
    labels: [],
    comments: [],
  };

  return {
    isLocalComparison: true,
    pullRequest: pseudo,
    flow: buildFlow(pseudo),
    graph: buildGraph(pseudo),
  };
}
