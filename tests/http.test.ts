import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createGzip, gzipSync } from "node:zlib";
import { createAntigravityHttpTransport } from "../pi-provider-antigravity2/http.ts";
import { AntigravityHttpError, createAntigravityClient } from "../pi-provider-antigravity2/protocol.ts";

async function startServer(t: TestContext, listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("Cloud Code sends gzip without Accept or Connection and reuses HTTP/1.1 sockets", { timeout: 5000 }, async (t) => {
  const seen: Array<{ headers: Record<string, unknown>; body: string; socket: object }> = [];
  const payload = { models: { sample: { name: "测试" } } };
  const gzip = gzipSync(JSON.stringify(payload));
  const endpoint = await startServer(t, (req, res) => {
    req.setEncoding("utf8");
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      seen.push({ headers: req.headers, body, socket: req.socket });
      res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip" });
      res.end(gzip);
    });
  });

  const client = createAntigravityClient({ endpoint, userAgent: "test-agent" });
  const source = { apiKey: JSON.stringify({ token: "synthetic", projectId: "项目" }) };
  assert.deepEqual(await client.fetchAvailableModels(source), payload);
  assert.deepEqual(await client.fetchAvailableModels(source), payload);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].socket, seen[1].socket);
  for (const { headers, body } of seen) {
    assert.deepEqual(headers, {
      host: new URL(endpoint).host,
      "accept-encoding": "gzip",
      authorization: "Bearer synthetic",
      "content-length": String(Buffer.byteLength(body)),
      "content-type": "application/json",
      "user-agent": "test-agent",
    });
    assert.deepEqual(JSON.parse(body), { project: "项目" });
  }

  await client.postJson(source, "v1internal:generateContent", {}, undefined, {
    Accept: "application/json", Host: "not-the-endpoint.invalid", "Accept-Encoding": "gzip, br",
  });
  assert.equal(seen[2].headers.host, new URL(endpoint).host);
  assert.equal(seen[2].headers.accept, "application/json");
  assert.equal(seen[2].headers["accept-encoding"], "gzip, br");
});

test("Cloud Code preserves compressed errors and does not follow redirects", { timeout: 5000 }, async (t) => {
  const hits: string[] = [];
  const endpoint = await startServer(t, (req, res) => {
    hits.push(req.url ?? "");
    req.resume();
    if (req.url === "/v1internal:redirect") {
      res.writeHead(307, { location: "/target" });
      res.end();
    } else {
      res.writeHead(429, { "Content-Encoding": "gzip", "Retry-After": "12" });
      res.end(gzipSync('{"error":"quota"}'));
    }
  });
  const client = createAntigravityClient({ endpoint });
  const source = { apiKey: "synthetic" };
  await assert.rejects(client.postJson(source, "v1internal:limited"), (error: unknown) => {
    assert.ok(error instanceof AntigravityHttpError);
    assert.equal(error.status, 429);
    assert.equal(error.retryAfter, "12");
    assert.equal(error.errorBody, '{"error":"quota"}');
    return true;
  });
  await assert.rejects(client.postJson(source, "v1internal:redirect"), (error: unknown) => {
    assert.ok(error instanceof AntigravityHttpError);
    assert.equal(error.status, 307);
    return true;
  });
  assert.deepEqual(hits, ["/v1internal:limited", "/v1internal:redirect"]);
});

test("session transport cleanup cancels gzip streams, closes pooled sockets and permits new requests", {
  timeout: 5000,
}, async (t) => {
  const streamClosed = Promise.withResolvers<void>();
  const pooledClosed = Promise.withResolvers<void>();
  const sockets: object[] = [];
  const connections: Array<string | undefined> = [];
  const endpoint = await startServer(t, (req, res) => {
    connections.push(req.headers.connection);
    req.resume();
    if (req.url?.includes("streamGenerateContent")) {
      req.socket.once("close", () => streamClosed.resolve());
      res.writeHead(200, { "Content-Type": "text/event-stream", "Content-Encoding": "gzip" });
      const gzip = createGzip();
      res.once("close", () => gzip.destroy());
      gzip.pipe(res);
      gzip.write("data: {}\n\n");
      gzip.flush();
      return;
    }

    sockets.push(req.socket);
    if (sockets.length === 1) req.socket.once("close", () => pooledClosed.resolve());
    res.end("{}");
  });

  const transport = createAntigravityHttpTransport();
  const other = createAntigravityHttpTransport();
  t.after(() => { transport.close(); other.close(); });
  const client = createAntigravityClient({ endpoint, fetch: transport.fetch });
  const otherClient = createAntigravityClient({ endpoint, fetch: other.fetch });
  const source = { apiKey: "synthetic" };
  const oldSignal = transport.signal();
  const { stream } = await client.streamGenerateContent({ source, body: {} });
  const reader = stream.getReader();
  const first = await reader.read();
  assert.equal(Buffer.from(first.value ?? []).toString(), "data: {}\n\n");
  await client.fetchAvailableModels(source);
  await otherClient.fetchAvailableModels(source);

  const waiting = reader.read();
  transport.reset();
  await assert.rejects(waiting);
  await Promise.all([streamClosed.promise, pooledClosed.promise]);
  assert.ok(oldSignal.aborted);
  await assert.rejects(client.fetchAvailableModels(source, oldSignal), /session transport closed/);

  await otherClient.fetchAvailableModels(source);
  await client.fetchAvailableModels(source);
  assert.equal(sockets[1], sockets[2], "Other transport should retain its connection");
  assert.notEqual(sockets[0], sockets[3], "Reset transport should open a new connection");
  assert.deepEqual(connections, [undefined, undefined, undefined, undefined, undefined]);

  transport.close();
  await assert.rejects(client.fetchAvailableModels(source), /session transport closed/);
});
