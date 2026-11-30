import {
  calculateCost,
  collapseSystemMessages,
  getCurrentSystemPrompt,
  getCurrentTools,
  registerSessionResourceCleanup,
  type Model,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/compat";
import {
  type ExtensionAPI,
  getSettingsListTheme,
  VERSION as PI_VERSION,
} from "@earendil-works/pi-coding-agent";
import { SettingsList } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { AntigravityAuthError, getApiKey, loginAntigravity, refreshAntigravityToken, syncAntigravityClient } from "./auth.ts";
import { createAntigravityCommands } from "./commands.ts";
import { PROVIDER_API } from "./constants.ts";
import { createAntigravityHttpTransport } from "./http.ts";
import { importAgyLogin } from "./import-agy.ts";
import { createModelCatalog } from "./model-catalog.ts";
import { getAgentDir } from "./paths.ts";
import { getDefaultPromptsBundle } from "./prompts-bundle.ts";
import { initializePromptSync } from "./prompts-sync.ts";
import {
  DEFAULT_ENDPOINT,
  createAntigravityClient,
  PROVIDER_ID,
  PROVIDER_NAME,
} from "./protocol.ts";
import { createQuotaStatus } from "./quota-status.ts";
import { registerWebSearchTool } from "./search.ts";
import { type AntigravityStreamOptions, streamAntigravity } from "./stream.ts";
import { createWafRecoveryState } from "./waf-recovery.ts";

function isOfflineMode(): boolean {
  if (process.argv.includes("--offline")) return true;
  const raw = process.env.PI_OFFLINE?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * Pi extension entrypoint registering the Antigravity provider, OAuth flow,
 * `/antigravity` management command, quota footer status, and `antigravity_websearch` tool.
 */
export default function antigravityProviderExtension(pi: ExtensionAPI) {
  const agentDir = getAgentDir();
  const promptsBundle = getDefaultPromptsBundle();
  const promptsFile = initializePromptSync(pi, {
    agentDir,
    piVersion: PI_VERSION,
    bundle: promptsBundle,
  });

  const wafState = createWafRecoveryState();
  const transport = createAntigravityHttpTransport({ onReset: () => wafState.clear() });
  let unregisterCleanup: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    unregisterCleanup?.();
    unregisterCleanup = sessionId ? registerSessionResourceCleanup(id => {
      if (id === sessionId) transport.reset();
    }) : undefined;
  });
  pi.on("session_shutdown", () => {
    unregisterCleanup?.();
    unregisterCleanup = undefined;
    transport.close();
  });
  const client = createAntigravityClient({ fetch: transport.fetch });
  const catalog = createModelCatalog({ client, agentDir });
  const quotaStatus = createQuotaStatus({ client });
  // No refreshModels hook: Pi's model selectors must not start catalog or OAuth I/O.
  const registerModels = (models: Array<Model<any>>) => {
    pi.registerProvider(PROVIDER_ID, {
      name: PROVIDER_NAME,
      baseUrl: DEFAULT_ENDPOINT,
      api: PROVIDER_API,
      models,
      oauth: {
        name: PROVIDER_NAME,
        isSubscription: true,
        login: (callbacks) => loginAntigravity(callbacks, transport.fetch),
        refreshToken: (credentials, signal) =>
          refreshAntigravityToken(credentials, transport.signal(signal), transport.fetch),
        getApiKey,
      },
      streamSimple: (model, context, options) =>
        streamAntigravity(
          model,
          context,
          { ...(options as AntigravityStreamOptions | undefined), signal: transport.signal(options?.signal) },
          catalog,
          client,
          {
            createStream: createAssistantMessageEventStream,
            calculateCost,
            contextHelpers: {
              collapseSystemMessages,
              getCurrentSystemPrompt,
              getCurrentTools,
            },
          },
          { promptsFile, promptsBundle, fetchImpl: transport.fetch, wafState },
        ),
    });
  };
  registerModels(catalog.loadCachedModels());

  const commands = createAntigravityCommands({
    quotaStatus,
    catalog,
    client,
    async refreshModels(ctx) {
      if (isOfflineMode()) throw new Error("Cannot refresh models in offline mode.");
      const models = await catalog.refresh(ctx, transport.signal(ctx.signal));
      registerModels(models);
    },
    syncClient: (signal) => syncAntigravityClient(transport.signal(signal), transport.fetch),
    importAgy: (signal, confirmReplace) => {
      if (isOfflineMode()) throw new AntigravityAuthError("Cannot import agy login in offline mode.");
      return importAgyLogin(transport.signal(signal), transport.fetch, { confirmReplace });
    },
    uiDeps: {
      getSettingsListTheme,
      createSettingsList: (items, maxVisible, theme, onChange, onCancel) =>
        new SettingsList(items, maxVisible, theme, onChange, onCancel),
    },
  });

  quotaStatus.bind(pi, transport.signal);
  registerWebSearchTool(pi, { client, catalog, typeBuilder: Type, promptsFile, promptsBundle });

  pi.registerCommand(PROVIDER_ID, {
    description: "Manage Antigravity usage, models, client settings, and login",
    getArgumentCompletions: (prefix) => commands.complete(prefix),
    handler: (args, ctx) => commands.handle(args, ctx),
  });
}
