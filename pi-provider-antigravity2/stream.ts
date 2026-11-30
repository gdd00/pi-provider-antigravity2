import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Model,
  OAuthCredentials,
  SimpleStreamOptions,
  ThinkingLevel,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import {
  parseStoredCredentials,
  refreshAntigravityToken,
  requireCredentials,
} from "./auth.ts";
import { buildAntigravityRequestBody, type ContextHelpers } from "./builder.ts";
import { DEFAULT_ENDPOINT } from "./constants.ts";
import type {
  AntigravityClient,
  BuiltInPromptsBundle,
  CredentialSource,
  ModelCatalog,
  PromptsFileConfig,
  UnsignedToolCallsMode,
  WafRecoveryState,
} from "./ports.ts";
import { getDefaultPromptsBundle } from "./prompts-bundle.ts";
import { resolveEffectivePromptsConfig } from "./prompts-sync.ts";
import { AntigravityHttpError } from "./protocol.ts";
import { resolveUnsignedToolCalls } from "./settings.ts";
import {
  consumeSseStream,
  createStreamParserState,
  hasAnswerContent,
  type StreamDeliveryEvent,
} from "./sse.ts";
import {
  WAF_SAFE_FALLBACK_SYSTEM_PROMPT,
  applyEmergencyPiSanitization,
  createWafRecoveryState,
  isolateBlockedSystemInstruction,
  readSystemInstructionText,
  removeBlockedSnippetsFromText,
  withSystemInstructionText,
  type ProbeOutcome,
} from "./waf-recovery.ts";

export interface StreamPiHelpers {
  createStream?: () => AssistantMessageEventStream;
  calculateCost?: (model: Model<any>, usage: Usage) => void;
  clampThinkingLevel?: (model: Model<any>, level?: ThinkingLevel) => ThinkingLevel | undefined;
  contextHelpers?: ContextHelpers;
}

export interface AntigravityStreamOptions extends SimpleStreamOptions {
  credential?: OAuthCredentials;
  onUnauthorized?: (info: {
    model: Model<any>;
    error: AntigravityHttpError;
    signal?: AbortSignal;
  }) => Promise<string | { token: string; projectId?: string } | undefined>;
  onProviderStreamEvent?: (event: unknown, model: Model<any>) => void | Promise<void>;
  trajectoryId?: string;
}

export interface StreamRetryPolicy {
  maxRetries?: number;
  baseDelayMs?: number;
  maxRetryDelayMs?: number;
  maxWafProbes?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  fetchImpl?: typeof fetch;
  unsignedToolCalls?: UnsignedToolCallsMode;
  readUnsignedToolCalls?: () => UnsignedToolCallsMode;
  promptsConfig?: PromptsFileConfig;
  promptsFile?: string;
  promptsBundle?: BuiltInPromptsBundle;
  wafState?: WafRecoveryState;
}

export interface ErrorDelayInfo {
  status?: number;
  isResourceExhausted: boolean;
  hasRetryHeader: boolean;
  hasPayloadDelay: boolean;
  retryDelayMs?: number;
}

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

const NON_OVERFLOW_PATTERN =
  /rate limit|too many requests|quota exceeded|resource_exhausted/i;
const CONTEXT_OVERFLOW_PATTERN =
  /(?:(?:input|prompt) token count.*exceeds|prompt (?:is )?too long)/i;

/**
 * Prefixes matching context-overflow messages with `context_length_exceeded:` so
 * Pi's compaction loop triggers without misrouting quota errors.
 */
export function normalizeOverflowError(rawMessage: string): string {
  if (rawMessage.includes("context_length_exceeded")) return rawMessage;
  if (!NON_OVERFLOW_PATTERN.test(rawMessage) && CONTEXT_OVERFLOW_PATTERN.test(rawMessage)) {
    return `context_length_exceeded: ${rawMessage}`;
  }
  return rawMessage;
}

/**
 * Pure fallback cost calculator using Pi's per-million token rates on `model.cost`.
 */
export function calculateCostFallback(model: Model<any>, usage: Usage): void {
  const rate = model.cost;
  if (!rate) return;
  const input = ((usage.input || 0) * (rate.input || 0)) / 1_000_000;
  const output = ((usage.output || 0) * (rate.output || 0)) / 1_000_000;
  const cacheRead = ((usage.cacheRead || 0) * (rate.cacheRead || 0)) / 1_000_000;
  const cacheWrite = ((usage.cacheWrite || 0) * (rate.cacheWrite || 0)) / 1_000_000;
  usage.cost = {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  };
}

