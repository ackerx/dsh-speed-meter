/** Host half of @local/speed-meter.
 *
 * Measures per-request inference speed from the `llm/stream` waterfall hook:
 * every chunk is timestamped as it passes through, the stream is yielded
 * unchanged, and a small JSON snapshot is served on a same-origin route
 * (`/api/speed-meter?session=<id>`) for the Client dock bar to poll.
 *
 * Decode speed is a sliding-window estimate over content deltas. It is
 * calibrated from completed calls by characters per output token (falling
 * back to tokens per delta), because adapters batch deltas differently.
 * The calibration is an EWMA per provider+model, not a single stale sample.
 *
 * Prefill speed is a TTFT estimate using uncached input only:
 * (inputTokens + cacheWriteTokens) / TTFT. DSH TokenUsage counts are
 * disjoint: inputTokens is already uncached, cacheReadTokens is separate.
 * It includes queueing and transport, so it is labelled as an estimate
 * everywhere it is shown.
 *
 * No imports from DSH packages: a locally linked bundle cannot resolve them.
 * State is process-local and derived from the live stream only; nothing is
 * written to the session log.
 */

const DEFAULTS = {
  windowSec: 3,
  maxHistory: 20,
  includeReasoning: true,
  includeToolCalls: true,
};

const MAX_EVENTS_PER_CALL = 5000;
// Prior only, before the first completed call calibrates this provider+model.
// Chars-per-token is far less sensitive to delta batching than delta counts.
const DEFAULT_CHARS_PER_TOKEN = 3.5;

function isContentDelta(chunk) {
  if (chunk.type === 'text-delta') return chunk.text.length > 0;
  if (chunk.type === 'reasoning-delta') return chunk.text.length > 0;
  if (chunk.type === 'tool-call-delta') return chunk.argumentsDelta.length > 0;
  return false;
}

function newCall(options, cfg) {
  return {
    sessionId: options.sessionId ?? null,
    provider: options.provider,
    model: options.model,
    purpose: options.purpose ?? null,
    startTime: Date.now(),
    firstContentTime: null,
    usage: null,
    usageTime: null,
    finishReason: null,
    endTime: null,
    events: [], // {t, kind, chars} for text / reasoning / tool-call deltas
    finalized: false,
    cfg,
  };
}

function recordChunk(call, chunk) {
  const now = Date.now();
  if (call.firstContentTime === null && isContentDelta(chunk)) call.firstContentTime = now;
  if (chunk.type === 'text-delta') {
    pushEvent(call, now, 'text', chunk.text.length);
  } else if (chunk.type === 'reasoning-delta') {
    pushEvent(call, now, 'reasoning', chunk.text.length);
  } else if (chunk.type === 'tool-call-delta') {
    pushEvent(call, now, 'tool', chunk.argumentsDelta.length);
  } else if (chunk.type === 'usage') {
    call.usage = chunk.usage;
    call.usageTime = now;
  } else if (chunk.type === 'finish') {
    call.finishReason = chunk.reason?.kind ?? null;
    call.endTime = now;
  }
}

function pushEvent(call, t, kind, chars) {
  call.events.push({ t, kind, chars });
  if (call.events.length > MAX_EVENTS_PER_CALL) {
    call.events.splice(0, call.events.length - MAX_EVENTS_PER_CALL);
  }
}

function isCountedKind(cfg, kind) {
  if (kind === 'reasoning') return cfg.includeReasoning;
  if (kind === 'tool') return cfg.includeToolCalls;
  return true;
}

function summarize(call, calibrations) {
  const end = call.endTime ?? call.usageTime ?? Date.now();
  const ttftMs = call.firstContentTime ? call.firstContentTime - call.startTime : null;
  const usage = call.usage;
  let prefillEst = null;
  let avgDecode = null;
  let cacheHitPct = null;
  // DSH TokenUsage is disjoint: inputTokens is already uncached input.
  // Adapters omit cacheReadTokens/cacheWriteTokens when they are zero, so
  // treat missing cache fields as 0 instead of discarding the estimate.
  if (usage && ttftMs && ttftMs > 0 && Number.isFinite(usage.inputTokens)) {
    const cacheRead = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0;
    const cacheWrite = typeof usage.cacheWriteTokens === 'number' ? usage.cacheWriteTokens : 0;
    const effective = Math.max(0, usage.inputTokens + cacheWrite);
    prefillEst = effective / (ttftMs / 1000);
    const totalInput = usage.inputTokens + cacheRead + cacheWrite;
    if (totalInput > 0) cacheHitPct = (cacheRead / totalInput) * 100;
  }
  // Adapters that batch deltas can deliver the first delta long after
  // generation started and finish almost immediately after it; a sub-500ms
  // span then yields a meaningless (huge) average. Leave it unknown.
  if (usage && call.firstContentTime && end - call.firstContentTime >= 500 && usage.outputTokens > 0) {
    avgDecode = usage.outputTokens / ((end - call.firstContentTime) / 1000);
  }
  // Calibrate this provider+model from the finished call. Prefer
  // chars-per-token: it survives delta batching, unlike delta counts.
  // Keep an EWMA so one unusual call does not replace the estimate outright.
  const counted = call.events.filter((e) => isCountedKind(call.cfg, e.kind));
  if (usage && usage.outputTokens > 0 && counted.length > 0) {
    const key = `${call.provider}|${call.model}`;
    const totalChars = counted.reduce((sum, e) => sum + e.chars, 0);
    const sample = {
      tokensPerDelta: Math.min(32, Math.max(0.2, usage.outputTokens / counted.length)),
      charsPerToken: totalChars > 0 ? Math.min(12, Math.max(0.5, totalChars / usage.outputTokens)) : null,
    };
    const prev = calibrations.get(key);
    calibrations.set(key, prev ? {
      tokensPerDelta: prev.tokensPerDelta * 0.5 + sample.tokensPerDelta * 0.5,
      charsPerToken: sample.charsPerToken == null ? prev.charsPerToken
        : prev.charsPerToken == null ? sample.charsPerToken
        : prev.charsPerToken * 0.5 + sample.charsPerToken * 0.5,
      samples: prev.samples + 1,
      at: Date.now(),
    } : { ...sample, samples: 1, at: Date.now() });
  }
  return {
    provider: call.provider,
    model: call.model,
    purpose: call.purpose,
    startTime: call.startTime,
    endTime: end,
    durationMs: end - call.startTime,
    ttftMs,
    prefillEst,
    avgDecode,
    cacheHitPct,
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    reasoningTokens: usage?.reasoningTokens ?? null,
    finishReason: call.finishReason,
  };
}

