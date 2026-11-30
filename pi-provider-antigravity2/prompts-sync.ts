import * as fs from "node:fs";
import * as path from "node:path";
import { writeJsonAtomically } from "./json-store.ts";
import { getAgentDir } from "./paths.ts";
import type {
  BuiltInPromptsBundle,
  PromptEntry,
  PromptsCollection,
  PromptsFileConfig,
  RewriteRuleEntry,
} from "./ports.ts";
import {
  PROMPTS_FILE_NOTE,
  applySystemInstructionRewrites,
  buildInitialPromptsConfigFromBundle,
  builtInRulesToEntries,
  entriesToActiveRules,
  extractPromptPreamble,
  normalizePromptsConfigObject,
  normalizeStringField,
  resolveOutboundSystemPromptFromConfig,
  resolveSearchSystemInstructionFromConfig,
  resolveWebSearchToolPromptsFromConfig,
} from "./prompt-rewrite.ts";
import { getDefaultPromptsBundle, normalizeGuidelines } from "./prompts-bundle.ts";

export const PROVIDER_PROMPTS_FILE = "pi-provider-antigravity-prompts.json";

const warnedParseErrors = new Set<string>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (Array.isArray(b)) return false;
  if (typeof a === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) => Object.hasOwn(recB, key) && deepEqual(recA[key], recB[key]));
  }
  return false;
}

function isValidRewriteRuleEntryShape(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  if (typeof entry.pattern !== "string") return false;
  if (entry.flags !== undefined && typeof entry.flags !== "string") return false;
  if (entry.piOriginal !== null && typeof entry.piOriginal !== "string") return false;
  if (entry.extensionBuiltIn !== null && typeof entry.extensionBuiltIn !== "string") return false;
  if (entry.userModified !== null && typeof entry.userModified !== "string") return false;
  return true;
}

function isValidStringPromptEntry(entry: unknown, allowNullPiOriginal: boolean): boolean {
  if (!isPlainObject(entry)) return false;
  if (typeof entry.description !== "string") return false;
  if (allowNullPiOriginal) {
    if (entry.piOriginal !== null && normalizeStringField(entry.piOriginal) === undefined) {
      return false;
    }
  } else if (normalizeStringField(entry.piOriginal) === undefined) {
    return false;
  }
  return (
    normalizeStringField(entry.extensionBuiltIn) !== undefined &&
    normalizeStringField(entry.userModified) !== undefined
  );
}

function isValidStringArrayPromptEntry(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  if (typeof entry.description !== "string") return false;
  if (
    entry.piOriginal !== null &&
    (!Array.isArray(entry.piOriginal) || !entry.piOriginal.every((x) => typeof x === "string"))
  ) {
    return false;
  }
  return (
    Array.isArray(entry.extensionBuiltIn) &&
    entry.extensionBuiltIn.every((x) => typeof x === "string") &&
    Array.isArray(entry.userModified) &&
    entry.userModified.every((x) => typeof x === "string")
  );
}

function hasValidPromptsFileShape(raw: Record<string, unknown>): boolean {
  if (
    typeof raw.version !== "number" ||
    typeof raw.updatedAt !== "string" ||
    typeof raw.note !== "string" ||
    !isPlainObject(raw.prompts)
  ) {
    return false;
  }

  const p = raw.prompts;
  if (!isValidStringPromptEntry(p.preamble, false)) return false;

  if (
    !isPlainObject(p.systemInstructionRewrites) ||
    typeof p.systemInstructionRewrites.description !== "string" ||
    typeof p.systemInstructionRewrites.defaultFlags !== "string" ||
    !Array.isArray(p.systemInstructionRewrites.rules) ||
    !p.systemInstructionRewrites.rules.every(isValidRewriteRuleEntryShape)
  ) {
    return false;
  }

  if (!isValidStringPromptEntry(p.searchSystemInstruction, true)) return false;
  if (!isValidStringPromptEntry(p.webSearchToolDescription, true)) return false;
  if (!isValidStringPromptEntry(p.webSearchToolSnippet, true)) return false;
  if (!isValidStringArrayPromptEntry(p.webSearchToolGuidelines)) return false;

  return true;
}

