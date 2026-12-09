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
  git: { info: null, branches: [], prs: [], selectedPr: null, ghStatus: null, selection: null, scan: null },
  reviews: [],

  // Which room the middle panel is showing, and the room opened for the
  // pull request currently selected in the Git panel (it exists before any
  // review has been asked for, so the room can say "no reviews yet").
  activeRoomId: null,
  prRoom: null,
};

// ===========================================================================
// Navigation
// ===========================================================================

function showView(name) {
  $$('.tab').forEach((tab) => tab.classList.toggle('is-active', tab.dataset.view === name));
  $$('.view').forEach((view) => view.classList.toggle('is-active', view.dataset.view === name));
  // The Git view needs far more width than a mode form, so the shell swaps
  // its column sizes rather than hiding either of the other two panels.
  $('#shell').dataset.view = name;
  if (name === 'git') loadGit();
  if (name === 'settings') renderSettings();
  if (name === 'history') renderHistory();
}

$('#tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.tab');
  if (!tab) return;
  showView(tab.dataset.view);
  // Keep the address bar in step, so a reload lands back on the same tab and
  // a link such as #git opens the Git panel directly.
  history.replaceState(null, '', `#${tab.dataset.view}`);
});

/** The view named in the URL, when it is one we actually have. */
function viewFromHash() {
  const name = location.hash.replace('#', '').split('&')[0];
  return $$('.tab').some((tab) => tab.dataset.view === name) ? name : null;
}

$('#git-subtabs').addEventListener('click', (event) => {
  const tab = event.target.closest('.subtab');
  if (!tab) return;
  $$('.subtab').forEach((t) => t.classList.toggle('is-active', t === tab));
  $$('.git-pane').forEach((p) => p.classList.toggle('is-active', p.dataset.git === tab.dataset.git));
  if (tab.dataset.git === 'commits') loadCommits();
  if (tab.dataset.git === 'changes') loadChanges();
  if (tab.dataset.git === 'branches') loadBranches();
  if (tab.dataset.git === 'pr') loadPullRequests();
  if (tab.dataset.git === 'review') renderReviewPane();
});

// ===========================================================================
// Employees
// ===========================================================================

function providerLabel(id) {
  return state.providers.find((p) => p.id === id)?.label ?? id;
}

/**
 * A stable colour per employee.
 *
 * Derived from the name rather than stored, so the same person keeps the same
 * avatar colour across restarts without another field in the saved file, and
 * two employees are very unlikely to collide.
 */
const AVATAR_COLOURS = [
  '#3b82f6', '#a78bfa', '#f59e0b', '#10b981', '#ef4444',
  '#06b6d4', '#ec4899', '#84cc16', '#f97316', '#6366f1',
];

/**
 * FNV-1a, not the usual `hash * 31 + char`.
 *
 * The simple version multiplies by a factor that shares its low bits with a
 * ten-colour palette, so the result depends almost entirely on the last letter
 * - Devi, Sol, Ada and Rhys all came out the same colour. FNV mixes every
 * character into every bit, and the names spread across the palette.
 */
function avatarColour(name) {
  let hash = 0x811c9dc5;
  for (const char of String(name ?? '')) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return AVATAR_COLOURS[hash % AVATAR_COLOURS.length];
}

function avatarHtml(name, className = 'emp-avatar') {
  const initial = String(name ?? '?').trim().charAt(0).toUpperCase() || '?';
  return `<span class="${className}" style="background:${avatarColour(name)}">${esc(initial)}</span>`;
}

function renderEmployees() {
  const grid = $('#employee-grid');
  $('#team-empty').hidden = state.employees.length > 0;

  const busy = state.employees.filter((e) => e.status === 'working').length;
  $('#team-count').textContent = state.employees.length === 0
    ? 'Nobody hired yet'
    : `${state.employees.length} hired${busy ? ` · ${busy} working` : ''}`;

  grid.innerHTML = state.employees.map((employee) => {
    const provider = state.providers.find((p) => p.id === employee.provider);
    const unavailable = provider && provider.available === false;
    const noKey = provider && provider.keyRequired && !provider.keyConfigured;

    return `
      <article class="emp-card" data-status="${esc(employee.status)}" data-id="${esc(employee.id)}">
        <div class="emp-top">
          ${avatarHtml(employee.name)}
          <div class="emp-identity">
            <div class="emp-name">${esc(employee.name)}</div>
            <div class="emp-role">${esc(employee.role)}</div>
            ${employee.description ? `
              <div class="emp-desc">${esc(employee.description)}</div>
              ${employee.description.length > 110
                ? '<button class="emp-desc-more" type="button">Read the full brief</button>' : ''}` : ''}
          </div>
          <div class="emp-tools">
            <button class="icon-btn" data-action="edit" title="Edit ${esc(employee.name)}">&#9998;</button>
            <button class="icon-btn" data-action="delete" title="Remove ${esc(employee.name)}">&#128465;</button>
          </div>
        </div>

        ${unavailable ? `<div class="emp-error">${esc(provider.label)} was not found on this computer.
          Set its path in Settings.</div>` : ''}
        ${noKey ? `<div class="emp-task">${esc(provider.label)} has no API key yet. Add
          <code>${esc(provider.keyEnvVar)}</code> to the .env file.</div>` : ''}

        ${employee.currentTask ? `<div class="emp-task">Working on: ${esc(employee.currentTask)}</div>` : ''}
        ${employee.lastError ? `<div class="emp-error">${esc(employee.lastError)}</div>` : ''}

        <div class="emp-foot">
          <span class="emp-model" title="${esc(providerLabel(employee.provider))} · ${esc(employee.model)}">
            ${esc(providerLabel(employee.provider))} · ${esc(employee.model)}</span>
          <span class="status" data-status="${esc(employee.status)}">${esc(employee.status)}</span>
        </div>
        ${employee.lastError ? '<button class="btn btn-sm btn-block" data-action="clear">Clear error</button>' : ''}
      </article>`;
  }).join('');
}

// ---------------------------------------------------------------------------
// Pinning the team drawer
//
// Shut, the team panel is a rail that opens on hover over the room. Pinning
// takes it out of that mode: it becomes an ordinary column again, BESIDE the
// room rather than over it - the layout the panel always used to have.
// Overlaying is the right trade for a glance, the wrong one for a panel you
// have deliberately chosen to keep open.
//
// The choice is a property of this browser window, not of the team, so it is
// kept in localStorage rather than in data/settings.json: a second machine
// opening the same dashboard should keep its own layout.
// ---------------------------------------------------------------------------
const PIN_KEY = 'myteam.teamPinned';

function setTeamPinned(pinned) {
  $('.pane-right').classList.toggle('is-pinned', pinned);
  $('.shell').classList.toggle('team-pinned', pinned);

  const button = $('#btn-pin-team');
  button.classList.toggle('is-on', pinned);
  button.setAttribute('aria-pressed', String(pinned));
  button.title = pinned
    ? 'Unpin - let the team shrink back to a rail'
    : 'Keep the team panel open';

  // Storage throws in private mode rather than returning null, and a layout
  // preference is never worth breaking the dashboard over.
  try { localStorage.setItem(PIN_KEY, pinned ? '1' : '0'); } catch { /* not available */ }
}

$('#btn-pin-team').addEventListener('click', (event) => {
  const pinned = !$('.pane-right').classList.contains('is-pinned');
  setTeamPinned(pinned);
  // Unpinning leaves the button focused, and :focus-within holds the drawer
  // open - so the click appeared to do nothing until you clicked elsewhere.
  // Dropping focus lets it shut at once, which is the whole point of unpinning.
  if (!pinned) event.currentTarget.blur();
});

try {
  if (localStorage.getItem(PIN_KEY) === '1') setTeamPinned(true);
} catch { /* not available */ }

$('#employee-grid').addEventListener('click', async (event) => {
  // Expanding a description is not an action on the employee, just a way of
  // reading the rest of it, so it is handled before anything else.
  const toggle = event.target.closest('.emp-desc, .emp-desc-more');
  if (toggle) {
    const card = toggle.closest('.emp-card');
    const open = $('.emp-desc', card).classList.toggle('is-open');
    const more = $('.emp-desc-more', card);
    if (more) more.textContent = open ? 'Show less' : 'Read the full brief';
    return;
  }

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
  $('#modal-title').textContent = isEdit ? `Edit ${existing.name}` : 'New employee';

  const usable = state.providers.filter((p) => p.enabled !== false);

  $('#modal-body').innerHTML = `
    <div class="modal-steps">
      <span class="is-active">1. Tool</span><span>2. Model</span><span>3. Name &amp; role</span>
    </div>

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
      <p class="hint">A short job title. Manager Mode uses it to decide who should work next.</p>
    </div>

    <div class="field">
      <label for="f-description">5. Description <span class="muted">(optional)</span></label>
      <textarea id="f-description" class="input" rows="3"
        placeholder="e.g. Writes tight, factual copy. Prefers short sentences and always checks numbers."
        >${esc(existing?.description ?? '')}</textarea>
      <p class="hint">Added to this employee's instructions on every task, so it shapes how they
        work - their style, what they are good at, and what they should avoid.</p>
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
      description: $('#f-description').value.trim(),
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
      <p>Hire someone in the panel on the right first, then build your chain here.</p></div>`;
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
  // The arrow between steps makes the hand-off visible rather than implied.
  }).join('<div class="step-link">&darr; output goes to the next step</div>');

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
    toast('Chain started', 'The room in the middle is following it live.', 'ok', 4000);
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
    toast('Manager Mode started', 'The manager is deciding who works first.', 'ok', 4000);
  } catch (err) {
    toast('Could not start', err.message, 'error');
  }
});

// ===========================================================================
// Discussion Mode
// ===========================================================================

