import type { Env, KeyLease, KeyReportInput } from '../types.ts';

function keyPoolStub(env: Env): DurableObjectStub {
  const id = env.KEY_POOL.idFromName('global-gemini-key-pool');
  return env.KEY_POOL.get(id);
}

export async function leaseApiKey(env: Env, excludeHashes: string[] = []): Promise<KeyLease> {
  const res = await keyPoolStub(env).fetch('https://key-pool/lease', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ excludeHashes }),
  });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error || `KeyPool lease failed (${res.status})`);
  }
  return (await res.json()) as KeyLease;
}

async function reportApiKeyOutcome(env: Env, report: KeyReportInput): Promise<void> {
  try {
    const response = await keyPoolStub(env).fetch('https://key-pool/report', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(report),
    });
    if (!response.ok) console.warn('Gemini key outcome report failed', response.status);
  } catch {
    console.warn('Gemini key outcome report could not reach the key pool');
  }
}

function parseRetryAfter(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const num = Number.parseFloat(headerValue);
  if (Number.isFinite(num) && num > 0) return num;
  const dateMs = Date.parse(headerValue);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, (dateMs - Date.now()) / 1000);
  }
  return undefined;
}

export interface GeminiApiCallOptions {
  /** Path relative to GEMINI_API_BASE, e.g. "/models/gemini-2.5-flash:generateContent" or "/decisions". */
  path: string;
  body: unknown;
  maxAttempts?: number;
  overrideApiKey?: string;
  ctx?: ExecutionContext;
}

export interface GeminiCallOptions {
  model: string;
  action: 'generateContent' | 'streamGenerateContent';
  body: unknown;
  streamSse?: boolean;
  maxAttempts?: number;
  overrideApiKey?: string;
  ctx?: ExecutionContext;
}

/**
 * Calls any Google Gemini REST endpoint with automatic KeyPool rotation and retry on 429/5xx.
 */
export async function callGeminiApi(env: Env, opts: GeminiApiCallOptions): Promise<Response> {
  const base = (env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const cleanPath = opts.path.startsWith('/') ? opts.path : `/${opts.path}`;
  const targetUrl = `${base}${cleanPath}`;

  if (opts.overrideApiKey) {
    return fetch(targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': opts.overrideApiKey,
      },
      body: JSON.stringify(opts.body),
    });
  }

  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  const triedHashes: string[] = [];
  let lastResponse: Response | null = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let lease: KeyLease;
    try {
      lease = await leaseApiKey(env, triedHashes);
    } catch (error) {
      if (lastResponse) return lastResponse;
      throw error;
    }
    triedHashes.push(lease.keyHash);

    const upstream = await fetch(targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': lease.key,
      },
      body: JSON.stringify(opts.body),
    });

    if (upstream.ok) {
      if (lease.successResetErrorCount !== undefined) {
        const reportPromise = reportApiKeyOutcome(env, {
          keyHash: lease.keyHash,
          status: upstream.status,
          successResetErrorCount: lease.successResetErrorCount,
        });
        if (opts.ctx) {
          opts.ctx.waitUntil(reportPromise);
        } else {
          await reportPromise;
        }
      }
      return upstream;
    }

    const retryAfter = parseRetryAfter(upstream.headers.get('retry-after'));
    let errorBody: unknown = null;
    const rawText = await upstream.text().catch(() => '');
    try {
      errorBody = JSON.parse(rawText);
    } catch {
      errorBody = rawText;
    }

    // A retry must see the updated bucket cooldown before leasing another key.
    await reportApiKeyOutcome(env, {
      keyHash: lease.keyHash, status: upstream.status, retryAfterSeconds: retryAfter, errorPayload: errorBody,
    });

    lastResponse = new Response(rawText, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
      },
    });

    // Retry on rate limit, depleted billing key, or transient upstream 5xx with another key.
    const errorText = JSON.stringify(errorBody ?? '');
    const payloadQpsBlocked = upstream.status === 429 && /identical or near-identical/i.test(errorText);
    const quotaBlocked =
      upstream.status === 429 ||
      upstream.status === 402 ||
      /prepayment credits|credits are depleted|billing/i.test(errorText);
    if (!quotaBlocked && upstream.status < 500) {
      return lastResponse;
    }

    // Gemini Decision's duplicate-payload QPS guard resets within a second;
    // immediate retries only burn more keys, so wait before trying again.
    if (payloadQpsBlocked && attempt < maxAttempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
  }

  return lastResponse ?? new Response('Upstream Gemini request failed', { status: 502 });
}

/**
 * Calls model-scoped Gemini generateContent / streamGenerateContent endpoints.
 */
export async function callGeminiUpstream(env: Env, opts: GeminiCallOptions): Promise<Response> {
  const cleanModel = opts.model.replace(/^models\//i, '');
  const query = opts.action === 'streamGenerateContent' && opts.streamSse !== false ? '?alt=sse' : '';
  return callGeminiApi(env, {
    path: `/models/${encodeURIComponent(cleanModel)}:${opts.action}${query}`,
    body: opts.body,
    maxAttempts: opts.maxAttempts,
    overrideApiKey: opts.overrideApiKey,
    ctx: opts.ctx,
  });
}

/**
 * Calls the Gemini Decisions API (POST /v1beta/decisions) for gemini-decision-1/2 models.
 */
export async function callGeminiDecisionsApi(
  env: Env,
  opts: { body: unknown; maxAttempts?: number; overrideApiKey?: string; ctx?: ExecutionContext },
): Promise<Response> {
  return callGeminiApi(env, {
    path: '/decisions',
    body: opts.body,
    maxAttempts: opts.maxAttempts,
    overrideApiKey: opts.overrideApiKey,
    ctx: opts.ctx,
  });
}

export async function listGeminiModels(env: Env, overrideApiKey?: string): Promise<Response> {
  const base = (env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const apiKey = overrideApiKey || (await leaseApiKey(env)).key;
  const res = await fetch(`${base}/models?pageSize=100`, {
    headers: { 'x-goog-api-key': apiKey },
  });
  return new Response(res.body, {
    status: res.status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
    },
  });
}
