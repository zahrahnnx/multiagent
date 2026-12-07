/**
 * My Team - dashboard front end.
 *
 * Plain JavaScript modules, no build step and no framework, so the whole app
 * starts with a single `npm start` and the code stays readable.
 */
import { renderFlow, renderGraph, flowLegend, graphLegend } from '/diagram.js';

// ===========================================================================
// Small helpers
// ===========================================================================

const $  = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

/** Escape text before putting it into innerHTML. Prevents broken markup. */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function timeOf(iso) {
  try { return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }); }
  catch { return ''; }
}

function toast(title, body = '', kind = 'info', ms = 7000) {
  const node = document.createElement('div');
  node.className = 'toast';
  node.dataset.kind = kind;
  node.innerHTML = `<strong>${esc(title)}</strong>${body ? `<p>${esc(body)}</p>` : ''}`;
  $('#toasts').appendChild(node);
  setTimeout(() => node.remove(), ms);
}

/** Call the API and turn any error into a readable exception. */
async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { raw: text }; } }
  if (!response.ok) {
    const error = new Error(data?.error || `Request failed (HTTP ${response.status})`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

// ===========================================================================
// Application state
// ===========================================================================

const state = {
  employees: [],
  providers: [],
  workflows: [],
  workspaces: [],
  activeWorkspace: null,
  settings: null,
  status: null,
  messages: [],
  run: null,
  chainSteps: [],
  modelCache: new Map(),
  git: { info: null, branches: [], prs: [], selectedPr: null, ghStatus: null },
  reviews: [],
};

// ===========================================================================
// Navigation
// ===========================================================================

function showView(name) {
  $$('.tab').forEach((tab) => tab.classList.toggle('is-active', tab.dataset.view === name));
  $$('.view').forEach((view) => view.classList.toggle('is-active', view.dataset.view === name));
  if (name === 'git') loadGit();
  if (name === 'settings') renderSettings();
  if (name === 'room') scrollRoom();
}

$('#tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.tab');
  if (tab) showView(tab.dataset.view);
});

$('#git-subtabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.subtab');
  if (!tab) return;
  $$('.subtab').forEach((t) => t.classList.toggle('is-active', t === tab));
  $$('.git-pane').forEach((p) => p.classList.toggle('is-active', p.dataset.git === tab.dataset.git));
  if (tab.dataset.git === 'commits') loadCommits();
  if (tab.dataset.git === 'changes') loadChanges();
  if (tab.dataset.git === 'pr') loadPullRequests();
  if (tab.dataset.git === 'review') renderReviewPane();
});

// ===========================================================================
// Employees
// ===========================================================================

function providerLabel(id) {
  return state.providers.find((p) => p.id === id)?.label ?? id;
}

function renderEmployees() {
  const grid = $('#employee-grid');
  $('#team-empty').hidden = state.employees.length > 0;

  grid.innerHTML = state.employees.map((employee) => {
    const provider = state.providers.find((p) => p.id === employee.provider);
    const unavailable = provider && provider.available === false;
    const noKey = provider && provider.keyRequired && !provider.keyConfigured;

    return `
      <article class="emp-card" data-status="${esc(employee.status)}" data-id="${esc(employee.id)}">
        <div class="emp-top">
          <div>
            <div class="emp-name">${esc(employee.name)}</div>
            <div class="emp-role">${esc(employee.role)}</div>
          </div>
          <span class="status" data-status="${esc(employee.status)}">${esc(employee.status)}</span>
        </div>

        <div class="emp-meta">
          <div><span class="k">Provider</span><span class="v">${esc(providerLabel(employee.provider))}</span></div>
          <div><span class="k">Model</span><span class="v">${esc(employee.model)}</span></div>
        </div>

        ${unavailable ? `<div class="emp-task" style="color:var(--error);background:var(--error-bg);border-color:#fecaca">
          ${esc(provider.label)} was not found on this computer. Set its path in Settings.</div>` : ''}
        ${noKey ? `<div class="emp-task">${esc(provider.label)} has no API key yet. Add <code>${esc(provider.keyEnvVar)}</code> to the .env file.</div>` : ''}

        ${employee.currentTask ? `<div class="emp-task">Working on: ${esc(employee.currentTask)}</div>` : ''}
        ${employee.lastError ? `<div class="emp-error">${esc(employee.lastError)}</div>` : ''}

        <div class="emp-actions">
          <button class="btn btn-sm" data-action="edit">Edit</button>
          ${employee.lastError ? `<button class="btn btn-sm" data-action="clear">Clear error</button>` : ''}
          <button class="btn btn-sm btn-ghost" data-action="delete" style="margin-left:auto">Remove</button>
        </div>
      </article>`;
  }).join('');
}

$('#employee-grid').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const id = button.closest('.emp-card').dataset.id;
  const employee = state.employees.find((e) => e.id === id);

  try {
    if (button.dataset.action === 'delete') {
      if (!confirm(`Remove "${employee.name}" from the team?`)) return;
      await api(`/employees/${id}`, { method: 'DELETE' });
      await refreshEmployees();
      toast('Employee removed', '', 'ok', 3000);
    }
    if (button.dataset.action === 'clear') {
      await api(`/employees/${id}/reset`, { method: 'POST' });
      await refreshEmployees();
    }
    if (button.dataset.action === 'edit') {
      openEmployeeModal(employee);
    }
  } catch (err) {
    toast('Could not do that', err.message, 'error');
  }
});

async function refreshEmployees() {
  state.employees = await api('/employees');
  renderEmployees();
  renderEmployeePickers();
  renderChainSteps();
}

// ---------------------------------------------------------------------------
// Add / edit employee modal
// ---------------------------------------------------------------------------

function closeModal() {
  $('#modal-backdrop').hidden = true;
  $('#modal-body').innerHTML = '';
  $('#modal-foot').innerHTML = '';
}
$('#modal-close').addEventListener('click', closeModal);
$('#modal-backdrop').addEventListener('click', (event) => {
  if (event.target.id === 'modal-backdrop') closeModal();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !$('#modal-backdrop').hidden) closeModal();
});

$('#btn-add-employee').addEventListener('click', () => openEmployeeModal(null));