/**
 * Point-of-view presets.
 *
 * A debate is only a debate if the two sides are told to disagree, so each
 * employee gets a stance. The chips fill the common ones in one click; the box
 * stays editable because "in favour, but only for short videos" is a stance too.
 */
for (const group of $$('.pov-presets')) {
  const field = $(`#discussion-stance-${group.dataset.stance}`);

  group.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-pov]');
    if (!chip) return;
    field.value = chip.dataset.pov;
    syncPovChips();
    field.focus();
  });

  field.addEventListener('input', syncPovChips);
}

/** Highlight whichever chip matches what is typed in the box. */
function syncPovChips() {
  for (const group of $$('.pov-presets')) {
    const value = $(`#discussion-stance-${group.dataset.stance}`).value.trim();
    $$('[data-pov]', group).forEach((chip) => chip.classList.toggle('is-active', chip.dataset.pov === value));
  }
}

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
    toast('Discussion started', 'Watch it unfold in the room.', 'ok', 3500);
  } catch (err) {
    toast('Could not start', err.message, 'error');
  }
});

// ===========================================================================
// Rooms - the middle panel
// ===========================================================================

/**
 * Rooms.
 *
 * One room is one conversation. For a chain, a manager objective or a debate
 * that is simply one run. For code review it is one PULL REQUEST, not one run:
 * asking three employees to review PR #1226 starts three runs, but they are all
 * arguing about the same change, so they belong in the same room where their
 * verdicts can be read against each other.
 */
function roomIdOf(message) {
  const subjectKey = message.meta?.reviewSubject?.key;
  if (message.role === 'review' && subjectKey) return `review:${subjectKey}`;
  return message.runId ?? 'misc';
}

/** Build the room list from the messages we have, oldest room first. */
function buildRooms() {
  const rooms = new Map();

  for (const message of state.messages) {
    const id = roomIdOf(message);
    if (!rooms.has(id)) {
      rooms.set(id, {
        id,
        kind: id.startsWith('review:') ? 'review' : (message.mode ?? 'misc'),
        runIds: new Set(),
        messages: [],
        startedAt: message.at,
        updatedAt: message.at,
      });
    }
    const room = rooms.get(id);
    room.messages.push(message);
    room.updatedAt = message.at;
    if (message.runId) room.runIds.add(message.runId);
  }

  for (const room of rooms.values()) {
    room.title = roomTitle(room);
    room.subtitle = roomSubtitle(room);
    room.isLive = Boolean(state.run && room.runIds.has(state.run.id));
  }

  // A pull request selected in the Git panel always has a room, even before
  // anyone has reviewed it - that is where "no reviews yet" is explained.
  const placeholder = state.prRoom;
  if (placeholder && !rooms.has(placeholder.id)) rooms.set(placeholder.id, placeholder);

  return [...rooms.values()];
}

function roomTitle(room) {
  const first = room.messages[0];
  if (room.kind === 'review') {
    const subject = room.messages.find((m) => m.meta?.reviewSubject)?.meta.reviewSubject;
    return subject ? `Review · ${subject.label}` : 'Code review';
  }
  if (room.kind === 'discussion') {
    const topic = room.messages.find((m) => m.meta?.topic)?.meta.topic;
    return topic ? `Debate · ${topic}` : 'Discussion';
  }
  if (room.kind === 'manager') {
    const objective = room.messages.find((m) => m.role === 'objective')?.text;
    return objective ? `Manager · ${objective}` : 'Manager run';
  }
  if (room.kind === 'chain') {
    const steps = room.messages.find((m) => m.meta?.totalSteps)?.meta.totalSteps;
    return steps ? `Chain · ${steps} step${steps === 1 ? '' : 's'}` : 'Chain run';
  }
  return first?.text?.slice(0, 60) || 'Conversation';
}

function roomSubtitle(room) {
  const speakers = [...new Set(room.messages.map((m) => m.from).filter((n) => n && n !== 'System'))];
  return [
    `${room.messages.length} message${room.messages.length === 1 ? '' : 's'}`,
    speakers.length ? speakers.join(', ') : '',
    timeOf(room.updatedAt),
  ].filter(Boolean).join(' · ');
}

/** The room currently shown in the middle panel, or null when there is none. */
function activeRoom() {
  const rooms = buildRooms();
  if (rooms.length === 0) return null;
  return rooms.find((r) => r.id === state.activeRoomId)
      ?? rooms.find((r) => r.isLive)
      ?? rooms[rooms.length - 1];
}

function selectRoom(id) {
  state.activeRoomId = id;
  // Put the room in the address bar so a conversation can be linked to and
  // survives a reload, the way the tab already does.
  const view = $('#shell').dataset.view;
  history.replaceState(null, '', `#${view}&room=${encodeURIComponent(id)}`);
  renderRoom();
  renderHistory();
}

/** The room named in the URL, if there is one. */
function roomFromHash() {
  const match = location.hash.match(/room=([^&]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

/**
 * Run an interrupted review again.
 *
 * The review endpoint always works against whichever repository the Git panel
 * currently has open, which may not be the one the review was about - you may
 * have switched projects since. So the repository recorded on the review is
 * reopened first, otherwise the retry would quietly review the wrong code.
 */
$('#room').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-retry-review]');
  if (!button) return;

  const message = state.messages.find((m) => m.id === button.dataset.retryReview);
  const subject = message?.meta?.reviewSubject;
  if (!message || !subject) return;

  button.disabled = true;
  button.textContent = 'Starting...';

  try {
    if (subject.repoPath) await api('/git/repo', { method: 'POST', body: { path: subject.repoPath } });
    await api('/git/review', {
      method: 'POST',
      body: subject.kind === 'pull-request'
        ? { employeeId: message.fromId, prNumber: subject.number }
        : { employeeId: message.fromId, branch: subject.head },
    });
    toast('Review restarted', `${message.from} is reading the diff again.`, 'ok', 4000);
  } catch (err) {
    toast('Could not restart the review', err.message, 'error');
    button.disabled = false;
    button.textContent = 'Run this review again';
  }
});

$('#room-tabs').addEventListener('click', (event) => {
  const tab = event.target.closest('[data-room]');
  if (tab) selectRoom(tab.dataset.room);
});

function isChatMode(room) {
  return room?.kind === 'discussion';
}

/**
 * Decide which side of the screen a discussion message belongs on.
 *
 * While the debate is running the run itself says who is on which side. For a
 * room being read back later that is gone, so the two sides are recovered from
 * the order people spoke in - the first employee to speak took the left.
 */
function roomSides(room) {
  if (room.isLive && state.run?.meta?.leftEmployeeId) {
    return { left: state.run.meta.leftEmployeeId, right: state.run.meta.rightEmployeeId };
  }
  const speakers = [...new Set(room.messages.map((m) => m.fromId).filter(Boolean))];
  return { left: speakers[0], right: speakers[1] };
}

function alignOf(message, sides) {
  if (message.fromId && message.fromId === sides.left) return 'left';
  if (message.fromId && message.fromId === sides.right) return 'right';
  return 'center';
}

// ===========================================================================
// Markdown
//
// AI employees write Markdown - headings, numbered findings, code blocks. Shown
// as plain text it is a wall of hashes and asterisks, so we render it here.
//
// There is no library involved on purpose: this app has no build step and runs
// offline. The renderer handles what the employees actually produce - headings,
// bold and italic, inline code, fenced code blocks, ordered and unordered lists
// (including blocks nested inside a list item), block quotes, tables, links and
// horizontal rules.
//
// SAFETY: the text is escaped BEFORE any of it is interpreted, so a model that
// writes "<script>" gets a visible "<script>" and never a running one. The only
// HTML in the output is the tags this file adds itself.
// ===========================================================================

/** Escape every character that means something to a browser. */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/**
 * A marker that cannot occur in the text being formatted.
 *
 * Built with fromCharCode so no literal NUL byte ever sits in this file. By
 * the time renderInline runs, the text has been HTML-escaped, so it contains
 * no control characters at all and this can never collide with real content.
 */
const CODE_MARK = String.fromCharCode(0);
const CODE_SLOT = new RegExp(`${CODE_MARK}(\\d+)${CODE_MARK}`, 'g');

/**
 * Inline formatting, applied to text that is ALREADY escaped.
 *
 * Code spans are lifted out first and put back last, so their contents are
 * never re-interpreted - `**not bold**` in backticks stays literal. They are
 * replaced by a marker rather than removed, so emphasis that wraps a code span
 * still works: **`fn` does a thing** is one bold run, not two broken halves.
 */
function renderInline(text) {
  const codes = [];
  const withSlots = text.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(code);
    return `${CODE_MARK}${codes.length - 1}${CODE_MARK}`;
  });

  return formatSpans(withSlots)
    .replace(CODE_SLOT, (_, index) => `<code>${codes[index]}</code>`);
}