/**
 * Pure fallback thinking-level clamping against `model.thinkingLevelMap`.
 */
export function clampThinkingLevelFallback(
  model: Model<any>,
  requested?: ThinkingLevel,
): ThinkingLevel | undefined {
  const level = requested ?? "high";
  const map = model.thinkingLevelMap;
  if (!map) return level;

  const mapped = map[level];
  if (typeof mapped === "string") return mapped as ThinkingLevel;

  const preference: readonly ThinkingLevel[] =
    level === "off" || level === "minimal"
      ? ["low", "medium", "high", "xhigh", "max"]
      : level === "max" || level === "xhigh"
        ? ["xhigh", "high", "medium", "low"]
        : ["high", "medium", "xhigh", "max", "low"];

  for (const candidate of preference) {
    const val = map[candidate];
    if (typeof val === "string") return val as ThinkingLevel;
  }
  return undefined;
}

/**
 * Minimal zero-dependency AssistantMessageEventStream for headless or test environments.
 */
export function createFallbackEventStream(): AssistantMessageEventStream {
  const queue: AssistantMessageEvent[] = [];
  let waiting: ((res: IteratorResult<AssistantMessageEvent>) => void) | null = null;
  let closed = false;
  let finalMessage: AssistantMessage | undefined;
  let resolveResult!: (msg: AssistantMessage) => void;
  const resultPromise = new Promise<AssistantMessage>((resolve) => {
    resolveResult = resolve;
  });

  return {
    push(event: AssistantMessageEvent) {
      if (closed) return;
      if (event.type === "done") finalMessage = event.message;
      else if (event.type === "error") finalMessage = event.error;

      if (waiting) {
        const cb = waiting;
        waiting = null;
        cb({ value: event, done: false });
      } else {
        queue.push(event);
      }
    },
    end(result?: AssistantMessage) {
      if (closed) return;
      closed = true;
      if (result) finalMessage = result;
      if (finalMessage) resolveResult(finalMessage);
      if (waiting) {
        const cb = waiting;
        waiting = null;
        cb({ value: undefined as any, done: true });
      }
    },
    result() {
      return resultPromise;
    },
    [Symbol.asyncIterator](): AsyncIterator<AssistantMessageEvent> {
      return {
        next(): Promise<IteratorResult<AssistantMessageEvent>> {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift()!, done: false });
          }
          if (closed) {
            return Promise.resolve({ value: undefined as any, done: true });
          }
          return new Promise((resolve) => {
            waiting = resolve;
          });
        },
      };
    },
  } as AssistantMessageEventStream;
}

/**
 * Parses Google Protobuf duration strings (e.g. `"4.2s"`, `"500ms"`, `"1m30s"`),
 * numeric seconds, or `{ seconds, nanos }` objects into milliseconds.
 */
export function parseDurationMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return raw * 1000;
  }
  if (raw && typeof raw === "object") {
    const rec = raw as { seconds?: unknown; nanos?: unknown };
    const sec = Number(rec.seconds ?? 0);
    const nanos = Number(rec.nanos ?? 0);
    if ((Number.isFinite(sec) || Number.isFinite(nanos)) && (rec.seconds !== undefined || rec.nanos !== undefined)) {
      return Math.max(0, Math.round(sec * 1000 + nanos / 1_000_000));
    }
    return undefined;
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.round(Number(trimmed) * 1000);
  }

  let totalMs = 0;
  let matchedAny = false;
  const unitRegex = /(\d+(?:\.\d+)?)\s*(ms|s|m|h)/gi;
  let match: RegExpExecArray | null;
  while ((match = unitRegex.exec(trimmed)) !== null) {
    matchedAny = true;
    const value = Number(match[1]);
    const unit = match[2].toLowerCase();
    if (unit === "ms") totalMs += value;
    else if (unit === "s") totalMs += value * 1000;
    else if (unit === "m") totalMs += value * 60_000;
    else if (unit === "h") totalMs += value * 3_600_000;
  }
  return matchedAny ? Math.round(totalMs) : undefined;
}