function openEmployeeModal(existing) {
  const isEdit = Boolean(existing);
  $('#modal-title').textContent = isEdit ? `Edit ${existing.name}` : 'Add New Employee';

  const usable = state.providers.filter((p) => p.enabled !== false);

  $('#modal-body').innerHTML = `
    <div class="field">
      <label for="f-provider">1. Provider</label>
      <select id="f-provider" class="input">
        ${usable.map((p) => {
          const problems = [];
          if (p.available === false) problems.push('not installed');
          if (p.keyRequired && !p.keyConfigured) problems.push('no API key');
          return `<option value="${esc(p.id)}" ${existing?.provider === p.id ? 'selected' : ''}>
            ${esc(p.label)}${problems.length ? ` (${problems.join(', ')})` : ''}
          </option>`;
        }).join('')}
      </select>
      <p class="hint" id="provider-note"></p>
    </div>

    <div class="field">
      <label for="f-model">2. Model</label>
      <select id="f-model" class="input"><option>Loading models...</option></select>
      <p class="hint" id="model-source"></p>
      <label class="chk" style="margin-top:8px">
        <input type="checkbox" id="f-manual-toggle"> Enter model name manually
      </label>
      <input id="f-model-manual" class="input" placeholder="Type the exact model name" style="margin-top:6px" hidden>
    </div>

    <div class="field">
      <label for="f-name">3. Employee name</label>
      <input id="f-name" class="input" placeholder="e.g. Sara" value="${esc(existing?.name ?? '')}">
      <p class="hint">Must be unique. Manager Mode refers to employees by name.</p>
    </div>

    <div class="field">
      <label for="f-role">4. Role</label>
      <input id="f-role" class="input" list="role-suggestions"
        placeholder="e.g. Script Writer" value="${esc(existing?.role ?? '')}">
      <datalist id="role-suggestions">
        <option>Script Writer</option><option>Developer</option><option>Researcher</option>
        <option>Reviewer</option><option>Project Manager</option><option>Editor</option>
        <option>Designer</option><option>Data Analyst</option><option>Image Creator</option>
      </datalist>
      <p class="hint">Describe what this employee is good at. The role is given to the AI in its instructions.</p>
    </div>`;

  $('#modal-foot').innerHTML = `
    <button class="btn" id="f-cancel">Cancel</button>
    <button class="btn btn-primary" id="f-save">${isEdit ? 'Save changes' : 'Hire employee'}</button>`;

  $('#modal-backdrop').hidden = false;

  const providerSelect = $('#f-provider');
  const modelSelect = $('#f-model');
  const manualToggle = $('#f-manual-toggle');
  const manualInput = $('#f-model-manual');

  function syncManual() {
    const manual = manualToggle.checked;
    manualInput.hidden = !manual;
    modelSelect.disabled = manual;
    if (manual && existing?.model) manualInput.value = existing.model;
  }
  manualToggle.addEventListener('change', syncManual);

  async function loadModels() {
    const providerId = providerSelect.value;
    const provider = state.providers.find((p) => p.id === providerId);

    $('#provider-note').textContent =
      provider?.kind === 'cli'
        ? `Runs the ${provider.label} command-line tool on this computer using your logged-in subscription.`
        : `Talks to ${provider?.label} over HTTP at ${provider?.baseUrl ?? 'its configured address'}.`;

    modelSelect.innerHTML = '<option>Loading models...</option>';
    $('#model-source').textContent = '';

    try {
      let result = state.modelCache.get(providerId);
      if (!result) {
        result = await api(`/providers/${providerId}/models`);
        state.modelCache.set(providerId, result);
      }

      if (result.error || result.models.length === 0) {
        modelSelect.innerHTML = '<option value="">No models could be listed</option>';
        $('#model-source').innerHTML =
          `<span style="color:var(--error)">${esc(result.error || 'This provider returned no models.')}</span>
           <br>Tick "Enter model name manually" to type one yourself.`;
        manualToggle.checked = true;
        syncManual();
        return;
      }

      // Group models when the provider supplies groups (Claude aliases vs ids).
      const groups = new Map();
      for (const model of result.models) {
        const key = model.group ?? '';
        const list = groups.get(key) ?? [];
        list.push(model);
        groups.set(key, list);
      }

      modelSelect.innerHTML = [...groups.entries()].map(([group, list]) => {
        const options = list.map((m) =>
          `<option value="${esc(m.id)}" ${existing?.model === m.id ? 'selected' : ''}>${esc(m.label)}</option>`
        ).join('');
        return group ? `<optgroup label="${esc(group)}">${options}</optgroup>` : options;
      }).join('');

      $('#model-source').textContent = `${result.models.length} model(s) retrieved from: ${result.source}`;

      // If editing and the saved model is not in the list, switch to manual.
      if (existing?.model && !result.models.some((m) => m.id === existing.model)) {
        manualToggle.checked = true;
        syncManual();
      }
    } catch (err) {
      modelSelect.innerHTML = '<option value="">Could not load models</option>';
      $('#model-source').innerHTML = `<span style="color:var(--error)">${esc(err.message)}</span>`;
      manualToggle.checked = true;
      syncManual();
    }
  }

  providerSelect.addEventListener('change', () => loadModels());
  loadModels();

  $('#f-cancel').addEventListener('click', closeModal);
  $('#f-save').addEventListener('click', async () => {
    const payload = {
      provider: providerSelect.value,
      model: manualToggle.checked ? manualInput.value.trim() : modelSelect.value,
      name: $('#f-name').value.trim(),
      role: $('#f-role').value.trim(),
    };

    if (!payload.name)  return toast('Name required', 'Please give the employee a name.', 'error');
    if (!payload.role)  return toast('Role required', 'Please describe the employee\'s role.', 'error');
    if (!payload.model) return toast('Model required', 'Choose a model, or type one manually.', 'error');

    try {
      if (isEdit) await api(`/employees/${existing.id}`, { method: 'PATCH', body: payload });
      else        await api('/employees', { method: 'POST', body: payload });
      closeModal();
      await refreshEmployees();
      toast(isEdit ? 'Employee updated' : `${payload.name} hired`, '', 'ok', 3500);
    } catch (err) {
      toast('Could not save', err.message, 'error');
    }
  });
}

// ===========================================================================
// Employee pickers used by the three modes
// ===========================================================================

function employeeOptions(selectedId = '', { includeBlank = false, blankLabel = 'None' } = {}) {
  const blank = includeBlank ? `<option value="">${esc(blankLabel)}</option>` : '';
  return blank + state.employees.map((e) =>
    `<option value="${esc(e.id)}" ${e.id === selectedId ? 'selected' : ''}>
      ${esc(e.name)} - ${esc(e.role)} (${esc(providerLabel(e.provider))})
    </option>`
  ).join('');
}

function renderEmployeePickers() {
  const keep = (select) => select?.value ?? '';

  const manager = $('#manager-employee');
  const mKeep = keep(manager);
  manager.innerHTML = employeeOptions(mKeep, { includeBlank: true, blankLabel: 'Choose a manager...' });

  for (const [id, blankLabel] of [['#discussion-a', 'Choose employee 1...'], ['#discussion-b', 'Choose employee 2...']]) {
    const select = $(id);
    const k = keep(select);
    select.innerHTML = employeeOptions(k, { includeBlank: true, blankLabel });
  }

  const summarizer = $('#discussion-summarizer');
  const sKeep = keep(summarizer);
  summarizer.innerHTML = employeeOptions(sKeep, { includeBlank: true, blankLabel: 'No summary' });
}

// ===========================================================================
// Chain Mode
// ===========================================================================

function renderChainSteps() {
  const container = $('#chain-steps');

  if (state.employees.length === 0) {
    container.innerHTML = `<div class="empty"><h3>No employees yet</h3>
      <p>Add employees on the Team tab first, then build your chain here.</p></div>`;
    return;
  }
  if (state.chainSteps.length === 0) {
    container.innerHTML = `<div class="empty"><h3>No steps yet</h3>
      <p>Click <strong>+ Add step</strong> to build your sequence.</p></div>`;
    return;
  }

  const codexCapable = state.providers.filter((p) => p.supportsImageGeneration).map((p) => p.id);

  container.innerHTML = state.chainSteps.map((step, index) => {
    const employee = state.employees.find((e) => e.id === step.employeeId);
    const canImage = employee && codexCapable.includes(employee.provider);

    return `
      <div class="step" data-index="${index}">
        <div class="step-num">${index + 1}</div>
        <div class="step-body">
          <div class="step-row">
            <select class="input" data-field="employeeId">${employeeOptions(step.employeeId, { includeBlank: true, blankLabel: 'Choose employee...' })}</select>
            ${canImage ? `<label class="chk">
              <input type="checkbox" data-field="expectImages" ${step.expectImages ? 'checked' : ''}>
              Capture generated images
            </label>` : ''}
          </div>
          <textarea class="input" rows="3" data-field="instruction"
            placeholder="What should this employee do?${index > 0 ? ' They will also receive the previous step\'s output automatically.' : ''}">${esc(step.instruction)}</textarea>
        </div>
        <div class="step-side">
          <button class="btn btn-sm" data-move="-1" ${index === 0 ? 'disabled' : ''} title="Move up">↑</button>
          <button class="btn btn-sm" data-move="1" ${index === state.chainSteps.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
          <button class="btn btn-sm btn-ghost" data-remove="1" title="Remove step">✕</button>
        </div>
      </div>`;
  }).join('');

  $('#chain-hint').textContent =
    `Step 1 receives only its own instruction. Every later step receives its instruction plus the previous step's full output.`;
}