/** Bold, italic, strikethrough and links, for one run of text. */
function formatSpans(text) {
  let out = text;

  // [label](target). Only link schemes a document should contain; anything
  // else (javascript:, data:) is left as the literal text the model wrote.
  out = out.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (whole, label, href) => (
    /^(https?:\/\/|mailto:|#|\/)/i.test(href)
      ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : whole
  ));

  // A bare URL becomes a link too.
  out = out.replace(/(^|[\s(])(https?:\/\/[^\s<>()]+)/g,
    (_, before, url) => `${before}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);

  return out
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, '<strong><em>$1</em></strong>')
    .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_\n]+?)__/g, '<strong>$1</strong>')
    .replace(/~~([^~\n]+?)~~/g, '<del>$1</del>')
    // Single * or _ for italics, but never inside a word: snake_case stays put.
    .replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\w)/g, '$1<em>$2</em>')
    .replace(/(^|[^\w_])_([^_\n]+?)_(?!\w)/g, '$1<em>$2</em>');
}

const FENCE = /^(\s*)(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const BULLET = /^(\s*)([-*+])\s+(.*)$/;
const NUMBER = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s*&gt;\s?(.*)$/;          // ">" has already been escaped
const HEADING = /^(\s*)(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** Split a table row on unescaped pipes. */
function tableCells(line) {
  return line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());
}

/**
 * Verdict words that become a coloured pill when they are the WHOLE cell.
 *
 * A review's severity column is the thing you scan for first, and as plain
 * text every row looks equally important. Requiring the word to be the entire
 * cell keeps this to deliberate status columns: a sentence that happens to
 * contain "critical" is still just a sentence.
 */
const CELL_BADGES = new Map(Object.entries({
  critical: 'pill-bad', blocking: 'pill-bad', blocker: 'pill-bad', high: 'pill-bad',
  fail: 'pill-bad', failed: 'pill-bad', broken: 'pill-bad', 'request changes': 'pill-bad',
  'needs work': 'pill-warn', medium: 'pill-warn', warning: 'pill-warn', risk: 'pill-warn',
  untested: 'pill-warn', unverified: 'pill-warn', partial: 'pill-warn',
  approve: 'pill-ok', approved: 'pill-ok', ok: 'pill-ok', pass: 'pill-ok',
  passed: 'pill-ok', healthy: 'pill-ok', done: 'pill-ok', safe: 'pill-ok',
  low: 'pill-info', info: 'pill-info', note: 'pill-info', nit: 'pill-info',
  minor: 'pill-info', none: 'pill', 'n/a': 'pill',
}));

/**
 * `text` is ALREADY HTML-escaped - renderBlocks works on escaped lines - so it
 * must not be escaped again here or "&amp;" would show up on screen.
 */
function tableCell(text) {
  const plain = text.replace(/[*_`]/g, '').trim();
  const badge = CELL_BADGES.get(plain.toLowerCase().replace(/\.$/, ''));
  return badge ? `<span class="pill ${badge}">${plain}</span>` : renderInline(text);
}

/**
 * Render a list of already-escaped lines into HTML.
 * Called recursively for the contents of list items and block quotes.
 */
function renderBlocks(lines) {
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) { i += 1; continue; }

    // --- fenced code block ---
    const fence = line.match(FENCE);
    if (fence) {
      const [, , marker, lang] = fence;
      const closer = new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`);
      i += 1;
      const body = [];
      while (i < lines.length && !closer.test(lines[i])) { body.push(lines[i]); i += 1; }
      i += 1; // step over the closing fence (absent at end of text, which is fine)

      // A Mermaid block is a drawing, not source code. It is emitted as a
      // placeholder here and drawn once the page has a chance to - see
      // renderDiagrams(). The source stays in the DOM, hidden, because that is
      // also how the real text is recovered: the body is already HTML-escaped,
      // and reading .textContent hands the original characters back. That
      // matters for Mermaid specifically, whose labels write "<" as "&lt;".
      if (/^mermaid$/i.test(lang)) {
        out.push(
          '<div class="mermaid-wrap">'
          + `<pre class="mermaid-src" hidden>${body.join('\n')}</pre>`
          + '<div class="mermaid-out"></div>'
          + '</div>',
        );
        continue;
      }

      out.push(
        `<pre class="md-code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ''}>`
        + `<code>${body.join('\n')}</code></pre>`,
      );
      continue;
    }

    // --- heading ---
    const heading = line.match(HEADING);
    if (heading) {
      // Shift down two levels so a model's "#" never competes with the page's
      // own headings: # becomes h3, ## becomes h4, and so on.
      const level = Math.min(6, heading[2].length + 2);
      out.push(`<h${level} class="md-h">${renderInline(heading[3])}</h${level}>`);
      i += 1;
      continue;
    }

    // --- horizontal rule ---
    if (RULE.test(line)) { out.push('<hr class="md-hr">'); i += 1; continue; }

    // --- block quote ---
    if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && QUOTE.test(lines[i])) {
        body.push(lines[i].match(QUOTE)[1]);
        i += 1;
      }
      out.push(`<blockquote class="md-quote">${renderBlocks(body)}</blockquote>`);
      continue;
    }

    // --- table ---
    if (line.includes('|') && i + 1 < lines.length && TABLE_DIVIDER.test(lines[i + 1])) {
      const header = tableCells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(tableCells(lines[i]));
        i += 1;
      }
      out.push(
        '<div class="md-table-wrap"><table class="md-table"><thead><tr>'
        + header.map((c) => `<th>${renderInline(c)}</th>`).join('')
        + '</tr></thead><tbody>'
        + rows.map((r) => `<tr>${r.map((c) => `<td>${tableCell(c)}</td>`).join('')}</tr>`).join('')
        + '</tbody></table></div>',
      );
      continue;
    }

    // --- list ---
    const bullet = line.match(BULLET);
    const number = line.match(NUMBER);
    if (bullet || number) {
      const ordered = Boolean(number);
      const indent = (bullet ?? number)[1].length;
      const start = ordered ? Number(number[2]) : 1;
      const items = [];

      while (i < lines.length) {
        const current = lines[i];
        const itemMatch = ordered ? current.match(NUMBER) : current.match(BULLET);

        // A different marker, or one indented less, ends this list.
        if (!itemMatch || itemMatch[1].length !== indent) {
          // A blank line is only a break if what follows is not part of the item.
          if (!current.trim() && i + 1 < lines.length) {
            const next = lines[i + 1];
            const continues = next.search(/\S/) > indent
              || (ordered ? NUMBER : BULLET).test(next);
            if (continues) { items[items.length - 1]?.push(''); i += 1; continue; }
          }
          break;
        }

        // The item's own text, plus every following line indented past the
        // marker - that is how a code block or paragraph nests inside an item.
        const body = [itemMatch[3]];
        i += 1;
        while (i < lines.length) {
          const next = lines[i];
          if (!next.trim()) {
            const after = lines[i + 1];
            if (after && after.search(/\S/) > indent) { body.push(''); i += 1; continue; }
            break;
          }
          if (next.search(/\S/) <= indent) break;
          // Strip the item's indentation so nested blocks parse from column 0.
          body.push(next.slice(Math.min(next.search(/\S/), indent + 2)));
          i += 1;
        }
        items.push(body);
      }

      const rendered = items.map((body) => {
        const html = renderBlocks(body);
        // A one-paragraph item reads better without the <p> wrapper.
        const tight = html.match(/^<p class="md-p">([\s\S]*)<\/p>$/);
        return `<li>${tight ? tight[1] : html}</li>`;
      }).join('');

      out.push(ordered
        ? `<ol class="md-list"${start !== 1 ? ` start="${start}"` : ''}>${rendered}</ol>`
        : `<ul class="md-list">${rendered}</ul>`);
      continue;
    }

    // --- paragraph: everything up to a blank line or the start of a block ---
    const para = [];
    while (i < lines.length && lines[i].trim()) {
      const next = lines[i];
      if (FENCE.test(next) || HEADING.test(next) || RULE.test(next)
          || QUOTE.test(next) || BULLET.test(next) || NUMBER.test(next)) break;
      para.push(next.trim());
      i += 1;
    }
    if (para.length) out.push(`<p class="md-p">${renderInline(para.join('\n')).replace(/\n/g, '<br>')}</p>`);
    else i += 1; // nothing consumed; do not spin
  }

  return out.join('');
}

/**
 * Turn Markdown into safe HTML.
 * Use this for anything an AI employee wrote. Use esc() for everything else.
 */
function renderMarkdown(source) {
  if (source === null || source === undefined || source === '') return '';
  // Tabs would defeat the indentation maths used for nested list items.
  const text = String(source).replace(/\t/g, '    ');
  return `<div class="md">${renderBlocks(escapeHtml(text).split(/\r?\n/))}</div>`;
}

/**
 * What to offer after a step was cut off by a restart.
 *
 * A review can simply be run again: it reads the diff fresh, so repeating it
 * costs nothing and loses nothing. The other modes cannot be resumed from the
 * middle - the employees are stateless, and the half-finished context is gone -
 * so the honest thing is to say which mode to start again rather than offer a
 * button that quietly reruns the whole workflow from step one.
 */
function interruptedFooter(message) {
  const subject = message.meta?.reviewSubject;

  if (message.role === 'review' && subject && message.fromId) {
    return `<div class="msg-retry">
      <span>Nothing went wrong - this was cut off. Reviews read the diff fresh, so it can just be run again.</span>
      <button class="btn btn-sm btn-primary" data-retry-review="${esc(message.id)}">Run this review again</button>
    </div>`;
  }

  const where = { chain: 'Chain', manager: 'Manager', discussion: 'Discussion' }[message.mode];
  return `<div class="msg-retry">
    <span>This was cut off part-way. A run cannot be resumed from the middle - the employees keep no
      memory between steps - so start it again${where ? ` from the <strong>${where}</strong> tab` : ''}.</span>
  </div>`;
}

// ===========================================================================
// Mermaid diagrams
//
// Reviewers are asked for a flow diagram, and Mermaid is how models draw one.
// Shown as a fenced block it is a wall of arrows and node ids - readable only
// if you already know the notation, which defeats the point of asking for a
// picture. So the library is vendored into public/vendor and used to draw it.
//
// It is loaded LAZILY, on the first diagram that actually appears: the bundle
// is 3.5 MB, and most rooms never contain one. Nothing is fetched from the
// internet - the file is served from this app, so the dashboard still works
// with no network at all.
// ===========================================================================

let mermaidReady = null;

