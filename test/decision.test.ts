import assert from 'node:assert/strict';
import test from 'node:test';
import {
  executeDecisionsApiPassthrough,
  executeDecisionModel,
  isNativeDecisionModel,
  nativeDecisionModelId,
  resolveDecisionModelId,
} from '../src/executors/decision.ts';
import type { Env } from '../src/types.ts';

const baseEnv = {
  DEFAULT_DECISION_MODEL: 'gemini-2.5-flash',
} as Env;

test('resolveDecisionModelId maps gemini-decision alias to DEFAULT_DECISION_MODEL', () => {
  assert.equal(resolveDecisionModelId('gemini-decision', baseEnv), 'gemini-2.5-flash');
  assert.equal(resolveDecisionModelId('models/gemini-decision', baseEnv), 'gemini-2.5-flash');
  assert.equal(resolveDecisionModelId('decision', baseEnv), 'gemini-2.5-flash');
  assert.equal(resolveDecisionModelId('', baseEnv), 'gemini-2.5-flash');
  assert.equal(resolveDecisionModelId(undefined, baseEnv), 'gemini-2.5-flash');
});

test('Decision defaults to Gemini 3.5 Flash-Lite without an override', () => {
  const env = { DEFAULT_DECISION_MODEL: ' ' } as Env;
  assert.equal(resolveDecisionModelId('gemini-decision', env), 'gemini-3.5-flash-lite');
});

test('resolveDecisionModelId preserves explicit real Gemini model IDs', () => {
  assert.equal(resolveDecisionModelId('gemini-2.5-pro', baseEnv), 'gemini-2.5-pro');
  assert.equal(resolveDecisionModelId('models/gemini-3-flash-preview', baseEnv), 'gemini-3-flash-preview');
});

test('Decision 1/2 aliases resolve to native Gemini Decisions API models', () => {
  const env = { DEFAULT_DECISION_MODEL: 'gemini-3.5-flash-lite' } as Env;
  assert.equal(nativeDecisionModelId('decision2'), 'gemini-decision-2');
  assert.equal(nativeDecisionModelId('decision-2'), 'gemini-decision-2');
  assert.equal(nativeDecisionModelId('decision_2'), 'gemini-decision-2');
  assert.equal(nativeDecisionModelId('gemini-decision-2'), 'gemini-decision-2');
  assert.equal(nativeDecisionModelId('models/gemini-decision-2'), 'gemini-decision-2');
  assert.equal(nativeDecisionModelId('decision1'), 'gemini-decision-1');
  assert.equal(nativeDecisionModelId('gemini-3.5-flash-lite'), null);
  assert.equal(resolveDecisionModelId('decision2', env), 'gemini-decision-2');
  assert.equal(resolveDecisionModelId('decision-1', env), 'gemini-decision-1');
  assert.equal(isNativeDecisionModel('gemini-decision-2'), true);
  assert.equal(isNativeDecisionModel('gemini-3.5-flash-lite'), false);
});

test('Decision 2 calls POST /decisions with shared input and choice questions', async (t) => {
  const requests: Array<{ url: string; body: any }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({
      answers: {
        move: {
          type: 'choice',
          choice: 'left',
          probabilities: { up: 0.05, down: 0.10, left: 0.80, right: 0.05 },
          confidence: 0.80,
        },
      },
      usage: { total_input_tokens: 120, total_output_tokens: 0 },
    });
  });

  const result = await executeDecisionModel(baseEnv, {
    model: 'decision2',
    input: 'board row0: 2 4 0 0',
    questions: {
      move: {
        type: 'choice',
        instructions: 'Pick the best 2048 move.',
        criteria: { up: 'move up', down: 'move down', left: 'move left', right: 'move right' },
      },
    },
  }, 'test-key');

  assert.equal(result.status, 200);
  assert.equal(requests.length, 1);
  assert.match(requests[0]!.url, /\/v1beta\/decisions$/);
  assert.deepEqual(requests[0]!.body, {
    model: 'gemini-decision-2',
    input: 'board row0: 2 4 0 0',
    questions: {
      move: {
        type: 'choice',
        instructions: 'Pick the best 2048 move.',
        criteria: { up: 'move up', down: 'move down', left: 'move left', right: 'move right' },
      },
    },
  });
  assert.deepEqual(result.data, {
    category: 'decision',
    model: 'gemini-decision-2',
    answers: {
      move: {
        type: 'choice',
        choice: 'left',
        probabilities: { up: 0.05, down: 0.10, left: 0.80, right: 0.05 },
        confidence: 0.80,
      },
    },
    usage: { total_input_tokens: 120, total_output_tokens: 0 },
  });
});