$('#chain-steps').addEventListener('input', (event) => {
  const step = event.target.closest('.step');
  if (!step) return;
  const index = Number(step.dataset.index);
  const field = event.target.dataset.field;
  if (!field) return;
  state.chainSteps[index][field] =
    event.target.type === 'checkbox' ? event.target.checked : event.target.value;
  // Re-render only when the employee changed, because that can add/remove the
  // image checkbox. Typing must not re-render or the cursor would jump.
  if (field === 'employeeId') renderChainSteps();
});

$('#chain-steps').addEventListener('click', (event) => {
  const step = event.target.closest('.step');
  if (!step) return;
  const index = Number(step.dataset.index);

  const move = event.target.closest('[data-move]');
  if (move) {
    const target = index + Number(move.dataset.move);
    if (target < 0 || target >= state.chainSteps.length) return;
    [state.chainSteps[index], state.chainSteps[target]] = [state.chainSteps[target], state.chainSteps[index]];
    renderChainSteps();
    return;
  }
  if (event.target.closest('[data-remove]')) {
    state.chainSteps.splice(index, 1);
    renderChainSteps();
  }
});

$('#btn-chain-add-step').addEventListener('click', () => {
  state.chainSteps.push({ employeeId: state.employees[0]?.id ?? '', instruction: '', expectImages: false });
  renderChainSteps();
});

$('#btn-chain-run').addEventListener('click', async () => {
  try {
    await api('/run/chain', { method: 'POST', body: { steps: state.chainSteps } });
    showView('room');
    toast('Chain started', 'Watch the Collaboration Room for live progress.', 'ok', 4000);
  } catch (err) {
    toast('Could not start the chain', err.message, 'error');
  }
});

$('#btn-chain-save').addEventListener('click', async () => {
  const name = prompt('Name this chain so you can reuse it:');
  if (!name?.trim()) return;
  try {
    await api('/workflows', { method: 'POST', body: { name: name.trim(), steps: state.chainSteps, mode: 'chain' } });
    await refreshWorkflows();
    toast('Chain saved', `"${name.trim()}" can now be loaded from the dropdown.`, 'ok', 4000);
  } catch (err) {
    toast('Could not save', err.message, 'error');
  }
});

$('#chain-saved').addEventListener('change', (event) => {
  const workflow = state.workflows.find((w) => w.id === event.target.value);
  if (!workflow) return;
  state.chainSteps = workflow.steps.map((s) => ({ ...s }));
  renderChainSteps();
  toast('Chain loaded', `"${workflow.name}" with ${workflow.steps.length} step(s).`, 'ok', 3000);
});

async function refreshWorkflows() {
  state.workflows = await api('/workflows');
  $('#chain-saved').innerHTML =
    '<option value="">Load a saved chain...</option>' +
    state.workflows.map((w) => `<option value="${esc(w.id)}">${esc(w.name)} (${w.steps.length} steps)</option>`).join('');
}

// ===========================================================================
// Manager Mode
// ===========================================================================

$('#btn-manager-run').addEventListener('click', async () => {
  try {
    await api('/run/manager', {
      method: 'POST',
      body: {
        managerId: $('#manager-employee').value,
        objective: $('#manager-objective').value,
        maxSteps: Number($('#manager-max-steps').value),
      },
    });
    showView('room');
    toast('Manager Mode started', 'The manager is deciding who works first.', 'ok', 4000);
  } catch (err) {
    toast('Could not start', err.message, 'error');
  }
});

// ===========================================================================
// Discussion Mode
// ===========================================================================

$('#btn-discussion-run').addEventListener('click', async () => {
  try {
    await api('/run/discussion', {
      method: 'POST',
      body: {
        topic: $('#discussion-topic').value,
        employeeAId: $('#discussion-a').value,
        employeeBId: $('#discussion-b').value,
        stanceA: $('#discussion-stance-a').value,
        stanceB: $('#discussion-stance-b').value,
        rounds: Number($('#discussion-rounds').value),
        summarizerId: $('#discussion-summarizer').value || null,
      },
    });
    showView('room');
    toast('Discussion started', '', 'ok', 3500);
  } catch (err) {
    toast('Could not start', err.message, 'error');
  }
});

// ===========================================================================
// Collaboration Room
// ===========================================================================

function isChatMode() {
  return state.run?.mode === 'discussion' ||
         (!state.run && state.messages.some((m) => m.mode === 'discussion'));
}

/** Decide which side of the screen a discussion message belongs on. */
function alignOf(message) {
  const meta = state.run?.meta ?? state.messages.find((m) => m.mode === 'discussion')?.meta ?? {};
  if (message.fromId && message.fromId === meta.leftEmployeeId) return 'left';
  if (message.fromId && message.fromId === meta.rightEmployeeId) return 'right';
  return 'center';
}

function messageHtml(message) {
  const chat = isChatMode();
  const align = chat ? alignOf(message) : null;
  const duration = message.meta?.durationMs
    ? `${(message.meta.durationMs / 1000).toFixed(1)}s`
    : null;

  const images = (message.images ?? []).map((img) => `
    <figure>
      <a href="${esc(img.url)}" target="_blank" rel="noopener">
        <img src="${esc(img.url)}" alt="${esc(img.fileName)}" loading="lazy">
      </a>
      <figcaption>${esc(img.fileName)}</figcaption>
      <a href="${esc(img.url)}" target="_blank" rel="noopener">Open full size</a>
    </figure>`).join('');

  return `
    <article class="msg" data-id="${esc(message.id)}" data-status="${esc(message.status ?? '')}"
             ${align ? `data-align="${align}"` : ''}>
      <div class="msg-head">
        <span class="msg-from">${esc(message.from)}</span>
        <span class="msg-arrow">&rarr;</span>
        <span class="msg-to">${esc(message.to)}</span>
        <span class="msg-tag" data-role="${esc(message.role)}">${esc(message.role)}</span>
        <span class="msg-time">${esc(timeOf(message.at))}</span>
      </div>
      <div class="msg-body" data-body>${esc(message.meta?.error ?? message.text)}</div>
      ${images ? `<div class="msg-images">${images}</div>` : ''}
      ${(message.meta?.model || duration) ? `<div class="msg-foot">
        ${message.meta?.providerLabel ? `<span>${esc(message.meta.providerLabel)}</span>` : ''}
        ${message.meta?.model ? `<span class="mono">${esc(message.meta.model)}</span>` : ''}
        ${duration ? `<span>${esc(duration)}</span>` : ''}
      </div>` : ''}
    </article>`;
}

function renderRoom() {
  const room = $('#room');
  room.classList.toggle('is-chat', isChatMode());
  $('#room-empty').hidden = state.messages.length > 0;
  room.innerHTML = state.messages.map(messageHtml).join('');

  $('#room-mode-hint').textContent = isChatMode()
    ? 'Discussion view: employee 1 on the left, employee 2 on the right.'
    : 'Timeline view: every message in the order it happened.';

  scrollRoom();
}

function scrollRoom() {
  const room = $('#room');
  // Only auto-scroll when the user is already near the bottom, so reading
  // older messages is not interrupted.
  const nearBottom = window.innerHeight + window.scrollY >= document.body.scrollHeight - 320;
  if (nearBottom) window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
}