function resolvePiVersionFromEnv(): string | undefined {
  const pkgDir = process.env.PI_PACKAGE_DIR?.trim();
  if (pkgDir) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf-8"));
      if (typeof pkg?.version === "string" && pkg.version.trim()) {
        return pkg.version.trim();
      }
    } catch {
      // Ignore unreadable PI_PACKAGE_DIR.
    }
  }
  return undefined;
}

/**
 * Resolves the prompts JSON file path inside Pi's agent directory
 * (`PI_CODING_AGENT_DIR` or `~/.pi/agent`).
 */
export function defaultPromptsFile(
  env: NodeJS.ProcessEnv = process.env,
  agentDirOverride?: string,
): string {
  return path.join(getAgentDir(env, agentDirOverride), PROVIDER_PROMPTS_FILE);
}

/**
 * Builds a complete initial `PromptsFileConfig` from built-in defaults and an optional session prompt.
 */
export function buildInitialPromptsConfig(
  sessionSystemPromptText = "",
  nowIso: string = new Date().toISOString(),
  piVersion?: string,
  bundle: BuiltInPromptsBundle = getDefaultPromptsBundle(),
): PromptsFileConfig {
  return buildInitialPromptsConfigFromBundle(bundle, sessionSystemPromptText, nowIso, piVersion);
}

/**
 * Loads and parses the prompts JSON file, returning `undefined` when absent or invalid.
 */
export function loadPromptsFile(
  file: string = defaultPromptsFile(),
  bundle: BuiltInPromptsBundle = getDefaultPromptsBundle(),
): PromptsFileConfig | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!isPlainObject(raw)) return undefined;
    return normalizePromptsConfigObject(raw, bundle);
  } catch {
    return undefined;
  }
}

/**
 * Resolves a normalized `PromptsFileConfig` from an explicit config object, a file path,
 * or the default prompts file, falling back to built-in defaults when absent.
 */
export function resolveEffectivePromptsConfig(
  fileOrConfig?: string | PromptsFileConfig,
  bundle: BuiltInPromptsBundle = getDefaultPromptsBundle(),
): PromptsFileConfig {
  if (fileOrConfig && typeof fileOrConfig === "object") {
    return normalizePromptsConfigObject(
      fileOrConfig as unknown as Record<string, unknown>,
      bundle,
    );
  }
  const file = typeof fileOrConfig === "string" ? fileOrConfig : defaultPromptsFile();
  return loadPromptsFile(file, bundle) ?? buildInitialPromptsConfig("", undefined, undefined, bundle);
}

export interface SyncPromptsFileOptions {
  file?: string;
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  sessionSystemPrompt?: string | (() => string | undefined);
  piVersion?: string;
  nowIso?: string;
  bundle?: BuiltInPromptsBundle;
}

export type SyncPromptsReason =
  | "created"
  | "version-unchanged"
  | "file-repaired"
  | "pi-original-updated"
  | "version-recorded"
  | "skipped-empty-prompt"
  | "parse-error";

export interface SyncPromptsFileResult {
  config: PromptsFileConfig;
  file: string;
  written: boolean;
  parseError: boolean;
  reason: SyncPromptsReason;
}

function resolveIncomingPrompt(
  input: string | (() => string | undefined) | undefined,
): string {
  const raw = typeof input === "function" ? input() : input;
  return typeof raw === "string" ? raw : "";
}

function syncStringEntry(
  rawEntry: unknown,
  nextExtValue: string,
  description: string,
  piOriginalValue: string | null,
): PromptEntry<string | null> {
  const entry = isPlainObject(rawEntry) ? rawEntry : undefined;
  const prevExt = normalizeStringField(entry?.extensionBuiltIn);
  const prevUser =
    entry?.userModified === undefined ? undefined : normalizeStringField(entry.userModified);
  const customized =
    prevUser !== undefined && (prevExt === undefined || prevUser !== prevExt);
  return {
    description,
    piOriginal: piOriginalValue,
    extensionBuiltIn: nextExtValue,
    userModified: customized ? prevUser : nextExtValue,
  };
}

