/**
 * CHAIN MODE
 *
 * You define a list of steps in order. Each step names one employee and an
 * instruction for them.
 *
 * How the hand-off works:
 *   Step 1 gets its instruction only.
 *   Step 2 gets its own instruction PLUS the full output of step 1.
 *   Step 3 gets its own instruction PLUS the output of the step before it,
 *          and a condensed record of everything earlier in the chain.
 *   ...and so on until every step is done.
 *
 * Progress is pushed to the browser as it happens, and pressing Stop prevents
 * any further step from starting.
 */
import * as bus from '../services/bus.js';
import * as workspace from '../services/workspace.js';
import { runStep, getEmployee, composePrompt } from './executor.js';

/**
 * Run a chain.
 *
 * @param {Array} steps  [{ employeeId, instruction, expectImages? }, ...]
 */
export async function runChain({ steps }) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw Object.assign(new Error('Add at least one step before running the chain.'), { statusCode: 400 });
  }

  // Validate everything BEFORE starting, so we never half-run a broken chain.
  const employees = [];
  for (const [index, step] of steps.entries()) {
    if (!step.employeeId) {
      throw Object.assign(new Error(`Step ${index + 1} has no employee selected.`), { statusCode: 400 });
    }
    if (!step.instruction || !String(step.instruction).trim()) {
      throw Object.assign(new Error(`Step ${index + 1} has no instruction written.`), { statusCode: 400 });
    }
    employees.push(await getEmployee(step.employeeId));
  }

  // All employees share the one selected workspace folder.
  const cwd = await workspace.resolveWorkingDirectory();

  const run = bus.startRun({
    mode: 'chain',
    workspaceId: (await workspace.getActiveWorkspace())?.id ?? null,
    meta: { totalSteps: steps.length },
  });

  await bus.addMessage({
    from: 'System',
    to: 'Team',
    role: 'system',
    text:
      `Chain started: ${steps.length} step(s). ` +
      `Working folder: ${cwd}`,
    meta: { workspace: cwd, totalSteps: steps.length },
  });

  /** Everything produced so far, used to build each next prompt. */
  const transcript = [];
  let lastOutput = '';
  let completedSteps = 0;

  try {
    for (const [index, step] of steps.entries()) {
      if (bus.isStopRequested()) {
        await bus.addMessage({
          from: 'System',
          to: 'Team',
          role: 'system',
          text: `Stopped by you. Steps ${index + 1} to ${steps.length} were not started.`,
        });
        break;
      }

      const employee = employees[index];
      const stepNumber = index + 1;

      bus.emit('chain:step', {
        stepNumber,
        totalSteps: steps.length,
        employeeId: employee.id,
        employeeName: employee.name,
      });

      // Build the context this employee receives.
      const context = [];
      if (index > 0) {
        // Earlier steps, summarised by label so the prompt does not explode.
        if (transcript.length > 1) {
          for (const earlier of transcript.slice(0, -1)) {
            context.push({
              from: `${earlier.employeeName} (step ${earlier.stepNumber})`,
              role: earlier.employeeRole,
              text: earlier.text,
            });
          }
        }
        // The immediately preceding output, clearly marked as the hand-off.
        const previous = transcript[transcript.length - 1];
        context.push({
          from: `${previous.employeeName} (step ${previous.stepNumber}) - THIS IS THE OUTPUT YOU MUST WORK FROM`,
          role: previous.employeeRole,
          text: previous.text,
        });
      }

      const prompt = composePrompt({
        employee,
        instruction: String(step.instruction).trim(),
        context,
        extra:
          index === 0
            ? `You are step ${stepNumber} of ${steps.length} - the first step in this chain.`
            : `You are step ${stepNumber} of ${steps.length}. Use the output above as your input.`,
      });

      // Chat-style providers get a proper message array instead of one blob.
      const messages = [
        {
          role: 'system',
          content:
            `You are "${employee.name}", an AI employee whose role is ${employee.role}. ` +
            (employee.description ? `About you: ${employee.description} ` : '') +
            `You are step ${stepNumber} of ${steps.length} in a team workflow. ` +
            `Reply with your finished work only.`,
        },
        ...context.map((c) => ({
          role: 'user',
          content: `Output from ${c.from}:\n${c.text}`,
        })),
        { role: 'user', content: String(step.instruction).trim() },
      ];

      const result = await runStep({
        employee,
        prompt,
        messages,
        cwd,
        to: steps[index + 1] ? employees[index + 1].name : 'You',
        toId: steps[index + 1] ? employees[index + 1].id : null,
        stepLabel: `chain-step-${stepNumber}`,
        expectImages: step.expectImages === true,
        role: 'response',
      });

      transcript.push({
        stepNumber,
        employeeId: employee.id,
        employeeName: employee.name,
        employeeRole: employee.role,
        text: result.text,
        images: result.images,
      });
      lastOutput = result.text;
      completedSteps += 1;
    }

    const stopped = bus.isStopRequested();
    await bus.addMessage({
      from: 'System',
      to: 'You',
      role: 'system',
      text: stopped
        ? `Chain stopped after ${completedSteps} of ${steps.length} step(s).`
        : `Chain finished. All ${completedSteps} step(s) completed.`,
    });

    bus.finishRun({ status: stopped ? 'stopped' : 'completed' });
    return { runId: run.id, completedSteps, totalSteps: steps.length, transcript, finalOutput: lastOutput };
  } catch (err) {
    // Distinguish "you pressed Stop" from a genuine failure, otherwise pressing
    // Stop looks alarmingly like something broke.
    const wasStopped = bus.isStopRequested();
    await bus.addMessage({
      from: 'System',
      to: 'You',
      role: 'system',
      status: wasStopped ? null : 'error',
      text: wasStopped
        ? `Chain stopped by you during step ${completedSteps + 1}. ` +
          `Steps after it were not started.`
        : `Chain stopped at step ${completedSteps + 1} because of an error. ` +
          `See the red card above for the full details.`,
    });
    bus.finishRun({ status: wasStopped ? 'stopped' : 'error', error: wasStopped ? null : err.message });
    throw err;
  } finally {
    await bus.resetAllStatuses();
  }
}