function renderRunStrip() {
  const strip = $('#run-strip');
  if (!state.run) { strip.hidden = true; return; }
  strip.hidden = false;

  const meta = state.run.meta ?? {};
  const bits = [];
  if (state.run.mode === 'chain') bits.push(`${meta.totalSteps ?? '?'} step chain`);
  if (state.run.mode === 'manager') bits.push(`Manager: ${meta.managerName ?? ''} (limit ${meta.stepLimit ?? '?'} steps)`);
  if (state.run.mode === 'discussion') bits.push(`${meta.rounds ?? '?'} rounds on: ${meta.topic ?? ''}`);
  if (state.run.mode === 'review') bits.push(`Code review: ${meta.title ?? ''}`);

  strip.innerHTML = `
    <span class="spinner"></span>
    <strong>${esc(state.run.mode)} running</strong>
    <span>${esc(bits.join(' · '))}</span>
    ${state.run.stopRequested ? '<span class="pill pill-warn">stopping…</span>' : ''}`;
}

$('#btn-stop').addEventListener('click', async () => {
  try {
    const result = await api('/run/stop', { method: 'POST' });
    toast(result.stopped ? 'Stopping' : 'Nothing to stop',
          result.stopped ? 'No further steps will start, and running tools are being terminated.' : (result.reason ?? ''),
          result.stopped ? 'ok' : 'info', 5000);
  } catch (err) {
    toast('Could not stop', err.message, 'error');
  }
});

$('#btn-clear-room').addEventListener('click', async () => {
  if (!confirm('Clear the displayed conversation? Saved history on disk is kept.')) return;
  await api('/messages', { method: 'DELETE' });
  state.messages = [];
  renderRoom();
});

// ===========================================================================
// WebSocket - live updates
// ===========================================================================

let socket = null;
let reconnectDelay = 1000;

function setConnection(stateName, label) {
  const node = $('#connection');
  node.dataset.state = stateName;
  node.textContent = label;
}

function connect() {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  socket = new WebSocket(url);

  socket.addEventListener('open', () => {
    setConnection('open', 'Live');
    reconnectDelay = 1000;
  });

  socket.addEventListener('close', () => {
    setConnection('closed', 'Disconnected');
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.6, 15000);
  });

  socket.addEventListener('error', () => setConnection('closed', 'Connection error'));

  socket.addEventListener('message', (event) => {
    let payload;
    try { payload = JSON.parse(event.data); } catch { return; }
    handleEvent(payload);
  });
}

function handleEvent(event) {
  switch (event.type) {
    case 'hello':
      state.messages = event.messages ?? [];
      state.run = event.run ?? null;
      renderRoom();
      renderRunStrip();
      break;

    case 'message':
      state.messages.push(event.message);
      // Append rather than re-render, so streaming stays smooth.
      $('#room-empty').hidden = true;
      $('#room').classList.toggle('is-chat', isChatMode());
      $('#room').insertAdjacentHTML('beforeend', messageHtml(event.message));
      scrollRoom();
      break;

    case 'message:chunk': {
      const message = state.messages.find((m) => m.id === event.id);
      if (message) message.text += event.chunk;
      const body = $(`.msg[data-id="${event.id}"] [data-body]`);
      if (body) { body.textContent += event.chunk; scrollRoom(); }
      break;
    }

    case 'message:note': {
      // Transient progress note from a tool, shown faintly.
      const body = $(`.msg[data-id="${event.id}"] [data-body]`);
      if (body && !body.textContent) body.textContent = `[${event.note}]`;
      break;
    }

    case 'message:done': {
      const message = state.messages.find((m) => m.id === event.id);
      if (message) {
        message.status = event.status;
        if (event.text) message.text = event.text;
        if (event.images) message.images = event.images;
        if (event.error) { message.meta = { ...message.meta, error: event.error }; }
        if (event.durationMs) message.meta = { ...message.meta, durationMs: event.durationMs };
      }
      const node = $(`.msg[data-id="${event.id}"]`);
      if (node && message) node.outerHTML = messageHtml(message);
      break;
    }

    case 'employee:status': {
      const employee = state.employees.find((e) => e.id === event.employeeId);
      if (employee) {
        employee.status = event.status;
        if (event.currentTask !== undefined) employee.currentTask = event.currentTask;
        if (event.error !== undefined) employee.lastError = event.error;
        if (event.status !== 'error') employee.lastError = null;
        renderEmployees();
      }
      break;
    }

    case 'employees:reset':
      refreshEmployees();
      break;

    case 'run:start':
    case 'run:stopping':
      state.run = event.run;
      renderRunStrip();
      break;

    case 'run:end':
      state.run = null;
      renderRunStrip();
      toast(
        `${event.run.mode} ${event.run.status}`,
        event.run.error ?? '',
        event.run.status === 'completed' ? 'ok' : event.run.status === 'error' ? 'error' : 'info',
        6000,
      );
      refreshEmployees();
      break;

    case 'messages:cleared':
      state.messages = [];
      renderRoom();
      break;

    case 'workspaces:changed':
      loadWorkspaces();
      break;

    case 'employee:added':
    case 'employee:updated':
    case 'employee:removed':
      refreshEmployees();
      break;

    default:
      break;
  }
}

// ===========================================================================
// Workspaces + banners
// ===========================================================================

async function loadWorkspaces() {
  const result = await api('/workspaces');
  state.workspaces = result.workspaces;
  state.activeWorkspace = result.active;

  const chip = $('#workspace-chip');
  const name = $('#workspace-name');
  if (result.active) {
    chip.classList.remove('is-unset');
    name.textContent = result.active.path;
    name.title = `${result.active.name} - ${result.active.path}`;
  } else {
    chip.classList.add('is-unset');
    name.textContent = 'none selected - open Settings';
    name.title = 'Employees cannot run until you select a workspace folder.';
  }
  renderBanners();
}

function renderBanners() {
  const banners = [];
  const status = state.status;

  if (!state.activeWorkspace) {
    banners.push(`<div class="banner banner-warn">
      <div><strong>No workspace selected.</strong> Employees are only allowed to work inside a folder you choose.
      Open <strong>Settings &rarr; Workspaces</strong> and add one of your project folders.</div></div>`);
  }

  for (const warning of status?.apiKeyWarnings ?? []) {
    banners.push(`<div class="banner banner-error">
      <div><strong>${esc(warning.variable)} is set on this computer.</strong> ${esc(warning.message)}</div></div>`);
  }

  const missing = (status?.providers ?? []).filter((p) => p.kind === 'cli' && p.available === false);
  if (missing.length > 0) {
    banners.push(`<div class="banner banner-warn">
      <div><strong>${esc(missing.map((p) => p.label).join(' and '))} not found.</strong>
      Employees using ${missing.length > 1 ? 'those providers' : 'that provider'} will show an error instead of running.
      You can set the exact path in <strong>Settings</strong>.</div></div>`);
  }

  $('#banners').innerHTML = banners.join('');
}

// ===========================================================================
// Settings
// ===========================================================================

