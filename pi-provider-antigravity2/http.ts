import * as http from "node:http";
import * as https from "node:https";
import { pipeline, Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createUnzip } from "node:zlib";
import { TOKEN_URL } from "./constants.ts";

const supportsProxyEnv = "setGlobalProxyFromEnv" in http;

function createAgents() {
  const options = { keepAlive: true, proxyEnv: process.env };
  return {
    http: new http.Agent(options),
    https: new https.Agent({ ...options, ALPNProtocols: ["http/1.1"] }),
  };
}

function decodeResponse(incoming: http.IncomingMessage, headers: Headers): Readable {
  // The default request advertises only gzip. Also handle encodings that
  // callers may explicitly request with their own Accept-Encoding header.
  const encoding = headers.get("content-encoding")?.trim().toLowerCase();
  const decoder = encoding === "gzip" || encoding === "x-gzip" ? createGunzip()
    : encoding === "deflate" ? createUnzip()
    : encoding === "br" ? createBrotliDecompress()
    : undefined;
  if (!decoder) return incoming;
  // Propagate upstream failure or downstream cancellation to the whole pipe.
  return pipeline(incoming, decoder, () => {});
}

function toResponse(incoming: http.IncomingMessage): Response {
  const headers = new Headers();
  for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
    headers.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
  }
  const status = incoming.statusCode ?? 500;
  const init = { status, statusText: incoming.statusMessage, headers };
  if (status === 204 || status === 205 || status === 304) {
    incoming.on("error", () => {});
    incoming.resume();
    return new Response(null, init);
  }

  const source = decodeResponse(incoming, headers);
  const stream = Readable.toWeb(source, { strategy: {
    highWaterMark: source.readableHighWaterMark,
    size: (chunk: Uint8Array) => chunk.byteLength,
  } }) as ReadableStream<Uint8Array>;
  return new Response(stream, init);
}

function hasEnvironmentProxy(): boolean {
  const env = process.env;
  return !!(env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY);
}

/** POST transport that doesn't insert Accept or Connection. */
async function requestProviderPost(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
  getAgents: () => ReturnType<typeof createAgents>,
): Promise<Response> {
  if (input instanceof Request || init?.method !== "POST" || typeof init.body !== "string") {
    return fetch(input, init);
  }
  const url = new URL(input);
  const headers = new Headers(init.headers);
  if (!headers.has("accept-encoding")) headers.set("accept-encoding", "gzip");
  const redirect = init.redirect === "error" ? "error" : "manual";
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("Antigravity endpoint must use HTTP or HTTPS.");
  }
  // Older Node versions lack Agent proxyEnv; don't silently bypass a proxy
  // that the host runtime's fetch may be configured to use.
  if (!supportsProxyEnv && hasEnvironmentProxy()) return fetch(input, { ...init, headers, redirect });

  const { body, signal } = init;
  signal?.throwIfAborted();
  headers.set("content-length", String(Buffer.byteLength(body)));
  const secure = url.protocol === "https:";
  const request = secure ? https.request : http.request;
  const agents = getAgents();
  return new Promise<Response>((resolve, reject) => {
    const req = request(url, {
      agent: secure ? agents.https : agents.http,
      method: "POST",
      headers: Object.fromEntries(headers),
      signal: signal ?? undefined,
    }, (incoming) => {
      try {
        if (redirect === "error" && [301, 302, 303, 307, 308].includes(incoming.statusCode ?? 0)) {
          throw new TypeError("Unexpected redirect from Antigravity endpoint.");
        }
        resolve(toResponse(incoming));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    req.on("error", (error) => reject(signal?.aborted
      ? signal.reason
      : new TypeError(`Antigravity HTTP request failed: ${error.message}`, { cause: error })));
    // HTTP/1.1 connections remain reusable without an explicit keep-alive
    // header. Removing it after creating ClientRequest suppresses its default.
    if (!headers.has("connection")) req.removeHeader("connection");
    req.end(body);
  });
}

/** Owns one session's requests and private connections, independent of policy. */
export function createAntigravityHttpTransport(options?: { onReset?: () => void }) {
  let lifetime = new AbortController();
  let agents: ReturnType<typeof createAgents> | undefined;
  const getAgents = () => agents ??= createAgents();

  function signal(caller?: AbortSignal | null): AbortSignal {
    return caller ? AbortSignal.any([caller, lifetime.signal]) : lifetime.signal;
  }

  function scopedInit(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) {
    const combined = signal(init?.signal ?? (input instanceof Request ? input.signal : undefined));
    combined.throwIfAborted();
    return { ...init, signal: combined };
  }

  const cloudFetch: typeof fetch = async (input, init) =>
    requestProviderPost(input, scopedInit(input, init), getAgents);
  const providerFetch: typeof fetch = async (input, init) => {
    const url = input instanceof URL ? input : URL.parse(input instanceof Request ? input.url : input);
    if (url && /\/v1internal:[^/]+$/.test(url.pathname)) return cloudFetch(input, init);
    if (url?.href === TOKEN_URL && init?.method === "POST" && typeof init.body === "string" &&
        new URLSearchParams(init.body).get("grant_type") === "refresh_token") {
      return requestProviderPost(input, scopedInit(input, { ...init, redirect: "error" }), getAgents);
    }
    return fetch(input, scopedInit(input, init));
  };

  function close(): void {
    lifetime.abort(new Error("Antigravity session transport closed"));
    agents?.http.destroy();
    agents?.https.destroy();
    agents = undefined;
    options?.onReset?.();
  }
  function reset(): void {
    close();
    lifetime = new AbortController();
  }

  return { cloudFetch, fetch: providerFetch, signal, reset, close };
}

const defaultTransport = createAntigravityHttpTransport();
export const fetchCloudCode = defaultTransport.cloudFetch;
export const fetchAntigravityHttp = defaultTransport.fetch;
