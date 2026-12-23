import { callGeminiDecisionsApi, callGeminiUpstream } from '../providers/gemini.ts';
import type { DecisionRequest, Env } from '../types.ts';

const DECISION_ALIAS_RE = /^(?:gemini[-_.]?)?decision$/i;
const NATIVE_DECISION_REQUEST_RE = /^(?:gemini[-_.]?)?decision[-_.]?(\d+)$/i;
const NATIVE_DECISION_MODEL_RE = /^gemini-decision-\d+$/i;

function cleanModelId(model: string | undefined): string {
  return (typeof model === 'string' ? model : '').trim().replace(/^models\//i, '');
}

/**
 * Maps friendly aliases (`decision2`, `decision-2`, `gemini-decision-2`) to the
 * official Gemini Decisions API model ID (`gemini-decision-2`).
 * Returns null when the requested model is not a native decision model.
 */
export function nativeDecisionModelId(requestedModel: string | undefined): string | null {
  const clean = cleanModelId(requestedModel);
  if (!clean) return null;
  const match = clean.match(NATIVE_DECISION_REQUEST_RE);
  return match ? `gemini-decision-${match[1]}` : null;
}

export function isNativeDecisionModel(model: string | undefined): boolean {
  return NATIVE_DECISION_MODEL_RE.test(cleanModelId(model));
}

export function resolveDecisionModelId(requestedModel: string | undefined, env: Env): string {
  const clean = cleanModelId(requestedModel);
  const native = nativeDecisionModelId(clean);
  if (native) return native;
  if (!clean || DECISION_ALIAS_RE.test(clean)) {
    return cleanModelId(env.DEFAULT_DECISION_MODEL) || 'gemini-3.5-flash-lite';
  }
  return clean;
}

function buildDecisionThinkingConfig(model: string, thinkingLevel?: string): Record<string, unknown> | undefined {
  if (typeof thinkingLevel !== 'string' || !thinkingLevel.trim()) return undefined;
  const level = thinkingLevel.trim().toUpperCase();
  const isGemini3 = /^gemini-3/i.test(model);

  if (isGemini3) {
    const requested = level === 'OFF' || level === 'NONE' ? 'MINIMAL' : level;
    if (!['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'].includes(requested)) return undefined;
    const requiresLowOrAbove = /^gemini-3(?:\.8|(?:\.\d+)?-pro)/i.test(model);
    const thinkingLevel = requiresLowOrAbove && requested === 'MINIMAL' ? 'LOW'
      : /^gemini-3-pro/i.test(model) && requested === 'MEDIUM' ? 'HIGH' : requested;
    return { thinkingLevel };
  }

  if (!/^gemini-2\.5-(flash|pro)/i.test(model)) return undefined;
  if (level === 'OFF' || level === 'NONE') {
    return { thinkingBudget: /^gemini-2\.5-pro/i.test(model) ? 128 : 0 };
  }
  if (level === 'MINIMAL' || level === 'LOW') return { thinkingBudget: 1024 };
  if (level === 'MEDIUM') return { thinkingBudget: 8192 };
  if (level === 'HIGH' || level === 'XHIGH' || level === 'MAX') return { thinkingBudget: 24576 };
  return undefined;
}

function stripJsonCodeFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1]!.trim() : trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface DecisionsPayload {
  model: string;
  input: unknown;
  questions: Record<string, unknown>;
}

function buildDecisionsPayload(
  model: string,
  req: Pick<DecisionRequest, 'input' | 'questions'>,
): { payload?: DecisionsPayload; error?: string } {
  const { input, questions } = req;
  if (
    input == null ||
    (typeof input === 'string' && !input.trim()) ||
    (Array.isArray(input) && input.length === 0)
  ) {
    return { error: 'input is required and must not be empty' };
  }
  if (!isPlainObject(questions) || Object.keys(questions).length === 0) {
    return { error: 'questions must be a non-empty object (Gemini Decisions API format)' };
  }
  return { payload: { model, input, questions } };
}

/**
 * Gemini Decision 1 / Decision 2 (official Gemini Decisions API).
 * POST {GEMINI_API_BASE}/decisions with shared input + typed questions
 * (noul / choice / score) and zero output tokens.
 */
async function executeNativeDecisions(
  env: Env,
  model: string,
  req: DecisionRequest,
  overrideApiKey?: string,
  ctx?: ExecutionContext,
): Promise<{ status: number; data: unknown }> {
  const prepared = buildDecisionsPayload(model, req);
  if (!prepared.payload) {
    return {
      status: 400,
      data: { category: 'decision', model, error: prepared.error },
    };
  }

  const upstream = await callGeminiDecisionsApi(env, {
    body: prepared.payload,
    overrideApiKey,
    ctx,
  });
  const raw = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;

  if (!upstream.ok || !raw) {
    return {
      status: upstream.status >= 400 ? upstream.status : 502,
      data: {
        category: 'decision',
        model,
        error: raw ?? 'Upstream Gemini Decisions API request failed',
      },
    };
  }

  return {
    status: 200,
    data: {
      category: 'decision',
      model,
      answers: raw.answers ?? {},
      usage: raw.usage ?? null,
    },
  };
}

