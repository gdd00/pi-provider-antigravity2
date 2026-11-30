import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import { registerHooks } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const MOCK_MODULES: Record<string, string> = {
  "mock:pi-ai": `
    export function calculateCost() {}
    export function collapseSystemMessages(ctx) { return { messages: ctx?.messages ?? [] }; }
    export function getCurrentSystemPrompt() { return undefined; }
    export function getCurrentTools() { return []; }
    export function registerSessionResourceCleanup(cb) {
      globalThis.__ag2CleanupCallbacks = globalThis.__ag2CleanupCallbacks || [];
      globalThis.__ag2CleanupCallbacks.push(cb);
      return () => {
        const idx = globalThis.__ag2CleanupCallbacks.indexOf(cb);
        if (idx >= 0) globalThis.__ag2CleanupCallbacks.splice(idx, 1);
      };
    }
  `,
  "mock:pi-ai-compat": `
    export function createAssistantMessageEventStream() {
      return { push() {}, end() {}, result: async () => ({}) };
    }
  `,
  "mock:pi-coding-agent": `
    export const VERSION = "1.5.20";
    export function getSettingsListTheme() { return {}; }
  `,
  "mock:pi-tui": `
    export class SettingsList {
      render() { return []; }
      handleInput() {}
      invalidate() {}
      updateValue() {}
    }
  `,
  "mock:typebox": `
    export const Type = {
      Object: (props) => ({ type: "object", properties: props }),
      String: (opts) => ({ type: "string", ...opts }),
      Optional: (schema) => schema,
    };
  `,
};

const SPECIFIER_TO_MOCK: Record<string, string> = {
  "@earendil-works/pi-ai": "mock:pi-ai",
  "@earendil-works/pi-ai/compat": "mock:pi-ai-compat",
  "@earendil-works/pi-coding-agent": "mock:pi-coding-agent",
  "@earendil-works/pi-tui": "mock:pi-tui",
  "typebox": "mock:typebox",
};

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const mapped = SPECIFIER_TO_MOCK[specifier];
    if (mapped) {
      return { url: mapped, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const source = MOCK_MODULES[url];
    if (source !== undefined) {
      return { format: "module", source, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

test("antigravityProviderExtension wires provider, command, tool, and session lifecycle hooks", async (t) => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ag2-index-test-"));
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    hooks.deregister();
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  const { default: antigravityProviderExtension } = await import(
    "../pi-provider-antigravity2/index.ts"
  );

  const providers = new Map<string, any>();
  const registeredTools = new Map<string, any>();
  const commands = new Map<string, any>();
  const events = new Map<string, Array<(...args: any[]) => unknown>>();

  const mockPi: any = {
    registerProvider(id: string, def: any) {
      providers.set(id, def);
    },
    registerTool(def: any) {
      registeredTools.set(def.name, def);
    },
    registerCommand(name: string, def: any) {
      commands.set(name, def);
    },
    on(event: string, handler: (...args: any[]) => unknown) {
      const list = events.get(event) ?? [];
      list.push(handler);
      events.set(event, list);
    },
  };

  antigravityProviderExtension(mockPi);

  // Provider registration
  const provider = providers.get("antigravity");
  assert.ok(provider);
  assert.equal(provider.name, "Antigravity");
  assert.equal(provider.api, "antigravity-api");
  assert.equal(provider.baseUrl, "https://daily-cloudcode-pa.googleapis.com");
  assert.ok(Array.isArray(provider.models));
  assert.equal(typeof provider.streamSimple, "function");
  assert.equal(provider.oauth?.isSubscription, true);
  assert.equal(typeof provider.oauth?.login, "function");
  assert.equal(typeof provider.oauth?.refreshToken, "function");
  assert.equal(typeof provider.oauth?.getApiKey, "function");

  // Tool registration
  const searchTool = registeredTools.get("antigravity_websearch");
  assert.ok(searchTool);
  assert.equal(typeof searchTool.execute, "function");

  // Command registration + completion wiring
  const command = commands.get("antigravity");
  assert.ok(command);
  assert.equal(typeof command.handler, "function");
  const completions = command.getArgumentCompletions("");
  assert.deepEqual(
    completions?.map((c: { value: string }) => c.value),
    ["usage", "models", "refresh", "sync-client", "import-agy", "settings", "websearch", "login"],
  );

  // Lifecycle hooks wired (prompt sync + transport + quota status)
  assert.ok((events.get("session_start")?.length ?? 0) >= 2);
  assert.ok((events.get("before_agent_start")?.length ?? 0) >= 1);
  assert.ok((events.get("model_select")?.length ?? 0) >= 1);
  assert.ok((events.get("agent_settled")?.length ?? 0) >= 1);
  assert.ok((events.get("session_shutdown")?.length ?? 0) >= 1);

  // Trigger session_start & session_shutdown cleanly
  for (const handler of events.get("session_start") ?? []) {
    await handler({}, { sessionManager: { getSessionId: () => "sess-1" }, ui: { setStatus() {} } });
  }
  for (const handler of events.get("session_shutdown") ?? []) {
    await handler({}, {});
  }
});