async function renderSettings() {
  const [settings, providers] = await Promise.all([api('/settings'), api('/providers')]);
  state.settings = settings;
  state.providers = providers;

  const providerPanels = providers.map((p) => {
    const rows = [];

    if (p.kind === 'cli') {
      rows.push(`
        <div class="field">
          <label>Executable path</label>
          <input class="input mono" data-prov="${esc(p.id)}" data-field="executablePath"
                 value="${esc(p.executablePath ?? '')}" placeholder="Full path to the program">
          <p class="hint">${p.available
            ? `Detected${p.version ? `: ${esc(p.version)}` : ''}.`
            : '<span style="color:var(--error)">Not found. Paste the full path here if you know it.</span>'}</p>
        </div>`);
      if (p.id === 'codex') {
        rows.push(`
          <div class="field field-narrow">
            <label>Sandbox mode</label>
            <select class="input" data-prov="${esc(p.id)}" data-field="sandbox">
              <option value="read-only" ${p.sandbox === 'read-only' ? 'selected' : ''}>read-only (recommended)</option>
              <option value="workspace-write" ${p.sandbox === 'workspace-write' ? 'selected' : ''}>workspace-write</option>
            </select>
            <p class="hint">Codex's own default is read-only. Options that switch the sandbox
            off entirely are deliberately not offered.</p>
          </div>`);
      }
    } else {
      rows.push(`
        <div class="field">
          <label>Base URL</label>
          <input class="input mono" data-prov="${esc(p.id)}" data-field="baseUrl"
                 value="${esc(p.baseUrl ?? '')}" placeholder="http://127.0.0.1:1234/v1">
          <p class="hint">The OpenAI-compatible address. Models come from <code>/models</code>,
          chat from <code>/chat/completions</code>.</p>
        </div>`);
      if (p.keyRequired) {
        rows.push(`
          <div class="field">
            <label>API key</label>
            <p class="hint">
              ${p.keyConfigured
                ? '<span class="pill pill-ok">key found in .env</span>'
                : '<span class="pill pill-bad">no key</span>'}
              The key is read only from the project\'s <code>.env</code> file as
              <code>${esc(p.keyEnvVar)}</code>. It is never stored in settings, never shown here,
              and never logged. Edit <code>.env</code> and restart the app to change it.
            </p>
          </div>`);
      }
    }

    rows.push(`
      <div class="field field-narrow">
        <label>Step timeout (minutes)</label>
        <input type="number" class="input" min="0.5" max="10" step="0.5"
               data-prov="${esc(p.id)}" data-field="timeoutMinutes"
               value="${(p.timeoutMs / 60000).toFixed(1)}">
        <p class="hint">Maximum 10 minutes per step.</p>
      </div>`);

    return `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3>${esc(p.label)}</h3>
            <p class="hint">${esc(p.kind === 'cli' ? 'Command-line tool' : 'HTTP API (OpenAI-compatible)')}
              ${p.supportsImageGeneration ? ' · supports image generation' : ''}</p>
          </div>
          <div class="head-actions">
            <label class="chk"><input type="checkbox" data-prov="${esc(p.id)}" data-field="enabled"
              ${p.enabled ? 'checked' : ''}> Enabled</label>
            <button class="btn btn-sm" data-test="${esc(p.id)}">Test connection</button>
          </div>
        </div>
        ${rows.join('')}
        <div class="detail-card" data-test-result="${esc(p.id)}" hidden></div>
        <div style="margin-top:12px"><button class="btn btn-primary btn-sm" data-save="${esc(p.id)}">Save ${esc(p.label)} settings</button></div>
      </div>`;
  }).join('');

  $('#settings-body').innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <div>
          <h3>Workspaces</h3>
          <p class="hint">Every employee in a workflow works inside the selected folder, and nowhere else.</p>
        </div>
      </div>
      <div class="field">
        <label for="ws-path">Add an existing project folder</label>
        <div class="step-row">
          <input id="ws-path" class="input mono" placeholder="D:\\Projects\\my-project" style="flex:1">
          <button class="btn" id="btn-ws-add">Add</button>
        </div>
        <p class="hint">Type or paste the full folder path. A whole drive such as <code>C:\\</code> is refused for safety.</p>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead><tr><th>Name</th><th>Folder</th><th>Active</th><th></th></tr></thead>
          <tbody>
            ${state.workspaces.length === 0
              ? '<tr><td colspan="4" class="muted">No workspaces added yet.</td></tr>'
              : state.workspaces.map((w) => `
                <tr>
                  <td class="strong">${esc(w.name)}</td>
                  <td class="mono">${esc(w.path)}</td>
                  <td>${state.activeWorkspace?.id === w.id
                    ? '<span class="pill pill-ok">active</span>'
                    : `<button class="btn btn-sm" data-activate="${esc(w.id)}">Make active</button>`}</td>
                  <td><button class="btn btn-sm btn-ghost" data-ws-remove="${esc(w.id)}">Remove</button></td>
                </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div class="panel">
      <h3>Allowed folders outside the workspace</h3>
      <p class="hint mb">By default nothing outside the active workspace can be reached. Add a folder here
        only if you explicitly want to permit it.</p>
      <div class="step-row">
        <input id="allowed-path" class="input mono" placeholder="Full path of an extra folder to permit" style="flex:1">
        <button class="btn" id="btn-allow-add">Allow this folder</button>
      </div>
      ${(settings.extraAllowedPaths ?? []).length === 0
        ? '<p class="hint mt">No extra folders are permitted. This is the safest setting.</p>'
        : `<div class="table-wrap mt"><table class="table"><tbody>
            ${settings.extraAllowedPaths.map((p) => `<tr>
              <td class="mono">${esc(p)}</td>
              <td style="width:1%"><button class="btn btn-sm btn-ghost" data-allow-remove="${esc(p)}">Revoke</button></td>
            </tr>`).join('')}
          </tbody></table></div>`}
    </div>

    <div class="panel">
      <h3>Safety limits</h3>
      <div class="two-col mt">
        <div class="field field-narrow">
          <label for="set-manager-max">Manager Mode maximum steps</label>
          <input type="number" id="set-manager-max" class="input" min="1" max="20"
                 value="${esc(settings.manager.maxSteps)}">
          <p class="hint">Default 6. The run always stops at this number.</p>
        </div>
        <div class="field field-narrow">
          <label for="set-discussion-rounds">Default discussion rounds</label>
          <input type="number" id="set-discussion-rounds" class="input" min="1"
                 max="${esc(settings.discussion.maxRounds)}" value="${esc(settings.discussion.defaultRounds)}">
          <p class="hint">Maximum ${esc(settings.discussion.maxRounds)}.</p>
        </div>
      </div>
      <button class="btn btn-primary btn-sm" id="btn-save-limits">Save limits</button>
    </div>

    <h3 style="margin:22px 0 12px">Providers</h3>
    ${providerPanels}

    <div class="panel">
      <h3>Image generation</h3>
      <p class="hint">
        ${state.status?.imageGeneration?.available
          ? `Available through Codex's own built-in image tool. Images Codex creates in
             <code>${esc(state.status.imageGeneration.folder)}</code> are detected after each step
             and copied into this project's <code>output</code> folder, then shown in the room.`
          : 'Not available, because Codex was not found. This feature is hidden from workflow steps until Codex is detected.'}
      </p>
    </div>`;

  wireSettings();
}

function wireSettings() {
  $('#btn-ws-add')?.addEventListener('click', async () => {
    const path = $('#ws-path').value.trim();
    if (!path) return;
    try {
      await api('/workspaces', { method: 'POST', body: { path } });
      $('#ws-path').value = '';
      await loadWorkspaces();
      await renderSettings();
      toast('Workspace added', '', 'ok', 3000);
    } catch (err) { toast('Could not add workspace', err.message, 'error'); }
  });

  $$('[data-activate]').forEach((button) => button.addEventListener('click', async () => {
    try {
      await api(`/workspaces/${button.dataset.activate}/activate`, { method: 'POST' });
      await loadWorkspaces();
      await renderSettings();
    } catch (err) { toast('Could not switch workspace', err.message, 'error'); }
  }));

  $$('[data-ws-remove]').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('Remove this workspace from the list? The folder itself is not touched.')) return;
    await api(`/workspaces/${button.dataset.wsRemove}`, { method: 'DELETE' });
    await loadWorkspaces();
    await renderSettings();
  }));

  $('#btn-allow-add')?.addEventListener('click', async () => {
    const path = $('#allowed-path').value.trim();
    if (!path) return;
    try {
      await api('/allowed-paths', { method: 'POST', body: { path } });
      await renderSettings();
      toast('Folder permitted', path, 'ok', 4000);
    } catch (err) { toast('Could not permit folder', err.message, 'error'); }
  });

  $$('[data-allow-remove]').forEach((button) => button.addEventListener('click', async () => {
    await api('/allowed-paths', { method: 'DELETE', body: { path: button.dataset.allowRemove } });
    await renderSettings();
  }));

  $('#btn-save-limits')?.addEventListener('click', async () => {
    try {
      await api('/settings', {
        method: 'PATCH',
        body: {
          manager: { maxSteps: Number($('#set-manager-max').value) },
          discussion: { defaultRounds: Number($('#set-discussion-rounds').value) },
        },
      });
      $('#manager-max-steps').value = $('#set-manager-max').value;
      $('#discussion-rounds').value = $('#set-discussion-rounds').value;
      toast('Limits saved', '', 'ok', 3000);
    } catch (err) { toast('Could not save', err.message, 'error'); }
  });

  $$('[data-save]').forEach((button) => button.addEventListener('click', async () => {
    const id = button.dataset.save;
    const patch = {};
    $$(`[data-prov="${id}"]`).forEach((input) => {
      const field = input.dataset.field;
      if (field === 'enabled') patch.enabled = input.checked;
      else if (field === 'timeoutMinutes') patch.timeoutMs = Math.round(Number(input.value) * 60000);
      else patch[field] = input.value.trim();
    });
    try {
      await api(`/providers/${id}`, { method: 'PATCH', body: patch });
      state.modelCache.delete(id);
      await loadStatus();
      await renderSettings();
      toast('Settings saved', `${providerLabel(id)} updated.`, 'ok', 3000);
    } catch (err) { toast('Could not save', err.message, 'error'); }
  }));

  $$('[data-test]').forEach((button) => button.addEventListener('click', async () => {
    const id = button.dataset.test;
    const panel = $(`[data-test-result="${id}"]`);
    panel.hidden = false;
    panel.innerHTML = '<span class="spin-inline"></span> Testing...';
    try {
      const result = await api(`/providers/${id}/test`, { method: 'POST' });
      panel.innerHTML = `<h4>${result.ok ? 'Connected' : 'Not connected'}</h4>
        <p style="color:${result.ok ? 'var(--done)' : 'var(--error)'}">${esc(result.message)}</p>`;
    } catch (err) {
      panel.innerHTML = `<h4>Test failed</h4><p style="color:var(--error)">${esc(err.message)}</p>`;
    }
  }));
}

$('#btn-redetect').addEventListener('click', async () => {
  try {
    const result = await api('/detect', { method: 'POST' });
    state.modelCache.clear();
    await loadStatus();
    await renderSettings();
    const found = ['claude', 'codex'].filter((k) => result[k].found).map((k) => result[k].tool);
    toast('Scan complete', found.length ? `Found: ${found.join(', ')}` : 'No CLI tools were found.', 'ok', 5000);
  } catch (err) { toast('Scan failed', err.message, 'error'); }
});

// ===========================================================================
// Git & Pull Requests
// ===========================================================================

async function loadGit() {
  const pane = $('#git-overview');
  pane.innerHTML = '<p class="hint"><span class="spin-inline"></span> Reading repository...</p>';

  try {
    const [info, ghStatus] = await Promise.all([api('/git/info'), api('/git/gh-status')]);
    state.git.info = info;
    state.git.ghStatus = ghStatus;

    if (!info.isRepo) {
      pane.innerHTML = `<div class="banner banner-warn"><div>
        <strong>Not a Git repository.</strong> ${esc(info.reason)}<br>
        Select a workspace folder that contains a <code>.git</code> folder to use this section.
      </div></div>`;
      return;
    }

    const [status, branches] = await Promise.all([api('/git/status'), api('/git/branches')]);
    state.git.branches = branches;

    pane.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3>${esc(info.githubRepo?.slug ?? info.path.split(/[\\/]/).pop())}</h3>
            <p class="hint mono">${esc(info.path)}</p>
          </div>
          <div class="head-actions">
            <span class="pill pill-info">branch: ${esc(info.currentBranch)}</span>
            ${info.defaultBranch ? `<span class="pill">main: ${esc(info.defaultBranch)}</span>` : ''}
            ${status.clean ? '<span class="pill pill-ok">clean</span>'
              : `<span class="pill pill-warn">${status.files.length} change(s)</span>`}
            ${status.ahead ? `<span class="pill pill-info">${status.ahead} ahead</span>` : ''}
            ${status.behind ? `<span class="pill pill-warn">${status.behind} behind</span>` : ''}
          </div>
        </div>
        <p class="hint">${esc(ghStatus.message)}</p>
      </div>

      <div class="panel">
        <h3>Working tree changes</h3>
        ${status.files.length === 0
          ? '<p class="hint mt">No uncommitted changes.</p>'
          : `<div class="table-wrap mt"><table class="table">
              <thead><tr><th>File</th><th>State</th></tr></thead>
              <tbody>${status.files.map((f) => `<tr>
                <td class="mono">${esc(f.path)}</td>
                <td><span class="pill ${f.untracked ? 'pill-info' : 'pill-warn'}">${esc(f.label)}</span></td>
              </tr>`).join('')}</tbody></table></div>`}
      </div>

      <div class="panel">
        <h3>Branches</h3>
        <div class="table-wrap mt"><table class="table">
          <thead><tr><th>Branch</th><th>Last commit</th><th>When</th><th>Tracks</th></tr></thead>
          <tbody>${branches.map((b) => `<tr>
            <td class="strong">${esc(b.name)}
              ${b.isCurrent ? '<span class="pill pill-info">current</span>' : ''}
              ${b.isDefault ? '<span class="pill">main</span>' : ''}</td>
            <td>${esc(b.lastCommitSubject)}</td>
            <td class="nowrap muted">${b.lastCommitDate ? esc(new Date(b.lastCommitDate).toLocaleDateString()) : ''}</td>
            <td class="mono muted">${esc(b.upstream ?? '-')}</td>
          </tr>`).join('')}</tbody></table></div>
      </div>`;
  } catch (err) {
    pane.innerHTML = `<div class="banner banner-error"><div><strong>Could not read Git information.</strong><br>${esc(err.message)}</div></div>`;
  }
}

