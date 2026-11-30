import type {
  ProviderFileConfig,
  QuotaFooterMode,
  SettingsFieldDef,
  UnsignedToolCallsMode,
} from "./ports.ts";

export type { QuotaFooterMode, UnsignedToolCallsMode };

export const QUOTA_FOOTER_OPTIONS: readonly QuotaFooterMode[] = Object.freeze([
  "off",
  "smart",
  "all",
]);

export const QUOTA_FOOTER_NOTES: Readonly<Record<string, string>> = Object.freeze({
  smart:
    "Picks whichever window runs out first (5h or weekly), weighting the weekly pool by a ratio learned from your usage",
  all: "Lists every window of the pool backing the current model (5h or weekly)",
});

export const UNSIGNED_TOOL_CALLS_OPTIONS: readonly UnsignedToolCallsMode[] = Object.freeze([
  "fail",
  "skip",
]);

export const UNSIGNED_TOOL_CALLS_NOTES: Readonly<Record<string, string>> = Object.freeze({
  fail: "The request fails with 400, so the lost signature stays visible.",
  skip: "Sends skip_thought_signature_validator; reasoning may degrade for the rest of the turn.",
});

/**
 * Normalizes a raw quotaFooter config value or returns undefined if invalid.
 */
export function normalizeQuotaFooter(value: unknown): QuotaFooterMode | undefined {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return QUOTA_FOOTER_OPTIONS.includes(v as QuotaFooterMode)
    ? (v as QuotaFooterMode)
    : undefined;
}

/**
 * Resolves the quotaFooter display mode from a parsed config object (defaults to `"off"`).
 */
export function resolveQuotaFooter(config?: ProviderFileConfig): QuotaFooterMode {
  return normalizeQuotaFooter(config?.settings?.quotaFooter) ?? "off";
}

/**
 * Resolves the unsignedToolCalls mode from a parsed config object (defaults to `"fail"`).
 */
export function resolveUnsignedToolCalls(config?: ProviderFileConfig): UnsignedToolCallsMode {
  return config?.settings?.unsignedToolCalls === "skip" ? "skip" : "fail";
}

/**
 * Creates the SettingsFieldDef for unsigned Gemini tool call behavior.
 */
export function createUnsignedToolCallsField(): SettingsFieldDef {
  return {
    key: "unsignedToolCalls",
    label: "Unsigned tool calls",
    description: "What to do when a Gemini tool call has lost its thoughtSignature.",
    options: UNSIGNED_TOOL_CALLS_OPTIONS,
    defaultValue: "fail",
    optionNotes: UNSIGNED_TOOL_CALLS_NOTES,
  };
}
