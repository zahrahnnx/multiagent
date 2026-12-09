/**
 * MANAGER MODE
 *
 * You appoint one employee as Team Manager and give only an overall objective.
 * The manager then decides, one step at a time, who should work next and what
 * exactly they should do.
 *
 * The loop:
 *   1. You provide the objective.
 *   2. The manager sees the objective and the full team roster (names, roles,
 *      provider and model), and replies with a structured JSON decision.
 *   3. The app VALIDATES that JSON before acting on it.
 *   4. The chosen employee executes the instruction.
 *   5. Their result goes back to the manager.
 *   6. The manager decides the next step, or declares the objective complete.
 *
 * Safeguards against runaway loops:
 *   - A hard maximum number of steps (default 6, configurable in Settings).
 *   - Any reply that is not valid, well-formed JSON is rejected; the manager
 *     gets one retry with a corrective message, then the run stops.
 *   - The manager may not delegate to an employee that does not exist.
 *   - Stop Execution ends the loop immediately.
 */
import * as bus from '../services/bus.js';
import * as workspace from '../services/workspace.js';
import * as store from '../config/store.js';
import { runStep, getEmployee, composePrompt } from './executor.js';

/** The exact JSON shape we require from the manager. */
const DECISION_SPEC = `Reply with ONE JSON object and nothing else. No markdown fences, no commentary.

{
  "complete": false,
  "next_employee": "exact name of the employee to work next",
  "instruction": "the precise, self-contained task for that employee",
  "reason": "one short sentence explaining why you chose this employee",
  "final_summary": ""
}

Field rules:
- "complete": true only when the objective is fully achieved. When true, set
  "next_employee" and "instruction" to "" and put your wrap-up in "final_summary".
- "next_employee": must be copied EXACTLY from the team list. Never invent a name.
- "instruction": must be complete on its own. The employee cannot see this
  conversation, only the instruction you write plus any results you quote in it.
- Never choose yourself as next_employee.`;

/**
 * Pull a JSON object out of the manager's reply.
 * Models often wrap JSON in prose or markdown fences, so we look for the
 * outermost balanced braces rather than assuming the whole reply is JSON.
 */
function extractJson(text) {
  if (!text || typeof text !== 'string') return null;

  let cleaned = text.trim();
  // Strip a markdown code fence if present.
  const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) cleaned = fence[1].trim();

  // Straightforward case.
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* fall through to brace scanning */ }

  // Scan for the first balanced { ... } block, ignoring braces inside strings.
  const start = cleaned.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\') { escaped = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(cleaned.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Validate a decision. Returns { ok, decision, problem }.
 * Nothing is executed until this passes.
 */
function validateDecision(raw, { team, managerName }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, problem: 'Your reply was not a JSON object.' };
  }

  const complete = raw.complete === true || raw.complete === 'true';

  if (complete) {
    return {
      ok: true,
      decision: {
        complete: true,
        finalSummary: String(raw.final_summary ?? raw.summary ?? '').trim(),
        reason: String(raw.reason ?? '').trim(),
      },
    };
  }

  const name = String(raw.next_employee ?? '').trim();
  const instruction = String(raw.instruction ?? '').trim();

  if (!name) {
    return { ok: false, problem: 'The "next_employee" field was empty and "complete" was not true.' };
  }
  if (!instruction) {
    return { ok: false, problem: `You chose ${name} but left "instruction" empty.` };
  }

  // Match by exact name first, then case-insensitively as a courtesy.
  let match = team.find((e) => e.name === name);
  if (!match) match = team.find((e) => e.name.toLowerCase() === name.toLowerCase());

  if (!match) {
    return {
      ok: false,
      problem:
        `"${name}" is not on the team. You must copy a name exactly from this list: ` +
        team.map((e) => e.name).join(', '),
    };
  }
  if (match.name === managerName) {
    return { ok: false, problem: 'You cannot assign the task to yourself. Choose a different employee.' };
  }

  return {
    ok: true,
    decision: {
      complete: false,
      employee: match,
      instruction,
      reason: String(raw.reason ?? '').trim(),
    },
  };
}

