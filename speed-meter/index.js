/** Host half of @local/speed-meter.
 *
 * Measures per-request inference speed from the `llm/stream` waterfall hook:
 * every chunk is timestamped as it passes through, the stream is yielded
 * unchanged, and a small JSON snapshot is served on a same-origin route
 * (`/api/speed-meter?session=<id>`) for the Client dock bar to poll.
 *
 * Decode speed is a sliding-window estimate over content deltas. Adapters
 * usually emit one delta per token, but batching varies, so each completed
 * call calibrates tokens-per-delta from its final usage and the most recent
 * calibration for the same provider+model is reused.
 *
 * Prefill speed is a TTFT estimate: (inputTokens - cacheReadTokens) / TTFT,
 * computed only once the usage chunk arrives. It includes queueing and
 * transport, so it is labelled as an estimate everywhere it is shown.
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
  } else if (chunk.type === 'reasoning-delta' && call.cfg.includeReasoning) {
    pushEvent(call, now, 'reasoning', chunk.text.length);
  } else if (chunk.type === 'tool-call-delta' && call.cfg.includeToolCalls) {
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

function summarize(call, calibrations) {
  const end = call.endTime ?? call.usageTime ?? Date.now();
  const ttftMs = call.firstContentTime ? call.firstContentTime - call.startTime : null;
  const usage = call.usage;
  let prefillEst = null;
  let avgDecode = null;
  let cacheHitPct = null;
  if (usage && ttftMs && ttftMs > 0) {
    const effective = Math.max(0, (usage.inputTokens ?? 0) - (usage.cacheReadTokens ?? 0));
    prefillEst = effective / (ttftMs / 1000);
    if (usage.inputTokens > 0) cacheHitPct = ((usage.cacheReadTokens ?? 0) / usage.inputTokens) * 100;
  }
  if (usage && call.firstContentTime && end > call.firstContentTime && usage.outputTokens > 0) {
    avgDecode = usage.outputTokens / ((end - call.firstContentTime) / 1000);
  }
  // Calibrate tokens-per-delta for this provider+model from the finished call.
  if (usage && usage.outputTokens > 0 && call.events.length > 0) {
    const tokensPerDelta = Math.min(8, Math.max(0.2, usage.outputTokens / call.events.length));
    calibrations.set(`${call.provider}|${call.model}`, { tokensPerDelta, at: Date.now() });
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
      if (e.t > cutoff) { units += 1; chars += e.chars; }
    }
    const calib = calibrations.get(`${call.provider}|${call.model}`);
    const tokensPerDelta = calib?.tokensPerDelta ?? 1;
    instantTokS = (units / (spanMs / 1000)) * tokensPerDelta;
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
  const webServer = ctx.get?.('webServer');
  if (webServer) {
    ctx.effect(() => webServer.register({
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
    }));
  }
}
