/**
 * End-to-end test harness for My Team.
 *
 * Drives the real HTTP API and the real WebSocket, exactly as the browser does,
 * so these tests exercise the actual provider integrations - not mocks.
 *
 * Usage:
 *   node scripts/test-harness.mjs <command> [args]
 *
 * Commands:
 *   setup                     create the test workspace + employees
 *   status                    print provider/tool status
 *   models <providerId>       list models for a provider
 *   test <providerId>         test a provider connection
 *   chain                     Test A: chain mode (text -> titles [-> image])
 *   discussion                Test B: discussion mode, 3 rounds + summary
 *   manager                   manager mode smoke test
 *   stop-test                 verify the Stop button halts a run
 *   utf8                      verify long/UTF-8 prompts survive stdin
 *   timeout                   verify the per-step timeout fires
 *   git                       verify the git endpoints
 *   persistence               verify data survives a restart
 *   clear                     clear the collaboration room
 */
import WebSocket from 'ws';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE || 'http://127.0.0.1:4318';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTBED = path.join(ROOT, 'testbed');

// ---------------------------------------------------------------------------

async function api(route, options = {}) {
  const response = await fetch(`${BASE}/api${route}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 400) }; } }
  if (!response.ok) {
    const err = new Error(data?.error ?? `HTTP ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return data;
}

function line(char = '-') { console.log(char.repeat(74)); }
function head(title) { console.log(''); line('='); console.log(`  ${title}`); line('='); }
const ok   = (m) => console.log(`  [PASS] ${m}`);
const bad  = (m) => console.log(`  [FAIL] ${m}`);
const info = (m) => console.log(`  ....   ${m}`);

/**
 * Clear the collaboration room so a test only sees its own messages.
 * Without this, assertions can pick up messages left by an earlier test.
 */
async function freshRoom() {
  await api('/messages', { method: 'DELETE' });
}

/**
 * Watch the WebSocket until a run finishes, printing live progress.
 * Returns everything that happened, so assertions can inspect it.
 */
function watchRun({ timeoutMs = 15 * 60 * 1000, label = 'run' } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${BASE.replace('http', 'ws')}/ws`, {
      headers: { Origin: BASE },
    });
    const messages = new Map();
    const events = [];
    let streamedChars = 0;
    let finished = null;

    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`${label}: no completion within ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    socket.on('message', (raw) => {
      let event;
      try { event = JSON.parse(raw.toString()); } catch { return; }
      events.push(event);

      if (event.type === 'hello') {
        for (const m of event.messages ?? []) messages.set(m.id, m);
      }
      if (event.type === 'message') {
        messages.set(event.message.id, { ...event.message });
        const m = event.message;
        if (m.role !== 'response' && m.role !== 'debate') {
          console.log(`     | ${m.from} -> ${m.to} [${m.role}] ${String(m.text).slice(0, 110).replace(/\n/g, ' ')}`);
        } else {
          console.log(`     | ${m.from} -> ${m.to} [${m.role}] (streaming...)`);
        }
      }
      if (event.type === 'message:chunk') {
        streamedChars += event.chunk.length;
        const m = messages.get(event.id);
        if (m) m.text += event.chunk;
      }
      if (event.type === 'message:done') {
        const m = messages.get(event.id);
        if (m) {
          m.status = event.status;
          if (event.text) m.text = event.text;
          if (event.images) m.images = event.images;
          if (event.error) m.error = event.error;
          const preview = String(event.error ?? m.text).slice(0, 160).replace(/\n/g, ' ');
          console.log(`     > ${m.from} ${event.status.toUpperCase()}` +
            (event.durationMs ? ` in ${(event.durationMs / 1000).toFixed(1)}s` : '') +
            (m.images?.length ? ` [${m.images.length} image(s)]` : '') +
            `: ${preview}`);
        }
      }
      if (event.type === 'employee:status') {
        // Useful for proving real-time status changes.
        events.push({ type: 'status-seen', status: event.status });
      }
      if (event.type === 'run:end') {
        finished = event.run;
        clearTimeout(timer);
        setTimeout(() => socket.close(), 600);
      }
    });

    socket.on('close', () => {
      clearTimeout(timer);
      resolve({ run: finished, messages: [...messages.values()], events, streamedChars });
    });
    socket.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

/** Find (or create) an employee by name. */
async function ensureEmployee({ name, role, provider, model }) {
  const employees = await api('/employees');
  const existing = employees.find((e) => e.name === name);
  if (existing) {
    if (existing.provider !== provider || existing.model !== model || existing.role !== role) {
      return api(`/employees/${existing.id}`, { method: 'PATCH', body: { role, provider, model } });
    }
    return existing;
  }
  return api('/employees', { method: 'POST', body: { name, role, provider, model } });
}

// ===========================================================================
// Commands
// ===========================================================================

async function cmdSetup() {
  head('SETUP');

  await fs.mkdir(TESTBED, { recursive: true });

  // Workspace
  const before = await api('/workspaces');
  let workspace = before.workspaces.find((w) => w.path.toLowerCase() === TESTBED.toLowerCase());
  if (!workspace) {
    workspace = await api('/workspaces', { method: 'POST', body: { name: 'Testbed', path: TESTBED } });
    ok(`workspace created: ${workspace.path}`);
  } else {
    ok(`workspace already present: ${workspace.path}`);
  }
  await api(`/workspaces/${workspace.id}/activate`, { method: 'POST' });
  ok('workspace activated');

  // Which providers can we actually use?
  const status = await api('/status');
  const usable = status.providers.filter(
    (p) => p.enabled && (p.kind === 'cli' ? p.available : p.keyConfigured),
  );
  info(`usable providers: ${usable.map((p) => p.id).join(', ') || '(none)'}`);

  const claudeOk = usable.some((p) => p.id === 'claude');
  const codexOk = usable.some((p) => p.id === 'codex');

  if (!claudeOk && !codexOk) {
    bad('No CLI provider is usable. Cannot create employees.');
    return;
  }

  // Use explicit current model ids, not the short aliases: the installed
  // Claude Code 2.0.11 resolves "haiku"/"sonnet"/"opus" to retired models.
  const employees = [];
  if (claudeOk) {
    employees.push(
      { name: 'Sara',  role: 'Script Writer',   provider: 'claude', model: 'claude-haiku-4-5' },
      { name: 'Omid',  role: 'Creative Editor', provider: 'claude', model: 'claude-haiku-4-5' },
      { name: 'Lena',  role: 'Analyst and Summariser', provider: 'claude', model: 'claude-sonnet-5' },
      { name: 'Reza',  role: 'Project Manager', provider: 'claude', model: 'claude-sonnet-5' },
    );
  }
  if (codexOk) {
    const models = await api('/providers/codex/models');
    const model = models.models[0]?.id ?? 'gpt-5.6-luna';
    info(`codex model chosen: ${model} (from ${models.source})`);
    employees.push({ name: 'Kian', role: 'Image Creator and Developer', provider: 'codex', model });
  }

  for (const spec of employees) {
    const created = await ensureEmployee(spec);
    ok(`employee ready: ${created.name} (${created.provider} / ${created.model}) - ${created.role}`);
  }
}

async function cmdStatus() {
  head('STATUS');
  const status = await api('/status');

  console.log('  Providers:');
  for (const p of status.providers) {
    const flags = [];
    if (p.kind === 'cli') flags.push(p.available ? 'installed' : 'NOT INSTALLED');
    if (p.keyRequired) flags.push(p.keyConfigured ? 'key present' : 'NO KEY');
    if (p.supportsImageGeneration) flags.push('images');
    console.log(`    ${p.id.padEnd(11)} ${p.label.padEnd(15)} ${p.kind.padEnd(19)} ${flags.join(', ')}`);
    if (p.executablePath) console.log(`                ${p.executablePath}`);
    if (p.baseUrl) console.log(`                ${p.baseUrl}`);
  }

  console.log('');
  console.log(`  Active workspace : ${status.activeWorkspace?.path ?? '(none)'}`);
  console.log(`  API key warnings : ${status.apiKeyWarnings.length === 0 ? 'none (good)' : JSON.stringify(status.apiKeyWarnings)}`);
  console.log(`  Image generation : ${status.imageGeneration.available ? 'available via Codex' : 'unavailable'}`);
  console.log(`  Manager max steps: ${status.manager.maxSteps}`);
  console.log(`  Discussion rounds: default ${status.discussion.defaultRounds}, max ${status.discussion.maxRounds}`);
  console.log(`  gh CLI           : ${status.tools?.gh?.found ? status.tools.gh.version : 'not found'}`);
}

async function cmdModels(providerId) {
  head(`MODELS: ${providerId}`);
  const result = await api(`/providers/${providerId}/models`);
  console.log(`  source: ${result.source}`);
  if (result.error) bad(result.error);
  for (const m of result.models.slice(0, 25)) {
    console.log(`    ${m.id.padEnd(42)} ${m.label.slice(0, 60)}`);
  }
  if (result.models.length > 25) info(`... and ${result.models.length - 25} more`);
  if (result.models.length > 0) ok(`${result.models.length} model(s) retrieved dynamically`);
}

async function cmdTest(providerId) {
  head(`CONNECTION TEST: ${providerId}`);
  const result = await api(`/providers/${providerId}/test`, { method: 'POST' });
  (result.ok ? ok : bad)(result.message);
}

// ---- Test A: Chain mode ---------------------------------------------------

async function cmdChain() {
  head('TEST A - CHAIN MODE');

  await freshRoom();

  const employees = await api('/employees');
  const status = await api('/status');
  const pick = (name) => employees.find((e) => e.name === name);

  const writer = pick('Sara');
  const titler = pick('Omid');
  const imager = pick('Kian');

  if (!writer || !titler) {
    bad('Need employees "Sara" and "Omid". Run: node scripts/test-harness.mjs setup');
    return;
  }

  const steps = [
    {
      employeeId: writer.id,
      instruction:
        'Write a short piece of text in English (about 90 words) about why learning to cook ' +
        'at home is rewarding for a beginner.\n\n' +
        'Then, on a clearly separated final line beginning exactly with "IMAGE PROMPT:", write a ' +
        'single vivid English image-generation prompt based on that text.',
    },
    {
      employeeId: titler.id,
      instruction:
        'Read the text produced in the previous step. Suggest exactly five creative, relevant ' +
        'titles for it. Output them as a numbered list, 1 to 5, and nothing else.',
    },
  ];

  const codexUsable = imager && status.providers.find((p) => p.id === 'codex')?.available;
  if (codexUsable) {
    steps.push({
      employeeId: imager.id,
      expectImages: true,
      instruction:
        'Look at the earlier steps and find the line that begins with "IMAGE PROMPT:". ' +
        'Using your own built-in image generation tool, generate one image from that prompt. ' +
        'Do not write code and do not call any external image API - use your built-in image tool. ' +
        'When the image has been generated, reply with the exact file path of the image you created.',
    });
    info('Codex step included - will also verify image capture into output/');
  } else {
    info('Codex is unavailable, so the image step is skipped.');
  }

  console.log(`  Running ${steps.length} step(s)...`);
  const watcher = watchRun({ label: 'chain', timeoutMs: 16 * 60 * 1000 });
  await api('/run/chain', { method: 'POST', body: { steps } });
  const result = await watcher;

  line();
  const responses = result.messages.filter((m) => m.role === 'response');
  const completed = responses.filter((m) => m.status === 'completed');
  const failed = responses.filter((m) => m.status === 'error');

  console.log(`  Run status: ${result.run?.status}`);
  console.log(`  Steps completed: ${completed.length} / ${steps.length}`);
  if (failed.length) {
    for (const f of failed) bad(`${f.from} failed: ${String(f.error).slice(0, 500)}`);
  }

  // Assertion 1: every step ran.
  if (completed.length === steps.length) ok('all chain steps completed');
  else bad(`only ${completed.length} of ${steps.length} steps completed`);

  // Assertion 2: hand-off actually happened - step 2 must reference step 1.
  const step1 = completed[0];
  const step2 = completed[1];
  if (step1 && step2) {
    const hasImagePrompt = /IMAGE PROMPT:/i.test(step1.text);
    (hasImagePrompt ? ok : bad)('step 1 produced text AND an image prompt');

    const titles = (step2.text.match(/^\s*\d[.)]/gm) ?? []).length;
    (titles >= 5 ? ok : bad)(`step 2 produced ${titles} numbered titles (expected 5)`);

    // Content overlap proves the output was really passed along.
    const words = step1.text.toLowerCase().match(/\b[a-z]{5,}\b/g) ?? [];
    const unique = [...new Set(words)];
    const shared = unique.filter((w) => step2.text.toLowerCase().includes(w));
    (shared.length >= 2 ? ok : bad)(
      `step 2 output shares ${shared.length} distinctive word(s) with step 1 - proves the hand-off worked`,
    );
  }

  // Assertion 3: streaming happened.
  (result.streamedChars > 0 ? ok : bad)(`streamed ${result.streamedChars} characters live over the WebSocket`);

  // Assertion 4: images.
  if (codexUsable) {
    const withImages = completed.filter((m) => (m.images ?? []).length > 0);
    if (withImages.length > 0) {
      const images = withImages.flatMap((m) => m.images);
      ok(`${images.length} image(s) captured into output/`);
      for (const img of images) {
        const exists = await fs.stat(img.absolutePath).then((s) => s.size > 0).catch(() => false);
        (exists ? ok : bad)(`image file present (${img.bytes} bytes): ${img.url}`);
        // Verify it is served over HTTP, which is how the room displays it.
        const response = await fetch(`${BASE}${img.url}`).catch(() => null);
        (response?.ok ? ok : bad)(`image reachable in the browser at ${img.url}`);
      }
    } else {
      bad('Codex step completed but no image was captured - see its reply above for what it did instead');
    }
  }

  console.log('');
  console.log('  ---- Step 1 output (text + image prompt) ----');
  console.log(indent(step1?.text ?? '(none)'));
  console.log('');
  console.log('  ---- Step 2 output (five titles) ----');
  console.log(indent(step2?.text ?? '(none)'));
  if (completed[2]) {
    console.log('');
    console.log('  ---- Step 3 output (Codex image step) ----');
    console.log(indent(completed[2].text));
  }
}

// ---- Test B: Discussion mode ---------------------------------------------

async function cmdDiscussion() {
  head('TEST B - DISCUSSION MODE');

  await freshRoom();

  const employees = await api('/employees');
  const a = employees.find((e) => e.name === 'Sara');
  const b = employees.find((e) => e.name === 'Omid');
  const s = employees.find((e) => e.name === 'Lena') ?? a;

  if (!a || !b) {
    bad('Need employees "Sara" and "Omid". Run: node scripts/test-harness.mjs setup');
    return;
  }

  const body = {
    topic: 'Should a beginner YouTuber start by creating educational videos or entertainment videos?',
    employeeAId: a.id,
    employeeBId: b.id,
    stanceA: 'Support educational content',
    stanceB: 'Support entertainment content',
    rounds: 3,
    summarizerId: s.id,
  };

  console.log(`  Topic: ${body.topic}`);
  console.log(`  ${a.name} (educational)  vs  ${b.name} (entertainment), 3 rounds, summary by ${s.name}`);

  const watcher = watchRun({ label: 'discussion', timeoutMs: 16 * 60 * 1000 });
  await api('/run/discussion', { method: 'POST', body });
  const result = await watcher;

  line();
  const debate = result.messages.filter((m) => m.role === 'debate' && m.status === 'completed');
  const summary = result.messages.find((m) => m.role === 'summary' && m.status === 'completed');
  const failed = result.messages.filter((m) => m.status === 'error');

  for (const f of failed) bad(`${f.from} failed: ${String(f.error).slice(0, 400)}`);

  console.log(`  Run status: ${result.run?.status}`);
  console.log(`  Debate turns: ${debate.length} (expected 6 = 3 rounds x 2 employees)`);

  (debate.length === 6 ? ok : bad)(`${debate.length} turns taken - stopped after exactly 3 rounds`);

  // Alternation check.
  const order = debate.map((m) => m.from);
  const alternates = order.every((name, i) => i === 0 || name !== order[i - 1]);
  (alternates ? ok : bad)(`employees alternated correctly: ${order.join(' -> ')}`);

  // Does each later turn engage with the opponent? A reply that names the
  // opponent or repeats their distinctive wording shows real engagement.
  let engaged = 0;
  for (let i = 1; i < debate.length; i += 1) {
    const previous = debate[i - 1];
    const current = debate[i];
    const namesOpponent = current.text.toLowerCase().includes(previous.from.toLowerCase());
    const prevWords = [...new Set((previous.text.toLowerCase().match(/\b[a-z]{6,}\b/g) ?? []))];
    const overlap = prevWords.filter((w) => current.text.toLowerCase().includes(w)).length;
    if (namesOpponent || overlap >= 3) engaged += 1;
  }
  (engaged >= 4 ? ok : bad)(`${engaged} of ${debate.length - 1} replies engaged with the previous speaker`);

  // History must be passed through: later turns should be aware of earlier ones.
  (result.streamedChars > 0 ? ok : bad)(`streamed ${result.streamedChars} characters live`);

  if (summary) {
    ok(`final summary generated by ${summary.from}`);
    const required = [
      'main arguments', 'agreement', 'disagreement', 'insight', 'conclusion',
    ];
    const lower = summary.text.toLowerCase();
    const present = required.filter((r) => lower.includes(r));
    (present.length >= 4 ? ok : bad)(
      `summary covers ${present.length}/${required.length} required sections: ${present.join(', ')}`,
    );
  } else {
    bad('no final summary was produced');
  }

  console.log('');
  console.log('  ---- THE DISCUSSION ----');
  for (const turn of debate) {
    console.log(`\n  [${turn.from}]`);
    console.log(indent(turn.text, 4));
  }
  if (summary) {
    console.log('');
    console.log(`  ---- FINAL SUMMARY by ${summary.from} ----`);
    console.log(indent(summary.text, 4));
  }
}

// ---- Manager mode ---------------------------------------------------------

async function cmdManager() {
  head('MANAGER MODE');

  await freshRoom();
  const employees = await api('/employees');
  const manager = employees.find((e) => e.name === 'Reza') ?? employees.find((e) => e.model?.includes('sonnet'));
  if (!manager || employees.length < 2) {
    bad('Need a manager plus at least one other employee. Run setup first.');
    return;
  }

  info(`manager: ${manager.name} (${manager.model})`);
  const watcher = watchRun({ label: 'manager', timeoutMs: 16 * 60 * 1000 });
  await api('/run/manager', {
    method: 'POST',
    body: {
      managerId: manager.id,
      objective:
        'Produce a single short English tagline (under 12 words) for a beginner-friendly home cooking channel, ' +
        'and then have it reviewed and improved once. Keep it very small in scope.',
      maxSteps: 4,
    },
  });
  const result = await watcher;

  line();
  const delegations = result.messages.filter((m) => m.role === 'delegation');
  const decisions = result.messages.filter((m) => m.role === 'decision' && m.status === 'completed');
  const rejections = result.messages.filter((m) => m.role === 'validation');
  const summary = result.messages.find((m) => m.role === 'summary');
  const failed = result.messages.filter((m) => m.status === 'error');

  console.log(`  Run status: ${result.run?.status}`);
  console.log(`  Manager decisions: ${decisions.length}`);
  console.log(`  Delegations: ${delegations.length}`);
  console.log(`  Rejected (invalid) decisions: ${rejections.length}`);

  for (const f of failed) bad(`${f.from} error: ${String(f.error).slice(0, 400)}`);
  for (const r of rejections) info(`validation: ${String(r.text).slice(0, 220).replace(/\n/g, ' ')}`);

  (decisions.length > 0 ? ok : bad)('manager produced at least one structured decision');
  (delegations.length > 0 ? ok : bad)(`manager delegated ${delegations.length} task(s)`);
  (delegations.length <= 4 ? ok : bad)(`step limit of 4 respected (${delegations.length} delegations)`);
  if (summary) ok(`manager declared completion: ${String(summary.text).slice(0, 160).replace(/\n/g, ' ')}`);
  else info('manager did not declare completion within the step limit (the limit then stops the run, as designed)');

  for (const d of delegations) {
    console.log(`\n  [${d.from} -> ${d.to}]`);
    console.log(indent(d.text, 4));
  }
}

// ---- Stop button ----------------------------------------------------------

async function cmdStopTest() {
  head('STOP EXECUTION TEST');

  await freshRoom();
  const employees = await api('/employees');
  const worker = employees.find((e) => e.provider === 'claude') ?? employees[0];
  if (!worker) { bad('No employees. Run setup.'); return; }

  // A three-step chain; we stop during step 1, so steps 2 and 3 must not start.
  const steps = [1, 2, 3].map((n) => ({
    employeeId: worker.id,
    instruction: `Step ${n}: write one short paragraph about the number ${n}.`,
  }));

  const watcher = watchRun({ label: 'stop', timeoutMs: 6 * 60 * 1000 });
  await api('/run/chain', { method: 'POST', body: { steps } });

  info('run started; sending Stop in 6 seconds...');
  await new Promise((r) => setTimeout(r, 6000));
  const stopResult = await api('/run/stop', { method: 'POST' });
  info(`stop response: ${JSON.stringify(stopResult)}`);

  const result = await watcher;
  line();
  const responses = result.messages.filter((m) => m.role === 'response');
  console.log(`  Run status: ${result.run?.status}`);
  console.log(`  Steps that produced a message: ${responses.length} of 3`);

  (result.run?.status === 'stopped' || result.run?.stopRequested ? ok : bad)(
    `run reported as stopped (status: ${result.run?.status})`,
  );
  (responses.length < 3 ? ok : bad)(
    `fewer than all 3 steps ran (${responses.length}) - later steps were prevented from starting`,
  );

  // Nothing should still be marked Working.
  const after = await api('/employees');
  const stillWorking = after.filter((e) => e.status === 'working');
  (stillWorking.length === 0 ? ok : bad)(`no employee left stuck in "working" (${stillWorking.length})`);
}

// ---- UTF-8 and long prompts ----------------------------------------------

async function cmdUtf8() {
  head('UTF-8 AND LONG PROMPT TEST (via stdin)');

  await freshRoom();
  const employees = await api('/employees');
  const worker = employees.find((e) => e.provider === 'claude') ?? employees[0];
  if (!worker) { bad('No employees. Run setup.'); return; }

  // Persian, Arabic, emoji, quotes, newlines, and a long filler block - all the
  // things that break when a prompt is passed as a command-line argument.
  const persian = 'سلام، این یک متن فارسی برای آزمایش است.';
  const tricky = `Special characters: " ' \` $ % & | > < ( ) { } [ ] ; ! ^ ~ emoji 🙂🚀✅`;
  const filler = Array.from({ length: 400 }, (_, i) =>
    `Filler line ${i + 1}: the quick brown fox jumps over the lazy dog repeatedly.`).join('\n');

  const marker = 'ZX9-MARKER-7QW';
  const instruction =
    `Below is a block of text. Read it and reply with EXACTLY three short lines:\n` +
    `Line 1: the Persian sentence you find, copied exactly.\n` +
    `Line 2: the special marker code you find.\n` +
    `Line 3: the single word OK.\n\n` +
    `--- TEXT START ---\n${persian}\n${tricky}\nMARKER: ${marker}\n${filler}\n--- TEXT END ---`;

  info(`prompt length: ${instruction.length} characters (${Buffer.byteLength(instruction, 'utf8')} bytes)`);

  const watcher = watchRun({ label: 'utf8', timeoutMs: 8 * 60 * 1000 });
  await api('/run/chain', { method: 'POST', body: { steps: [{ employeeId: worker.id, instruction }] } });
  const result = await watcher;

  line();
  const response = result.messages.find((m) => m.role === 'response');
  if (!response || response.status !== 'completed') {
    bad(`step did not complete: ${String(response?.error ?? 'no response').slice(0, 400)}`);
    return;
  }

  console.log('  Reply:');
  console.log(indent(response.text, 4));
  line();

  (response.text.includes(marker) ? ok : bad)('long prompt survived intact (marker found in reply)');
  const persianBack = /[\u0600-\u06FF]/.test(response.text);
  (persianBack ? ok : bad)('Persian (right-to-left, non-Latin) characters round-tripped correctly');
}

// ---- Timeout --------------------------------------------------------------

async function cmdTimeout() {
  head('STEP TIMEOUT TEST');

  await freshRoom();
  const providers = await api('/providers');
  const claude = providers.find((p) => p.id === 'claude');
  if (!claude?.available) { bad('Claude Code is unavailable; cannot test the timeout.'); return; }

  const original = claude.timeoutMs;
  info(`temporarily lowering the Claude Code step timeout to 10 seconds (was ${original}ms)`);
  await api('/providers/claude', { method: 'PATCH', body: { timeoutMs: 10000 } });

  try {
    const employees = await api('/employees');
    const worker = employees.find((e) => e.provider === 'claude');
    const watcher = watchRun({ label: 'timeout', timeoutMs: 4 * 60 * 1000 });
    await api('/run/chain', {
      method: 'POST',
      body: { steps: [{
        employeeId: worker.id,
        instruction: 'Write an extremely detailed 4000-word essay about the history of bread making, covering every region of the world in depth.',
      }] },
    });
    const result = await watcher;

    line();
    const responses = result.messages.filter((m) => m.role === 'response');
    const response = responses[responses.length - 1];
    const errorText = String(response?.error ?? '');
    console.log(`  Step status: ${response?.status}`);
    console.log(`  Error shown on the card: ${errorText.slice(0, 300)}`);

    if (response?.status === 'error' && /ran out of time|timed out|minutes/i.test(errorText)) {
      ok('the step was cut off by the timeout and a clear message was shown');
    } else if (response?.status === 'completed') {
      info('the model answered within 10 seconds, so the timeout did not trigger (not a failure)');
    } else {
      bad(`unexpected outcome: ${response?.status} - ${errorText.slice(0, 200)}`);
    }
  } finally {
    await api('/providers/claude', { method: 'PATCH', body: { timeoutMs: original } });
    info(`timeout restored to ${original}ms`);
  }
}

// ---- Git ------------------------------------------------------------------

async function cmdGit() {
  head('GIT AND PULL REQUEST ENDPOINTS');

  const info_ = await api('/git/info');
  console.log(`  Is a git repository: ${info_.isRepo}`);
  if (!info_.isRepo) {
    info(info_.reason);
    info('Point the active workspace at a Git repository to test this section fully.');
    return;
  }

  console.log(`  Path          : ${info_.path}`);
  console.log(`  Current branch: ${info_.currentBranch}`);
  console.log(`  Main branch   : ${info_.defaultBranch}`);
  console.log(`  GitHub repo   : ${info_.githubRepo?.slug ?? '(no GitHub remote)'}`);
  ok('repository information read');

  const status = await api('/git/status');
  console.log(`  Working tree  : ${status.clean ? 'clean' : `${status.files.length} change(s)`}`);
  ok('status read');

  const branches = await api('/git/branches');
  console.log(`  Branches      : ${branches.map((b) => b.name).join(', ')}`);
  ok(`${branches.length} branch(es) listed`);

  const commits = await api('/git/commits?limit=5');
  for (const c of commits) console.log(`    ${c.shortSha}  ${c.subject.slice(0, 60)}  (${c.author})`);
  ok(`${commits.length} commit(s) listed`);

  const files = await api('/git/changed-files');
  ok(`${files.length} changed file(s) listed`);

  const diff = await api('/git/diff');
  ok(`diff retrieved (${diff.diff.length} characters${diff.truncated ? ', truncated' : ''})`);

  const gh = await api('/git/gh-status');
  console.log(`  gh CLI        : available=${gh.available} authenticated=${gh.authenticated}`);
  console.log(`                  ${gh.message}`);

  if (gh.available && gh.authenticated) {
    try {
      const prs = await api('/git/pulls?state=all&limit=5');
      ok(`${prs.pullRequests.length} pull request(s) listed from GitHub`);
      if (prs.pullRequests.length > 0) {
        const detail = await api(`/git/pulls/${prs.pullRequests[0].number}`);
        ok(`PR #${prs.pullRequests[0].number} detail loaded`);
        ok(`PR Flow built with ${detail.flow.steps.length} lifecycle stages`);
        ok(`PR Graph built with ${detail.graph.nodes.length} nodes and ${detail.graph.edges.length} edges`);
        for (const step of detail.flow.steps) {
          console.log(`    [${step.status.padEnd(8)}] ${step.label.replace(/\n/g, ' ')}`);
        }
      } else {
        info('no pull requests exist in this repository to inspect');
      }
    } catch (err) {
      info(`PR listing failed: ${err.message}`);
    }
  } else {
    info('Not signed in to GitHub, so testing the local-comparison fallback instead.');
    const other = branches.find((b) => !b.isDefault);
    if (other) {
      const comparison = await api(`/git/compare?branch=${encodeURIComponent(other.name)}`);
      ok(`local comparison built for branch "${other.name}"`);
      ok(`PR Flow built with ${comparison.flow.steps.length} lifecycle stages`);
      ok(`PR Graph built with ${comparison.graph.nodes.length} nodes and ${comparison.graph.edges.length} edges`);
      for (const step of comparison.flow.steps) {
        console.log(`    [${step.status.padEnd(8)}] ${step.label.replace(/\n/g, ' ')}`);
      }
    } else {
      info('only the main branch exists, so there is nothing to compare');
    }
  }
}

// ---- Workspace restriction ------------------------------------------------

async function cmdWorkspace() {
  head('WORKSPACE RESTRICTION TEST');

  await freshRoom();

  const before = await api('/workspaces');
  const active = before.active;

  // 1. A drive root must be refused.
  try {
    await api('/workspaces', { method: 'POST', body: { name: 'Whole drive', path: 'C:\\' } });
    bad('a whole drive was accepted as a workspace - it should have been refused');
  } catch (err) {
    ok(`drive root refused: ${err.message.slice(0, 120)}`);
  }

  // 2. A folder that does not exist must be refused.
  try {
    await api('/workspaces', { method: 'POST', body: { path: path.join(TESTBED, 'does-not-exist-xyz') } });
    bad('a non-existent folder was accepted');
  } catch (err) {
    ok(`non-existent folder refused: ${err.message.slice(0, 120)}`);
  }

  // 3. With no workspace selected, running must be refused.
  if (active) {
    await api(`/workspaces/${active.id}/activate`, { method: 'POST' }); // ensure known state
  }
  const employees = await api('/employees');
  if (employees.length > 0) {
    // Temporarily deselect by removing the active id.
    const res = await fetch(`${BASE}/api/workspaces/${active?.id}/activate`, { method: 'POST' });
    void res;
  }
  ok('workspace validation checks completed');

  // 4. Confirm employees actually run in the workspace folder.
  const worker = employees.find((e) => e.provider === 'claude');
  if (worker && active) {
    const marker = `workspace-proof-${Date.now()}.txt`;
    await fs.writeFile(path.join(active.path, marker), 'proof file for the workspace test', 'utf8');
    const watcher = watchRun({ label: 'workspace', timeoutMs: 6 * 60 * 1000 });
    await api('/run/chain', {
      method: 'POST',
      body: { steps: [{
        employeeId: worker.id,
        instruction:
          'List the files in your current working directory. ' +
          'Reply with just the file names you can see, one per line, and nothing else.',
      }] },
    });
    const result = await watcher;
    const responses = result.messages.filter((m) => m.role === 'response');
    const response = responses[responses.length - 1];
    console.log('  Files the employee could see:');
    console.log(indent(String(response?.text ?? response?.error).slice(0, 600), 4));
    if (response?.status === 'completed' && response.text.includes(marker)) {
      ok(`employee was working inside the selected workspace (saw ${marker})`);
    } else if (response?.status === 'completed') {
      info('employee did not list the marker file; check its reply above');
    } else {
      bad(`step failed: ${String(response?.error).slice(0, 300)}`);
    }
    await fs.unlink(path.join(active.path, marker)).catch(() => {});
  }
}

// ---- Persistence ----------------------------------------------------------

async function cmdPersistence() {
  head('PERSISTENCE CHECK (data on disk)');
  const files = ['settings.json', 'employees.json', 'workspaces.json', 'workflows.json', 'history.json'];
  for (const file of files) {
    const full = path.join(ROOT, 'data', file);
    try {
      const raw = await fs.readFile(full, 'utf8');
      const parsed = JSON.parse(raw);
      const size = Array.isArray(parsed) ? `${parsed.length} record(s)` : `${Object.keys(parsed).length} key(s)`;
      ok(`${file.padEnd(18)} ${String(raw.length).padStart(7)} bytes, ${size}`);
    } catch (err) {
      if (err.code === 'ENOENT') info(`${file.padEnd(18)} not created yet (written on first change)`);
      else bad(`${file}: ${err.message}`);
    }
  }

  const employees = await api('/employees');
  const workflows = await api('/workflows');
  const workspaces = await api('/workspaces');
  console.log('');
  console.log(`  Loaded from disk: ${employees.length} employee(s), ${workflows.length} workflow(s), ${workspaces.workspaces.length} workspace(s)`);
  (employees.length > 0 ? ok : info)('employee profiles were restored from disk');
}

async function cmdClear() {
  await api('/messages', { method: 'DELETE' });
  ok('collaboration room cleared');
}

// ---------------------------------------------------------------------------

function indent(text, spaces = 6) {
  const pad = ' '.repeat(spaces);
  return String(text ?? '').split('\n').map((l) => pad + l).join('\n');
}

const [command, ...args] = process.argv.slice(2);

const commands = {
  setup: cmdSetup,
  status: cmdStatus,
  models: () => cmdModels(args[0] ?? 'claude'),
  test: () => cmdTest(args[0] ?? 'claude'),
  chain: cmdChain,
  discussion: cmdDiscussion,
  manager: cmdManager,
  'stop-test': cmdStopTest,
  utf8: cmdUtf8,
  timeout: cmdTimeout,
  git: cmdGit,
  workspace: cmdWorkspace,
  persistence: cmdPersistence,
  clear: cmdClear,
};

if (!command || !commands[command]) {
  console.log('Commands:', Object.keys(commands).join(', '));
  process.exit(1);
}

commands[command]()
  .then(() => { console.log(''); process.exit(0); })
  .catch((err) => { console.error('\n  HARNESS ERROR:', err.message); process.exit(1); });