function syncStringArrayEntry(
  rawEntry: unknown,
  nextExtValue: string[],
  description: string,
): PromptEntry<string[] | null> {
  const entry = isPlainObject(rawEntry) ? rawEntry : undefined;
  const prevExt = Array.isArray(entry?.extensionBuiltIn)
    ? normalizeGuidelines(entry.extensionBuiltIn)
    : undefined;
  const prevUser = Array.isArray(entry?.userModified)
    ? normalizeGuidelines(entry.userModified)
    : undefined;
  const customized =
    prevUser !== undefined && (prevExt === undefined || !deepEqual(prevUser, prevExt));
  return {
    description,
    piOriginal: null,
    extensionBuiltIn: [...nextExtValue],
    userModified: customized ? prevUser : [...nextExtValue],
  };
}

function buildUpdatedCollection(
  rawExisting: Record<string, unknown>,
  targetPiPreamble: string,
  builtIn: BuiltInPromptsBundle,
): PromptsCollection {
  const normalizedExisting = normalizePromptsConfigObject(rawExisting, builtIn);
  const rawPrompts = isPlainObject(rawExisting.prompts) ? rawExisting.prompts : undefined;

  const rawPreamble = isPlainObject(rawPrompts?.preamble) ? rawPrompts.preamble : undefined;
  const rawRewrites = isPlainObject(rawPrompts?.systemInstructionRewrites)
    ? rawPrompts.systemInstructionRewrites
    : undefined;

  const nextDefaultFlags =
    typeof rawRewrites?.defaultFlags === "string" && rawRewrites.defaultFlags.trim()
      ? rawRewrites.defaultFlags.trim()
      : builtIn.defaultRewriteFlags;

  const builtInByPattern = new Map(
    builtIn.systemInstructionRewrites.map((r) => [r.pattern, r] as const),
  );

  let nextRewriteEntries: RewriteRuleEntry[];
  if (Array.isArray(rawRewrites?.rules)) {
    const synced: RewriteRuleEntry[] = [];
    const seenPatterns = new Set<string>();
    for (const rawRule of rawRewrites.rules) {
      if (!isPlainObject(rawRule) || typeof rawRule.pattern !== "string") continue;
      seenPatterns.add(rawRule.pattern);
      const match = builtInByPattern.get(rawRule.pattern);
      const nextExt = match ? match.replacement : null;
      const prevExt =
        rawRule.extensionBuiltIn === null || typeof rawRule.extensionBuiltIn === "string"
          ? rawRule.extensionBuiltIn
          : undefined;
      const hasUserVal =
        rawRule.userModified === null || typeof rawRule.userModified === "string";
      const prevUser = hasUserVal ? (rawRule.userModified as string | null) : undefined;
      const customized =
        prevUser !== undefined && (prevExt === undefined || prevUser !== prevExt);
      const resolvedFlags =
        typeof rawRule.flags === "string" ? rawRule.flags : match?.flags;

      synced.push({
        pattern: rawRule.pattern,
        ...(typeof resolvedFlags === "string" ? { flags: resolvedFlags } : {}),
        piOriginal: null,
        extensionBuiltIn: nextExt,
        userModified: customized ? prevUser : nextExt,
      });
    }
    for (const builtInRule of builtIn.systemInstructionRewrites) {
      if (seenPatterns.has(builtInRule.pattern)) continue;
      synced.push({
        pattern: builtInRule.pattern,
        ...(builtInRule.flags ? { flags: builtInRule.flags } : {}),
        piOriginal: null,
        extensionBuiltIn: builtInRule.replacement,
        userModified: builtInRule.replacement,
      });
    }
    nextRewriteEntries = synced;
  } else {
    nextRewriteEntries = builtInRulesToEntries(builtIn.systemInstructionRewrites);
  }

  const prevPiPreamble = normalizedExisting.prompts.preamble.piOriginal;
  const nextExtPreamble = applySystemInstructionRewrites(
    targetPiPreamble,
    builtIn.systemInstructionRewrites,
    builtIn.defaultRewriteFlags,
  );
  const prevExtPreamble = normalizeStringField(rawPreamble?.extensionBuiltIn) ?? "";
  const prevUserPreamble = normalizeStringField(rawPreamble?.userModified);
  const prevUserRewrittenPrevPi = applySystemInstructionRewrites(
    prevPiPreamble,
    entriesToActiveRules(normalizedExisting.prompts.systemInstructionRewrites.rules),
    normalizedExisting.prompts.systemInstructionRewrites.defaultFlags,
  );
  const userPreambleCustomized =
    prevUserPreamble !== undefined &&
    prevUserPreamble.length > 0 &&
    prevUserPreamble !== prevExtPreamble &&
    prevUserPreamble !== prevUserRewrittenPrevPi;
  const nextUserPreamble = userPreambleCustomized
    ? prevUserPreamble
    : applySystemInstructionRewrites(
        targetPiPreamble,
        entriesToActiveRules(nextRewriteEntries),
        nextDefaultFlags,
      );

  return {
    preamble: {
      description: builtIn.descriptions.preamble,
      piOriginal: targetPiPreamble,
      extensionBuiltIn: nextExtPreamble,
      userModified: nextUserPreamble,
    },
    systemInstructionRewrites: {
      description: builtIn.descriptions.systemInstructionRewrites,
      defaultFlags: nextDefaultFlags,
      rules: nextRewriteEntries,
    },
    searchSystemInstruction: syncStringEntry(
      rawPrompts?.searchSystemInstruction,
      builtIn.searchSystemInstruction,
      builtIn.descriptions.searchSystemInstruction,
      null,
    ),
    webSearchToolDescription: syncStringEntry(
      rawPrompts?.webSearchToolDescription,
      builtIn.webSearchTool.description,
      builtIn.descriptions.webSearchToolDescription,
      null,
    ),
    webSearchToolSnippet: syncStringEntry(
      rawPrompts?.webSearchToolSnippet,
      builtIn.webSearchTool.promptSnippet,
      builtIn.descriptions.webSearchToolSnippet,
      null,
    ),
    webSearchToolGuidelines: syncStringArrayEntry(
      rawPrompts?.webSearchToolGuidelines,
      builtIn.webSearchTool.promptGuidelines,
      builtIn.descriptions.webSearchToolGuidelines,
    ),
  };
}