function parseRetryHeaderMs(
  headers: Record<string, string> | undefined,
  retryAfter: string | undefined,
  nowFn: () => number,
): { hasRetryHeader: boolean; delayMs?: number } {
  const rawMs = headers?.["retry-after-ms"];
  if (typeof rawMs === "string" && rawMs.trim()) {
    const parsedMs = Number(rawMs.trim());
    return {
      hasRetryHeader: true,
      delayMs: Number.isFinite(parsedMs) ? Math.max(0, Math.round(parsedMs)) : undefined,
    };
  }

  const rawAfter = retryAfter ?? headers?.["retry-after"];
  if (typeof rawAfter !== "string" || !rawAfter.trim()) {
    return { hasRetryHeader: false };
  }
  const trimmed = rawAfter.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return { hasRetryHeader: true, delayMs: Math.round(Number(trimmed) * 1000) };
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return { hasRetryHeader: true, delayMs: Math.max(0, dateMs - nowFn()) };
  }
  return { hasRetryHeader: true };
}

function findPayloadDelayValue(node: unknown): unknown {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findPayloadDelayValue(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const obj = node as Record<string, unknown>;
  for (const key of ["quotaResetDelay", "retryDelay"]) {
    const val = obj[key];
    if (val !== undefined && val !== null && val !== "") {
      return val;
    }
  }
  for (const value of Object.values(obj)) {
    const found = findPayloadDelayValue(value);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Inspects an HTTP error to determine if it is a rate/quota limit error and whether
 * `Retry-After` or `quotaResetDelay` / `retryDelay` duration metadata is present.
 */
export function inspectAntigravityError(
  err: unknown,
  nowFn: () => number = Date.now,
): ErrorDelayInfo {
  const httpErr =
    err instanceof AntigravityHttpError
      ? err
      : err && typeof err === "object" && "status" in err
        ? (err as {
            status?: number;
            errorBody?: string;
            message?: string;
            retryAfter?: string;
            headers?: Record<string, string>;
          })
        : undefined;

  const status = typeof httpErr?.status === "number" ? httpErr.status : undefined;
  const errorBody =
    typeof httpErr?.errorBody === "string"
      ? httpErr.errorBody
      : err instanceof Error
        ? err.message
        : "";

  const headerInfo = parseRetryHeaderMs(httpErr?.headers, httpErr?.retryAfter, nowFn);

  let parsedJson: unknown;
  try {
    parsedJson = errorBody ? JSON.parse(errorBody) : undefined;
  } catch {
    parsedJson = undefined;
  }

  const rootError = Array.isArray(parsedJson)
    ? (parsedJson[0] as any)?.error
    : (parsedJson as any)?.error;
  const jsonStatus = typeof rootError?.status === "string" ? rootError.status : undefined;
  const isResourceExhausted =
    status === 429 &&
    (jsonStatus === "RESOURCE_EXHAUSTED" || /RESOURCE_EXHAUSTED/i.test(errorBody));

  const payloadDelayRaw = parsedJson !== undefined ? findPayloadDelayValue(parsedJson) : undefined;
  const payloadDelayMs =
    payloadDelayRaw !== undefined ? parseDurationMs(payloadDelayRaw) : undefined;
  const hasPayloadDelay = payloadDelayMs !== undefined;

  return {
    status,
    isResourceExhausted,
    hasRetryHeader: headerInfo.hasRetryHeader,
    hasPayloadDelay,
    retryDelayMs: payloadDelayMs ?? headerInfo.delayMs,
  };
}

/**
 * Returns true if the error is an instant synthetic `429 RESOURCE_EXHAUSTED`
 * from Antigravity's proxy WAF (no Retry-After header and no quotaResetDelay/retryDelay).
 */
export function isSyntheticWaf429(err: unknown, nowFn: () => number = Date.now): boolean {
  const info = inspectAntigravityError(err, nowFn);
  return (
    info.status === 429 &&
    info.isResourceExhausted &&
    !info.hasRetryHeader &&
    !info.hasPayloadDelay
  );
}

/**
 * Returns true if the error is a synthetic WAF 429 on an `requestType: "agent"` payload.
 */
export function isSyntheticAgent429(
  err: unknown,
  requestBody: Record<string, any> | undefined,
  nowFn: () => number = Date.now,
): boolean {
  if (requestBody?.requestType !== "agent") return false;
  return isSyntheticWaf429(err, nowFn);
}

async function closeStreamResultQuietly(res: {
  response?: Response;
  stream?: AsyncIterable<unknown>;
}): Promise<void> {
  const iter = res.stream?.[Symbol.asyncIterator]?.();
  await iter?.return?.().catch(() => {});
  await res.response?.body?.cancel?.().catch(() => {});
}

interface WafPlanState {
  stripRequestType: boolean;
  strippedFallbackUsed: boolean;
  emergencySanitizeSystem: boolean;
  wafIsolationUsed: boolean;
  isolatedSanitizedSystemText?: string;
}

/**
 * Applies active WAF mitigations (stripRequestType, cached blocked snippets,
 * emergency sanitization, or isolated systemInstruction text) to an outbound body.
 */
function applyWafPlan(
  body: Record<string, any>,
  planState: WafPlanState,
  wafState: WafRecoveryState,
  promptsBundle: BuiltInPromptsBundle,
): Record<string, any> {
  let nextBody = body;
  if (planState.stripRequestType && nextBody && "requestType" in nextBody) {
    const cloned = { ...nextBody };
    delete cloned.requestType;
    nextBody = cloned;
  }

  const rawSystemText = readSystemInstructionText(nextBody);
  if (!rawSystemText) return nextBody;

  let nextSystemText = rawSystemText;
  const cachedSnippets = wafState.getCachedBlockedSnippets();
  if (cachedSnippets.length > 0) {
    const afterCache = removeBlockedSnippetsFromText(nextSystemText, cachedSnippets);
    if (afterCache !== nextSystemText) {
      nextSystemText = afterCache || WAF_SAFE_FALLBACK_SYSTEM_PROMPT;
    }
  }

  if (planState.emergencySanitizeSystem) {
    nextSystemText = applyEmergencyPiSanitization(nextSystemText, promptsBundle);
  }

  if (planState.isolatedSanitizedSystemText !== undefined) {
    nextSystemText = planState.isolatedSanitizedSystemText;
  }

  if (nextSystemText === rawSystemText) return nextBody;
  return withSystemInstructionText(nextBody, nextSystemText);
}

/**
 * Sleeps for `ms` milliseconds while respecting AbortSignal immediately.
 */
export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error("Request was aborted"));
  }
  if (ms <= 0) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Request was aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isTransientNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if (err instanceof AntigravityHttpError) return false;
  if (err instanceof TypeError) return true;
  const code = (err as { code?: unknown }).code;
  return (
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "ECONNREFUSED" ||
    code === "EAI_AGAIN" ||
    code === "UND_ERR_SOCKET"
  );
}

