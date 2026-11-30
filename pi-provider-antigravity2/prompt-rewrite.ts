import type {
  BuiltInPromptsBundle,
  PromptsCollection,
  PromptsFileConfig,
  RewriteRuleEntry,
  SystemInstructionRewriteRule,
} from "./ports.ts";

export type {
  BuiltInPromptsBundle,
  PromptsCollection,
  PromptsFileConfig,
  RewriteRuleEntry,
  SystemInstructionRewriteRule,
};

export const PROMPTS_FILE_NOTE =
  "Each entry has piOriginal (from Pi), extensionBuiltIn (built-in default), and userModified (active at runtime). " +
  "piOriginal and extensionBuiltIn are for reference only; edit userModified to customize. " +
  "File is generated from Pi only when missing; piOriginal is re-checked only when piVersion changes, while file integrity is always checked.";

const warnedInvalidPatterns = new Set<string>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizeStringField(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.every((item) => typeof item === "string")) {
    return raw.join("\n");
  }
  return undefined;
}

function normalizeGuidelines(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

function normalizeRewriteRuleEntries(raw: unknown): RewriteRuleEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: RewriteRuleEntry[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.pattern !== "string") continue;
    const piOriginal =
      item.piOriginal === null || typeof item.piOriginal === "string" ? item.piOriginal : null;
    const extensionBuiltIn =
      item.extensionBuiltIn === null || typeof item.extensionBuiltIn === "string"
        ? item.extensionBuiltIn
        : null;
    const userModified =
      item.userModified === null || typeof item.userModified === "string"
        ? item.userModified
        : extensionBuiltIn;
    entries.push({
      pattern: item.pattern,
      ...(typeof item.flags === "string" ? { flags: item.flags } : {}),
      piOriginal,
      extensionBuiltIn,
      userModified,
    });
  }
  return entries;
}

/**
 * Extracts only the opening preamble of Pi's system prompt (the part modified by this extension)
 * while leaving `<tools>`, `<rules>`, `<docs>`, `<skills>`, and `<cwd>` in `rest`.
 */
export function extractPromptPreamble(fullPrompt: string): { preamble: string; rest: string } {
  if (!fullPrompt) return { preamble: "", rest: "" };
  const sectionMatch = /\n\n<[a-z][a-z0-9_-]*>\n/.exec(fullPrompt);
  if (sectionMatch) {
    return {
      preamble: fullPrompt.slice(0, sectionMatch.index),
      rest: fullPrompt.slice(sectionMatch.index),
    };
  }
  const sepIdx = fullPrompt.indexOf("\n\n");
  if (sepIdx !== -1) {
    return {
      preamble: fullPrompt.slice(0, sepIdx),
      rest: fullPrompt.slice(sepIdx),
    };
  }
  return { preamble: fullPrompt, rest: "" };
}

export function entriesToActiveRules(
  entries: readonly RewriteRuleEntry[],
): SystemInstructionRewriteRule[] {
  const rules: SystemInstructionRewriteRule[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.pattern !== "string" || typeof entry.userModified !== "string") {
      continue;
    }
    rules.push({
      pattern: entry.pattern,
      ...(typeof entry.flags === "string" ? { flags: entry.flags } : {}),
      replacement: entry.userModified,
    });
  }
  return rules;
}

/**
 * Applies regex rewrite rules to a system prompt string without throwing on malformed patterns.
 */