function loadMermaid() {
  if (mermaidReady) return mermaidReady;

  mermaidReady = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/vendor/mermaid.min.js';
    script.onload = () => {
      // securityLevel "strict" is deliberate: diagram text is written by a
      // model, so labels are sanitised and click handlers are not honoured.
      window.mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        fontFamily: 'inherit',
        // Matched to the app's own palette rather than Mermaid's stock dark
        // theme, whose greys sit oddly against these panels.
        themeVariables: {
          background: '#232834',
          primaryColor: '#2b3140',
          primaryBorderColor: '#4a5366',
          primaryTextColor: '#e7eaf0',
          lineColor: '#7b8599',
          secondaryColor: '#16233c',
          tertiaryColor: '#221c3a',
          fontSize: '13px',
        },
        // useMaxWidth:false keeps the diagram at a legible size instead of
        // squeezing it into whatever column it happens to be in - in the Git
        // view that column is narrow, and a shrunk-to-fit flowchart is a grey
        // smudge. The box scrolls sideways instead.
        flowchart: { curve: 'basis', useMaxWidth: false },
      });
      resolve(window.mermaid);
    };
    script.onerror = () => reject(new Error('Could not load the diagram library.'));
    document.head.appendChild(script);
  });

  return mermaidReady;
}

let diagramCount = 0;

/**
 * Draw every Mermaid block inside `root` that has not been drawn yet.
 *
 * A diagram that fails to parse falls back to showing its source, because a
 * half-written diagram is normal while the text is still streaming in, and an
 * unreadable block is far better than an empty space.
 */
async function renderDiagrams(root = document) {
  const blocks = $$('.mermaid-wrap:not([data-state])', root);
  if (blocks.length === 0) return;

  let mermaid;
  try {
    mermaid = await loadMermaid();
  } catch {
    blocks.forEach((block) => showDiagramSource(block, 'The diagram library could not be loaded.'));
    return;
  }

  for (const block of blocks) {
    const source = $('.mermaid-src', block)?.textContent ?? '';
    if (!source.trim()) continue;
    block.dataset.state = 'drawing';

    try {
      diagramCount += 1;
      const { svg } = await mermaid.render(`diagram-${diagramCount}`, source);
      $('.mermaid-out', block).innerHTML = svg;
      block.dataset.state = 'drawn';
      block.insertAdjacentHTML('beforeend',
        '<button class="mermaid-toggle" type="button">Show the diagram source</button>');
    } catch (err) {
      showDiagramSource(block, err?.message ?? 'This diagram could not be drawn.');
    }
  }
}

function showDiagramSource(block, reason) {
  block.dataset.state = 'failed';
  const source = $('.mermaid-src', block);
  if (source) source.hidden = false;
  $('.mermaid-out', block).innerHTML = `<p class="hint">${esc(reason)}</p>`;
}

// The toggle is added after drawing, so listen on the document instead.
document.addEventListener('click', (event) => {
  const button = event.target.closest('.mermaid-toggle');
  if (!button) return;
  const source = $('.mermaid-src', button.closest('.mermaid-wrap'));
  source.hidden = !source.hidden;
  button.textContent = source.hidden ? 'Show the diagram source' : 'Hide the diagram source';
});