function unsignedToolCallHint(): string {
  return (
    "\n\nA tool call in this turn has no thoughtSignature, usually because another extension " +
    'rewrote the conversation history. Disable that extension, or set "Unsigned tool calls" ' +
    'to "skip" in /antigravity settings. skip sends Google\'s skip_thought_signature_validator ' +
    "for such calls, which may degrade reasoning for the rest of the turn."
  );
}

function collectResponseHeaders(res: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

function mergeRequestHeaders(
  model: Model<any>,
  options?: AntigravityStreamOptions,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const source of [model.headers, options?.headers]) {
    if (!source) continue;
    for (const [k, v] of Object.entries(source)) {
      if (typeof v === "string" && k.toLowerCase() !== "host") {
        merged[k] = v;
      }
    }
  }
  return merged;
}

function packRecoveredCredentials(
  recovered: string | { token: string; projectId?: string },
  fallbackProjectId?: string,
): CredentialSource | undefined {
  const inheritedProjectId = fallbackProjectId?.trim() || undefined;
  if (typeof recovered === "string") {
    const trimmed = recovered.trim();
    if (!trimmed) return undefined;
    try {
      const parsed = JSON.parse(trimmed) as {
        token?: unknown;
        access_token?: unknown;
        projectId?: unknown;
      };
      const rawToken =
        typeof parsed?.token === "string"
          ? parsed.token
          : typeof parsed?.access_token === "string"
            ? parsed.access_token
            : undefined;
      if (rawToken !== undefined) {
        if (!rawToken.trim()) return undefined;
        const explicitProject =
          typeof parsed.projectId === "string" && parsed.projectId.trim()
            ? parsed.projectId.trim()
            : undefined;
        const projectId = explicitProject ?? inheritedProjectId;
        return {
          apiKey: JSON.stringify({
            token: rawToken,
            ...(projectId ? { projectId } : {}),
          }),
        };
      }
    } catch {
      // Plain bearer token string.
    }
    const { token } = parseStoredCredentials(trimmed);
    if (!token || !token.trim()) return undefined;
    return {
      apiKey: inheritedProjectId
        ? JSON.stringify({ token, projectId: inheritedProjectId })
        : token,
    };
  }

  if (recovered && typeof recovered === "object" && typeof recovered.token === "string" && recovered.token.trim()) {
    const projectId = recovered.projectId?.trim() || inheritedProjectId;
    return {
      apiKey: JSON.stringify({
        token: recovered.token,
        ...(projectId ? { projectId } : {}),
      }),
    };
  }
  return undefined;
}