/**
 * Manages `pi-provider-antigravity-prompts.json` lifecycle.
 */
export function syncPromptsFile(options?: SyncPromptsFileOptions): SyncPromptsFileResult {
  const file = options?.file ?? defaultPromptsFile(options?.env, options?.agentDir);
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const currentPiVersion = options?.piVersion?.trim() || resolvePiVersionFromEnv();
  const builtIn = options?.bundle ?? getDefaultPromptsBundle();

  let rawExisting: Record<string, unknown> | undefined;
  try {
    const content = fs.readFileSync(file, "utf-8");
    const parsed = JSON.parse(content);
    if (!isPlainObject(parsed)) {
      const fallbackPrompt = resolveIncomingPrompt(options?.sessionSystemPrompt);
      return {
        config: buildInitialPromptsConfig(fallbackPrompt, nowIso, currentPiVersion, builtIn),
        file,
        written: false,
        parseError: true,
        reason: "parse-error",
      };
    }
    rawExisting = parsed;
  } catch (err: any) {
    if (err?.code !== "ENOENT") {
      if (!warnedParseErrors.has(file)) {
        warnedParseErrors.add(file);
        console.warn(
          `[pi-provider-antigravity2] Failed to read/parse ${file}; keeping existing file untouched and using defaults.`,
        );
      }
      const fallbackPrompt = resolveIncomingPrompt(options?.sessionSystemPrompt);
      return {
        config: buildInitialPromptsConfig(fallbackPrompt, nowIso, currentPiVersion, builtIn),
        file,
        written: false,
        parseError: true,
        reason: "parse-error",
      };
    }
  }

  if (!rawExisting) {
    const incomingPrompt = resolveIncomingPrompt(options?.sessionSystemPrompt);
    const initial = buildInitialPromptsConfig(incomingPrompt, nowIso, currentPiVersion, builtIn);
    const written = writeJsonAtomically(file, initial);
    return {
      config: initial,
      file,
      written,
      parseError: false,
      reason: "created",
    };
  }

  const existingConfig = normalizePromptsConfigObject(rawExisting, builtIn);
  const storedPiVersion =
    typeof rawExisting.piVersion === "string" && rawExisting.piVersion.trim()
      ? rawExisting.piVersion.trim()
      : undefined;

  if (currentPiVersion && storedPiVersion === currentPiVersion) {
    const keptPiPreamble = existingConfig.prompts.preamble.piOriginal;
    const nextPrompts = buildUpdatedCollection(rawExisting, keptPiPreamble, builtIn);
    const needsRepair =
      !hasValidPromptsFileShape(rawExisting) || !deepEqual(existingConfig.prompts, nextPrompts);

    if (!needsRepair) {
      return {
        config: existingConfig,
        file,
        written: false,
        parseError: false,
        reason: "version-unchanged",
      };
    }

    const repairedConfig: PromptsFileConfig = {
      version: typeof rawExisting.version === "number" ? rawExisting.version : 1,
      piVersion: currentPiVersion,
      updatedAt: nowIso,
      note: PROMPTS_FILE_NOTE,
      prompts: nextPrompts,
    };
    const written = writeJsonAtomically(file, repairedConfig);
    return {
      config: repairedConfig,
      file,
      written,
      parseError: false,
      reason: "file-repaired",
    };
  }

  const incomingPrompt = resolveIncomingPrompt(options?.sessionSystemPrompt);
  if (!incomingPrompt) {
    const keptPiPreamble = existingConfig.prompts.preamble.piOriginal;
    const nextPrompts = buildUpdatedCollection(rawExisting, keptPiPreamble, builtIn);
    const needsRepair =
      !hasValidPromptsFileShape(rawExisting) || !deepEqual(existingConfig.prompts, nextPrompts);

    if (needsRepair) {
      const repairedConfig: PromptsFileConfig = {
        version: typeof rawExisting.version === "number" ? rawExisting.version : 1,
        ...(storedPiVersion ? { piVersion: storedPiVersion } : {}),
        updatedAt: nowIso,
        note: PROMPTS_FILE_NOTE,
        prompts: nextPrompts,
      };
      const written = writeJsonAtomically(file, repairedConfig);
      return {
        config: repairedConfig,
        file,
        written,
        parseError: false,
        reason: "file-repaired",
      };
    }

    return {
      config: existingConfig,
      file,
      written: false,
      parseError: false,
      reason: "skipped-empty-prompt",
    };
  }

  const { preamble: incomingPreamble } = extractPromptPreamble(incomingPrompt);
  const piOriginalChanged =
    existingConfig.prompts.preamble.piOriginal !== incomingPreamble ||
    existingConfig.prompts.systemInstructionRewrites.rules.some((r) => r.piOriginal !== null) ||
    existingConfig.prompts.searchSystemInstruction.piOriginal !== null ||
    existingConfig.prompts.webSearchToolDescription.piOriginal !== null ||
    existingConfig.prompts.webSearchToolSnippet.piOriginal !== null ||
    existingConfig.prompts.webSearchToolGuidelines.piOriginal !== null;

  const targetPiPreamble = piOriginalChanged
    ? incomingPreamble
    : existingConfig.prompts.preamble.piOriginal;
  const nextPrompts = buildUpdatedCollection(rawExisting, targetPiPreamble, builtIn);

  if (!piOriginalChanged) {
    const needsRepair =
      !hasValidPromptsFileShape(rawExisting) || !deepEqual(existingConfig.prompts, nextPrompts);

    if (needsRepair || (currentPiVersion && storedPiVersion !== currentPiVersion)) {
      const nextConfig: PromptsFileConfig = {
        version: typeof rawExisting.version === "number" ? rawExisting.version : 1,
        ...(currentPiVersion ? { piVersion: currentPiVersion } : {}),
        updatedAt: nowIso,
        note: PROMPTS_FILE_NOTE,
        prompts: nextPrompts,
      };
      const written = writeJsonAtomically(file, nextConfig);
      return {
        config: nextConfig,
        file,
        written,
        parseError: false,
        reason: needsRepair ? "file-repaired" : "version-recorded",
      };
    }

    return {
      config: existingConfig,
      file,
      written: false,
      parseError: false,
      reason: "version-unchanged",
    };
  }

  const nextConfig: PromptsFileConfig = {
    version: 1,
    ...(currentPiVersion ? { piVersion: currentPiVersion } : {}),
    updatedAt: nowIso,
    note: PROMPTS_FILE_NOTE,
    prompts: nextPrompts,
  };

  const written = writeJsonAtomically(file, nextConfig);
  return {
    config: nextConfig,
    file,
    written,
    parseError: false,
    reason: "pi-original-updated",
  };
}

