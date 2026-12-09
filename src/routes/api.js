/**
 * All HTTP endpoints the dashboard uses.
 *
 * Long-running work (running a workflow) returns immediately with HTTP 202 and
 * then reports progress over the WebSocket, so the browser never sits waiting
 * on a request for ten minutes.
 */
import express from 'express';
import { randomUUID } from 'node:crypto';
import * as store from '../config/store.js';
import * as providers from '../providers/index.js';
import * as bus from '../services/bus.js';
import * as detect from '../services/detect.js';
import * as workspace from '../services/workspace.js';
import * as git from '../services/git.js';
import * as accounts from '../services/accounts.js';
import * as images from '../services/images.js';
import { getLogger } from '../services/logger.js';
import { runChain } from '../modes/chain.js';
import { runManager } from '../modes/manager.js';
import { runDiscussion } from '../modes/discussion.js';
import { runStep, getEmployee, composePrompt } from '../modes/executor.js';

export const router = express.Router();

const log = getLogger('api');

/** Wrap an async handler so thrown errors become clean JSON responses. */
const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

// ===========================================================================
// System / status
// ===========================================================================

router.get('/status', wrap(async (req, res) => {
  const [settings, providerList, activeWorkspace] = await Promise.all([
    store.get('settings'),
    providers.describeProviders(),
    workspace.getActiveWorkspace(),
  ]);

  res.json({
    providers: providerList,
    activeWorkspace,
    apiKeyWarnings: detect.checkApiKeyEnvironment(),
    manager: settings.manager,
    discussion: settings.discussion,
    extraAllowedPaths: settings.extraAllowedPaths ?? [],
    tools: settings.tools ?? {},
    imageGeneration: {
      // The feature is only offered at all when Codex is usable.
      available: settings.providers.codex?.available === true,
      folder: images.CODEX_IMAGE_DIR,
      // Has Codex ever actually written an image? Until it has, be honest that
      // the capability depends on Codex's own built-in image tool.
      folderExists: await images.imageDirExists(),
      note:
        'Images are produced by Codex\'s own built-in image tool - this application does not call ' +
        'any image API itself. My Team detects images Codex creates during a step and copies them ' +
        'into the project\'s output folder. If Codex cannot use its built-in tool it will say so, ' +
        'and the step still completes with its text answer.',
    },
    run: bus.getRun(),
    isRunning: bus.isRunning(),
  });
}));

/** Re-scan the computer for installed CLI tools. */
router.post('/detect', wrap(async (req, res) => {
  const result = await detect.detectAll();
  res.json(result);
}));

// ===========================================================================
// Providers
// ===========================================================================

router.get('/providers', wrap(async (req, res) => {
  res.json(await providers.describeProviders());
}));

router.patch('/providers/:id', wrap(async (req, res) => {
  const updated = await providers.updateProviderSettings(req.params.id, req.body);
  res.json(updated);
}));

router.get('/providers/:id/models', wrap(async (req, res) => {
  res.json(await providers.listModels(req.params.id));
}));

router.post('/providers/:id/test', wrap(async (req, res) => {
  res.json(await providers.testConnection(req.params.id));
}));

// ===========================================================================
// Employees
// ===========================================================================

router.get('/employees', wrap(async (req, res) => {
  res.json(await store.get('employees'));
}));