/**
 * Attempts single-shot recovery from HTTP 401 via `onUnauthorized` or OAuth refresh.
 */
async function recovery401(
  err: unknown,
  model: Model<any>,
  options: AntigravityStreamOptions | undefined,
  fetchImpl?: typeof fetch,
  fallbackProjectId?: string,
): Promise<CredentialSource | undefined> {
  if (!(err instanceof AntigravityHttpError) || err.status !== 401) {
    return undefined;
  }

  if (options?.onUnauthorized) {
    const recovered = await options.onUnauthorized({
      model,
      error: err,
      signal: options.signal,
    });
    if (recovered !== undefined) {
      const packed = packRecoveredCredentials(recovered, fallbackProjectId);
      if (packed) return packed;
    }
  }

  if (options?.credential?.refresh) {
    const refreshed = await refreshAntigravityToken(
      options.credential,
      options.signal,
      fetchImpl,
    );
    return { apiKey: refreshed.access };
  }

  return undefined;
}

/**
 * Evaluates bounded retry backoff for rate-limit and transient network failures.
 */
async function backoff(
  err: unknown,
  state: { transientAttempts: number; strippedFallbackUsed: boolean },
  policy: {
    maxRetries: number;
    baseDelayMs: number;
    maxRetryDelayMs: number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    nowFn: () => number;
  },
  signal?: AbortSignal,
): Promise<boolean> {
  const info = inspectAntigravityError(err, policy.nowFn);
  if (
    info.status === 429 &&
    state.strippedFallbackUsed &&
    !info.hasRetryHeader &&
    !info.hasPayloadDelay
  ) {
    return false;
  }

  const isRetryableStatus =
    info.status !== undefined && RETRYABLE_HTTP_STATUSES.has(info.status);
  if (
    !(isRetryableStatus || isTransientNetworkError(err)) ||
    state.transientAttempts >= policy.maxRetries
  ) {
    return false;
  }

  const delayMs =
    info.retryDelayMs !== undefined
      ? info.retryDelayMs
      : Math.min(policy.maxRetryDelayMs, policy.baseDelayMs * 2 ** state.transientAttempts);

  if (delayMs > policy.maxRetryDelayMs) {
    return false;
  }

  state.transientAttempts += 1;
  await policy.sleep(delayMs, signal);
  return true;
}

async function tryRecoverWaf429(params: {
  err: unknown;
  requestBody: Record<string, any>;
  projectId: string;
  wafPlan: WafPlanState;
  wafState: WafRecoveryState;
  promptsBundle: BuiltInPromptsBundle;
  maxWafProbes?: number;
  nowFn: () => number;
  runProbe: (probeBody: Record<string, any>, projectId: string) => Promise<ProbeOutcome>;
}): Promise<boolean> {
  const { err, requestBody, projectId, wafPlan, wafState, promptsBundle, nowFn } = params;
  if (!isSyntheticWaf429(err, nowFn)) return false;

  if (!wafPlan.strippedFallbackUsed) {
    const hadRequestType = requestBody?.requestType === "agent";
    const currentSys = readSystemInstructionText(requestBody);
    const sanitizedSys = currentSys
      ? applyEmergencyPiSanitization(currentSys, promptsBundle)
      : currentSys;
    wafPlan.stripRequestType = true;
    wafPlan.emergencySanitizeSystem = true;
    wafPlan.strippedFallbackUsed = true;
    if (hadRequestType || sanitizedSys !== currentSys) {
      return true;
    }
  }

  if (!wafPlan.wafIsolationUsed) {
    wafPlan.wafIsolationUsed = true;
    const currentSys = readSystemInstructionText(requestBody);
    if (
      currentSys.trim() &&
      currentSys.trim() !== WAF_SAFE_FALLBACK_SYSTEM_PROMPT &&
      (params.maxWafProbes === undefined || params.maxWafProbes > 0)
    ) {
      const recovery = await isolateBlockedSystemInstruction({
        body: requestBody,
        maxProbes: params.maxWafProbes,
        runProbe: (probeBody) => params.runProbe(probeBody, projectId),
      });
      if (recovery.status === "recovered") {
        for (const snippet of recovery.blockedSnippets) {
          wafState.recordBlockedSnippet(snippet);
        }
        wafState.warnAutoRemediationOnce(recovery.blockedSnippets);
        wafPlan.isolatedSanitizedSystemText = recovery.sanitizedText;
        wafPlan.stripRequestType = true;
        return true;
      }
    }
  }

  return false;
}