test('Decision 2 rejects missing input or questions before calling upstream', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('fetch should not be called');
  });
  const noQuestions = await executeDecisionModel(baseEnv, {
    model: 'gemini-decision-2',
    input: 'board',
  }, 'test-key');
  assert.equal(noQuestions.status, 400);
  assert.match(String((noQuestions.data as { error: string }).error), /questions/);

  const noInput = await executeDecisionModel(baseEnv, {
    model: 'gemini-decision-2',
    questions: { move: { type: 'choice', instructions: 'pick', criteria: { up: '', down: '' } } },
  }, 'test-key');
  assert.equal(noInput.status, 400);
  assert.match(String((noInput.data as { error: string }).error), /input/);
});

test('Decisions API passthrough returns upstream answers as-is', async (t) => {
  let requestedUrl = '';
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requestedUrl = url;
    return Response.json({
      answers: { move: { type: 'choice', choice: 'up', probabilities: { up: 0.9, down: 0.1 }, confidence: 0.9 } },
    });
  });
  const result = await executeDecisionsApiPassthrough({} as Env, {
    model: 'gemini-decision-2',
    input: 'board',
    questions: { move: { type: 'choice', instructions: 'pick', criteria: { up: '', down: '' } } },
  }, 'test-key');
  assert.equal(result.status, 200);
  assert.match(requestedUrl, /\/v1beta\/decisions$/);
  assert.deepEqual(result.data, {
    answers: { move: { type: 'choice', choice: 'up', probabilities: { up: 0.9, down: 0.1 }, confidence: 0.9 } },
  });

  const invalid = await executeDecisionsApiPassthrough({} as Env, { model: 'gemini-2.5-flash', input: 'x', questions: {} }, 'test-key');
  assert.equal(invalid.status, 400);
});

test('Decision forwards past turns once and uses the resolved Gemini thinking config', async (t) => {
  const requests: Array<{ url: string; body: any }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json({
      candidates: [{ content: { parts: [{ thought: true, text: 'hidden' }, { text: '```json\n{"choice":"B"}\n```' }] } }],
    });
  });
  const result = await executeDecisionModel(baseEnv, {
    model: 'gemini-decision',
    prompt: 'choose now',
    messages: [
      { role: 'user', text: 'first question' },
      { role: 'assistant', text: 'first answer' },
      { role: 'user', text: 'choose now' },
    ],
    thinkingLevel: 'low',
  }, 'test-key');
  assert.deepEqual((result.data as { decision: unknown }).decision, { choice: 'B' });
  assert.match(requests[0]!.url, /gemini-2\.5-flash:generateContent$/);
  assert.deepEqual(requests[0]!.body.generationConfig.thinkingConfig, { thinkingBudget: 1024 });
  assert.deepEqual(requests[0]!.body.contents.map((entry: { role: string }) => entry.role), ['user', 'model', 'user']);

  await executeDecisionModel(baseEnv, { model: 'gemini-3.1-pro-preview', prompt: 'choose', thinkingLevel: 'off' }, 'test-key');
  assert.deepEqual(requests[1]!.body.generationConfig.thinkingConfig, { thinkingLevel: 'LOW' });
});