router.post('/employees', wrap(async (req, res) => {
  const { name, role, description, provider, model } = req.body ?? {};

  if (!name || !String(name).trim()) {
    throw Object.assign(new Error('Please enter a name for the employee.'), { statusCode: 400 });
  }
  if (!role || !String(role).trim()) {
    throw Object.assign(new Error('Please define the employee\'s role.'), { statusCode: 400 });
  }
  if (!provider) {
    throw Object.assign(new Error('Please choose a provider.'), { statusCode: 400 });
  }
  providers.getProvider(provider); // validates the provider exists
  if (!model || !String(model).trim()) {
    throw Object.assign(new Error('Please choose or type a model.'), { statusCode: 400 });
  }

  const employees = await store.get('employees');
  if (employees.some((e) => e.name.toLowerCase() === String(name).trim().toLowerCase())) {
    throw Object.assign(
      new Error(`You already have an employee called "${String(name).trim()}". Names must be unique, because Manager Mode refers to employees by name.`),
      { statusCode: 400 },
    );
  }

  const employee = {
    id: randomUUID(),
    name: String(name).trim(),
    role: String(role).trim(),
    // Optional: a sentence or two about how this employee works, added to
    // their instructions on every task.
    description: String(description ?? '').trim(),
    provider,
    model: String(model).trim(),
    status: bus.STATUS.IDLE,
    currentTask: null,
    lastError: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await store.update('employees', (list) => { list.push(employee); });
  bus.emit('employee:added', { employee });
  res.status(201).json(employee);
}));

router.patch('/employees/:id', wrap(async (req, res) => {
  const { name, role, description, provider, model } = req.body ?? {};
  if (provider) providers.getProvider(provider);

  const employees = await store.get('employees');
  const employee = employees.find((e) => e.id === req.params.id);
  if (!employee) throw Object.assign(new Error('Employee not found.'), { statusCode: 404 });

  if (name && String(name).trim().toLowerCase() !== employee.name.toLowerCase()) {
    if (employees.some((e) => e.id !== employee.id && e.name.toLowerCase() === String(name).trim().toLowerCase())) {
      throw Object.assign(new Error(`Another employee is already called "${String(name).trim()}".`), { statusCode: 400 });
    }
  }

  await store.update('employees', (list) => {
    const target = list.find((e) => e.id === req.params.id);
    if (name) target.name = String(name).trim();
    if (role) target.role = String(role).trim();
    // Unlike the others, an empty description is a real value: it is how you
    // clear one you no longer want.
    if (description !== undefined) target.description = String(description).trim();
    if (provider) target.provider = provider;
    if (model) target.model = String(model).trim();
    target.updatedAt = new Date().toISOString();
  });

  const updated = (await store.get('employees')).find((e) => e.id === req.params.id);
  bus.emit('employee:updated', { employee: updated });
  res.json(updated);
}));

router.delete('/employees/:id', wrap(async (req, res) => {
  if (bus.isRunning()) {
    throw Object.assign(
      new Error('A workflow is running. Stop it before removing an employee.'),
      { statusCode: 409 },
    );
  }
  await store.update('employees', (list) => {
    const index = list.findIndex((e) => e.id === req.params.id);
    if (index >= 0) list.splice(index, 1);
  });
  bus.emit('employee:removed', { employeeId: req.params.id });
  res.json({ removed: true });
}));

/** Clear a stuck error on one card. */
router.post('/employees/:id/reset', wrap(async (req, res) => {
  await bus.setEmployeeStatus(req.params.id, bus.STATUS.IDLE, { error: null, currentTask: null });
  res.json({ ok: true });
}));

// ===========================================================================
// Workspaces
// ===========================================================================

router.get('/workspaces', wrap(async (req, res) => {
  res.json({
    workspaces: await workspace.listWorkspaces(),
    active: await workspace.getActiveWorkspace(),
  });
}));

router.post('/workspaces', wrap(async (req, res) => {
  const created = await workspace.addWorkspace({
    name: req.body?.name,
    folderPath: req.body?.path,
  });
  bus.emit('workspaces:changed', {});
  res.status(201).json(created);
}));

router.post('/workspaces/:id/activate', wrap(async (req, res) => {
  if (bus.isRunning()) {
    throw Object.assign(
      new Error('A workflow is running. Stop it before switching workspace, so employees do not change folder mid-task.'),
      { statusCode: 409 },
    );
  }
  const active = await workspace.setActiveWorkspace(req.params.id);
  bus.emit('workspaces:changed', { active });
  res.json(active);
}));

router.delete('/workspaces/:id', wrap(async (req, res) => {
  await workspace.removeWorkspace(req.params.id);
  bus.emit('workspaces:changed', {});
  res.json({ removed: true });
}));

/** Explicitly allow an extra folder outside the workspace. */
router.post('/allowed-paths', wrap(async (req, res) => {
  const granted = await workspace.grantExtraPath(req.body?.path);
  res.status(201).json({ path: granted });
}));

router.delete('/allowed-paths', wrap(async (req, res) => {
  await workspace.revokeExtraPath(req.body?.path ?? req.query?.path);
  res.json({ removed: true });
}));

// ===========================================================================
// Settings
// ===========================================================================

router.get('/settings', wrap(async (req, res) => {
  const settings = await store.get('settings');
  // Strip anything key-related before it leaves the server.
  const safeProviders = {};
  for (const [id, config] of Object.entries(settings.providers)) {
    const { apiKeyEnvVar, ...rest } = config;
    safeProviders[id] = { ...rest, keyEnvVar: apiKeyEnvVar ?? null };
  }
  res.json({ ...settings, providers: safeProviders });
}));

router.patch('/settings', wrap(async (req, res) => {
  const { manager, discussion } = req.body ?? {};

  await store.update('settings', (settings) => {
    if (manager?.maxSteps !== undefined) {
      const value = Number(manager.maxSteps);
      if (!Number.isInteger(value) || value < 1 || value > 20) {
        throw Object.assign(
          new Error('Manager Mode maximum steps must be a whole number between 1 and 20. ' +
                    'An upper bound is enforced so a run can never loop forever.'),
          { statusCode: 400 },
        );
      }
      settings.manager.maxSteps = value;
    }
    if (discussion?.defaultRounds !== undefined) {
      const value = Number(discussion.defaultRounds);
      const max = settings.discussion.maxRounds ?? 6;
      if (!Number.isInteger(value) || value < 1 || value > max) {
        throw Object.assign(
          new Error(`Default discussion rounds must be between 1 and ${max}.`),
          { statusCode: 400 },
        );
      }
      settings.discussion.defaultRounds = value;
    }
  });

  res.json(await store.get('settings'));
}));

// ===========================================================================
// Collaboration room
// ===========================================================================

router.get('/messages', wrap(async (req, res) => {
  res.json({ messages: bus.getMessages(), run: bus.getRun() });
}));

router.delete('/messages', wrap(async (req, res) => {
  await bus.clearMessages();
  res.json({ cleared: true });
}));

router.get('/history', wrap(async (req, res) => {
  const history = await store.get('history');
  const limit = Math.min(Number(req.query.limit) || 300, 2000);
  res.json(history.slice(-limit));
}));

// ===========================================================================
// Running workflows
// ===========================================================================

/**
 * Start work in the background and respond immediately.
 * The browser follows along over the WebSocket.
 */
function launch(res, label, task) {
  res.status(202).json({ started: true, mode: label });
  task().catch((err) => {
    // The error has already been shown on the employee card by the executor.
    console.error(`[${label}] ${err.message}`);
  });
}

router.post('/run/chain', wrap(async (req, res) => {
  const steps = req.body?.steps;
  if (bus.isRunning()) {
    throw Object.assign(new Error('A workflow is already running.'), { statusCode: 409 });
  }
  // Validate cheaply before replying, so obvious mistakes return a real error.
  if (!Array.isArray(steps) || steps.length === 0) {
    throw Object.assign(new Error('Add at least one step before running the chain.'), { statusCode: 400 });
  }
  await workspace.resolveWorkingDirectory(); // throws clearly if no workspace
  launch(res, 'chain', () => runChain({ steps }));
}));

router.post('/run/manager', wrap(async (req, res) => {
  if (bus.isRunning()) {
    throw Object.assign(new Error('A workflow is already running.'), { statusCode: 409 });
  }
  const { managerId, objective, maxSteps } = req.body ?? {};
  if (!managerId) throw Object.assign(new Error('Choose a Team Manager.'), { statusCode: 400 });
  if (!objective?.trim()) throw Object.assign(new Error('Write an objective.'), { statusCode: 400 });
  await workspace.resolveWorkingDirectory();
  launch(res, 'manager', () => runManager({ managerId, objective, maxSteps }));
}));

router.post('/run/discussion', wrap(async (req, res) => {
  if (bus.isRunning()) {
    throw Object.assign(new Error('A workflow is already running.'), { statusCode: 409 });
  }
  const body = req.body ?? {};
  if (!body.topic?.trim()) throw Object.assign(new Error('Write a discussion topic.'), { statusCode: 400 });
  if (!body.employeeAId || !body.employeeBId) {
    throw Object.assign(new Error('Choose two employees.'), { statusCode: 400 });
  }
  await workspace.resolveWorkingDirectory();
  launch(res, 'discussion', () => runDiscussion(body));
}));

router.post('/run/stop', wrap(async (req, res) => {
  res.json(bus.stopRun());
}));

// ===========================================================================
// Saved workflows (chains)
// ===========================================================================

router.get('/workflows', wrap(async (req, res) => {
  res.json(await store.get('workflows'));
}));

router.post('/workflows', wrap(async (req, res) => {
  const { name, steps, mode = 'chain' } = req.body ?? {};
  if (!name?.trim()) throw Object.assign(new Error('Give the workflow a name so you can reuse it.'), { statusCode: 400 });
  if (!Array.isArray(steps) || steps.length === 0) {
    throw Object.assign(new Error('A saved workflow needs at least one step.'), { statusCode: 400 });
  }

  const workflow = {
    id: randomUUID(),
    name: name.trim(),
    mode,
    steps: steps.map((s) => ({
      employeeId: s.employeeId,
      instruction: String(s.instruction ?? ''),
      expectImages: s.expectImages === true,
    })),
    createdAt: new Date().toISOString(),
  };
  await store.update('workflows', (list) => { list.push(workflow); });
  res.status(201).json(workflow);
}));

router.put('/workflows/:id', wrap(async (req, res) => {
  const { name, steps } = req.body ?? {};
  await store.update('workflows', (list) => {
    const workflow = list.find((w) => w.id === req.params.id);
    if (!workflow) throw Object.assign(new Error('Workflow not found.'), { statusCode: 404 });
    if (name?.trim()) workflow.name = name.trim();
    if (Array.isArray(steps)) {
      workflow.steps = steps.map((s) => ({
        employeeId: s.employeeId,
        instruction: String(s.instruction ?? ''),
        expectImages: s.expectImages === true,
      }));
    }
    workflow.updatedAt = new Date().toISOString();
  });
  res.json((await store.get('workflows')).find((w) => w.id === req.params.id));
}));

router.delete('/workflows/:id', wrap(async (req, res) => {
  await store.update('workflows', (list) => {
    const index = list.findIndex((w) => w.id === req.params.id);
    if (index >= 0) list.splice(index, 1);
  });
  res.json({ removed: true });
}));

// ===========================================================================
// Git and Pull Requests (read-only)
//
// This section inspects ONE repository at a time, chosen here rather than
// inherited from the active workspace, so you can look at any project on disk.
// ===========================================================================

/** Which repository the panel is pointed at, plus the recently used list. */
router.get('/git/repo', wrap(async (req, res) => {
  res.json(await git.getRepoSelection());
}));

/** Point the panel at a repository folder. */
router.post('/git/repo', wrap(async (req, res) => {
  res.json(await git.selectRepo(req.body?.path));
}));

/** Go back to following the active workspace. */
router.delete('/git/repo', wrap(async (req, res) => {
  res.json(await git.followWorkspace());
}));

/** Drop one entry from the recently used list. */
router.delete('/git/repo/recent', wrap(async (req, res) => {
  res.json(await git.forgetRecentRepo(req.body?.path ?? req.query.path));
}));

/** Find the Git repositories sitting inside a parent folder. */
router.post('/git/repo/scan', wrap(async (req, res) => {
  res.json(await git.scanForRepos(req.body?.path));
}));

router.get('/git/info', wrap(async (req, res) => {
  res.json(await git.getRepoInfo());
}));

router.get('/git/status', wrap(async (req, res) => {
  res.json(await git.getStatus());
}));

router.get('/git/branches', wrap(async (req, res) => {
  res.json(await git.getBranches());
}));

router.get('/git/commits', wrap(async (req, res) => {
  res.json(await git.getCommits({ branch: req.query.branch || null, limit: req.query.limit }));
}));

router.get('/git/changed-files', wrap(async (req, res) => {
  res.json(await git.getChangedFiles({ base: req.query.base || null, head: req.query.head || null }));
}));

router.get('/git/diff', wrap(async (req, res) => {
  res.json(await git.getDiff({
    base: req.query.base || null,
    head: req.query.head || null,
    filePath: req.query.file || null,
  }));
}));

router.get('/git/gh-status', wrap(async (req, res) => {
  res.json(await git.ghStatus());
}));

/**
 * Which Claude account the Claude Code employees are using. Read-only, and it
 * never touches the credentials file - only the profile.
 */
router.get('/accounts/claude', wrap(async (req, res) => {
  res.json(await accounts.getClaudeAccount());
}));

/**
 * Sign in to GitHub with a personal access token.
 *
 * The token is handed to the GitHub CLI, which stores it in the operating
 * system's credential store. It is never saved in this app's settings, never
 * logged, and the response contains only the resulting status - never the
 * token itself.
 */
router.post('/git/gh-login', wrap(async (req, res) => {
  const status = await git.ghSignIn(req.body?.token);
  // Drop our reference as soon as the CLI has it.
  if (req.body) req.body.token = undefined;
  res.json(status);
}));

/** Sign out, removing the stored GitHub credentials from this machine. */
router.post('/git/gh-logout', wrap(async (req, res) => {
  res.json(await git.ghSignOut());
}));

/**
 * One page of pull requests. GitHub does the paging, the filtering and the
 * searching, so opening this tab costs the same on a repository with 50 pull
 * requests as on one with 5,000.
 */
router.get('/git/pulls', wrap(async (req, res) => {
  res.json(await git.listPullRequests({
    state: req.query.state,
    search: req.query.search ?? '',
    perPage: req.query.perPage,
    after: req.query.after || null,
    // The totals only change when you switch repository, so the browser asks
    // for them once and keeps them while paging.
    withCounts: req.query.withCounts === 'true',
  }));
}));

router.get('/git/pulls/:number', wrap(async (req, res) => {
  res.json(await git.getPullRequest(req.params.number));
}));

router.get('/git/pulls/:number/diff', wrap(async (req, res) => {
  res.json(await git.getPullRequestDiff(req.params.number));
}));

/** The no-GitHub fallback: compare a branch against the main branch. */
router.get('/git/compare', wrap(async (req, res) => {
  res.json(await git.getLocalBranchComparison(req.query.branch || null));
}));

/**
 * Ask one AI employee to review a pull request (or a local branch comparison).
 * Reviews run one at a time so you can compare them side by side afterwards.
 */
router.post('/git/review', wrap(async (req, res) => {
  const { employeeId, prNumber = null, branch = null } = req.body ?? {};
  if (!employeeId) throw Object.assign(new Error('Choose which employee should review.'), { statusCode: 400 });
  if (bus.isRunning()) {
    throw Object.assign(new Error('A workflow is already running. Stop it first.'), { statusCode: 409 });
  }

  const employee = await getEmployee(employeeId);
  // The reviewer runs inside the repository being reviewed, so it can open the
  // surrounding code rather than judging a diff in isolation.
  const cwd = await git.resolveRepoPath();

  // Gather the material to review.
  let title;
  let diffText;
  let truncated = false;
  // Identifies exactly what was reviewed. Stored on the resulting message so
  // the AI Review tab can group several opinions of the SAME change together,
  // and keep reviews of different changes apart.
  let subject;

  const repoInfo = await git.getRepoInfo();

  if (prNumber) {
    const { pullRequest } = await git.getPullRequest(prNumber);
    const diff = await git.getPullRequestDiff(prNumber);
    title = `Pull Request #${pullRequest.number}: ${pullRequest.title}`;
    diffText = diff.diff;
    truncated = diff.truncated;
    subject = {
      kind: 'pull-request',
      key: `pr:${repoInfo.githubRepo?.slug ?? repoInfo.path}#${pullRequest.number}`,
      label: `#${pullRequest.number} ${pullRequest.title}`,
      number: pullRequest.number,
      url: pullRequest.url ?? null,
      head: pullRequest.headRefName,
      base: pullRequest.baseRefName,
      repo: repoInfo.githubRepo?.slug ?? null,
      repoPath: repoInfo.path,
    };
  } else {
    const comparison = await git.getLocalBranchComparison(branch);
    const diff = await git.getDiff({
      base: comparison.pullRequest.baseRefName,
      head: comparison.pullRequest.headRefName,
    });
    title = comparison.pullRequest.title;
    diffText = diff.diff;
    truncated = diff.truncated;
    subject = {
      kind: 'branch',
      key: `branch:${repoInfo.path}:${comparison.pullRequest.headRefName}..${comparison.pullRequest.baseRefName}`,
      label: `${comparison.pullRequest.headRefName} into ${comparison.pullRequest.baseRefName}`,
      number: null,
      url: null,
      head: comparison.pullRequest.headRefName,
      base: comparison.pullRequest.baseRefName,
      repo: repoInfo.githubRepo?.slug ?? null,
      repoPath: repoInfo.path,
    };
  }

  if (!diffText?.trim()) {
    throw Object.assign(new Error('There are no code changes to review.'), { statusCode: 400 });
  }

  res.status(202).json({ started: true, employee: employee.name });

  const task = async () => {
    bus.startRun({ mode: 'review', workspaceId: (await workspace.getActiveWorkspace())?.id ?? null, meta: { title } });
    try {
      // An employee hired specifically to review - with their own sections,
      // length limits and house style written into their description - must
      // not have a different shape imposed on top. Dictating headings here as
      // well produced reviews in neither format: the employee's brief said one
      // thing, this said another, and the model split the difference. So the
      // default shape is a FALLBACK, used only when nobody has briefed them.
      const hasOwnFormat = Boolean(employee.description?.trim());

      const defaultShape = [
        `Use exactly these headings:`,
        `## Summary - what this change does, in two sentences`,
        `## Correctness - bugs or logic problems, with file and line references`,
        `## Security - any risk introduced`,
        `## Maintainability - clarity, duplication, naming`,
        `## Recommendation - one of: approve / approve with comments / request changes, and why`,
        ``,
        `Be specific and quote the relevant lines. If you find nothing in a section, say "Nothing found."`,
      ];

      const ownShape = [
        `Follow YOUR OWN brief exactly - its sections, its order, and its limits on length.`,
        `Where your brief sets a word budget or a table, obey it; being thorough is not an`,
        `excuse to be long. Be specific and cite file:line rather than quoting large blocks.`,
      ];

      const instruction = [
        `Review the following code change as an experienced reviewer.`,
        ``,
        `WHAT YOU ARE REVIEWING: ${title}`,
        truncated ? `NOTE: the diff was long and has been cut short. Review what you can see.` : ``,
        ``,
        ...(hasOwnFormat ? ownShape : defaultShape),
        ``,
        `Markdown is rendered, so headings, tables and lists display properly.`,
        `In a table, a cell whose entire contents is a single word such as Critical,`,
        `Blocking, Medium, Low, Untested, Approve or Needs work renders as a coloured badge.`,
        ``,
        `--- THE DIFF ---`,
        diffText,
      ].filter(Boolean).join('\n');

      await runStep({
        employee,
        prompt: composePrompt({ employee, instruction }),
        messages: [
          { role: 'system', content: `You are "${employee.name}", role: ${employee.role}. `
            + (employee.description ? `About you: ${employee.description} ` : '')
            + `You write precise, constructive code reviews.` },
          { role: 'user', content: instruction },
        ],
        cwd,
        to: 'You',
        stepLabel: 'code-review',
        role: 'review',
        meta: { reviewSubject: subject },
      });
      bus.finishRun({ status: 'completed' });
    } catch (err) {
      bus.finishRun({ status: 'error', error: err.message });
    } finally {
      await bus.resetAllStatuses();
    }
  };
  task().catch((err) => console.error('[review]', err.message));
}));

// ===========================================================================
// Error handler - always returns JSON with a readable message
// ===========================================================================

router.use((err, req, res, next) => {
  const status = err.statusCode ?? 500;
  // Every failed request is logged, not just the 500s. A review whose PR could
  // not be fetched fails with a 400 and returns before any run starts, so until
  // this line it produced a toast in the browser and no record anywhere - the
  // reason a failed review left nothing behind to diagnose.
  log.error(`${status} ${req.method} ${req.originalUrl} - ${err.message}`);
  if (status >= 500) console.error('[api]', err);
  res.status(status).json({
    error: err.message || 'Something went wrong.',
    needsAuth: err.needsAuth ?? undefined,
  });
});