interface RequestLoopParams {
  model: Model<any>;
  context: TranscriptContext | Record<string, any>;
  options: AntigravityStreamOptions | undefined;
  plan: ReturnType<ModelCatalog["resolvePlan"]>;
  client: AntigravityClient;
  stream: AssistantMessageEventStream;
  output: AssistantMessage;
  promptsConfig: PromptsFileConfig;
  promptsBundle: BuiltInPromptsBundle;
  unsignedToolCalls: UnsignedToolCallsMode;
  maxOutputTokens: number;
  endpoint: string;
  mergedHeaders: Record<string, string>;
  trajectoryId?: string;
  piHelpers: StreamPiHelpers;
  calcCost: (model: Model<any>, usage: Usage) => void;
  wafState: WafRecoveryState;
  retryPolicy: {
    maxRetries: number;
    baseDelayMs: number;
    maxRetryDelayMs: number;
    maxWafProbes?: number;
    sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    nowFn: () => number;
    fetchImpl?: typeof fetch;
  };
}

async function runWafProbeAttempt(
  params: RequestLoopParams,
  authState: { activeSource: CredentialSource; authRefreshUsed: boolean },
  probeBody: Record<string, any>,
  projectId: string,
): Promise<ProbeOutcome> {
  const { client, endpoint, mergedHeaders, model, options, retryPolicy } = params;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const probeRes = await client.streamGenerateContent({
        source: authState.activeSource,
        endpoint,
        headers: mergedHeaders,
        body: probeBody,
        signal: options?.signal,
      });
      await closeStreamResultQuietly(probeRes);
      return { kind: "clean" };
    } catch (probeErr) {
      if (options?.signal?.aborted) throw probeErr;
      if (attempt === 0 && !authState.authRefreshUsed) {
        const refreshed = await recovery401(
          probeErr,
          model,
          options,
          retryPolicy.fetchImpl,
          projectId,
        );
        if (refreshed) {
          authState.activeSource = refreshed;
          authState.authRefreshUsed = true;
          continue;
        }
      }
      return isSyntheticWaf429(probeErr, retryPolicy.nowFn)
        ? { kind: "blocked" }
        : { kind: "inconclusive", error: probeErr };
    }
  }
  return { kind: "inconclusive", error: new Error("WAF probe exhausted retries") };
}

async function deliverSseResponse(
  params: RequestLoopParams,
  streamResult: { response: Response; stream: ReadableStream<Uint8Array> },
): Promise<void> {
  const { model, options, stream, output, calcCost } = params;
  if (options?.onResponse) {
    await options.onResponse(
      {
        status: streamResult.response.status,
        headers: collectResponseHeaders(streamResult.response),
      },
      model,
    );
  }

  const state = createStreamParserState(output.content);
  let lastTotalTokens = -1;
  const updateOutputMetadata = () => {
    output.usage.input = state.usage.input;
    output.usage.cacheRead = state.usage.cacheRead;
    output.usage.output = state.usage.output;
    output.usage.reasoning = state.usage.reasoning;
    output.usage.totalTokens = state.usage.total;
    if (state.usage.total !== lastTotalTokens) {
      lastTotalTokens = state.usage.total;
      if (model.cost) calcCost(model, output.usage);
    }
    if (state.responseId) output.responseId ||= state.responseId;
    if (state.modelVersion && state.modelVersion !== model.id) {
      output.responseModel = state.modelVersion;
    }
    output.stopReason = state.stopReason;
    if (state.rawStopReason) output.rawStopReason = state.rawStopReason;
  };

  await consumeSseStream({
    streamBody: streamResult.stream,
    state,
    signal: options?.signal,
    onProviderEvent: options?.onProviderStreamEvent
      ? (payload) => options.onProviderStreamEvent!(payload, model)
      : undefined,
    onEvent: (ev: StreamDeliveryEvent) => {
      updateOutputMetadata();
      stream.push({ ...ev, partial: output } as AssistantMessageEvent);
    },
    onComplete: updateOutputMetadata,
  });
}

