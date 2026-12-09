/**
 * DISCUSSION MODE
 *
 * Two employees debate a topic from different viewpoints, taking turns.
 *
 * The important technical detail: command-line AI tools are stateless. Each
 * time we run one it starts with no memory of what was said before. So on every
 * turn we hand the employee the ENTIRE conversation so far, which is what lets
 * them genuinely reply to the previous speaker instead of repeating themselves.
 *
 * Rounds: default 3, maximum 6. One round = both employees speak once.
 * After the final round you can pick anyone (including a third employee) to
 * write a structured summary.
 */
import * as bus from '../services/bus.js';
import * as workspace from '../services/workspace.js';
import * as store from '../config/store.js';
import { runStep, getEmployee, composePrompt } from './executor.js';

/** Render the conversation as plain text for the next speaker. */
function renderTranscript(turns) {
  if (turns.length === 0) return '(Nothing has been said yet. You are opening the discussion.)';
  return turns
    .map((t) => `[Round ${t.round}] ${t.speakerName} (${t.stance || 'no assigned stance'}):\n${t.text}`)
    .join('\n\n');
}

export async function runDiscussion({
  topic,
  employeeAId,
  employeeBId,
  stanceA = '',
  stanceB = '',
  rounds,
  summarizerId = null,
}) {
  if (!topic || !String(topic).trim()) {
    throw Object.assign(new Error('Write the topic you want discussed.'), { statusCode: 400 });
  }
  if (!employeeAId || !employeeBId) {
    throw Object.assign(new Error('Choose two employees for the discussion.'), { statusCode: 400 });
  }
  if (employeeAId === employeeBId) {
    throw Object.assign(
      new Error('Choose two different employees - an employee cannot debate itself.'),
      { statusCode: 400 },
    );
  }

  const settings = await store.get('settings');
  const requested = Number(rounds ?? settings.discussion.defaultRounds ?? 3);
  const maxRounds = Number(settings.discussion.maxRounds ?? 6);
  // Enforce the documented limit: at least 1, never more than the maximum.
  const roundCount = Math.min(Math.max(1, Math.round(requested) || 3), maxRounds);

  const employeeA = await getEmployee(employeeAId);
  const employeeB = await getEmployee(employeeBId);
  const summarizer = summarizerId ? await getEmployee(summarizerId) : null;

  const cwd = await workspace.resolveWorkingDirectory();

  const run = bus.startRun({
    mode: 'discussion',
    workspaceId: (await workspace.getActiveWorkspace())?.id ?? null,
    meta: {
      topic,
      rounds: roundCount,
      // The room uses these to decide which side of the screen each bubble goes.
      leftEmployeeId: employeeA.id,
      rightEmployeeId: employeeB.id,
      leftName: employeeA.name,
      rightName: employeeB.name,
      summarizerId: summarizer?.id ?? null,
    },
  });

  await bus.addMessage({
    from: 'You',
    to: 'Team',
    role: 'topic',
    text:
      `TOPIC: ${topic}\n\n` +
      `${employeeA.name}: ${stanceA || 'no specific stance assigned'}\n` +
      `${employeeB.name}: ${stanceB || 'no specific stance assigned'}\n` +
      `Rounds: ${roundCount}`,
    meta: { rounds: roundCount, topic },
  });

  const turns = [];
  let summary = null;

  try {
    for (let round = 1; round <= roundCount; round += 1) {
      for (const side of ['A', 'B']) {
        if (bus.isStopRequested()) break;

        const speaker = side === 'A' ? employeeA : employeeB;
        const opponent = side === 'A' ? employeeB : employeeA;
        const stance = side === 'A' ? stanceA : stanceB;
        const opponentStance = side === 'A' ? stanceB : stanceA;

        const isOpening = turns.length === 0;
        const transcript = renderTranscript(turns);

        const instruction = [
          `You are taking part in a structured discussion.`,
          ``,
          `TOPIC: ${topic}`,
          ``,
          `YOUR POSITION: ${stance || 'Argue the position you find most defensible, and state it clearly.'}`,
          `${opponent.name}'s POSITION: ${opponentStance || 'not specified'}`,
          ``,
          `THE DISCUSSION SO FAR:`,
          transcript,
          ``,
          `--- YOUR TURN (round ${round} of ${roundCount}) ---`,
          isOpening
            ? `Open the discussion. State your position and give your two strongest reasons.`
            : `Respond DIRECTLY to what ${opponent.name} just said. Address their specific ` +
              `argument - name it and answer it. Do not simply restate your opening position; ` +
              `move the discussion forward with a new point or a rebuttal.`,
          ``,
          `Keep your reply short and focused: 120 words maximum, no headings, no bullet lists.`,
          `Write in plain prose, as if speaking in a meeting.`,
        ].join('\n');

        // For chat-style providers, rebuild the debate as a real message array
        // so the model sees its own earlier turns as "assistant" messages.
        const messages = [
          {
            role: 'system',
            content:
              `You are "${speaker.name}", role: ${speaker.role}. ` +
              (speaker.description ? `About you: ${speaker.description} ` : '') +
              `You are in a debate about: ${topic}. ` +
              `Your position: ${stance || 'the most defensible one'}. ` +
              `Reply in under 120 words, plain prose, directly answering the previous speaker.`,
          },
          ...turns.map((t) => ({
            role: t.speakerId === speaker.id ? 'assistant' : 'user',
            content:
              t.speakerId === speaker.id
                ? t.text
                : `${t.speakerName} said:\n${t.text}`,
          })),
          {
            role: 'user',
            content: isOpening
              ? `Open the discussion: state your position and your two strongest reasons. Under 120 words.`
              : `Respond directly to ${opponent.name}'s last point. Under 120 words.`,
          },
        ];

        bus.emit('discussion:turn', {
          round,
          roundCount,
          side,
          employeeId: speaker.id,
          employeeName: speaker.name,
        });

        const result = await runStep({
          employee: speaker,
          prompt: composePrompt({ employee: speaker, instruction }),
          messages,
          cwd,
          to: opponent.name,
          toId: opponent.id,
          stepLabel: `discussion-r${round}-${side}`,
          role: 'debate',
        });

        turns.push({
          round,
          side,
          speakerId: speaker.id,
          speakerName: speaker.name,
          stance,
          text: result.text,
        });
      }
      if (bus.isStopRequested()) break;
    }

    const stopped = bus.isStopRequested();
    const completedRounds = Math.floor(turns.length / 2);

    // ---- Final summary ----------------------------------------------------
    if (summarizer && turns.length > 0 && !stopped) {
      const summaryInstruction = [
        `You are writing the official summary of a completed discussion.`,
        ``,
        `TOPIC: ${topic}`,
        ``,
        `PARTICIPANTS:`,
        `- ${employeeA.name}: ${stanceA || 'no assigned stance'}`,
        `- ${employeeB.name}: ${stanceB || 'no assigned stance'}`,
        ``,
        `THE FULL DISCUSSION:`,
        renderTranscript(turns),
        ``,
        `--- WRITE THE SUMMARY ---`,
        `Use exactly these six headings, in this order:`,
        ``,
        `## Main arguments from ${employeeA.name}`,
        `## Main arguments from ${employeeB.name}`,
        `## Areas of agreement`,
        `## Areas of disagreement`,
        `## Key insights`,
        `## Final conclusion and recommendation`,
        ``,
        `Be fair to both sides. Under each heading write 2-4 short sentences or bullets.`,
        `In the final section, commit to a clear recommendation rather than sitting on the fence.`,
      ].join('\n');

      const summaryResult = await runStep({
        employee: summarizer,
        prompt: composePrompt({ employee: summarizer, instruction: summaryInstruction }),
        messages: [
          {
            role: 'system',
            content:
              `You are "${summarizer.name}". You write balanced, structured summaries of debates ` +
              `using the exact headings you are given.`,
          },
          { role: 'user', content: summaryInstruction },
        ],
        cwd,
        to: 'You',
        stepLabel: 'discussion-summary',
        role: 'summary',
      });

      summary = {
        employeeId: summarizer.id,
        employeeName: summarizer.name,
        text: summaryResult.text,
      };
    }

    await bus.addMessage({
      from: 'System',
      to: 'You',
      role: 'system',
      text: stopped
        ? `Discussion stopped by you after ${completedRounds} complete round(s).`
        : `Discussion finished after ${completedRounds} round(s)` +
          (summary ? `, summarised by ${summary.employeeName}.` : '. No summariser was selected.'),
    });

    bus.finishRun({ status: stopped ? 'stopped' : 'completed' });
    return { runId: run.id, topic, rounds: completedRounds, requestedRounds: roundCount, turns, summary };
  } catch (err) {
    bus.finishRun({ status: 'error', error: err.message });
    throw err;
  } finally {
    await bus.resetAllStatuses();
  }
}