function messageHtml(message, room = null) {
  const align = isChatMode(room) ? alignOf(message, roomSides(room)) : null;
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
        ${avatarHtml(message.from, 'msg-avatar')}
        <span class="msg-from">${esc(message.from)}</span>
        <span class="msg-arrow">&rarr;</span>
        <span class="msg-to">${esc(message.to)}</span>
        <span class="msg-tag" data-role="${esc(message.role)}">${esc(message.role)}</span>
        <span class="msg-time">${esc(timeOf(message.at))}</span>
      </div>
      <div class="msg-body" data-body>${message.meta?.error
        // An error is a raw tool message; show it exactly as it arrived.
        ? `<pre class="md-code"><code>${esc(message.meta.error)}</code></pre>`
        : renderMarkdown(message.text)}</div>
      ${images ? `<div class="msg-images">${images}</div>` : ''}
      ${message.meta?.interrupted ? interruptedFooter(message) : ''}
      ${(message.meta?.model || duration) ? `<div class="msg-foot">
        ${message.meta?.providerLabel ? `<span>${esc(message.meta.providerLabel)}</span>` : ''}
        ${message.meta?.model ? `<span class="mono">${esc(message.meta.model)}</span>` : ''}
        ${duration ? `<span>${esc(duration)}</span>` : ''}
      </div>` : ''}
    </article>`;
}

const ROOM_HINTS = {
  discussion: 'Debate view: employee 1 on the left, employee 2 on the right.',
  review: 'Every AI review of this one change, so the verdicts can be compared.',
  chain: 'Timeline: each step hands its output to the next.',
  manager: 'Timeline: the manager delegates, one step at a time.',
};

function renderRoomTabs(rooms, current) {
  // Newest conversation first - that is almost always the one being watched.
  const ordered = [...rooms].sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  $('#room-tabs').innerHTML = ordered.map((room) => `
    <button class="room-tab ${room.id === current?.id ? 'is-active' : ''} ${room.isLive ? 'is-live' : ''}"
            data-room="${esc(room.id)}" title="${esc(room.title)}">
      <span>${esc(room.title)}</span>
      <span class="pill">${room.messages.length}</span>
    </button>`).join('');
}

function renderRoom() {
  const rooms = buildRooms();
  const room = activeRoom();
  const list = $('#room');

  renderRoomTabs(rooms, room);

  $('#room-title').textContent = room ? room.title : 'Room';
  $('#room-mode-hint').textContent = room
    ? (ROOM_HINTS[room.kind] ?? 'Timeline: every message in the order it happened.')
    : 'Every message between your employees, live.';

  list.classList.toggle('is-chat', isChatMode(room));
  $('#room-empty').hidden = Boolean(room && room.messages.length > 0);

  if (room && room.messages.length === 0 && room.emptyText) {
    $('#room-empty').innerHTML = `<h3>${esc(room.title)}</h3><p>${esc(room.emptyText)}</p>`;
  }

  list.innerHTML = (room?.messages ?? []).map((m) => messageHtml(m, room)).join('');
  renderDiagrams(list);
  scrollRoom();
}

/** The middle panel scrolls on its own, so this never moves the page. */
function scrollRoom() {
  const scroller = $('#room-scroll');
  // Only auto-scroll when the user is already near the bottom, so reading
  // older messages is not interrupted.
  const nearBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 320;
  if (nearBottom) scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
}

/** The History tab: every room, newest first, click to reopen it. */
function renderHistory() {
  const rooms = buildRooms().sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  const current = activeRoom();
  const list = $('#history-list');

  if (rooms.length === 0) {
    list.innerHTML = `<div class="empty"><h3>No rooms yet</h3>
      <p>Each run you start - a debate, a chain, a manager objective or a PR review -
      becomes a room you can come back to here, and it survives a restart.</p></div>`;
    return;
  }

  list.innerHTML = rooms.map((room) => `
    <button class="room-card ${room.id === current?.id ? 'is-active' : ''}" data-room="${esc(room.id)}">
      <div class="room-card-main">
        <div class="room-card-title">${esc(room.title)}</div>
        <div class="room-card-meta">${esc(room.subtitle)}</div>
      </div>
      ${room.isLive ? '<span class="pill pill-warn">live</span>' : `<span class="pill">${esc(room.kind)}</span>`}
    </button>`).join('');
}

$('#history-list').addEventListener('click', (event) => {
  const card = event.target.closest('[data-room]');
  if (card) selectRoom(card.dataset.room);
});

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

/**
 * The Stop control in the top bar.
 *
 * It lives there, rather than only above the room, because a run
 * can be refused from any tab - "a workflow is already running" is unhelpful
 * if the button that ends it is three tabs away.
 */
function renderRunChip() {
  const chip = $('#run-chip');
  // Stop is only offered while there is something to stop, in both places.
  $('#btn-stop').hidden = !state.run;
  if (!state.run) { chip.hidden = true; return; }
  chip.hidden = false;
  chip.dataset.stopping = state.run.stopRequested ? 'true' : 'false';
  $('#run-chip-label').textContent = state.run.stopRequested
    ? 'Stopping...'
    : `${state.run.mode} running`;
  $('#btn-stop-global').disabled = Boolean(state.run.stopRequested);
}

async function stopRun() {
  try {
    const result = await api('/run/stop', { method: 'POST' });
    toast(result.stopped ? 'Stopping' : 'Nothing to stop',
          result.stopped ? 'No further steps will start, and running tools are being terminated.' : (result.reason ?? ''),
          result.stopped ? 'ok' : 'info', 5000);
  } catch (err) {
    toast('Could not stop', err.message, 'error');
  }
}

$('#btn-stop').addEventListener('click', stopRun);
$('#btn-stop-global').addEventListener('click', stopRun);

$('#btn-clear-room').addEventListener('click', async () => {
  if (!confirm(
    'Clear every room on screen?\n\n'
    + 'They will not come back after a restart, but nothing is deleted: the full record '
    + 'stays in data/history.json.',
  )) return;
  await api('/messages', { method: 'DELETE' });
  state.messages = [];
  state.activeRoomId = null;
  renderRoom();
  renderHistory();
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
      renderHistory();
      renderRunStrip();
      renderRunChip();
      break;

    case 'message': {
      // Which room is on screen is decided BEFORE the message is added, so a
      // message that opens a brand-new room re-renders instead of being
      // appended to the conversation it does not belong to.
      const shown = activeRoom();
      state.messages.push(event.message);

      if (shown && roomIdOf(event.message) === shown.id) {
        // Append rather than re-render, so streaming stays smooth.
        $('#room-empty').hidden = true;
        $('#room').classList.toggle('is-chat', isChatMode(shown));
        $('#room').insertAdjacentHTML('beforeend', messageHtml(event.message, shown));
        renderDiagrams($('#room'));
        renderRoomTabs(buildRooms(), shown);
        scrollRoom();
      } else {
        renderRoom();
      }
      renderHistory();
      break;
    }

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
      if (node && message) {
        node.outerHTML = messageHtml(message, activeRoom());
        renderDiagrams($(`.msg[data-id="${event.id}"]`) ?? document);
      }
      if (message?.role === 'review') renderReviewPane();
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
      state.run = event.run;
      // Follow the new conversation. A review is the exception: its room is the
      // pull request, which is already open in the middle panel.
      if (event.run.mode !== 'review') state.activeRoomId = event.run.id;
      renderRunStrip();
      renderRunChip();
      renderRoom();
      break;

    case 'run:stopping':
      state.run = event.run;
      renderRunStrip();
      renderRunChip();
      break;

    case 'run:end':
      state.run = null;
      renderRunStrip();
      renderRunChip();
      renderRoom();
      renderHistory();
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
      state.activeRoomId = null;
      renderRoom();
      renderHistory();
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

/**
 * Which Claude account the Claude Code employees are spending.
 *
 * Signing in happens in the Claude Code CLI itself, not here, so this panel
 * reports rather than controls - and tells you the two commands that change it.
 */
function renderClaudeAccountPanel(account) {
  if (!account.signedIn) {
    return `
      <div class="panel">
        <div class="panel-head">
          <div><h3>Claude account</h3></div>
          <span class="pill pill-warn">not signed in</span>
        </div>
        <p class="hint mt">${esc(account.reason ?? 'No Claude account was found.')}</p>
      </div>`;
  }

  const plan = [account.organisation, account.seatTier].filter(Boolean).join(' · ');
  return `
    <div class="panel">
      <div class="panel-head">
        <div>
          <h3>Claude account</h3>
          <p class="hint">Every employee using the <strong>Claude Code</strong> provider runs on this account.</p>
        </div>
        <span class="pill pill-ok">${esc(account.email)}</span>
      </div>
      <div class="table-wrap mt">
        <table class="table"><tbody>
          <tr><td>Signed in as</td><td class="strong">${esc(account.displayName ?? account.email)}
            ${account.displayName ? `<span class="hint">(${esc(account.email)})</span>` : ''}</td></tr>
          ${plan ? `<tr><td>Plan</td><td>${esc(plan)}${account.role ? ` <span class="hint">· ${esc(account.role)}</span>` : ''}</td></tr>` : ''}
        </tbody></table>
      </div>
      <p class="hint mt">
        To use a different account, open a terminal and run <code>claude</code>, then type
        <code>/logout</code> followed by <code>/login</code>. It is one account per computer -
        employees cannot each use a different Claude login. Reopen Settings afterwards to see the change.
      </p>
    </div>`;
}

/**
 * The GitHub sign-in panel.
 *
 * Signing in is per GitHub account, not per folder or per repository: one
 * token covers every repository that account can read, in every workspace.
 * The token goes straight to the GitHub CLI, which keeps it in the operating
 * system's credential store - this app never stores or displays it.
 */
function renderGitHubPanel(gh) {
  if (!gh.available) {
    return `
      <div class="panel">
        <h3>GitHub</h3>
        <p class="hint mt">The GitHub CLI (<code>gh</code>) is not installed, so Pull Requests cannot be listed.
          Install it from <span class="mono">https://cli.github.com</span>, then press
          <strong>Re-scan for installed tools</strong> above.</p>
      </div>`;
  }

  if (gh.authenticated) {
    return `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3>GitHub</h3>
            <p class="hint">${esc(gh.message)}</p>
          </div>
          <div class="head-actions">
            <span class="pill pill-ok">signed in</span>
            <button class="btn btn-sm" id="btn-gh-logout">Sign out</button>
          </div>
        </div>
        ${(gh.missingScopes ?? []).length > 0 ? `
          <div class="banner banner-warn mt"><div>
            <strong>This token is missing the ${gh.missingScopes.map((s) => `<code>${esc(s)}</code>`).join(' and ')} scope.</strong><br>
            Private or organisation repositories may not appear. Create a new token with those
            scopes and sign in again.
          </div></div>` : ''}
        <p class="hint mt">
          ${(gh.scopes ?? []).length ? `Token scopes: <span class="mono">${esc(gh.scopes.join(', '))}</span>. ` : ''}
          This covers every repository your account can read - you do not sign in again when you
          switch the Git tab to another project.
        </p>
      </div>`;
  }

  return `
    <div class="panel">
      <div class="panel-head">
        <div>
          <h3>GitHub</h3>
          <p class="hint">Sign in once to see real Pull Requests. One sign-in covers every repository
            your account can read, in every workspace.</p>
        </div>
        <span class="pill pill-warn">not signed in</span>
      </div>

      <div class="field">
        <label for="gh-token">Personal access token</label>
        <div class="step-row">
          <input id="gh-token" class="input mono" type="password" autocomplete="off" spellcheck="false"
                 placeholder="ghp_... or github_pat_..." style="flex:1">
          <button class="btn btn-primary" id="btn-gh-login">Sign in</button>
        </div>
        <p class="hint">
          Create one at <span class="mono">https://github.com/settings/tokens</span> with the
          <code>repo</code> and <code>read:org</code> scopes. The token is handed straight to the
          GitHub CLI, which stores it in Windows Credential Manager. My Team never saves it,
          never logs it, and never shows it again.
        </p>
        <p class="hint">If your organisation uses SAML single sign-on, open the token's
          <strong>Configure SSO</strong> menu on GitHub and authorise it for that organisation.</p>
      </div>
      <div class="detail-card" id="gh-login-result" hidden></div>
    </div>`;
}

async function renderSettings() {
  const [settings, providers, ghStatus, claudeAccount] = await Promise.all([
    api('/settings'),
    api('/providers'),
    api('/git/gh-status').catch(() => ({ available: false, authenticated: false, message: 'Could not check GitHub.' })),
    api('/accounts/claude').catch(() => ({ signedIn: false, reason: 'Could not check the Claude account.' })),
  ]);
  state.settings = settings;
  state.providers = providers;
  state.git.ghStatus = ghStatus;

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
    ${renderClaudeAccountPanel(claudeAccount)}
    ${renderGitHubPanel(ghStatus)}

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
  // --- GitHub sign-in ---
  const signIn = async () => {
    const field = $('#gh-token');
    const result = $('#gh-login-result');
    const token = field.value;
    if (!token.trim()) {
      toast('No token', 'Paste a GitHub personal access token first.', 'info');
      return;
    }

    const button = $('#btn-gh-login');
    button.disabled = true;
    button.textContent = 'Signing in...';
    result.hidden = false;
    result.innerHTML = '<p class="hint"><span class="spin-inline"></span> Checking the token with GitHub...</p>';

    try {
      const status = await api('/git/gh-login', { method: 'POST', body: { token } });
      // The CLI has it now; there is no reason to keep it on screen.
      field.value = '';
      state.git.ghStatus = status;
      toast('Signed in to GitHub', status.message, 'ok');
      await renderSettings();
    } catch (err) {
      result.innerHTML = `<div class="banner banner-error"><div><strong>Sign-in failed.</strong><br>${esc(err.message)}</div></div>`;
      button.disabled = false;
      button.textContent = 'Sign in';
    }
  };

  $('#btn-gh-login')?.addEventListener('click', signIn);
  $('#gh-token')?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); signIn(); }
  });

  $('#btn-gh-logout')?.addEventListener('click', async () => {
    try {
      const status = await api('/git/gh-logout', { method: 'POST' });
      state.git.ghStatus = status;
      toast('Signed out of GitHub', 'The stored credentials were removed from this computer.', 'ok');
      await renderSettings();
    } catch (err) {
      toast('Could not sign out', err.message, 'error');
    }
  });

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

// --- Branch helpers --------------------------------------------------------
// A cloned repository often has a few local branches and hundreds on the
// remote, so every list below shows both and labels which is which.

/** "3 days ago" / "2 months ago" - the relative dates GitHub shows. */
function timeAgo(value) {
  if (!value) return '';
  const seconds = Math.floor((Date.now() - new Date(value).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const units = [
    ['minute', 60], ['hour', 3600], ['day', 86400],
    ['month', 2592000], ['year', 31536000],
  ];
  let label = 'minute';
  let size = 60;
  for (const [unit, unitSeconds] of units) {
    if (seconds >= unitSeconds) { label = unit; size = unitSeconds; }
  }
  const count = Math.floor(seconds / size);
  return `${count} ${label}${count === 1 ? '' : 's'} ago`;
}

function renderBranchRows(branches) {
  if (branches.length === 0) {
    return '<tr><td colspan="5" class="hint">No branches match.</td></tr>';
  }
  return branches.map((b) => `<tr>
    <td>
      <div class="strong">${esc(b.name)}
        ${b.isCurrent ? '<span class="pill pill-info">current</span>' : ''}
        ${b.isDefault ? '<span class="pill">main</span>' : ''}
        ${b.isRemote
          ? `<span class="pill">remote${b.remote ? ` (${esc(b.remote)})` : ''}</span>`
          : '<span class="pill pill-ok">local</span>'}</div>
      <div class="hint">${esc(b.lastCommitSubject)}</div>
    </td>
    <td>
      <div>${esc(b.lastCommitAuthor ?? 'unknown')}</div>
      ${b.lastCommitCommitter && b.lastCommitCommitter !== b.lastCommitAuthor
        ? `<div class="hint">committed by ${esc(b.lastCommitCommitter)}</div>` : ''}
    </td>
    <td class="nowrap muted" title="${b.lastCommitDate ? esc(new Date(b.lastCommitDate).toLocaleString()) : ''}">
      ${esc(timeAgo(b.lastCommitDate))}</td>
    <td class="mono muted" style="font-size:11.5px">${esc(b.sha ?? '')}</td>
    <td class="nowrap">
      ${b.isDefault ? '' : `<button class="btn btn-sm" data-compare-branch="${esc(b.name)}">Compare</button>`}
    </td>
  </tr>`).join('');
}

/**
 * The Branches tab: every branch as a row, with the person behind its latest
 * commit, and a Compare button that builds the flowchart and graph against the
 * main branch. No dropdowns - the whole list is on screen.
 */
async function loadBranches() {
  const pane = $('#git-branches');
  pane.innerHTML = '<p class="hint"><span class="spin-inline"></span> Loading branches...</p>';

  try {
    const info = state.git.info ?? await api('/git/info');
    const branches = state.git.branches.length ? state.git.branches : await api('/git/branches');
    state.git.branches = branches;

    const localCount = branches.filter((b) => !b.isRemote).length;
    const remoteCount = branches.length - localCount;

    pane.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3>${branches.length} branch(es)</h3>
            <p class="hint">
              ${localCount} local, ${remoteCount} only on the remote.
              Remote branches come from your last <code>git fetch</code>, so run
              <code>git fetch</code> in a terminal to pick up brand-new ones.
            </p>
          </div>
          <input class="input" id="branch-filter" placeholder="Filter branches..." style="max-width:280px">
        </div>
        <div class="table-wrap"><table class="table">
          <thead><tr><th>Branch</th><th>Last commit by</th><th>When</th><th>Commit</th><th></th></tr></thead>
          <tbody id="branch-rows">${renderBranchRows(branches)}</tbody></table></div>
        <p class="hint mt" id="branch-filter-note" hidden></p>
      </div>
      <div id="branch-detail"></div>`;

    // Filtering happens in the browser - the list is already loaded.
    $('#branch-filter').addEventListener('input', (event) => {
      const term = event.target.value.trim().toLowerCase();
      const matches = term ? branches.filter((b) => b.name.toLowerCase().includes(term)) : branches;
      $('#branch-rows').innerHTML = renderBranchRows(matches);
      const note = $('#branch-filter-note');
      note.hidden = !term;
      note.textContent = `${matches.length} of ${branches.length} branch(es) match "${event.target.value.trim()}".`;
    });

    // Rows are redrawn on every filter keystroke, so listen on the table body.
    $('#branch-rows').addEventListener('click', async (event) => {
      const button = event.target.closest('[data-compare-branch]');
      if (!button) return;
      const branch = button.dataset.compareBranch;
      const detail = $('#branch-detail');
      detail.innerHTML = `<p class="hint"><span class="spin-inline"></span> Comparing <code>${esc(branch)}</code> with <code>${esc(info.defaultBranch ?? 'the main branch')}</code>...</p>`;
      try {
        const result = await api(`/git/compare?branch=${encodeURIComponent(branch)}`);
        state.git.selectedPr = { ...result, localBranch: branch };
        renderPrDetail(result, detail);
        detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (err) {
        detail.innerHTML = `<div class="banner banner-error"><div>${esc(err.message)}</div></div>`;
      }
    });
  } catch (err) {
    pane.innerHTML = `<div class="banner banner-error"><div><strong>Could not list branches.</strong><br>${esc(err.message)}</div></div>`;
  }
}

