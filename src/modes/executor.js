/**
 * Runs a single employee's task.
 *
 * Every operating mode (Chain, Manager, Discussion) funnels through this one
 * function, so all three behave identically with respect to:
 *   - setting the employee's card to Working / Completed / Error
 *   - creating a live message in the collaboration room and streaming into it
 *   - staying inside the approved workspace folder
 *   - honouring the Stop button
 *   - showing the complete real error text on the card when something fails
 */
import { randomUUID } from 'node:crypto';
import * as bus from '../services/bus.js';
import * as providers from '../providers/index.js';
import * as store from '../config/store.js';

/** Look up an employee and fail clearly if it has been deleted. */
export async function getEmployee(employeeId) {
  const employees = await store.get('employees');
  const employee = employees.find((e) => e.id === employeeId);
  if (!employee) {
    throw Object.assign(
      new Error(`Employee ${employeeId} no longer exists. Re-check your workflow steps.`),
      { statusCode: 404 },
    );
  }
  return employee;
}

/**
 * Execute one step.
 *
 * @param {object}   options
 * @param {object}   options.employee      The employee record.
 * @param {string}   options.prompt        Final instruction text (for CLI providers).
 * @param {Array}    options.messages      Conversation array (for chat providers).
 * @param {string}   options.cwd           Approved workspace folder.
 * @param {string}   options.to            Who this message is addressed to.
 * @param {string}   options.stepLabel     Short label used for image filenames.
 * @param {boolean}  options.expectImages  Ask the Codex connector to capture images.
 * @returns {Promise<{text:string, images:Array, messageId:string}>}
 */
export async function runStep({
  employee,
  prompt,
  messages = null,
  cwd,
  to = 'Team',
  toId = null,
  stepLabel = 'step',
  expectImages = false,
  role = 'response',
  // Extra metadata stored on the resulting message. A code review uses this to
  // record WHICH pull request or branch it read, so two reviews of different
  // changes can never be mistaken for two opinions on the same one.
  meta: extraMeta = {},
}) {
  if (bus.isStopRequested()) {
    throw new Error('Execution was stopped before this step started.');
  }

  const provider = providers.getProvider(employee.provider);
  const providerSettings = await providers.getProviderSettings(employee.provider);

  if (providerSettings.enabled === false) {
    throw new Error(`The provider "${provider.label}" is switched off in Settings.`);
  }

  await bus.setEmployeeStatus(employee.id, bus.STATUS.WORKING, {
    currentTask: stepLabel,
  });

  // Create the room message up front, then stream text into it as it arrives.
  const placeholder = await bus.addMessage({
    from: employee.name,
    fromId: employee.id,
    to,
    toId,
    role,
    status: 'working',
    text: '',
    meta: {
      provider: employee.provider,
      providerLabel: provider.label,
      model: employee.model,
      employeeRole: employee.role,
      stepLabel,
      ...extraMeta,
    },
  });

  const run = bus.getRun();
  const startedAt = Date.now();

  try {
    const result = await provider.run({
      prompt,
      messages,
      model: employee.model,
      cwd,
      providerSettings,
      expectImages: expectImages && provider.supportsImageGeneration,
      runId: run?.id ?? 'run',
      stepLabel,
      onDelta: (chunk) => bus.streamMessage(placeholder.id, chunk),
      onNote: (note) => bus.emit('message:note', { id: placeholder.id, note }),
    });

    const durationMs = Date.now() - startedAt;

    bus.emit('message:done', {
      id: placeholder.id,
      status: 'completed',
      text: result.text,
      images: result.images ?? [],
      durationMs,
    });

    // Keep the stored copy complete, in case the browser missed a chunk, and
    // write it to disk now so the result survives a restart.
    await bus.finalizeMessage(placeholder.id, {
      text: result.text,
      images: result.images ?? [],
      status: 'completed',
      meta: { durationMs },
    });

    await bus.setEmployeeStatus(employee.id, bus.STATUS.COMPLETED, { currentTask: null });

    // If a provider wants to explain something to the user (for example, why no
    // image was produced), show it as its own note in the room. It is not an
    // error, so the step still counts as completed.
    if (result.imageWarning) {
      await bus.addMessage({
        from: 'System',
        to: 'You',
        role: 'note',
        text: result.imageWarning,
        meta: { employeeId: employee.id, stepLabel },
      });
    }

    return {
      text: result.text,
      images: result.images ?? [],
      imageWarning: result.imageWarning ?? null,
      messageId: placeholder.id,
      durationMs,
    };
  } catch (err) {
    // Show the real, complete error - that is what makes it fixable.
    const message = err?.message ?? String(err);

    bus.emit('message:done', {
      id: placeholder.id,
      status: 'error',
      error: message,
    });
    await bus.finalizeMessage(placeholder.id, {
      status: 'error',
      meta: { error: message },
    });

    await bus.setEmployeeStatus(employee.id, bus.STATUS.ERROR, {
      error: message,
      currentTask: null,
    });

    await bus.addMessage({
      from: 'System',
      to: employee.name,
      toId: employee.id,
      role: 'error',
      status: 'error',
      text: message,
      meta: { employeeId: employee.id, stepLabel },
    });

    throw err;
  }
}

/**
 * Build a plain-text prompt for command-line providers.
 *
 * CLI tools are stateless: each run starts with no memory of previous runs.
 * So we must include the whole relevant history in the prompt text itself.
 */
export function composePrompt({ employee, instruction, context = [], extra = '' }) {
  const parts = [];

  parts.push(
    `You are "${employee.name}", working as part of a team of AI employees.`,
    `Your assigned role is: ${employee.role}.`,
  );

  // The description is how the person who hired this employee described them -
  // their style and their strengths. It belongs in every prompt, not just the
  // role, or an employee hired to "write short, factual copy" would not.
  if (employee.description) parts.push(`About you: ${employee.description}`);
  parts.push('');

  if (context.length > 0) {
    parts.push('--- CONTEXT FROM YOUR TEAMMATES ---');
    for (const item of context) {
      parts.push(`[${item.from}${item.role ? ` - ${item.role}` : ''}]:`);
      parts.push(item.text);
      parts.push('');
    }
    parts.push('--- END OF CONTEXT ---', '');
  }

  parts.push('--- YOUR TASK ---', instruction);

  if (extra) parts.push('', extra);

  parts.push(
    '',
    '--- OUTPUT RULES ---',
    'Reply with your finished work only. Do not describe what you are about to do,',
    'and do not ask follow-up questions, because no one can answer them mid-task.',
  );

  return parts.join('\n');
}

/** Create a unique id for anything that needs one. */
export function newId() {
  return randomUUID();
}