$('#btn-git-refresh').addEventListener('click', () => {
  loadGit();
  const active = $('.subtab.is-active')?.dataset.git;
  if (active === 'commits') loadCommits();
  if (active === 'changes') loadChanges();
  if (active === 'pr') loadPullRequests();
});

async function loadCommits() {
  const pane = $('#git-commits');
  pane.innerHTML = '<p class="hint"><span class="spin-inline"></span> Loading commits...</p>';
  try {
    const branches = state.git.branches.length ? state.git.branches : await api('/git/branches');
    const selected = pane.dataset.branch || '';
    const commits = await api(`/git/commits?limit=60${selected ? `&branch=${encodeURIComponent(selected)}` : ''}`);

    pane.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <div><h3>Commits</h3><p class="hint">${commits.length} most recent</p></div>
          <select class="input" id="commit-branch" style="max-width:240px">
            <option value="">Current branch</option>
            ${branches.map((b) => `<option value="${esc(b.name)}" ${b.name === selected ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
          </select>
        </div>
        <div class="table-wrap"><table class="table">
          <thead><tr><th>Commit</th><th>Message</th><th>Author</th><th>Date</th></tr></thead>
          <tbody>${commits.map((c) => `<tr>
            <td class="mono">${esc(c.shortSha)}${c.isMerge ? ' <span class="pill">merge</span>' : ''}</td>
            <td>${esc(c.subject)}</td>
            <td class="muted">${esc(c.author)}</td>
            <td class="nowrap muted">${esc(new Date(c.date).toLocaleString())}</td>
          </tr>`).join('')}</tbody></table></div>
      </div>`;

    $('#commit-branch').addEventListener('change', (event) => {
      pane.dataset.branch = event.target.value;
      loadCommits();
    });
  } catch (err) {
    pane.innerHTML = `<div class="banner banner-error"><div>${esc(err.message)}</div></div>`;
  }
}

async function loadChanges() {
  const pane = $('#git-changes');
  pane.innerHTML = '<p class="hint"><span class="spin-inline"></span> Loading...</p>';
  try {
    const info = state.git.info ?? await api('/git/info');
    const branches = state.git.branches.length ? state.git.branches : await api('/git/branches');
    const base = pane.dataset.base || info.defaultBranch || '';
    const head = pane.dataset.head || info.currentBranch || '';

    const useCompare = base && head && base !== head;
    const query = useCompare ? `?base=${encodeURIComponent(base)}&head=${encodeURIComponent(head)}` : '';
    const [files, diff] = await Promise.all([
      api(`/git/changed-files${query}`),
      api(`/git/diff${query}`),
    ]);

    pane.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3>Changed files</h3>
            <p class="hint">${useCompare ? `Comparing <code>${esc(base)}</code> with <code>${esc(head)}</code>` : 'Uncommitted changes in the working tree'}</p>
          </div>
          <div class="head-actions">
            <select class="input" id="cmp-base" style="max-width:190px">
              <option value="">(working tree)</option>
              ${branches.map((b) => `<option value="${esc(b.name)}" ${b.name === base ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
            </select>
            <span class="muted">vs</span>
            <select class="input" id="cmp-head" style="max-width:190px">
              ${branches.map((b) => `<option value="${esc(b.name)}" ${b.name === head ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
            </select>
          </div>
        </div>
        ${files.length === 0 ? '<p class="hint">No differences found.</p>' : `
          <div class="table-wrap"><table class="table">
            <thead><tr><th>File</th><th>Added</th><th>Removed</th></tr></thead>
            <tbody>${files.map((f) => `<tr>
              <td class="mono">${esc(f.path)}</td>
              <td style="color:var(--done)">${f.binary ? 'binary' : `+${f.additions}`}</td>
              <td style="color:var(--error)">${f.binary ? '' : `-${f.deletions}`}</td>
            </tr>`).join('')}</tbody></table></div>`}
      </div>

      <div class="panel">
        <h3>Code differences</h3>
        ${diff.truncated ? '<p class="hint" style="color:var(--working)">This diff is very large and has been shortened.</p>' : ''}
        ${diff.diff.trim() ? `<div class="diff mt">${renderDiff(diff.diff)}</div>` : '<p class="hint mt">Nothing to show.</p>'}
      </div>`;

    $('#cmp-base').addEventListener('change', (e) => { pane.dataset.base = e.target.value; loadChanges(); });
    $('#cmp-head').addEventListener('change', (e) => { pane.dataset.head = e.target.value; loadChanges(); });
  } catch (err) {
    pane.innerHTML = `<div class="banner banner-error"><div>${esc(err.message)}</div></div>`;
  }
}

/** Colour a unified diff. */
function renderDiff(text) {
  return text.split('\n').map((line) => {
    let cls = '';
    if (line.startsWith('+++') || line.startsWith('---')) cls = 'd-meta';
    else if (line.startsWith('@@')) cls = 'd-hdr';
    else if (line.startsWith('diff ') || line.startsWith('index ')) cls = 'd-meta';
    else if (line.startsWith('+')) cls = 'd-add';
    else if (line.startsWith('-')) cls = 'd-del';
    return `<div class="${cls}">${esc(line) || '&nbsp;'}</div>`;
  }).join('');
}

async function loadPullRequests() {
  const pane = $('#git-pr');
  pane.innerHTML = '<p class="hint"><span class="spin-inline"></span> Loading pull requests...</p>';

  try {
    const ghStatus = state.git.ghStatus ?? await api('/git/gh-status');
    const info = state.git.info ?? await api('/git/info');

    // If GitHub is unavailable, offer the local branch comparison instead.
    if (!ghStatus.available || !ghStatus.authenticated) {
      const branches = state.git.branches.length ? state.git.branches : await api('/git/branches');
      const candidates = branches.filter((b) => !b.isDefault);
      pane.innerHTML = `
        <div class="banner banner-info"><div>
          <strong>${esc(ghStatus.message)}</strong><br>
          You can still get a full flowchart and graph by comparing a branch against
          <code>${esc(info.defaultBranch ?? 'the main branch')}</code>.
          ${ghStatus.available ? 'To use real GitHub pull requests, run <code>gh auth login</code> in a terminal and press Refresh.' : ''}
        </div></div>
        <div class="panel">
          <div class="panel-head">
            <div><h3>Compare a branch</h3><p class="hint">Local Git only - no GitHub account needed.</p></div>
            <div class="head-actions">
              <select class="input" id="local-branch" style="max-width:240px">
                ${candidates.map((b) => `<option value="${esc(b.name)}">${esc(b.name)}</option>`).join('')}
              </select>
              <button class="btn btn-primary" id="btn-local-compare">Show flow &amp; graph</button>
            </div>
          </div>
          ${candidates.length === 0 ? '<p class="hint">There are no branches other than the main branch to compare.</p>' : ''}
        </div>
        <div id="pr-detail"></div>`;

      $('#btn-local-compare')?.addEventListener('click', async () => {
        const branch = $('#local-branch').value;
        const detail = $('#pr-detail');
        detail.innerHTML = '<p class="hint"><span class="spin-inline"></span> Building diagrams...</p>';
        try {
          const result = await api(`/git/compare?branch=${encodeURIComponent(branch)}`);
          state.git.selectedPr = { ...result, localBranch: branch };
          renderPrDetail(result, detail);
        } catch (err) {
          detail.innerHTML = `<div class="banner banner-error"><div>${esc(err.message)}</div></div>`;
        }
      });
      return;
    }

    const result = await api('/git/pulls?state=open&limit=30');
    state.git.prs = result.pullRequests;

    pane.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <div><h3>Open pull requests</h3><p class="hint">${result.pullRequests.length} found</p></div>
          <select class="input" id="pr-state" style="max-width:170px">
            <option value="open">Open</option><option value="merged">Merged</option>
            <option value="closed">Closed</option><option value="all">All</option>
          </select>
        </div>
        ${result.pullRequests.length === 0
          ? '<p class="hint">No open pull requests in this repository.</p>'
          : `<div class="table-wrap"><table class="table">
              <thead><tr><th>#</th><th>Title</th><th>Branches</th><th>Size</th><th>Review</th><th></th></tr></thead>
              <tbody>${result.pullRequests.map((pr) => `<tr>
                <td class="mono">${pr.number}</td>
                <td>${esc(pr.title)} ${pr.isDraft ? '<span class="pill">draft</span>' : ''}
                  <div class="hint">by ${esc(pr.author?.login ?? 'unknown')}</div></td>
                <td class="mono" style="font-size:11.5px">${esc(pr.headRefName)}<br>&rarr; ${esc(pr.baseRefName)}</td>
                <td class="nowrap"><span style="color:var(--done)">+${pr.additions ?? 0}</span>
                  <span style="color:var(--error)">-${pr.deletions ?? 0}</span>
                  <div class="hint">${pr.changedFiles ?? 0} files</div></td>
                <td>${reviewPill(pr.reviewDecision)}</td>
                <td><button class="btn btn-sm" data-pr="${pr.number}">Open</button></td>
              </tr>`).join('')}</tbody></table></div>`}
      </div>
      <div id="pr-detail"></div>`;

    $('#pr-state').addEventListener('change', async (event) => {
      const r = await api(`/git/pulls?state=${encodeURIComponent(event.target.value)}&limit=30`);
      state.git.prs = r.pullRequests;
      loadPullRequests();
    });

    $$('[data-pr]').forEach((button) => button.addEventListener('click', async () => {
      const detail = $('#pr-detail');
      detail.innerHTML = '<p class="hint"><span class="spin-inline"></span> Loading pull request and building diagrams...</p>';
      try {
        const result = await api(`/git/pulls/${button.dataset.pr}`);
        state.git.selectedPr = result;
        renderPrDetail(result, detail);
        detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (err) {
        detail.innerHTML = `<div class="banner banner-error"><div>${esc(err.message)}</div></div>`;
      }
    }));
  } catch (err) {
    pane.innerHTML = `<div class="banner banner-error"><div>${esc(err.message)}</div></div>`;
  }
}

function reviewPill(decision) {
  if (decision === 'APPROVED') return '<span class="pill pill-ok">approved</span>';
  if (decision === 'CHANGES_REQUESTED') return '<span class="pill pill-bad">changes requested</span>';
  if (decision === 'REVIEW_REQUIRED') return '<span class="pill pill-warn">review needed</span>';
  return '<span class="pill">no review</span>';
}

/** The PR detail view: summary, the mandatory flowchart, the graph, and files. */
function renderPrDetail(result, container) {
  const pr = result.pullRequest;
  const isLocal = result.isLocalComparison;

  container.innerHTML = `
    <div class="panel">
      <div class="panel-head">
        <div>
          <h3>${isLocal ? '' : `#${pr.number} `}${esc(pr.title)}</h3>
          <p class="hint">
            <code>${esc(pr.headRefName)}</code> &rarr; <code>${esc(pr.baseRefName)}</code>
            · by ${esc(pr.author?.login ?? 'unknown')}
            · ${pr.changedFiles ?? 0} file(s)
            · <span style="color:var(--done)">+${pr.additions ?? 0}</span>
            <span style="color:var(--error)">-${pr.deletions ?? 0}</span>
          </p>
        </div>
        <div class="head-actions">
          ${isLocal ? '<span class="pill pill-info">local comparison</span>' : `<span class="pill">${esc(pr.state.toLowerCase())}</span>`}
          ${pr.url ? `<a class="btn btn-sm" href="${esc(pr.url)}" target="_blank" rel="noopener">View on GitHub</a>` : ''}
        </div>
      </div>
      ${isLocal ? `<div class="banner banner-info" style="margin:0"><div>
        This view is built from your local Git history because GitHub pull request data is not available.
        Reviews, automated checks and merge status are therefore not shown.</div></div>` : ''}
    </div>

    <!-- The flowchart is tall and narrow, the graph is wide, so they get
         differently-sized columns rather than an even split. -->
    <div class="diagram-grid">
      <div>
        <div class="diagram-title">PR Flow - the lifecycle</div>
        <p class="diagram-note">Where this change is in its journey. Click any box for a plain-English explanation.</p>
        <div class="diagram-wrap" id="flow-wrap"></div>
        ${flowLegend()}
      </div>
      <div>
        <div class="diagram-title">PR Graph - how everything connects</div>
        <p class="diagram-note">Branches, commits, changed files, reviews and checks. Click any box for details.</p>
        <div class="diagram-wrap is-graph" id="graph-wrap"></div>
        ${graphLegend()}
      </div>
    </div>

    <div class="detail-card" id="diagram-detail">
      <h4>Click a box in either diagram</h4>
      <p class="muted">An explanation of that stage or item will appear here.</p>
    </div>

    <div class="panel mt">
      <h3>Changed files</h3>
      ${(pr.files ?? []).length === 0 ? '<p class="hint mt">No file list available.</p>' : `
        <div class="table-wrap mt"><table class="table">
          <thead><tr><th>File</th><th>Added</th><th>Removed</th></tr></thead>
          <tbody>${pr.files.map((f) => `<tr>
            <td class="mono">${esc(f.path)}</td>
            <td style="color:var(--done)">+${f.additions ?? 0}</td>
            <td style="color:var(--error)">-${f.deletions ?? 0}</td>
          </tr>`).join('')}</tbody></table></div>`}
    </div>

    <div class="panel">
      <div class="panel-head">
        <div><h3>Ask an AI employee to review this</h3>
          <p class="hint">Each review is added to the Collaboration Room so you can compare them.</p></div>
        <div class="head-actions">
          <select class="input" id="pr-reviewer" style="max-width:260px">${employeeOptions('', { includeBlank: true, blankLabel: 'Choose a reviewer...' })}</select>
          <button class="btn btn-primary" id="btn-pr-review">Request review</button>
        </div>
      </div>
      <p class="hint">Reviews run one at a time. Ask several employees in turn, then compare their verdicts
        side by side on the <strong>AI Review</strong> tab.</p>
    </div>`;

  const onSelect = (item) => {
    $('#diagram-detail').innerHTML = `
      <h4>${esc(item.title)}</h4>
      ${item.status ? `<p><span class="pill">${esc(item.status)}</span></p>` : ''}
      <p style="margin-top:6px">${esc(item.detail || 'No further detail.')}</p>`;
  };

  $('#flow-wrap').appendChild(renderFlow(result.flow, { onSelect }));
  $('#graph-wrap').appendChild(renderGraph(result.graph, { onSelect }));

  $('#btn-pr-review').addEventListener('click', async () => {
    const employeeId = $('#pr-reviewer').value;
    if (!employeeId) return toast('Choose a reviewer', 'Pick which employee should review this.', 'error');
    try {
      await api('/git/review', {
        method: 'POST',
        body: isLocal
          ? { employeeId, branch: result.localBranch ?? pr.headRefName }
          : { employeeId, prNumber: pr.number },
      });
      showView('room');
      toast('Review started', 'The employee is reading the diff now.', 'ok', 4000);
    } catch (err) {
      toast('Could not start review', err.message, 'error');
    }
  });
}

/** The AI Review tab collects every review message produced so far. */
function renderReviewPane() {
  const pane = $('#git-review');
  const reviews = state.messages.filter((m) => m.role === 'review' && m.status === 'completed');

  if (reviews.length === 0) {
    pane.innerHTML = `<div class="empty"><h3>No AI reviews yet</h3>
      <p>Open a pull request on the <strong>Pull Requests</strong> tab and click
      <strong>Request review</strong>. Ask several employees, then compare them here.</p></div>`;
    return;
  }

  pane.innerHTML = `
    <div class="panel mb">
      <h3>Comparing ${reviews.length} review(s)</h3>
      <p class="hint">Each employee read the same code change independently.</p>
    </div>
    <div class="two-col">
      ${reviews.map((review) => `
        <div class="panel">
          <div class="panel-head">
            <div>
              <h3>${esc(review.from)}</h3>
              <p class="hint">${esc(review.meta?.employeeRole ?? '')} ·
                ${esc(review.meta?.providerLabel ?? '')} · <span class="mono">${esc(review.meta?.model ?? '')}</span></p>
            </div>
            <span class="msg-time">${esc(timeOf(review.at))}</span>
          </div>
          <div class="msg-body" style="padding:0">${esc(review.text)}</div>
        </div>`).join('')}
    </div>`;
}

// ===========================================================================
// Startup
// ===========================================================================

async function loadStatus() {
  state.status = await api('/status');
  state.providers = state.status.providers;
  state.activeWorkspace = state.status.activeWorkspace;
  state.run = state.status.run;

  $('#manager-max-steps').value = state.status.manager.maxSteps;
  $('#discussion-rounds').value = state.status.discussion.defaultRounds;
  $('#discussion-rounds').max = state.status.discussion.maxRounds;

  renderBanners();
  renderRunStrip();
}

async function boot() {
  try {
    await loadStatus();
    await Promise.all([refreshEmployees(), loadWorkspaces(), refreshWorkflows()]);

    const existing = await api('/messages');
    state.messages = existing.messages;
    state.run = existing.run;
    renderRoom();
    renderRunStrip();

    connect();

    // Keep the API-key and tool banners honest if the environment changes.
    setInterval(() => loadStatus().catch(() => {}), 60000);
  } catch (err) {
    document.body.insertAdjacentHTML('afterbegin',
      `<div class="banner banner-error" style="margin:12px 22px"><div>
        <strong>Could not load the dashboard.</strong><br>${esc(err.message)}<br>
        Is the server still running? Check the terminal window.
      </div></div>`);
  }
}

boot();