export function applySystemInstructionRewrites(
  text: string,
  rules: readonly SystemInstructionRewriteRule[],
  defaultFlags = "gi",
): string {
  let adapted = text;
  const fallbackFlags = defaultFlags || "gi";
  for (const rule of rules) {
    if (!rule || typeof rule.pattern !== "string" || typeof rule.replacement !== "string") {
      continue;
    }
    const flags = rule.flags ?? fallbackFlags;
    try {
      const regex = new RegExp(rule.pattern, flags);
      adapted = adapted.replace(regex, rule.replacement);
    } catch (err) {
      const key = `${rule.pattern}::${flags}`;
      if (!warnedInvalidPatterns.has(key)) {
        warnedInvalidPatterns.add(key);
        console.warn(
          `[pi-provider-antigravity2] Ignoring invalid systemInstructionRewrites regex /${rule.pattern}/${flags}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return adapted;
}

export function builtInRulesToEntries(
  rules: readonly SystemInstructionRewriteRule[],
): RewriteRuleEntry[] {
  return rules.map((r) => ({
    pattern: r.pattern,
    ...(typeof r.flags === "string" ? { flags: r.flags } : {}),
    piOriginal: null,
    extensionBuiltIn: r.replacement,
    userModified: r.replacement,
  }));
}

export function buildPromptsCollection(
  piPreamble: string,
  builtIn: BuiltInPromptsBundle,
): PromptsCollection {
  const builtInPreamble = applySystemInstructionRewrites(
    piPreamble,
    builtIn.systemInstructionRewrites,
    builtIn.defaultRewriteFlags,
  );
  return {
    preamble: {
      description: builtIn.descriptions.preamble,
      piOriginal: piPreamble,
      extensionBuiltIn: builtInPreamble,
      userModified: builtInPreamble,
    },
    systemInstructionRewrites: {
      description: builtIn.descriptions.systemInstructionRewrites,
      defaultFlags: builtIn.defaultRewriteFlags,
      rules: builtInRulesToEntries(builtIn.systemInstructionRewrites),
    },
    searchSystemInstruction: {
      description: builtIn.descriptions.searchSystemInstruction,
      piOriginal: null,
      extensionBuiltIn: builtIn.searchSystemInstruction,
      userModified: builtIn.searchSystemInstruction,
    },
    webSearchToolDescription: {
      description: builtIn.descriptions.webSearchToolDescription,
      piOriginal: null,
      extensionBuiltIn: builtIn.webSearchTool.description,
      userModified: builtIn.webSearchTool.description,
    },
    webSearchToolSnippet: {
      description: builtIn.descriptions.webSearchToolSnippet,
      piOriginal: null,
      extensionBuiltIn: builtIn.webSearchTool.promptSnippet,
      userModified: builtIn.webSearchTool.promptSnippet,
    },
    webSearchToolGuidelines: {
      description: builtIn.descriptions.webSearchToolGuidelines,
      piOriginal: null,
      extensionBuiltIn: [...builtIn.webSearchTool.promptGuidelines],
      userModified: [...builtIn.webSearchTool.promptGuidelines],
    },
  };
}

export function buildInitialPromptsConfigFromBundle(
  builtIn: BuiltInPromptsBundle,
  sessionSystemPromptText = "",
  nowIso: string = new Date().toISOString(),
  piVersion?: string,
): PromptsFileConfig {
  const { preamble } = extractPromptPreamble(sessionSystemPromptText);
  return {
    version: 1,
    ...(piVersion ? { piVersion } : {}),
    updatedAt: nowIso,
    note: PROMPTS_FILE_NOTE,
    prompts: buildPromptsCollection(preamble, builtIn),
  };
}

export function normalizePromptsConfigObject(
  raw: Record<string, unknown>,
  builtIn: BuiltInPromptsBundle,
): PromptsFileConfig {
  const rawPrompts = isPlainObject(raw.prompts) ? raw.prompts : undefined;

  const rawPreamble = isPlainObject(rawPrompts?.preamble) ? rawPrompts.preamble : undefined;
  const rawRewrites = isPlainObject(rawPrompts?.systemInstructionRewrites)
    ? rawPrompts.systemInstructionRewrites
    : undefined;
  const rawSearch = isPlainObject(rawPrompts?.searchSystemInstruction)
    ? rawPrompts.searchSystemInstruction
    : undefined;
  const rawToolDesc = isPlainObject(rawPrompts?.webSearchToolDescription)
    ? rawPrompts.webSearchToolDescription
    : undefined;
  const rawToolSnippet = isPlainObject(rawPrompts?.webSearchToolSnippet)
    ? rawPrompts.webSearchToolSnippet
    : undefined;
  const rawToolGuidelines = isPlainObject(rawPrompts?.webSearchToolGuidelines)
    ? rawPrompts.webSearchToolGuidelines
    : undefined;

  const rawLegacyTool = isPlainObject(rawPrompts?.webSearchTool)
    ? rawPrompts.webSearchTool
    : undefined;
  const rawLegacyToolExt = isPlainObject(rawLegacyTool?.extensionBuiltIn)
    ? rawLegacyTool.extensionBuiltIn
    : undefined;
  const rawLegacyToolUser = isPlainObject(rawLegacyTool?.userModified)
    ? rawLegacyTool.userModified
    : undefined;

  const defaultFlags =
    typeof rawRewrites?.defaultFlags === "string" && rawRewrites.defaultFlags.trim()
      ? rawRewrites.defaultFlags.trim()
      : builtIn.defaultRewriteFlags;

  const rewriteEntries = Array.isArray(rawRewrites?.rules)
    ? normalizeRewriteRuleEntries(rawRewrites.rules)
    : builtInRulesToEntries(builtIn.systemInstructionRewrites);

  const piPreamble = normalizeStringField(rawPreamble?.piOriginal) ?? "";
  const extPreamble =
    normalizeStringField(rawPreamble?.extensionBuiltIn) ??
    applySystemInstructionRewrites(
      piPreamble,
      builtIn.systemInstructionRewrites,
      builtIn.defaultRewriteFlags,
    );
  const userPreamble = normalizeStringField(rawPreamble?.userModified) ?? extPreamble;

  const piSearch =
    rawSearch?.piOriginal === null ? null : (normalizeStringField(rawSearch?.piOriginal) ?? null);
  const extSearch =
    normalizeStringField(rawSearch?.extensionBuiltIn) ?? builtIn.searchSystemInstruction;
  const userSearch = normalizeStringField(rawSearch?.userModified) ?? extSearch;

  const piDesc =
    rawToolDesc?.piOriginal === null
      ? null
      : (normalizeStringField(rawToolDesc?.piOriginal) ?? null);
  const extDesc =
    normalizeStringField(rawToolDesc?.extensionBuiltIn ?? rawLegacyToolExt?.description) ??
    builtIn.webSearchTool.description;
  const userDesc =
    normalizeStringField(rawToolDesc?.userModified ?? rawLegacyToolUser?.description) ?? extDesc;

  const piSnippet =
    rawToolSnippet?.piOriginal === null
      ? null
      : (normalizeStringField(rawToolSnippet?.piOriginal) ?? null);
  const extSnippet =
    normalizeStringField(rawToolSnippet?.extensionBuiltIn ?? rawLegacyToolExt?.promptSnippet) ??
    builtIn.webSearchTool.promptSnippet;
  const userSnippet =
    normalizeStringField(rawToolSnippet?.userModified ?? rawLegacyToolUser?.promptSnippet) ??
    extSnippet;

  const piGuidelines = Array.isArray(rawToolGuidelines?.piOriginal)
    ? normalizeGuidelines(rawToolGuidelines.piOriginal)
    : null;
  const extGuidelines = Array.isArray(
    rawToolGuidelines?.extensionBuiltIn ?? rawLegacyToolExt?.promptGuidelines,
  )
    ? normalizeGuidelines(rawToolGuidelines?.extensionBuiltIn ?? rawLegacyToolExt?.promptGuidelines)
    : [...builtIn.webSearchTool.promptGuidelines];
  const userGuidelines = Array.isArray(
    rawToolGuidelines?.userModified ?? rawLegacyToolUser?.promptGuidelines,
  )
    ? normalizeGuidelines(rawToolGuidelines?.userModified ?? rawLegacyToolUser?.promptGuidelines)
    : [...extGuidelines];

  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    ...(typeof raw.piVersion === "string" && raw.piVersion.trim()
      ? { piVersion: raw.piVersion.trim() }
      : {}),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    note: typeof raw.note === "string" ? raw.note : PROMPTS_FILE_NOTE,
    prompts: {
      preamble: {
        description:
          typeof rawPreamble?.description === "string"
            ? rawPreamble.description
            : builtIn.descriptions.preamble,
        piOriginal: piPreamble,
        extensionBuiltIn: extPreamble,
        userModified: userPreamble,
      },
      systemInstructionRewrites: {
        description:
          typeof rawRewrites?.description === "string"
            ? rawRewrites.description
            : builtIn.descriptions.systemInstructionRewrites,
        defaultFlags,
        rules: rewriteEntries,
      },
      searchSystemInstruction: {
        description:
          typeof rawSearch?.description === "string"
            ? rawSearch.description
            : builtIn.descriptions.searchSystemInstruction,
        piOriginal: piSearch,
        extensionBuiltIn: extSearch,
        userModified: userSearch,
      },
      webSearchToolDescription: {
        description:
          typeof rawToolDesc?.description === "string"
            ? rawToolDesc.description
            : builtIn.descriptions.webSearchToolDescription,
        piOriginal: piDesc,
        extensionBuiltIn: extDesc,
        userModified: userDesc,
      },
      webSearchToolSnippet: {
        description:
          typeof rawToolSnippet?.description === "string"
            ? rawToolSnippet.description
            : builtIn.descriptions.webSearchToolSnippet,
        piOriginal: piSnippet,
        extensionBuiltIn: extSnippet,
        userModified: userSnippet,
      },
      webSearchToolGuidelines: {
        description:
          typeof rawToolGuidelines?.description === "string"
            ? rawToolGuidelines.description
            : builtIn.descriptions.webSearchToolGuidelines,
        piOriginal: piGuidelines,
        extensionBuiltIn: extGuidelines,
        userModified: userGuidelines,
      },
    },
  };
}

/**
 * Purely resolves the effective outbound `systemInstruction` text from a `PromptsFileConfig`.
 */
export function resolveOutboundSystemPromptFromConfig(
  incomingSystemPrompt: string,
  cfg: PromptsFileConfig,
): string {
  const defaultFlags = cfg.prompts.systemInstructionRewrites.defaultFlags;
  const userRewrites = entriesToActiveRules(cfg.prompts.systemInstructionRewrites.rules);
  const piOriginalPreamble = cfg.prompts.preamble.piOriginal;
  const extBuiltInPreamble = cfg.prompts.preamble.extensionBuiltIn;
  const userModifiedPreamble = cfg.prompts.preamble.userModified;

  const isPreambleCustomized =
    userModifiedPreamble.length > 0 &&
    userModifiedPreamble !== extBuiltInPreamble &&
    userModifiedPreamble !==
      applySystemInstructionRewrites(piOriginalPreamble, userRewrites, defaultFlags);

  if (isPreambleCustomized && piOriginalPreamble.length > 0) {
    const { preamble, rest } = extractPromptPreamble(incomingSystemPrompt);
    if (preamble === piOriginalPreamble) {
      return (
        userModifiedPreamble + applySystemInstructionRewrites(rest, userRewrites, defaultFlags)
      );
    }
  }

  return applySystemInstructionRewrites(incomingSystemPrompt, userRewrites, defaultFlags);
}

/**
 * Purely resolves the active `searchSystemInstruction` from a `PromptsFileConfig`.
 */
export function resolveSearchSystemInstructionFromConfig(cfg: PromptsFileConfig): string {
  return (
    cfg.prompts.searchSystemInstruction.userModified ??
    cfg.prompts.searchSystemInstruction.extensionBuiltIn ??
    ""
  );
}

/**
 * Purely resolves `antigravity_websearch` tool metadata from a `PromptsFileConfig`.
 */
export function resolveWebSearchToolPromptsFromConfig(cfg: PromptsFileConfig): {
  description: string;
  promptSnippet: string;
  promptGuidelines: string[];
} {
  return {
    description:
      cfg.prompts.webSearchToolDescription.userModified ??
      cfg.prompts.webSearchToolDescription.extensionBuiltIn ??
      "",
    promptSnippet:
      cfg.prompts.webSearchToolSnippet.userModified ??
      cfg.prompts.webSearchToolSnippet.extensionBuiltIn ??
      "",
    promptGuidelines: Array.isArray(cfg.prompts.webSearchToolGuidelines.userModified)
      ? [...cfg.prompts.webSearchToolGuidelines.userModified]
      : Array.isArray(cfg.prompts.webSearchToolGuidelines.extensionBuiltIn)
        ? [...cfg.prompts.webSearchToolGuidelines.extensionBuiltIn]
        : [],
  };
}