/**
 * Executes the outbound request, 401/WAF/backoff recovery loop, and SSE delivery.
 */
async function runRequestLoop(params: RequestLoopParams): Promise<void> {
  const { model, context, options, plan, client, promptsConfig, promptsBundle, wafState, retryPolicy } = params;
  const authState: { activeSource: CredentialSource; authRefreshUsed: boolean } = {
    activeSource: options as CredentialSource,
    authRefreshUsed: false,
  };
  const loopState = { transientAttempts: 0, strippedFallbackUsed: false };
  const wafPlan: WafPlanState = {
    stripRequestType: false,
    strippedFallbackUsed: false,
    emergencySanitizeSystem: false,
    wafIsolationUsed: false,
  };

  while (true) {
    if (options?.signal?.aborted) {
      throw options.signal.reason ?? new Error("Request was aborted");
    }

    const creds = await requireCredentials(authState.activeSource);
    let requestBody = buildAntigravityRequestBody({
      projectId: creds.projectId,
      plan,
      context,
      sessionId: options?.sessionId,
      trajectoryId: params.trajectoryId,
      maxOutputTokens: params.maxOutputTokens,
      toolChoice: options?.toolChoice,
      unsignedToolCalls: params.unsignedToolCalls,
      stripRequestType: wafPlan.stripRequestType,
      promptsConfig,
      promptsBundle,
      contextHelpers: params.piHelpers.contextHelpers,
    });
    if (options?.onPayload) {
      const replacement = await options.onPayload(requestBody, model);
      if (replacement !== undefined) requestBody = replacement as Record<string, any>;
    }
    requestBody = applyWafPlan(requestBody, wafPlan, wafState, promptsBundle);

    try {
      const streamResult = await client.streamGenerateContent({
        source: authState.activeSource,
        endpoint: params.endpoint,
        headers: params.mergedHeaders,
        body: requestBody,
        signal: options?.signal,
      });
      await deliverSseResponse(params, streamResult);
      return;
    } catch (err) {
      if (options?.signal?.aborted) throw err;
      if (!authState.authRefreshUsed) {
        const refreshed = await recovery401(err, model, options, retryPolicy.fetchImpl, creds.projectId);
        if (refreshed) {
          authState.activeSource = refreshed;
          authState.authRefreshUsed = true;
          continue;
        }
      }
      const recoveredWaf = await tryRecoverWaf429({
        err,
        requestBody,
        projectId: creds.projectId,
        wafPlan,
        wafState,
        promptsBundle,
        maxWafProbes: retryPolicy.maxWafProbes,
        nowFn: retryPolicy.nowFn,
        runProbe: (probeBody, projectId) => runWafProbeAttempt(params, authState, probeBody, projectId),
      });
      loopState.strippedFallbackUsed = wafPlan.strippedFallbackUsed;
      if (recoveredWaf) continue;
      if (await backoff(err, loopState, retryPolicy, options?.signal)) continue;
      throw err;
    }
  }
}

function createInitialOutput(model: Model<any>, timestamp: number): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "pending",
    timestamp,
  };
}