export function resolveOutboundSystemPrompt(
  incomingSystemPrompt: string,
  fileOrConfig?: string | PromptsFileConfig,
  bundle?: BuiltInPromptsBundle,
): string {
  return resolveOutboundSystemPromptFromConfig(
    incomingSystemPrompt,
    resolveEffectivePromptsConfig(fileOrConfig, bundle),
  );
}

export function resolveSearchSystemInstruction(
  fileOrConfig?: string | PromptsFileConfig,
  bundle?: BuiltInPromptsBundle,
): string {
  return resolveSearchSystemInstructionFromConfig(
    resolveEffectivePromptsConfig(fileOrConfig, bundle),
  );
}

export interface PromptSyncExtensionLike {
  on?: (event: string, handler: (event: any, ctx: any) => any) => void;
}

export function initializePromptSync(
  pi: PromptSyncExtensionLike,
  options?: {
    file?: string;
    env?: NodeJS.ProcessEnv;
    agentDir?: string;
    piVersion?: string;
    bundle?: BuiltInPromptsBundle;
  },
): string {
  const file = options?.file ?? defaultPromptsFile(options?.env, options?.agentDir);
  const piVersion = options?.piVersion;
  const bundle = options?.bundle ?? getDefaultPromptsBundle();

  if (fs.existsSync(file)) {
    syncPromptsFile({ file, piVersion, bundle });
  }

  if (typeof pi.on === "function") {
    pi.on("session_start", (_event, ctx) => {
      syncPromptsFile({
        file,
        piVersion,
        bundle,
        sessionSystemPrompt: () =>
          typeof ctx?.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined,
      });
    });

    pi.on("before_agent_start", (event, ctx) => {
      syncPromptsFile({
        file,
        piVersion,
        bundle,
        sessionSystemPrompt: () =>
          typeof event?.systemPrompt === "string" && event.systemPrompt.length > 0
            ? event.systemPrompt
            : typeof ctx?.getSystemPrompt === "function"
              ? ctx.getSystemPrompt()
              : undefined,
      });
    });
  }

  return file;
}

export function resolveWebSearchToolPrompts(
  fileOrConfig?: string | PromptsFileConfig,
  bundle?: BuiltInPromptsBundle,
): {
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
} {
  return resolveWebSearchToolPromptsFromConfig(
    resolveEffectivePromptsConfig(fileOrConfig, bundle),
  );
}
