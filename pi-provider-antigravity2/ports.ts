import type { Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { SettingItem, SettingsListTheme } from "@earendil-works/pi-tui";

export interface OAuthClientCredentials {
  clientId: string;
  clientSecret: string;
}

export interface OAuthCredentialLike {
  access?: string;
  refresh?: string;
  expires?: number;
  type?: string;
  agyOAuthClient?: OAuthClientCredentials;
}

export type CredentialSource =
  | { modelRegistry?: { getApiKeyForProvider?: (provider: string) => Promise<string | undefined> } }
  | { apiKey?: string }
  | { credential?: OAuthCredentialLike }
  | string
  | null
  | undefined;

export interface ProviderFileConfig {
  oauthClientId?: string;
  oauthClientSecret?: string;
  userAgent?: string;
  settings?: { [key: string]: unknown };
  states?: { [name: string]: { [key: string]: unknown } | undefined };
}

export type QuotaFooterMode = "off" | "smart" | "all";
export type UnsignedToolCallsMode = "fail" | "skip";

export interface SettingsUiDeps {
  createSettingsList?: (
    items: SettingItem[],
    maxVisible: number,
    theme: SettingsListTheme,
    onChange: (id: string, newValue: string) => void,
    onCancel: () => void,
  ) => {
    render(width: number): string[];
    handleInput(data: string): void;
    invalidate(): void;
    updateValue(id: string, newValue: string): void;
  };
  getSettingsListTheme?: () => SettingsListTheme;
}

export interface SettingsFieldDef {
  key: string;
  label: string;
  description?: string;
  options: readonly string[];
  defaultValue?: string;
  optionNotes?: Record<string, string>;
  renderPreview?: (value: string, ctx: ExtensionCommandContext, theme?: Theme) => string | undefined;
  onChange?: (ctx: ExtensionCommandContext, value: string) => Promise<void>;
  prepare?: (ctx: ExtensionCommandContext) => Promise<void>;
}

export interface AvailableModelItem {
  id: string;
  displayName?: string;
  modelEnum?: string;
  remainingFraction?: number;
  supportsThinking?: boolean;
  thinkingBudget?: number;
  thinkingLevel?: number;
  supportsImages?: boolean;
  maxTokens?: number;
  maxOutputTokens?: number;
}

export interface AvailableModelsCatalog {
  models: AvailableModelItem[];
  modelEnums: Record<string, string>;
  agentModelSorts?: string[];
  webSearchModelIds?: string[];
}

export interface CatalogThinking {
  budget?: number;
  level?: number;
}

export interface CatalogSnapshot {
  enums: Record<string, string>;
  runtimeIds: string[];
  thinking: Record<string, CatalogThinking>;
  webSearchModelIds?: string[];
}

export interface CatalogGeneration {
  snapshot: CatalogSnapshot;
  items?: AvailableModelsCatalog;
  version: number;
}

export interface PersistedSnapshot {
  modelEnums: Record<string, string>;
  runtimeIds: string[];
  thinking: Record<string, CatalogThinking>;
  webSearchModelIds?: string[];
}

export interface ThinkingConfig {
  includeThoughts: boolean;
  thinkingBudget?: number;
  thinkingLevel?: string | number;
}

export interface ModelPlan {
  runtimeModelId: string;
  modelEnum: string;
  thinkingConfig: ThinkingConfig;
  isNonGemini: boolean;
  isClaude: boolean;
}

export interface ModelCatalog {
  generation(): CatalogGeneration;
  record(catalogOrRaw: unknown): void;
  restore(persistedOrSnapshot: unknown): void;
  toPersisted(): PersistedSnapshot | undefined;
  loadCachedModels(): Array<Model<any>>;
  refresh(source: CredentialSource, signal?: AbortSignal): Promise<Array<Model<any>>>;
  getWebSearchModelId(): string | undefined;
  resolvePlan(publicModelId: string, effort?: string): ModelPlan;
  formatList(): string;
}

export interface AntigravityPostParams {
  auth: string | { token: string };
  path: string;
  body: unknown;
  endpoint?: string;
  userAgent?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface AntigravityStreamResult {
  response: Response;
  stream: ReadableStream<Uint8Array>;
}

export interface AntigravityClient {
  readonly endpoint: string;
  readonly userAgent: string;

  fetchAvailableModels(source?: CredentialSource, signal?: AbortSignal): Promise<any>;
  retrieveQuotaSummary(source?: CredentialSource, signal?: AbortSignal): Promise<any>;
  streamGenerateContent(params: {
    source: CredentialSource;
    body: unknown;
    endpoint?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<AntigravityStreamResult>;
  postJson<T>(
    source: CredentialSource,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<T>;
}

export interface QuotaBucket {
  bucketId: string;
  displayName: string;
  window?: string;
  resetTime?: string;
  description?: string;
  remainingFraction: number;
}

export interface QuotaGroup {
  displayName: string;
  description?: string;
  buckets: QuotaBucket[];
}

export interface QuotaSummary {
  groups: QuotaGroup[];
  description?: string;
}

export type QuotaColorTone = "error" | "warning" | "dim";
export type QuotaColorizer = (tone: QuotaColorTone, text: string) => string;
export type QuotaColorStyle =
  | { fg: (tone: QuotaColorTone, text: string) => string }
  | QuotaColorizer;

export interface QuotaState {
  [key: string]: unknown;
}

export interface QuotaWindowFractionPair {
  "5h": number;
  weekly: number;
}

export interface QuotaStatusStore {
  loadMode: () => QuotaFooterMode;
  loadQuotaState: () => QuotaState | undefined;
  saveQuotaState: (state: {
    weeklyTo5hRatio: number;
    previousObservation: Record<string, QuotaWindowFractionPair>;
    updatedAt: number;
  }) => boolean;
}

export interface RefreshOptions {
  force?: boolean;
  ignoreMode?: boolean;
  signal?: AbortSignal;
}

export type QuotaStatusCtx = Pick<ExtensionContext, "ui" | "modelRegistry" | "model">;

export interface QuotaStatus {
  bind(pi: ExtensionAPI, requestSignal?: () => AbortSignal): void;
  formatUsage(ctx: ExtensionCommandContext & { signal?: AbortSignal }): Promise<string>;
  inspectUsage(ctx: QuotaStatusCtx & { signal?: AbortSignal }): Promise<string>;
  mode(): QuotaFooterMode;
  refresh(ctx: QuotaStatusCtx, opts?: RefreshOptions): Promise<QuotaSummary | undefined>;
  paint(ctx: QuotaStatusCtx): void;
  ensurePreview(ctx: QuotaStatusCtx): Promise<QuotaSummary | undefined>;
  previewFooter(
    modelId: string | undefined,
    mode: string,
    style?: QuotaColorStyle,
  ): string | undefined;
}

export interface SystemInstructionRewriteRule {
  pattern: string;
  flags?: string;
  replacement: string;
}

export interface RewriteRuleEntry {
  pattern: string;
  flags?: string;
  piOriginal: string | null;
  extensionBuiltIn: string | null;
  userModified: string | null;
}

export interface PromptEntry<T> {
  description: string;
  piOriginal: T;
  extensionBuiltIn: T;
  userModified: T;
}

export interface SystemInstructionRewritesSection {
  description: string;
  defaultFlags: string;
  rules: RewriteRuleEntry[];
}

export interface PromptsCollection {
  preamble: PromptEntry<string>;
  systemInstructionRewrites: SystemInstructionRewritesSection;
  searchSystemInstruction: PromptEntry<string | null>;
  webSearchToolDescription: PromptEntry<string | null>;
  webSearchToolSnippet: PromptEntry<string | null>;
  webSearchToolGuidelines: PromptEntry<string[] | null>;
}

export interface PromptsFileConfig {
  version: number;
  piVersion?: string;
  updatedAt: string;
  note: string;
  prompts: PromptsCollection;
}

export interface BuiltInPromptsBundle {
  descriptions: {
    preamble: string;
    systemInstructionRewrites: string;
    searchSystemInstruction: string;
    webSearchToolDescription: string;
    webSearchToolSnippet: string;
    webSearchToolGuidelines: string;
  };
  defaultRewriteFlags: string;
  systemInstructionRewrites: SystemInstructionRewriteRule[];
  searchSystemInstruction: string;
  webSearchTool: {
    description: string;
    promptSnippet: string;
    promptGuidelines: string[];
  };
}

export interface WafRecoveryState {
  getCachedBlockedSnippets(): string[];
  recordBlockedSnippet(snippet: string): void;
  clear(): void;
  warnAutoRemediationOnce(snippets: readonly string[]): void;
}
