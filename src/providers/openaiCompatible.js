/**
 * Connector for any server that speaks the OpenAI API format.
 * Used by LM Studio (local) and OpenRouter (cloud), and by any future provider
 * that offers /v1/models and /v1/chat/completions.
 *
 * Features:
 *   * Models are fetched live from GET  {baseUrl}/models
 *   * Chat runs through POST {baseUrl}/chat/completions with "stream": true
 *   * The base URL is editable in Settings
 *   * There is a Test Connection button
 *
 * API KEY HANDLING:
 *   The key is read ONLY from the named environment variable (loaded from the
 *   project's .env file). It is never written to settings.json, never logged,
 *   never included in an error message, and never sent to the browser.
 */
import { DEFAULT_TIMEOUT_MS } from './runner.js';
import * as bus from '../services/bus.js';

export const kind = 'openai-compatible';
export const supportsStreaming = true;
export const supportsImageGeneration = false;

/** Remove a trailing slash so we can safely append paths. */
function normaliseBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

/**
 * Build request headers. Returns null for the key when it is absent so the
 * caller can give a clear "not configured" message.
 */
function buildHeaders(providerSettings) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    Accept: 'application/json',
  };
  const envVar = providerSettings.apiKeyEnvVar;
  let hasKey = true;

  if (envVar) {
    const key = process.env[envVar]?.trim();
    if (!key) {
      hasKey = false;
    } else {
      headers.Authorization = `Bearer ${key}`;
    }
  } else {
    // LM Studio's local server ignores the value but wants the header present.
    headers.Authorization = 'Bearer lm-studio';
  }

  if (providerSettings.id === 'openrouter') {
    // OpenRouter asks clients to identify themselves. These are not secrets.
    headers['HTTP-Referer'] = 'http://localhost';
    headers['X-Title'] = 'My Team';
  }
  return { headers, hasKey };
}

/**
 * Turn a network or HTTP failure into something a beginner can act on.
 * Carefully written so an API key can never leak into the text.
 */
function friendlyError(providerSettings, err, status, body) {
  const isLocal = /127\.0\.0\.1|localhost/i.test(providerSettings.baseUrl || '');

  // Could not reach the server at all.
  if (!status) {
    const code = err?.cause?.code ?? err?.code ?? '';
    if (isLocal && (code === 'ECONNREFUSED' || /fetch failed/i.test(err?.message ?? ''))) {
      // The exact wording the specification asks for.
      return 'Please start your local LM Studio server.';
    }
    return `Could not reach ${providerSettings.label} at ${providerSettings.baseUrl} (${code || err?.message || 'network error'}).`;
  }

  // Pull the provider's own message out of the error body - this is what
  // carries real rate-limit and usage-limit text from OpenRouter.
  let providerMessage = '';
  try {
    const parsed = typeof body === 'string' ? JSON.parse(body) : body;
    providerMessage = parsed?.error?.message ?? parsed?.message ?? '';
    if (parsed?.error?.metadata?.raw) providerMessage += ` ${parsed.error.metadata.raw}`;
  } catch {
    providerMessage = typeof body === 'string' ? body.slice(0, 600) : '';
  }

  if (status === 401 || status === 403) {
    const envVar = providerSettings.apiKeyEnvVar;
    return (
      `${providerSettings.label} rejected the request (HTTP ${status}). ` +
      (envVar
        ? `Check that ${envVar} in your .env file holds a valid key, then restart the app. `
        : '') +
      (providerMessage ? `Provider said: ${providerMessage}` : '')
    );
  }
  if (status === 402) {
    return `${providerSettings.label}: out of credit (HTTP 402). ${providerMessage}`;
  }
  if (status === 429) {
    // Show the real limit message, as required.
    return `${providerSettings.label} rate limit / usage limit reached (HTTP 429). ${providerMessage || 'No further detail was returned.'}`;
  }
  if (status === 404 && isLocal) {
    return (
      `${providerSettings.label} returned HTTP 404. The server is running but the model may not be loaded. ` +
      `Open LM Studio, load a chat model, and try again. ${providerMessage}`
    );
  }
  return `${providerSettings.label} returned HTTP ${status}. ${providerMessage || 'No detail was returned.'}`;
}