function finalizeStreamOutput(
  output: AssistantMessage,
  maxOutputTokens: number,
  signal?: AbortSignal,
): "stop" | "toolUse" | "length" {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Request was aborted");
  }
  if (output.stopReason === "pending") {
    throw new Error("Provider stream ended without a stop reason");
  }
  if (output.stopReason === "error" || output.stopReason === "aborted") {
    throw new Error(
      output.rawStopReason
        ? `Provider stopped with: ${output.rawStopReason}`
        : output.errorMessage || "An unknown error occurred",
    );
  }
  if (output.stopReason === "stop" && !hasAnswerContent(output.content)) {
    const reasoningTokens = output.usage.reasoning ?? 0;
    const budgetThreshold = Math.max(1, Math.floor(maxOutputTokens * 0.9));
    if (reasoningTokens >= budgetThreshold) {
      throw new Error(
        `Antigravity returned no answer: the turn ended after thinking only ` +
          `(reasoning ${reasoningTokens} of ${maxOutputTokens} max output tokens). ` +
          `Lower the thinking level or prompt again.`,
      );
    }
    throw new Error(
      `Antigravity returned an empty response with no answer ` +
        `(reasoning ${reasoningTokens} of ${maxOutputTokens} max output tokens). ` +
        `Please retry your request.`,
    );
  }
  return output.stopReason === "toolUse" || output.stopReason === "length"
    ? output.stopReason
    : "stop";
}

/**
 * Streams an Antigravity turn into a Pi AssistantMessageEventStream, handling synthetic 429
 * `requestType` fallback, bounded backoff retries for real quota/transient errors,
 * optional 401 token refresh recovery, and SSE event normalization.
 */
export function streamAntigravity(
  model: Model<any>,
  context: TranscriptContext | Record<string, any>,
  options: AntigravityStreamOptions | undefined,
  catalog: ModelCatalog,
  client: AntigravityClient,
  piHelpers: StreamPiHelpers = {},
  retryPolicy: StreamRetryPolicy = {},
): AssistantMessageEventStream {
  const createStream = piHelpers.createStream ?? createFallbackEventStream;
  const calcCost = piHelpers.calculateCost ?? calculateCostFallback;
  const clampLevel = piHelpers.clampThinkingLevel ?? clampThinkingLevelFallback;
  const nowFn = retryPolicy.now ?? Date.now;
  const promptsBundle = retryPolicy.promptsBundle ?? getDefaultPromptsBundle();
  const wafState = retryPolicy.wafState ?? createWafRecoveryState();

  const stream = createStream();

  (async () => {
    const unsignedToolCalls =
      retryPolicy.unsignedToolCalls ??
      retryPolicy.readUnsignedToolCalls?.() ??
      resolveUnsignedToolCalls();

    const output = createInitialOutput(model, nowFn());

    try {
      stream.push({ type: "start", partial: output });

      const effort = clampLevel(model, options?.reasoning ?? "high");
      const trajectoryId =
        options && "trajectoryId" in options && typeof options.trajectoryId === "string"
          ? options.trajectoryId
          : undefined;
      const plan = catalog.resolvePlan(model.id, effort);
      const maxOutputTokens = options?.maxTokens ?? model.maxTokens;
      const promptsConfig =
        retryPolicy.promptsConfig ??
        resolveEffectivePromptsConfig(retryPolicy.promptsFile, promptsBundle);

      await runRequestLoop({
        model,
        context,
        options,
        plan,
        client,
        stream,
        output,
        promptsConfig,
        promptsBundle,
        unsignedToolCalls,
        maxOutputTokens,
        endpoint: model.baseUrl || DEFAULT_ENDPOINT,
        mergedHeaders: mergeRequestHeaders(model, options),
        trajectoryId,
        piHelpers,
        calcCost,
        wafState,
        retryPolicy: {
          maxRetries: retryPolicy.maxRetries ?? DEFAULT_MAX_RETRIES,
          baseDelayMs: retryPolicy.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
          maxRetryDelayMs: retryPolicy.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
          maxWafProbes: retryPolicy.maxWafProbes,
          sleep: retryPolicy.sleep ?? sleepWithAbort,
          nowFn,
          fetchImpl: retryPolicy.fetchImpl,
        },
      });

      const doneReason = finalizeStreamOutput(output, maxOutputTokens, options?.signal);
      stream.push({ type: "done", reason: doneReason, message: output });
      stream.end();
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      const rawMessage = error instanceof Error ? error.message : String(error);
      output.errorMessage = normalizeOverflowError(rawMessage);
      if (unsignedToolCalls === "fail" && rawMessage.includes("missing a thought_signature")) {
        output.errorMessage += unsignedToolCallHint();
      }
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();

  return stream;
}
