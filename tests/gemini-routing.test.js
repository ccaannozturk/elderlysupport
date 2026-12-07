#!/usr/bin/env node
/**
 * Unit checks for Gemini model routing & free-tier fallback chain
 * extracted from functions/index.js with zero Firebase/network side effects.
 *
 *   node tests/gemini-routing.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const fnPath = path.join(__dirname, '..', 'functions', 'index.js');
const functionsCode = fs.readFileSync(fnPath, 'utf8').replace(/\r\n/g, '\n');

const chainMatch = functionsCode.match(/const MODEL_FALLBACK_CHAIN = \[[\s\S]*?\n\];/);
const paidMatch = functionsCode.match(/const KNOWN_PAID_MODELS = \[[\s\S]*?\n\];/);
assert.ok(chainMatch, 'MODEL_FALLBACK_CHAIN not found in functions/index.js');
assert.ok(paidMatch, 'KNOWN_PAID_MODELS not found in functions/index.js');

const grabFn = (name) => {
  const start = functionsCode.indexOf(`\nasync function ${name}(`) >= 0
    ? functionsCode.indexOf(`\nasync function ${name}(`)
    : functionsCode.indexOf(`\nfunction ${name}(`);
  assert.ok(start >= 0, `function ${name} not found in functions/index.js`);
  const end = functionsCode.indexOf('\n}\n', start);
  assert.ok(end >= 0, `function ${name} closing brace not found`);
  return functionsCode.slice(start + 1, end + 2);
};

class HttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const metaUpdates = [];
let activeFetch = null;

const ctx = {
  console,
  encodeURIComponent,
  Error,
  fetch: (...args) => activeFetch(...args),
  functions: { https: { HttpsError } },
  admin: { firestore: { FieldValue: { serverTimestamp: () => 'SERVER_TS' } } },
  db: {
    collection: (col) => ({
      doc: (docId) => ({
        set: async (payload, opts) => {
          metaUpdates.push({ col, docId, payload, opts });
        }
      })
    })
  }
};
vm.createContext(ctx);
vm.runInContext([
  chainMatch[0].replace(/^const\s+/, 'var '),
  paidMatch[0].replace(/^const\s+/, 'var '),
  grabFn('isPaidModel'),
  grabFn('callGeminiWithFallback')
].join('\n\n'), ctx);

const { MODEL_FALLBACK_CHAIN, isPaidModel, callGeminiWithFallback } = ctx;

// 1. Chain order & free-tier exclusivity
assert.deepStrictEqual(Array.from(MODEL_FALLBACK_CHAIN), [
  'gemini-3.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite'
]);

assert.strictEqual(isPaidModel('gemini-3.6-flash'), true);
assert.strictEqual(isPaidModel('gemini-3.7-flash'), true);
assert.strictEqual(isPaidModel('gemini-1.5-pro'), true);
assert.strictEqual(isPaidModel('gemini-2.5-pro'), true);
assert.strictEqual(isPaidModel('gemini-3.5-flash'), false);
assert.strictEqual(isPaidModel('gemini-2.5-flash'), false);
assert.strictEqual(isPaidModel('gemini-3.1-flash-lite'), false);

for (const model of MODEL_FALLBACK_CHAIN) {
  assert.strictEqual(isPaidModel(model), false, `Paid model ${model} must not be in MODEL_FALLBACK_CHAIN`);
}

// 2. Parameter compatibility audit on source
assert.ok(!functionsCode.includes('temperature:'), 'functions/index.js must not send temperature');
assert.ok(!functionsCode.includes('top_p:'), 'functions/index.js must not send top_p');
assert.ok(!functionsCode.includes('top_k:'), 'functions/index.js must not send top_k');
assert.ok(!functionsCode.includes('thinking_level:'), 'functions/index.js must not send thinking_level');
assert.ok(functionsCode.includes("responseMimeType = 'application/json'"), 'callGeminiWithFallback must default responseMimeType to application/json');

async function runAsyncTests() {
  // Scenario A: 404 on preferred model falls back to gemini-3.5-flash & awaits gemini_meta write
  metaUpdates.length = 0;
  const callsA = [];
  activeFetch = async (url) => {
    const m = decodeURIComponent(url.match(/\/models\/([^:]+):generateContent/)[1]);
    callsA.push(m);
    if (m === 'invalid-bogus-model') {
      return { ok: false, status: 404, text: async () => JSON.stringify({ error: { message: 'not found' } }) };
    }
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }) };
  };
  const resA = await callGeminiWithFallback('k', 'p', 'invalid-bogus-model');
  assert.strictEqual(resA.modelUsed, 'gemini-3.5-flash');
  assert.strictEqual(resA.fellBackFrom, 'invalid-bogus-model');
  assert.deepStrictEqual(callsA, ['invalid-bogus-model', 'gemini-3.5-flash']);
  assert.strictEqual(metaUpdates.length, 1);
  assert.strictEqual(metaUpdates[0].docId, 'gemini_meta');
  assert.strictEqual(metaUpdates[0].payload.lastUsedModel, 'gemini-3.5-flash');

  // Scenario B: 429 rate limit stops immediately
  const calls429 = [];
  activeFetch = async (url) => {
    calls429.push(url);
    return { ok: false, status: 429, text: async () => 'Rate limit exceeded' };
  };
  await assert.rejects(
    () => callGeminiWithFallback('k', 'p', 'gemini-3.5-flash'),
    (err) => err.code === 'resource-exhausted'
  );
  assert.strictEqual(calls429.length, 1);

  // Scenario C: 401 and 403 invalid API key stop immediately without walking chain
  for (const status of [401, 403]) {
    const callsAuth = [];
    activeFetch = async (url) => {
      callsAuth.push(url);
      return {
        ok: false,
        status,
        text: async () => JSON.stringify({ error: { message: 'API_KEY_INVALID: API key not valid' } })
      };
    };
    await assert.rejects(
      () => callGeminiWithFallback('bad-key', 'p', 'gemini-3.5-flash'),
      (err) => err.code === 'unauthenticated'
    );
    assert.strictEqual(callsAuth.length, 1, `HTTP ${status} invalid key must halt without walking fallback chain`);
  }

  // Scenario D: chain walk 3.5-flash (404) -> 3.1-flash-lite (404) -> 2.5-flash (200) with null responseMimeType
  const callsD = [];
  let capturedBodyD = null;
  activeFetch = async (url, opts) => {
    const m = decodeURIComponent(url.match(/\/models\/([^:]+):generateContent/)[1]);
    callsD.push(m);
    if (m === 'gemini-3.5-flash' || m === 'gemini-3.1-flash-lite') {
      return { ok: false, status: 404, text: async () => 'Not found' };
    }
    capturedBodyD = JSON.parse(opts.body);
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'Plain text bullets' }] } }] }) };
  };
  const resD = await callGeminiWithFallback('k', 'p', 'gemini-3.5-flash', null);
  assert.strictEqual(resD.modelUsed, 'gemini-2.5-flash');
  assert.deepStrictEqual(callsD, ['gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash']);
  assert.deepStrictEqual(capturedBodyD.generationConfig, {});
}

runAsyncTests()
  .then(() => console.log('gemini-routing: all checks passed'))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