function currentView(call, calibrations, cfg, now) {
  const windowMs = cfg.windowSec * 1000;
  const decoding = call.firstContentTime !== null;
  const elapsedMs = now - call.startTime;
  const base = decoding ? call.firstContentTime : call.startTime;
  const spanMs = Math.min(windowMs, Math.max(0, now - base));
  let instantTokS = null;
  let charsPerSec = null;
  if (decoding && spanMs >= 300) {
    const cutoff = now - spanMs;
    let units = 0;
    let chars = 0;
    for (const e of call.events) {
      if (e.t > cutoff && isCountedKind(cfg, e.kind)) { units += 1; chars += e.chars; }
    }
    const calib = calibrations.get(`${call.provider}|${call.model}`);
    let tokensInWindow;
    if (calib?.charsPerToken) tokensInWindow = chars / calib.charsPerToken;
    else if (calib?.tokensPerDelta) tokensInWindow = units * calib.tokensPerDelta;
    else tokensInWindow = chars / DEFAULT_CHARS_PER_TOKEN;
    instantTokS = tokensInWindow / (spanMs / 1000);
    charsPerSec = chars / (spanMs / 1000);
  }
  return {
    phase: decoding ? 'decoding' : 'prefill',
    provider: call.provider,
    model: call.model,
    purpose: call.purpose,
    startTime: call.startTime,
    elapsedMs,
    ttftMs: decoding ? call.firstContentTime - call.startTime : null,
    instantTokS,
    charsPerSec,
    windowSec: cfg.windowSec,
  };
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  cfg.windowSec = Math.min(30, Math.max(1, Number(cfg.windowSec) || DEFAULTS.windowSec));
  cfg.maxHistory = Math.min(100, Math.max(1, Number(cfg.maxHistory) || DEFAULTS.maxHistory));

  const sessions = new Map(); // sessionId -> { current, history: [] }
  const calibrations = new Map(); // "provider|model" -> { tokensPerDelta, at }

  function bucket(sessionId) {
    let b = sessions.get(sessionId);
    if (!b) { b = { current: null, history: [] }; sessions.set(sessionId, b); }
    return b;
  }

  function finalize(call) {
    if (call.finalized) return;
    call.finalized = true;
    if (!call.sessionId) return;
    const b = bucket(call.sessionId);
    if (b.current === call) b.current = null;
    b.history.unshift(summarize(call, calibrations));
    if (b.history.length > cfg.maxHistory) b.history.length = cfg.maxHistory;
  }

  // Observe every streaming model call; yield chunks unchanged.
  ctx.effect(() => ctx.on('llm/stream', async function* (options, next) {
    if (!options?.sessionId) {
      yield* await next();
      return;
    }
    const call = newCall(options, cfg);
    bucket(options.sessionId).current = call;
    let source;
    try {
      source = await next();
    } catch (error) {
      finalize(call);
      throw error;
    }
    try {
      for await (const chunk of source) {
        recordChunk(call, chunk);
        yield chunk;
      }
    } finally {
      finalize(call);
    }
  }));

  // Drop per-session state when a session leaves the live registry.
  ctx.effect(() => ctx.on('session/disposed', (session) => {
    if (session?.id) sessions.delete(session.id);
  }));

  // Same-origin JSON snapshot for the Client dock bar. Stats only (no
  // prompt/response content), so anonymous read is acceptable here.
  // Register through ctx.inject so the route appears when the webServer
  // service becomes available, not only if it already exists at apply time.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: '/api/speed-meter',
      auth: 'anonymous',
      resource: async (request) => {
        const url = new URL(request.url);
        const sessionId = url.searchParams.get('session');
        const now = Date.now();
        if (!sessionId || !sessions.has(sessionId)) {
          return Response.json(
            { sessionId, now, windowSec: cfg.windowSec, current: null, last: null, history: [] },
            { headers: { 'Cache-Control': 'no-store' } },
          );
        }
        const b = sessions.get(sessionId);
        return Response.json(
          {
            sessionId,
            now,
            windowSec: cfg.windowSec,
            current: b.current ? currentView(b.current, calibrations, cfg, now) : null,
            last: b.history[0] ?? null,
            history: b.history,
          },
          { headers: { 'Cache-Control': 'no-store' } },
        );
      },
    }), 'speed-meter: /api/speed-meter route');
  });
}