/**
 * Native passthrough for POST /v1beta/decisions.
 * Accepts the official Gemini Decisions API body `{ model, input, questions }`
 * and returns the upstream JSON payload as-is.
 */
export async function executeDecisionsApiPassthrough(
  env: Env,
  body: Record<string, unknown>,
  overrideApiKey?: string,
  ctx?: ExecutionContext,
): Promise<{ status: number; data: unknown }> {
  const model = nativeDecisionModelId(typeof body.model === 'string' ? body.model : undefined);
  if (!model) {
    return {
      status: 400,
      data: { error: { code: 400, message: 'model must be a Gemini Decision model, e.g. gemini-decision-2' } },
    };
  }

  const prepared = buildDecisionsPayload(model, { input: body.input, questions: body.questions as Record<string, unknown> | undefined });
  if (!prepared.payload) {
    return {
      status: 400,
      data: { error: { code: 400, message: prepared.error } },
    };
  }

  const upstream = await callGeminiDecisionsApi(env, {
    body: prepared.payload,
    overrideApiKey,
    ctx,
  });
  const raw = await upstream.json().catch(() => null);
  return {
    status: upstream.status,
    data: raw ?? { error: { code: upstream.status, message: 'Upstream Gemini Decisions API request failed' } },
  };
}

/**
 * Class 3 Executor: Decision models (e.g. gemini-decision / structured JSON routing).
 * Non-native decision models run directly in Cloudflare Worker with
 * responseMimeType = "application/json" for sub-second structured decision output.
 */
async function executeStructuredDecision(
  env: Env,
  model: string,
  req: DecisionRequest,
  overrideApiKey?: string,
  ctx?: ExecutionContext,
): Promise<{ status: number; data: unknown }> {
  const generationConfig: Record<string, unknown> = {
    responseMimeType: 'application/json',
    temperature: req.temperature ?? 0.1,
    maxOutputTokens: req.maxOutputTokens ?? 2048,
  };

  if (req.schema) {
    generationConfig.responseSchema = req.schema;
  }
  const thinkingConfig = buildDecisionThinkingConfig(model, req.thinkingLevel);
  if (thinkingConfig) {
    generationConfig.thinkingConfig = thinkingConfig;
  }

  const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];
  if (Array.isArray(req.messages) && req.messages.length > 0) {
    for (const msg of req.messages) {
      const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
      if (!text) continue;
      const name = typeof msg.role === 'string' ? msg.role.toLowerCase() : '';
      const role = name === 'assistant' || name === 'model' ? 'model' : 'user';
      contents.push({ role, parts: [{ text }] });
    }
  }
  const promptText = (req.prompt ?? '').trim();
  if (contents.length === 0 || contents[contents.length - 1]?.role !== 'user' || contents[contents.length - 1]?.parts[0]?.text !== promptText) {
    contents.push({ role: 'user', parts: [{ text: promptText }] });
  }

  const payload: Record<string, unknown> = {
    contents,
    generationConfig,
  };
  if (typeof req.systemPrompt === 'string' && req.systemPrompt.trim()) {
    payload.systemInstruction = { parts: [{ text: req.systemPrompt.trim() }] };
  }

  const upstream = await callGeminiUpstream(env, {
    model,
    action: 'generateContent',
    body: payload,
    overrideApiKey,
    ctx,
  });

  const raw = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
  if (!upstream.ok || !raw) {
    return {
      status: upstream.status,
      data: {
        category: 'decision',
        model,
        error: raw ?? 'Upstream decision request failed',
      },
    };
  }

  const candidates = (raw.candidates as Array<Record<string, unknown>> | undefined) ?? [];
  const parts =
    ((candidates[0]?.content as Record<string, unknown> | undefined)?.parts as Array<Record<string, unknown>> | undefined) ?? [];

  const text = parts
    .filter((p) => p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('');

  let decision: unknown = text;
  try {
    decision = JSON.parse(stripJsonCodeFence(text));
  } catch {
    // Keep raw text if model returned non-JSON despite mimeType
  }

  return {
    status: 200,
    data: {
      category: 'decision',
      model,
      decision,
      usage: raw.usageMetadata ?? null,
    },
  };
}

/**
 * Class 3 Executor entry: routes native Gemini Decision 1/2 models to the
 * Decisions API and all other decision models to structured JSON generateContent.
 */
export async function executeDecisionModel(
  env: Env,
  req: DecisionRequest,
  overrideApiKey?: string,
  ctx?: ExecutionContext,
): Promise<{ status: number; data: unknown }> {
  const model = resolveDecisionModelId(req.model, env);
  if (isNativeDecisionModel(model)) {
    return executeNativeDecisions(env, model, req, overrideApiKey, ctx);
  }
  return executeStructuredDecision(env, model, req, overrideApiKey, ctx);
}