/**
 * Branch <option> markup, split into "your branches" and "remote only" so a
 * long list stays navigable. `selected` is matched against the full name.
 */
function branchOptions(branches, selected = '') {
  const group = (label, list) => (list.length === 0 ? '' : `
    <optgroup label="${esc(label)} (${list.length})">
      ${list.map((b) => `<option value="${esc(b.name)}" ${b.name === selected ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
    </optgroup>`);

  return group('Your branches', branches.filter((b) => !b.isRemote))
       + group('On the remote only', branches.filter((b) => b.isRemote));
}

// --- Repository picker -----------------------------------------------------
// This panel looks at one repository at a time, and it does not have to be the
// folder the employees are working in.

/** Switch the panel to a repository and redraw everything below it. */
async function openRepo(folderPath) {
  try {
    await api('/git/repo', { method: 'POST', body: { path: folderPath } });
    state.git.scan = null;
    $('#git-repo-path').value = '';
    await loadGit();
    reloadActiveGitSubtab();
  } catch (err) {
    toast('Could not open that repository', err.message, 'error', 7000);
  }
}

function renderRepoPicker() {
  const selection = state.git.selection;
  const current = $('#git-repo-current');
  if (!selection) { current.textContent = 'Loading...'; return; }

  if (selection.followingWorkspace) {
    current.innerHTML = selection.workspacePath
      ? `Following the active workspace: <span class="mono">${esc(selection.workspacePath)}</span>`
      : 'No repository chosen, and no workspace is active. Enter a folder below.';
  } else {
    current.innerHTML = `<span class="mono">${esc(selection.selectedPath)}</span>`;
  }

  // "Follow workspace" only means something when a workspace exists and we are
  // not already following it.
  const followBtn = $('#btn-git-repo-follow');
  followBtn.hidden = selection.followingWorkspace || !selection.workspacePath;

  // Results of the most recent folder scan.
  const results = $('#git-repo-results');
  if (state.git.scan) {
    const { parent, repos } = state.git.scan;
    results.innerHTML = repos.length === 0
      ? `<p class="hint mt">No Git repositories found directly inside <span class="mono">${esc(parent)}</span>.</p>`
      : `<p class="hint mt">${repos.length} repositor${repos.length === 1 ? 'y' : 'ies'} inside <span class="mono">${esc(parent)}</span>:</p>
         <div class="repo-list">${repos.map((r) => `
           <span class="repo-chip">
             <button type="button" data-open-repo="${esc(r.path)}" title="${esc(r.path)}">${esc(r.name)}</button>
           </span>`).join('')}</div>`;
  } else {
    results.innerHTML = '';
  }

  // Recently used repositories.
  const recent = $('#git-repo-recent');
  const list = selection.recent ?? [];
  recent.innerHTML = list.length === 0 ? '' : `
    <p class="hint mt">Recently opened:</p>
    <div class="repo-list">${list.map((r) => {
      const isCurrent = !selection.followingWorkspace && r.path === selection.selectedPath;
      return `<span class="repo-chip ${isCurrent ? 'is-current' : ''}">
        <button type="button" data-open-repo="${esc(r.path)}" title="${esc(r.path)}">${esc(r.name)}</button>
        <button type="button" class="repo-chip-x" data-forget-repo="${esc(r.path)}" title="Remove from this list">&times;</button>
      </span>`;
    }).join('')}</div>`;
}

$('#btn-git-repo-open').addEventListener('click', () => {
  const value = $('#git-repo-path').value.trim();
  if (!value) { toast('No folder', 'Type the full path to a repository folder first.', 'info'); return; }
  openRepo(value);
});

$('#git-repo-path').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') { event.preventDefault(); $('#btn-git-repo-open').click(); }
});

$('#btn-git-repo-scan').addEventListener('click', async () => {
  const value = $('#git-repo-path').value.trim();
  if (!value) { toast('No folder', 'Type the folder that contains your projects, then Scan.', 'info'); return; }
  try {
    state.git.scan = await api('/git/repo/scan', { method: 'POST', body: { path: value } });
    renderRepoPicker();
  } catch (err) {
    toast('Scan failed', err.message, 'error');
  }
});

$('#btn-git-repo-follow').addEventListener('click', async () => {
  try {
    await api('/git/repo', { method: 'DELETE' });
    state.git.scan = null;
    await loadGit();
    reloadActiveGitSubtab();
  } catch (err) { toast('Could not switch', err.message, 'error'); }
});

// Chips are rebuilt on every render, so listen on the container instead.
$('#git-repo-picker').addEventListener('click', async (event) => {
  const open = event.target.closest('[data-open-repo]');
  if (open) { openRepo(open.dataset.openRepo); return; }

  const forget = event.target.closest('[data-forget-repo]');
  if (forget) {
    try {
      state.git.selection = await api('/git/repo/recent', {
        method: 'DELETE', body: { path: forget.dataset.forgetRepo },
      });
      renderRepoPicker();
    } catch (err) { toast('Could not update the list', err.message, 'error'); }
  }
});

function reloadActiveGitSubtab() {
  const active = $('.subtab.is-active')?.dataset.git;
  if (active === 'commits') loadCommits();
  if (active === 'changes') loadChanges();
  if (active === 'pr') loadPullRequests();
}

async function loadGit() {
  const pane = $('#git-overview');
  pane.innerHTML = '<p class="hint"><span class="spin-inline"></span> Reading repository...</p>';

  // Draw the picker first so it stays usable even when the repository fails.
  try {
    state.git.selection = await api('/git/repo');
    renderRepoPicker();
  } catch { /* the error below explains it */ }

  try {
    const [info, ghStatus] = await Promise.all([api('/git/info'), api('/git/gh-status')]);
    if (info.selection) { state.git.selection = info.selection; renderRepoPicker(); }
    state.git.info = info;
    state.git.ghStatus = ghStatus;

    if (!info.isRepo) {
      pane.innerHTML = `<div class="banner banner-warn"><div>
        <strong>Not a Git repository.</strong> ${esc(info.reason)}<br>
        Pick a folder that contains a <code>.git</code> folder using the Repository box above.
      </div></div>`;
      return;
    }

    const [status, branches] = await Promise.all([api('/git/status'), api('/git/branches')]);
    state.git.branches = branches;
    const localCount = branches.filter((b) => !b.isRemote).length;
    const remoteCount = branches.length - localCount;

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
        <p class="hint mt">
          ${localCount} local, ${remoteCount} only on the remote.
          Open the <strong>Branches</strong> tab to see the full list and compare any two.
        </p>
      </div>`;
  } catch (err) {
    pane.innerHTML = `<div class="banner banner-error"><div><strong>Could not read Git information.</strong><br>${esc(err.message)}</div></div>`;
  }
}

$('#btn-git-refresh').addEventListener('click', () => {
  loadGit();
  reloadActiveGitSubtab();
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
          <select class="input" id="commit-branch" style="max-width:280px">
            <option value="">Current branch</option>
            ${branchOptions(branches, selected)}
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
            <select class="input" id="cmp-base" style="max-width:220px">
              <option value="">(working tree)</option>
              ${branchOptions(branches, base)}
            </select>
            <span class="muted">vs</span>
            <select class="input" id="cmp-head" style="max-width:220px">
              ${branchOptions(branches, head)}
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

/**
 * The Pull Requests tab.
 *
 * GitHub does the paging, the filtering and the searching, so this tab costs
 * the same to open whether the repository has fifty pull requests or five
 * thousand - only the page you are looking at is ever fetched. Pages you have
 * already visited are remembered, so going back is instant.
 */
const prView = {
  state: 'open',
  search: '',
  perPage: 25,
  page: 1,
  // One cursor per page boundary: cursors[0] is undefined (the first page),
  // cursors[1] is the cursor that starts page 2, and so on.
  cursors: [undefined],
  counts: null,
  cache: new Map(),
  searchTimer: null,
  requestId: 0,
};

/** Forget everything - used when the repository or the filter changes. */
function resetPrView({ keepCounts = false } = {}) {
  prView.page = 1;
  prView.cursors = [undefined];
  prView.cache.clear();
  if (!keepCounts) prView.counts = null;
}

async function loadPullRequests() {
  const pane = $('#git-pr');
  pane.innerHTML = '<p class="hint"><span class="spin-inline"></span> Loading pull requests...</p>';

  try {
    // Always ask: a stale "not signed in" would send you to Settings for no
    // reason right after you signed in.
    const ghStatus = await api('/git/gh-status');
    state.git.ghStatus = ghStatus;
    const info = state.git.info ?? await api('/git/info');

    // Real pull requests live on GitHub, so this tab needs the GitHub CLI.
    if (!ghStatus.available || !ghStatus.authenticated) {
      pane.innerHTML = `
        <div class="panel">
          <h3>Pull requests need GitHub</h3>
          <p class="hint mt">${esc(ghStatus.message)}</p>
          ${ghStatus.available ? `
            <p class="mt">To see the pull requests for
              ${info.githubRepo ? `<strong>${esc(info.githubRepo.slug)}</strong>` : 'this repository'},
              open <strong>Settings</strong> and paste a GitHub token under <strong>GitHub</strong>.</p>
            <p class="mt"><button class="btn btn-primary" id="btn-pr-go-settings">Go to Settings</button></p>
            <p class="hint">One sign-in covers every repository your account can read - you will not
              have to do this again when you switch to another project.
              If you prefer a terminal, <span class="mono">gh auth login</span> does the same thing.</p>
          ` : `
            <p class="mt">Install the GitHub CLI from
              <span class="mono">https://cli.github.com</span>, then press
              <strong>Re-scan for installed tools</strong> in Settings.</p>
          `}
          <p class="hint mt">
            In the meantime the <strong>Branches</strong> tab compares any branch against
            <code>${esc(info.defaultBranch ?? 'the main branch')}</code> using local Git only,
            which gives you the same flowchart, graph and AI review.
          </p>
        </div>`;
      $('#btn-pr-go-settings')?.addEventListener('click', () => showView('settings'));
      return;
    }

    resetPrView();
    pane.innerHTML = `
      <div class="panel">
        <div class="panel-head">
          <div>
            <h3>Pull requests</h3>
            <p class="hint" id="pr-summary">${info.githubRepo ? esc(info.githubRepo.slug) : ''}</p>
          </div>
          <input class="input" id="pr-search" placeholder="Search, or use author:name" style="max-width:320px">
        </div>

        <div class="pr-filters" id="pr-filters">
          <button class="pr-filter is-active" data-pr-state="open">Open <span class="pill" data-count="open">-</span></button>
          <button class="pr-filter" data-pr-state="merged">Merged <span class="pill" data-count="merged">-</span></button>
          <button class="pr-filter" data-pr-state="closed">Closed <span class="pill" data-count="closed">-</span></button>
          <button class="pr-filter" data-pr-state="all">All <span class="pill" data-count="total">-</span></button>
        </div>

        <div class="pr-list" id="pr-list"></div>

        <div class="pr-pager" id="pr-pager" hidden>
          <button class="btn btn-sm" id="pr-prev">&larr; Newer</button>
          <span class="hint" id="pr-page-label"></span>
          <button class="btn btn-sm" id="pr-next">Older &rarr;</button>
          <select class="input" id="pr-per-page" style="max-width:130px">
            <option value="25">25 per page</option>
            <option value="50">50 per page</option>
          </select>
        </div>
      </div>
      <div id="pr-detail"></div>`;

    $('#pr-filters').addEventListener('click', (event) => {
      const button = event.target.closest('[data-pr-state]');
      if (!button || button.dataset.prState === prView.state) return;
      $$('#pr-filters .pr-filter').forEach((b) => b.classList.toggle('is-active', b === button));
      prView.state = button.dataset.prState;
      resetPrView({ keepCounts: true });
      fetchPrPage();
    });

    // Searching goes to GitHub, so wait for a pause in typing.
    $('#pr-search').addEventListener('input', (event) => {
      clearTimeout(prView.searchTimer);
      const value = event.target.value;
      prView.searchTimer = setTimeout(() => {
        prView.search = value.trim();
        resetPrView({ keepCounts: true });
        fetchPrPage();
      }, 450);
    });

    $('#pr-prev').addEventListener('click', () => {
      if (prView.page <= 1) return;
      prView.page -= 1;
      fetchPrPage();
    });
    $('#pr-next').addEventListener('click', () => {
      prView.page += 1;
      fetchPrPage();
    });
    $('#pr-per-page').addEventListener('change', (event) => {
      prView.perPage = Number(event.target.value);
      resetPrView({ keepCounts: true });
      fetchPrPage();
    });

    // Rows are redrawn on every page change, so listen on the container.
    $('#pr-list').addEventListener('click', async (event) => {
      const row = event.target.closest('[data-pr]');
      if (!row) return;
      const detail = $('#pr-detail');
      detail.innerHTML = '<p class="hint"><span class="spin-inline"></span> Loading pull request and building diagrams...</p>';
      try {
        const full = await api(`/git/pulls/${row.dataset.pr}`);
        state.git.selectedPr = full;
        renderPrDetail(full, detail);
        detail.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (err) {
        detail.innerHTML = `<div class="banner banner-error"><div>${esc(err.message)}</div></div>`;
      }
    });

    await fetchPrPage();
  } catch (err) {
    pane.innerHTML = `<div class="banner banner-error"><div>${esc(err.message)}</div></div>`;
  }
}

/** Fetch and draw whichever page prView currently points at. */
async function fetchPrPage() {
  const list = $('#pr-list');
  if (!list) return;

  const key = `${prView.state}|${prView.search}|${prView.perPage}|${prView.page}`;
  const cached = prView.cache.get(key);

  // Each request gets a number; a slow reply from an abandoned page is ignored.
  const requestId = ++prView.requestId;

  if (cached) {
    renderPrPage(cached);
    return;
  }

  list.innerHTML = '<p class="hint" style="padding:18px 2px"><span class="spin-inline"></span> Asking GitHub...</p>';

  const params = new URLSearchParams({
    state: prView.state,
    perPage: String(prView.perPage),
  });
  if (prView.search) params.set('search', prView.search);
  const after = prView.cursors[prView.page - 1];
  if (after) params.set('after', after);
  if (!prView.counts) params.set('withCounts', 'true');

  try {
    const result = await api(`/git/pulls?${params}`);
    if (requestId !== prView.requestId) return; // a newer request won

    if (result.available === false) {
      list.innerHTML = `<p class="hint" style="padding:18px 2px">${esc(result.reason ?? 'Pull requests are not available for this repository.')}</p>`;
      $('#pr-pager').hidden = true;
      return;
    }

    if (result.counts) prView.counts = result.counts;
    // Remember where the next page starts.
    if (result.pageInfo?.endCursor) prView.cursors[prView.page] = result.pageInfo.endCursor;

    prView.cache.set(key, result);
    renderPrPage(result);
  } catch (err) {
    if (requestId !== prView.requestId) return;
    list.innerHTML = `<div class="banner banner-error"><div>${esc(err.message)}</div></div>`;
    $('#pr-pager').hidden = true;
  }
}

function renderPrPage(result) {
  $('#pr-list').innerHTML = renderPrList(result.pullRequests, prView.state, prView.search);

  const counts = prView.counts;
  if (counts) {
    for (const [name, value] of Object.entries(counts)) {
      const pill = document.querySelector(`#pr-filters [data-count="${name}"]`);
      if (pill) pill.textContent = value;
    }
  }

  const matching = result.matching ?? result.pullRequests.length;
  const firstOnPage = (prView.page - 1) * prView.perPage + 1;
  const lastOnPage = firstOnPage + result.pullRequests.length - 1;

  const summary = $('#pr-summary');
  if (summary) {
    const slug = state.git.info?.githubRepo?.slug;
    summary.innerHTML = [
      slug ? esc(slug) : '',
      matching === 0
        ? 'nothing matches'
        : `showing ${firstOnPage}-${lastOnPage} of ${matching}${prView.search ? ' matching' : ''}`,
    ].filter(Boolean).join(' &middot; ');
  }

  const pager = $('#pr-pager');
  const hasNext = result.pageInfo?.hasNextPage ?? false;
  // Hide the pager entirely when everything fits on one page.
  pager.hidden = prView.page === 1 && !hasNext;
  $('#pr-prev').disabled = prView.page <= 1;
  $('#pr-next').disabled = !hasNext;
  $('#pr-page-label').textContent = `Page ${prView.page}`;
}

/** One row per pull request, laid out like the GitHub list. */
function renderPrList(prs, activeState, term) {
  if (prs.length === 0) {
    return `<p class="hint" style="padding:18px 2px">
      No ${activeState === 'all' ? '' : activeState} pull requests${term ? ` match <strong>${esc(term)}</strong>` : ''}.
      ${term ? 'GitHub search qualifiers work here too, for example <code>author:your-username</code>.' : ''}
    </p>`;
  }

  return prs.map((pr) => {
    const opened = pr.state === 'MERGED'
      ? `merged ${timeAgo(pr.mergedAt ?? pr.updatedAt)}`
      : pr.state === 'CLOSED'
        ? `closed ${timeAgo(pr.closedAt ?? pr.updatedAt)}`
        : `opened ${timeAgo(pr.createdAt)}`;

    const checks = pr.checks
      ? (pr.checks.failed > 0
          ? `<span class="pr-checks is-bad" title="${pr.checks.failed} check(s) failing">&#10007; ${pr.checks.passed}/${pr.checks.total}</span>`
          : pr.checks.running > 0
            ? `<span class="pr-checks" title="${pr.checks.running} check(s) running">&#9679; ${pr.checks.passed}/${pr.checks.total}</span>`
            : `<span class="pr-checks is-ok" title="all checks passed">&#10003; ${pr.checks.passed}/${pr.checks.total}</span>`)
      : '';

    return `<div class="pr-row" data-pr="${pr.number}" role="button" tabindex="0">
      <div class="pr-icon pr-${pr.state.toLowerCase()}${pr.isDraft ? ' pr-draft' : ''}" title="${esc(pr.isDraft ? 'draft' : pr.state.toLowerCase())}"></div>
      <div class="pr-main">
        <div class="pr-title">
          ${esc(pr.title)}
          ${pr.isDraft ? '<span class="pill">draft</span>' : ''}
          ${(pr.labels ?? []).slice(0, 4).map((l) => `<span class="pr-label">${esc(l.name)}</span>`).join('')}
        </div>
        <div class="pr-meta">
          #${pr.number} &middot; ${esc(pr.author?.login ?? 'unknown')} ${esc(opened)}
          &middot; <span class="mono">${esc(pr.headRefName)} &rarr; ${esc(pr.baseRefName)}</span>
          ${(pr.assignees ?? []).length ? `&middot; assigned to ${(pr.assignees).map((a) => esc(a.login)).join(', ')}` : ''}
        </div>
      </div>
      <div class="pr-side">
        ${reviewPill(pr.reviewDecision)}
        ${checks}
        <span class="hint nowrap">
          <span style="color:var(--done)">+${pr.additions ?? 0}</span>
          <span style="color:var(--error)">-${pr.deletions ?? 0}</span>
          &middot; ${pr.changedFiles ?? 0} file(s)
        </span>
      </div>
    </div>`;
  }).join('');
}

function reviewPill(decision) {
  if (decision === 'APPROVED') return '<span class="pill pill-ok">approved</span>';
  if (decision === 'CHANGES_REQUESTED') return '<span class="pill pill-bad">changes requested</span>';
  if (decision === 'REVIEW_REQUIRED') return '<span class="pill pill-warn">review needed</span>';
  return '<span class="pill">no review</span>';
}

/**
 * Rebuild the key the server stamps on a review message.
 *
 * It has to match `subject.key` in the review route exactly, because that is
 * what ties "the reviews of this change" to "the pull request on screen". If
 * the two ever drifted apart the room would simply look empty, so both are
 * built from the same three facts: the repository, and the two branch names
 * or the pull request number.
 */
function reviewSubjectKey(result) {
  const info = state.git.info ?? {};
  const repo = info.githubRepo?.slug ?? info.path;
  const pr = result.pullRequest;
  return result.isLocalComparison
    ? `branch:${info.path}:${pr.headRefName}..${pr.baseRefName}`
    : `pr:${repo}#${pr.number}`;
}

/**
 * Open the room that holds every AI review of this one change, and show it in
 * the middle panel. It exists before anyone has reviewed anything, so the
 * room can explain that rather than showing another conversation's messages.
 */
function openReviewRoom(result) {
  const pr = result.pullRequest;
  const label = result.isLocalComparison
    ? `${pr.headRefName} into ${pr.baseRefName}`
    : `#${pr.number} ${pr.title}`;
  const now = new Date().toISOString();

  state.prRoom = {
    id: `review:${reviewSubjectKey(result)}`,
    kind: 'review',
    title: `Review · ${label}`,
    subtitle: 'No reviews yet',
    emptyText: 'No employee has reviewed this change yet. Pick a reviewer under the diagrams '
      + 'and press Request review. Ask several, and their verdicts stack up here side by side.',
    runIds: new Set(),
    messages: [],
    startedAt: now,
    updatedAt: now,
  };
  selectRoom(state.prRoom.id);
}

/** The PR detail view: summary, the mandatory flowchart, the graph, and files. */
function renderPrDetail(result, container) {
  const pr = result.pullRequest;
  const isLocal = result.isLocalComparison;
  openReviewRoom(result);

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
          <p class="hint">Every verdict lands in this change's room, in the middle of the screen.</p></div>
        <div class="head-actions">
          <select class="input" id="pr-reviewer" style="max-width:260px">${employeeOptions('', { includeBlank: true, blankLabel: 'Choose a reviewer...' })}</select>
          <button class="btn btn-primary" id="btn-pr-review">Request review</button>
        </div>
      </div>
      <p class="hint">Reviews run one at a time. Ask several employees in turn - they each read the same
        diff independently, and their verdicts stack up in the room so you can compare them.</p>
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
      toast('Review started', 'The verdict appears in this pull request\'s room.', 'ok', 4000);
    } catch (err) {
      toast('Could not start review', err.message, 'error');
    }
  });
}

/** The AI Review tab collects every review message produced so far. */
/**
 * The AI Review tab.
 *
 * Reviews are grouped by WHAT they reviewed, not just lumped together: two
 * employees who read pull request #1226 belong side by side, but a review of
 * a different pull request is a separate group. Without this, "compare the
 * verdicts" would quietly compare opinions on two unrelated changes.
 */
function renderReviewPane() {
  const pane = $('#git-review');
  const reviews = state.messages.filter((m) => m.role === 'review' && m.status === 'completed');

  if (reviews.length === 0) {
    pane.innerHTML = `<div class="empty"><h3>No AI reviews yet</h3>
      <p>Open a pull request on the <strong>Pull Requests</strong> tab, or a branch on the
      <strong>Branches</strong> tab, and click <strong>Request review</strong>.
      Ask several employees, then compare them here.</p></div>`;
    return;
  }

  // Group by subject, newest subject first. Reviews recorded before subjects
  // existed fall into one "not recorded" group rather than disappearing.
  const groups = new Map();
  for (const review of reviews) {
    const subject = review.meta?.reviewSubject ?? null;
    const key = subject?.key ?? 'unknown';
    if (!groups.has(key)) groups.set(key, { subject, items: [] });
    groups.get(key).items.push(review);
  }
  const ordered = [...groups.values()].sort((a, b) => (
    new Date(b.items[b.items.length - 1].at) - new Date(a.items[a.items.length - 1].at)
  ));

  pane.innerHTML = ordered.map(({ subject, items }) => {
    const heading = subject
      ? `${subject.kind === 'pull-request' ? 'Pull request' : 'Branch'} &middot; ${esc(subject.label)}`
      : 'Subject not recorded';

    const detail = subject
      ? [
          subject.repo ? esc(subject.repo) : esc(subject.repoPath ?? ''),
          `<span class="mono">${esc(subject.head)} &rarr; ${esc(subject.base)}</span>`,
          subject.url ? `<a href="${esc(subject.url)}" target="_blank" rel="noopener">open on GitHub</a>` : '',
        ].filter(Boolean).join(' &middot; ')
      : 'This review was produced before reviews recorded their subject. '
        + 'Request it again to have it linked.';

    return `
      <div class="panel mb">
        <div class="panel-head">
          <div>
            <h3>${heading}</h3>
            <p class="hint">${detail}</p>
          </div>
          ${subject ? `<button class="btn btn-sm" data-open-review-room="review:${esc(subject.key)}">Open the room</button>` : ''}
        </div>
        <p class="hint">${items.length === 1
          ? 'One review so far. Ask another employee to compare verdicts.'
          : `${items.length} employees read this same change independently.`}</p>
      </div>
      <div class="two-col mb">
        ${items.map((review) => `
          <div class="panel">
            <div class="panel-head">
              <div>
                <h3>${esc(review.from)}</h3>
                <p class="hint">${esc(review.meta?.employeeRole ?? '')} &middot;
                  ${esc(review.meta?.providerLabel ?? '')} &middot;
                  <span class="mono">${esc(review.meta?.model ?? '')}</span></p>
              </div>
              <span class="msg-time">${esc(timeOf(review.at))}</span>
            </div>
            <div class="msg-body" style="padding:0">${renderMarkdown(review.text)}</div>
          </div>`).join('')}
      </div>`;
  }).join('');

  renderDiagrams(pane);
}

$('#git-review').addEventListener('click', (event) => {
  const button = event.target.closest('[data-open-review-room]');
  if (button) selectRoom(button.dataset.openReviewRoom);
});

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
  renderRunChip();
}

async function boot() {
  try {
    await loadStatus();
    await Promise.all([refreshEmployees(), loadWorkspaces(), refreshWorkflows()]);

    const existing = await api('/messages');
    state.messages = existing.messages;
    state.run = existing.run;
    renderRoom();
    renderHistory();
    renderRunStrip();
    renderRunChip();

    const requested = viewFromHash();
    if (requested) showView(requested);
    const requestedRoom = roomFromHash();
    if (requestedRoom) selectRoom(requestedRoom);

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
