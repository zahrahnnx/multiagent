/**
 * Git and Pull Request information for the active workspace.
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
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as workspace from './workspace.js';
import * as store from '../config/store.js';

const execFileAsync = promisify(execFile);

/** Commands we are willing to run. Anything else is rejected outright. */
const ALLOWED_GIT = new Set([
  'rev-parse', 'status', 'branch', 'log', 'diff', 'show',
  'remote', 'symbolic-ref', 'merge-base', 'config', 'rev-list',
]);

/** Run a git command inside the active workspace. */
async function git(args, { cwd, maxBuffer = 12 * 1024 * 1024 } = {}) {
  if (!ALLOWED_GIT.has(args[0])) {
    throw Object.assign(
      new Error(`The git command "${args[0]}" is not permitted. This panel is read-only.`),
      { statusCode: 403 },
    );
  }
  const folder = cwd ?? (await workspace.resolveWorkingDirectory());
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

/** Is the active workspace a git repository at all? */
export async function getRepoInfo() {
  let cwd;
  try {
    cwd = await workspace.resolveWorkingDirectory();
  } catch (err) {
    return { isRepo: false, reason: err.message, path: null };
  }

  try {
    await git(['rev-parse', '--git-dir'], { cwd });
  } catch {
    return {
      isRepo: false,
      path: cwd,
      reason: `The active workspace is not a Git repository: ${cwd}`,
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
  const cwd = await workspace.resolveWorkingDirectory();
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

/** All local branches, newest activity first. */
export async function getBranches() {
  const cwd = await workspace.resolveWorkingDirectory();
  const info = await getRepoInfo();
  const raw = await git(
    ['branch', '--list', '--format=%(refname:short)%09%(objectname:short)%09%(committerdate:iso8601)%09%(upstream:short)%09%(contents:subject)'],
    { cwd },
  );

  const branches = raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, sha, date, upstream, subject] = line.split('\t');
      return {
        name,
        sha,
        lastCommitDate: date || null,
        upstream: upstream || null,
        lastCommitSubject: subject || '',
        isCurrent: name === info.currentBranch,
        isDefault: name === info.defaultBranch,
      };
    })
    .sort((a, b) => new Date(b.lastCommitDate ?? 0) - new Date(a.lastCommitDate ?? 0));

  return branches;
}

/** Recent commits, optionally for one branch. */
export async function getCommits({ branch = null, limit = 40 } = {}) {
  const cwd = await workspace.resolveWorkingDirectory();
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
  const cwd = await workspace.resolveWorkingDirectory();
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
  const cwd = await workspace.resolveWorkingDirectory();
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

/** Run a read-only `gh` command and parse its JSON output. */
async function gh(args) {
  const cwd = await workspace.resolveWorkingDirectory();
  const exe = await ghPath();
  try {
    const { stdout } = await execFileAsync(exe, args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      timeout: 60000,
    });
    return stdout.trim() ? JSON.parse(stdout) : null;
  } catch (err) {
    const detail = (err.stderr || err.message || '').trim();
    if (/not logged|authentication|gh auth login/i.test(detail)) {
      throw Object.assign(
        new Error(
          'GitHub CLI is installed but not signed in. Open a terminal and run:  gh auth login\n' +
          'Then click Refresh here.',
        ),
        { statusCode: 401, needsAuth: true },
      );
    }
    throw Object.assign(new Error(detail || 'The gh command failed.'), { statusCode: 400 });
  }
}

export async function ghStatus() {
  const available = await ghAvailable();
  if (!available) {
    return {
      available: false,
      authenticated: false,
      message: 'GitHub CLI (gh) is not installed, so real Pull Requests cannot be listed.',
    };
  }
  try {
    const exe = await ghPath();
    const cwd = await workspace.resolveWorkingDirectory().catch(() => undefined);
    await execFileAsync(exe, ['auth', 'status'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    return { available: true, authenticated: true, message: 'GitHub CLI is installed and signed in.' };
  } catch (err) {
    return {
      available: true,
      authenticated: false,
      message: 'GitHub CLI is installed but not signed in. Run:  gh auth login',
    };
  }
}

/** List open (and optionally closed) pull requests. */
export async function listPullRequests({ state = 'open', limit = 20 } = {}) {
  if (!(await ghAvailable())) return { available: false, pullRequests: [] };
  const safeState = ['open', 'closed', 'merged', 'all'].includes(state) ? state : 'open';
  const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 100);

  const data = await gh([
    'pr', 'list',
    '--state', safeState,
    '--limit', String(safeLimit),
    '--json', 'number,title,author,state,isDraft,createdAt,updatedAt,headRefName,baseRefName,url,additions,deletions,changedFiles,reviewDecision,mergeable',
  ]);

  return { available: true, pullRequests: Array.isArray(data) ? data : [] };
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
  const cwd = await workspace.resolveWorkingDirectory();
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
  const cwd = await workspace.resolveWorkingDirectory();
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
