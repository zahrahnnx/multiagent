/**
 * The provider registry.
 *
 * ===========================================================================
 * HOW TO ADD A NEW AI PROVIDER LATER
 * ===========================================================================
 * You only ever touch this file plus one new file - nothing else in the app
 * needs to change, because every other part talks to providers through the
 * small interface described below.
 *
 * A) If the new provider speaks the OpenAI API format (most do - Groq,
 *    Together, Ollama, vLLM, Azure OpenAI, DeepSeek...):
 *
 *    1. Add its defaults to DEFAULTS.settings.providers in src/config/store.js:
 *         groq: {
 *           id: 'groq', label: 'Groq', kind: 'openai-compatible',
 *           enabled: true, baseUrl: 'https://api.groq.com/openai/v1',
 *           timeoutMs: 600000, apiKeyEnvVar: 'GROQ_API_KEY',
 *         }
 *    2. Add one line to the `registry` object below:
 *         groq: openaiCompatible.createProvider({ id: 'groq', label: 'Groq' }),
 *    3. Add GROQ_API_KEY to .env.example.
 *    Done. Model lists, streaming, settings UI and connection testing all work.
 *
 * B) If it is a command-line tool or something unusual, create
 *    src/providers/yourProvider.js exporting this interface:
 *
 *      export const id = 'yourProvider';
 *      export const label = 'Your Provider';
 *      export const kind = 'cli';                // or 'openai-compatible'
 *      export const supportsStreaming = true;
 *      export const supportsImageGeneration = false;
 *      export async function listModels(providerSettings)
 *            -> { source, models: [{ id, label }], error? }
 *      export async function testConnection(providerSettings)
 *            -> { ok, message }
 *      export async function run({ prompt, messages, model, cwd, onDelta,
 *                                  onNote, providerSettings, expectImages,
 *                                  runId, stepLabel })
 *            -> { text, raw, images: [] }
 *
 *    Then register it below. The dashboard will pick it up automatically.
 * ===========================================================================
 */
import * as claudeCode from './claudeCode.js';
import * as codex from './codex.js';
import * as openaiCompatible from './openaiCompatible.js';
import * as store from '../config/store.js';

/** Every provider the app knows about, keyed by id. */
const registry = {
  claude: claudeCode,
  codex,
  lmstudio: openaiCompatible.createProvider({ id: 'lmstudio', label: 'LM Studio' }),
  openrouter: openaiCompatible.createProvider({ id: 'openrouter', label: 'OpenRouter' }),
};

export function getProvider(providerId) {
  const provider = registry[providerId];
  if (!provider) {
    throw Object.assign(
      new Error(`Unknown provider "${providerId}". Known providers: ${Object.keys(registry).join(', ')}`),
      { statusCode: 400 },
    );
  }
  return provider;
}

export function listProviderIds() {
  return Object.keys(registry);
}

/** Read the saved configuration for one provider. */
export async function getProviderSettings(providerId) {
  const settings = await store.get('settings');
  const config = settings.providers[providerId];
  if (!config) {
    throw Object.assign(new Error(`No settings found for provider "${providerId}".`), { statusCode: 400 });
  }
  return config;
}

/**
 * Describe every provider for the dashboard.
 * Deliberately returns only safe fields - no API keys, ever. For key-based
 * providers we return a boolean `keyConfigured` instead of the key itself.
 */
export async function describeProviders() {
  const settings = await store.get('settings');
  return Object.entries(registry).map(([providerId, provider]) => {
    const config = settings.providers[providerId] ?? {};
    const keyRequired = Boolean(config.apiKeyEnvVar);
    return {
      id: providerId,
      label: provider.label ?? config.label ?? providerId,
      kind: provider.kind,
      enabled: config.enabled !== false,
      supportsStreaming: provider.supportsStreaming ?? false,
      supportsImageGeneration: provider.supportsImageGeneration ?? false,
      // CLI providers
      executablePath: config.executablePath ?? null,
      version: config.version ?? null,
      available: config.available ?? null,
      sandbox: config.sandbox ?? null,
      // HTTP providers
      baseUrl: config.baseUrl ?? null,
      timeoutMs: config.timeoutMs ?? 600000,
      keyRequired,
      keyEnvVar: config.apiKeyEnvVar ?? null,
      // Never the key - only whether one is present.
      keyConfigured: keyRequired ? Boolean(process.env[config.apiKeyEnvVar]?.trim()) : true,
    };
  });
}

/**
 * Update a provider's editable settings.
 * An allow-list is used so the browser can never inject an API key or any other
 * unexpected field into the saved settings file.
 */
const EDITABLE_FIELDS = new Set(['enabled', 'baseUrl', 'executablePath', 'timeoutMs', 'sandbox']);

export async function updateProviderSettings(providerId, patch) {
  getProvider(providerId); // throws if unknown
  const cleaned = {};

  for (const [key, value] of Object.entries(patch ?? {})) {
    if (!EDITABLE_FIELDS.has(key)) continue;

    if (key === 'timeoutMs') {
      const ms = Number(value);
      // Between 10 seconds and 10 minutes. 10 minutes is the documented maximum
      // for a single step, so we refuse anything longer.
      if (!Number.isFinite(ms) || ms < 10000 || ms > 600000) {
        throw Object.assign(
          new Error('Timeout must be between 10000 and 600000 milliseconds (10 seconds to 10 minutes).'),
          { statusCode: 400 },
        );
      }
      cleaned.timeoutMs = Math.round(ms);
      continue;
    }

    if (key === 'sandbox') {
      // Security: "danger-full-access" is never accepted from the UI.
      if (!['read-only', 'workspace-write'].includes(value)) {
        throw Object.assign(
          new Error(
            'Sandbox must be "read-only" or "workspace-write". ' +
            'Options that disable the sandbox are not available in this application.',
          ),
          { statusCode: 400 },
        );
      }
      cleaned.sandbox = value;
      continue;
    }

    if (key === 'baseUrl') {
      const url = String(value ?? '').trim();
      if (url) {
        try {
          const parsed = new URL(url);
          if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol');
        } catch {
          throw Object.assign(
            new Error(`"${url}" is not a valid http:// or https:// address.`),
            { statusCode: 400 },
          );
        }
      }
      cleaned.baseUrl = url;
      continue;
    }

    cleaned[key] = value;
  }

  await store.update('settings', (settings) => {
    Object.assign(settings.providers[providerId], cleaned);
  });

  return (await describeProviders()).find((p) => p.id === providerId);
}

/** Get the model list for one provider. */
export async function listModels(providerId) {
  const provider = getProvider(providerId);
  const config = await getProviderSettings(providerId);
  if (!provider.listModels) return { source: 'none', models: [] };
  return provider.listModels(config);
}

/** Test one provider's connection. */
export async function testConnection(providerId) {
  const provider = getProvider(providerId);
  const config = await getProviderSettings(providerId);
  if (!provider.testConnection) return { ok: false, message: 'This provider has no connection test.' };
  return provider.testConnection(config);
}