/** Human-readable team roster given to the manager. */
function describeTeam(team) {
  return team
    .map(
      (e, i) =>
        `${i + 1}. Name: ${e.name}\n` +
        `   Role: ${e.role}\n` +
        (e.description ? `   About: ${e.description}\n` : '') +
        `   Powered by: ${e.providerLabel} (model: ${e.model})\n` +
        `   Can generate images: ${e.canGenerateImages ? 'yes, using its own built-in image tool' : 'no'}`,
    )
    .join('\n');
}

export async function runManager({ managerId, objective, maxSteps }) {
  if (!managerId) {
    throw Object.assign(new Error('Choose which employee is the Team Manager.'), { statusCode: 400 });
  }
  if (!objective || !String(objective).trim()) {
    throw Object.assign(new Error('Write the objective you want the team to achieve.'), { statusCode: 400 });
  }

  const settings = await store.get('settings');
  const configuredMax = Number(maxSteps ?? settings.manager.maxSteps ?? 6);
  // Never allow an unbounded loop, whatever is requested.
  const stepLimit = Math.min(Math.max(1, Math.round(configuredMax) || 6), 20);

  const manager = await getEmployee(managerId);
  const allEmployees = await store.get('employees');
  const providerDescriptions = await (await import('../providers/index.js')).describeProviders();

  const team = allEmployees
    .filter((e) => e.id !== managerId)
    .map((e) => {
      const provider = providerDescriptions.find((p) => p.id === e.provider);
      return {
        ...e,
        providerLabel: provider?.label ?? e.provider,
        canGenerateImages: provider?.supportsImageGeneration === true,
      };
    });

  if (team.length === 0) {
    throw Object.assign(
      new Error('The manager needs at least one other employee to delegate to. Add another employee first.'),
      { statusCode: 400 },
    );
  }

  const cwd = await workspace.resolveWorkingDirectory();

  const run = bus.startRun({
    mode: 'manager',
    workspaceId: (await workspace.getActiveWorkspace())?.id ?? null,
    meta: { managerId, managerName: manager.name, objective, stepLimit },
  });

  await bus.addMessage({
    from: 'You',
    to: manager.name,
    toId: manager.id,
    role: 'objective',
    text: objective,
    meta: { stepLimit, workspace: cwd },
  });

  const roster = describeTeam(team);
  /** Running record of what has happened, shown to the manager each turn. */
  const history = [];
  let stepsUsed = 0;
  let completed = false;
  let finalSummary = '';

  try {
    while (stepsUsed < stepLimit) {
      if (bus.isStopRequested()) break;

      // ---- 1. Ask the manager what to do next -------------------------------
      const historyText =
        history.length === 0
          ? 'Nothing has been done yet. This is the first decision.'
          : history
              .map(
                (h, i) =>
                  `Step ${i + 1}: You assigned ${h.employeeName} to: ${h.instruction}\n` +
                  `Result from ${h.employeeName}:\n${h.result}`,
              )
              .join('\n\n');

      const managerInstruction =
        `You are the Team Manager. Decide the single next action.\n\n` +
        `THE OBJECTIVE:\n${objective}\n\n` +
        `YOUR TEAM:\n${roster}\n\n` +
        `WHAT HAS HAPPENED SO FAR:\n${historyText}\n\n` +
        `You have used ${stepsUsed} of ${stepLimit} allowed steps. ` +
        `If the objective is already achieved, or you are on the last step, set "complete" to true ` +
        `and write the final summary.\n\n` +
        DECISION_SPEC;

      let decision = null;
      let lastProblem = null;

      // The manager gets two attempts to produce valid JSON.
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (bus.isStopRequested()) break;

        const promptText =
          attempt === 1
            ? managerInstruction
            : `${managerInstruction}\n\nYOUR PREVIOUS REPLY WAS REJECTED: ${lastProblem}\n` +
              `Reply again with ONLY the JSON object. No other text.`;

        const managerResult = await runStep({
          employee: manager,
          prompt: composePrompt({
            employee: manager,
            instruction: promptText,
            extra: 'Output JSON only. Any other text will be rejected.',
          }),
          messages: [
            {
              role: 'system',
              content:
                `You are "${manager.name}", the Team Manager. You coordinate AI employees. ` +
                `You always reply with exactly one JSON object and no other text.`,
            },
            { role: 'user', content: promptText },
          ],
          cwd,
          to: 'Team',
          stepLabel: `manager-decision-${stepsUsed + 1}`,
          role: 'decision',
        });

        const parsed = extractJson(managerResult.text);
        const check = validateDecision(parsed, { team, managerName: manager.name });

        if (check.ok) {
          decision = check.decision;
          break;
        }

        lastProblem = check.problem ?? 'The reply could not be understood as the required JSON.';
        await bus.addMessage({
          from: 'System',
          to: manager.name,
          toId: manager.id,
          role: 'validation',
          status: 'error',
          text:
            `The manager's decision was rejected (attempt ${attempt} of 2): ${lastProblem}\n\n` +
            `Nothing was executed. ` +
            (attempt === 1 ? 'Asking the manager to try again.' : 'Stopping the run.'),
        });
      }

      if (!decision) {
        throw new Error(
          `The Team Manager did not return a valid decision after 2 attempts. Last problem: ${lastProblem}\n\n` +
          `Tip: a larger or more capable model usually handles structured JSON better. ` +
          `You can also simplify the objective.`,
        );
      }

      // ---- 2. Did the manager declare the objective complete? ---------------
      if (decision.complete) {
        completed = true;
        finalSummary = decision.finalSummary || 'The manager declared the objective complete.';
        await bus.addMessage({
          from: manager.name,
          fromId: manager.id,
          to: 'You',
          role: 'summary',
          text: finalSummary,
          meta: { stepsUsed },
        });
        break;
      }

      // ---- 3. Execute the delegated task -----------------------------------
      stepsUsed += 1;

      await bus.addMessage({
        from: manager.name,
        fromId: manager.id,
        to: decision.employee.name,
        toId: decision.employee.id,
        role: 'delegation',
        text:
          `TASK: ${decision.instruction}` +
          (decision.reason ? `\n\nWHY YOU: ${decision.reason}` : ''),
        meta: { step: stepsUsed, stepLimit },
      });

      bus.emit('manager:step', {
        step: stepsUsed,
        stepLimit,
        employeeId: decision.employee.id,
        employeeName: decision.employee.name,
      });

      const worker = await getEmployee(decision.employee.id);
      const workerResult = await runStep({
        employee: worker,
        prompt: composePrompt({
          employee: worker,
          instruction: decision.instruction,
          context: history.slice(-2).map((h) => ({
            from: h.employeeName,
            role: h.employeeRole,
            text: h.result,
          })),
          extra: `This task was assigned to you by your manager, ${manager.name}.`,
        }),
        messages: [
          {
            role: 'system',
            content:
              `You are "${worker.name}", an AI employee whose role is ${worker.role}. ` +
              (worker.description ? `About you: ${worker.description} ` : '') +
              `Your manager ${manager.name} has assigned you a task. Reply with the finished work only.`,
          },
          ...history.slice(-2).map((h) => ({
            role: 'user',
            content: `Earlier result from ${h.employeeName}:\n${h.result}`,
          })),
          { role: 'user', content: decision.instruction },
        ],
        cwd,
        to: manager.name,
        toId: manager.id,
        stepLabel: `manager-task-${stepsUsed}`,
        // Let an image-capable employee generate images when asked to.
        expectImages: /image|picture|illustration|photo|render|draw|visual/i.test(decision.instruction),
        role: 'response',
      });

      history.push({
        employeeId: worker.id,
        employeeName: worker.name,
        employeeRole: worker.role,
        instruction: decision.instruction,
        result: workerResult.text,
        images: workerResult.images,
      });
    }

    // ---- 4. Wrap up --------------------------------------------------------
    const stopped = bus.isStopRequested();

    if (!completed && !stopped && stepsUsed >= stepLimit) {
      await bus.addMessage({
        from: 'System',
        to: 'You',
        role: 'system',
        text:
          `The step limit of ${stepLimit} was reached before the manager declared the objective complete. ` +
          `Stopping here to prevent an endless loop. You can raise the limit in Settings.`,
      });
    }
    if (stopped) {
      await bus.addMessage({
        from: 'System',
        to: 'You',
        role: 'system',
        text: `Stopped by you after ${stepsUsed} step(s).`,
      });
    }

    bus.finishRun({ status: stopped ? 'stopped' : completed ? 'completed' : 'limit-reached' });
    return { runId: run.id, completed, stepsUsed, stepLimit, finalSummary, history };
  } catch (err) {
    bus.finishRun({ status: 'error', error: err.message });
    throw err;
  } finally {
    await bus.resetAllStatuses();
  }
}
