// Offline simulation of the speed-meter Host half (not part of the bundle).
import { apply } from './speed-meter/index.js';

const handlers = {};
let resource = null;
const webServer = { register(route) { resource = route.resource; return () => {}; } };
const ctx = {
  get: () => webServer,
  on: (name, fn) => { handlers[name] = fn; return () => { delete handlers[name]; }; },
  effect: (fn) => { const d = fn(); return () => { try { d?.(); } catch {} }; },
};

apply(ctx, { windowSec: 3, maxHistory: 20, includeReasoning: true, includeToolCalls: true });
if (!handlers['llm/stream'] || !resource) throw new Error('registration failed');
console.log('registered: llm/stream + /api/speed-meter route');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function* fakeSource() {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  await sleep(120); // prefill wait (TTFT ~120ms)
  for (let i = 0; i < 6; i++) { yield { type: 'text-delta', index: 0, text: '你好世界' }; await sleep(40); }
  yield { type: 'usage', usage: { inputTokens: 1000, outputTokens: 6, cacheReadTokens: 800 } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

const stream = handlers['llm/stream'](
  { provider: 'test', model: 'fake-model', sessionId: 'sess-1', purpose: 'chat' },
  async () => fakeSource(),
);
for await (const _chunk of stream) { /* consume */ }

const snap = await (await resource(new Request('http://localhost/api/speed-meter?session=sess-1'))).json();
console.log(JSON.stringify(snap, null, 2));
const last = snap.last;
if (!last) throw new Error('no completed call recorded');
if (last.inputTokens !== 1000 || last.outputTokens !== 6) throw new Error('usage not recorded');
if (!(last.ttftMs >= 100 && last.ttftMs < 400)) throw new Error(`ttft unexpected: ${last.ttftMs}`);
const expectPrefill = 200 / (last.ttftMs / 1000); // (1000-800) effective tokens
if (Math.abs(last.prefillEst - expectPrefill) > 1) throw new Error(`prefillEst mismatch: ${last.prefillEst} vs ${expectPrefill}`);
if (last.cacheHitPct !== 80) throw new Error(`cacheHitPct: ${last.cacheHitPct}`);
if (!(last.avgDecode > 10)) throw new Error(`avgDecode unexpected: ${last.avgDecode}`);
console.log('HOST LOGIC OK: ttft, prefill estimate, cache hit, avg decode all recorded');