/** Fetch with an overall time limit. */
async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** Retrieve the live model list from the provider's /models endpoint. */
export async function listModels(providerSettings) {
  const base = normaliseBase(providerSettings.baseUrl);
  if (!base) return { source: 'unconfigured', models: [], error: 'No base URL is set for this provider.' };

  const { headers, hasKey } = buildHeaders(providerSettings);
  if (!hasKey) {
    return {
      source: 'unconfigured',
      models: [],
      error:
        `${providerSettings.label} has no API key yet. Put your key in the project's .env file as ` +
        `${providerSettings.apiKeyEnvVar}=your-key and restart the app.`,
    };
  }

  const url = `${base}/models`;
  try {
    const response = await fetchWithTimeout(url, { headers }, 25000);
    const text = await response.text();
    if (!response.ok) {
      return { source: url, models: [], error: friendlyError(providerSettings, null, response.status, text) };
    }
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed.data) ? parsed.data : Array.isArray(parsed) ? parsed : [];

    const models = list
      .map((m) => {
        const modelId = m.id ?? m.name;
        if (!modelId) return null;
        // OpenRouter includes pricing; showing it helps you choose.
        let suffix = '';
        if (m.pricing?.prompt !== undefined) {
          const inPrice = Number(m.pricing.prompt) * 1_000_000;
          const outPrice = Number(m.pricing.completion ?? 0) * 1_000_000;
          if (Number.isFinite(inPrice)) {
            suffix = inPrice === 0 && outPrice === 0
              ? '  (free)'
              : `  ($${inPrice.toFixed(2)}/$${outPrice.toFixed(2)} per 1M)`;
          }
        }
        return {
          id: modelId,
          label: `${modelId}${suffix}`,
          description: m.description ? String(m.description).slice(0, 180) : null,
        };
      })
      .filter(Boolean)
      .sort((a, b) => a.id.localeCompare(b.id));

    return { source: url, models };
  } catch (err) {
    return { source: url, models: [], error: friendlyError(providerSettings, err) };
  }
}

export async function testConnection(providerSettings) {
  const result = await listModels(providerSettings);
  if (result.error) return { ok: false, message: result.error };
  if (result.models.length === 0) {
    const isLocal = /127\.0\.0\.1|localhost/i.test(providerSettings.baseUrl || '');
    return {
      ok: false,
      message: isLocal
        ? 'The LM Studio server replied, but no models are loaded. Open LM Studio, download a chat model, and load it.'
        : 'The provider replied but listed no models.',
    };
  }
  return { ok: true, message: `Connected. ${result.models.length} model(s) available.` };
}

/**
 * Send a chat request and stream the reply.
 *
 * @param {Array} task.messages  Full conversation in OpenAI format. Passing the
 *                               whole history is essential, because each call is
 *                               stateless and remembers nothing by itself.
 */
export async function run({ prompt, messages, model, onDelta, providerSettings = {} }) {
  const base = normaliseBase(providerSettings.baseUrl);
  if (!base) throw new Error(`No base URL is configured for ${providerSettings.label}.`);
  if (!model || !model.trim()) {
    throw new Error(`No model is selected for this ${providerSettings.label} employee.`);
  }

  const { headers, hasKey } = buildHeaders(providerSettings);
  if (!hasKey) {
    throw new Error(
      `${providerSettings.label} has no API key. Add ${providerSettings.apiKeyEnvVar}=your-key to the ` +
      `project's .env file and restart the app. (Your key is only ever read from .env.)`,
    );
  }

  const timeoutMs = providerSettings.timeoutMs || DEFAULT_TIMEOUT_MS;
  const body = {
    model: model.trim(),
    messages: messages ?? [{ role: 'user', content: prompt }],
    stream: true,
  };

  const url = `${base}/chat/completions`;
  let response;
  try {
    response = await fetchWithTimeout(
      url,
      { method: 'POST', headers, body: JSON.stringify(body) },
      timeoutMs,
    );
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(
        `${providerSettings.label} did not reply within ${Math.round(timeoutMs / 60000)} minutes and the request was cancelled.`,
      );
    }
    throw new Error(friendlyError(providerSettings, err));
  }

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(friendlyError(providerSettings, null, response.status, text));
  }

  // Read the server-sent-event stream.
  let full = '';
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  const reader = response.body?.getReader();

  if (!reader) {
    // No streaming support - read the whole body instead.
    const text = await response.text();
    const parsed = JSON.parse(text);
    full = parsed.choices?.[0]?.message?.content ?? '';
    onDelta?.(full);
    return { text: full.trim(), raw: text, images: [] };
  }

  try {
    while (true) {
      if (bus.isStopRequested()) {
        await reader.cancel().catch(() => {});
        throw new Error('Stopped because you pressed Stop Execution.');
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const event = JSON.parse(payload);
          if (event.error) {
            throw new Error(
              friendlyError(providerSettings, null, response.status || 500, JSON.stringify(event)),
            );
          }
          const delta = event.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) {
            full += delta;
            onDelta?.(delta);
          }
        } catch (err) {
          if (err.message?.includes(providerSettings.label)) throw err;
          // Otherwise it was an unparseable keep-alive line; ignore it.
        }
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  if (!full.trim()) {
    throw new Error(
      `${providerSettings.label} returned an empty reply. ` +
      `Check that the model "${model}" is loaded and able to chat.`,
    );
  }
  return { text: full.trim(), raw: null, images: [] };
}

/** Factory so LM Studio and OpenRouter share this one implementation. */
export function createProvider({ id, label }) {
  return {
    id,
    label,
    kind,
    supportsStreaming,
    supportsImageGeneration,
    listModels,
    testConnection,
    run,
  };
}
