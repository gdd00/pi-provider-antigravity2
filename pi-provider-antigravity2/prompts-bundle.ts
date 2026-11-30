import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { BuiltInPromptsBundle, SystemInstructionRewriteRule } from "./ports.ts";

export type { BuiltInPromptsBundle };

const DEFAULT_PROMPTS_PATH = fileURLToPath(new URL("./default-prompts.json", import.meta.url));
const bundleCache = new Map<string, BuiltInPromptsBundle>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function normalizeRewriteRules(raw: unknown): SystemInstructionRewriteRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: SystemInstructionRewriteRule[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry.pattern !== "string" || typeof entry.replacement !== "string") continue;
    rules.push({
      pattern: entry.pattern,
      ...(typeof entry.flags === "string" ? { flags: entry.flags } : {}),
      replacement: entry.replacement,
    });
  }
  return rules;
}

export function normalizeGuidelines(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string");
}

function freezeBundle(bundle: BuiltInPromptsBundle): BuiltInPromptsBundle {
  Object.freeze(bundle.descriptions);
  for (const rule of bundle.systemInstructionRewrites) Object.freeze(rule);
  Object.freeze(bundle.systemInstructionRewrites);
  Object.freeze(bundle.webSearchTool.promptGuidelines);
  Object.freeze(bundle.webSearchTool);
  return Object.freeze(bundle);
}

/**
 * Loads and caches the extension's built-in prompt defaults from `default-prompts.json`.
 */
export function loadDefaultPromptsBundle(
  bundlePath: string = DEFAULT_PROMPTS_PATH,
): BuiltInPromptsBundle {
  const cached = bundleCache.get(bundlePath);
  if (cached) return cached;

  const raw = JSON.parse(fs.readFileSync(bundlePath, "utf-8")) as Record<string, unknown>;
  const descRaw = isPlainObject(raw.descriptions) ? raw.descriptions : {};
  const toolRaw = isPlainObject(raw.webSearchTool) ? raw.webSearchTool : {};
  const bundle = freezeBundle({
    descriptions: {
      preamble: typeof descRaw.preamble === "string" ? descRaw.preamble : "",
      systemInstructionRewrites:
        typeof descRaw.systemInstructionRewrites === "string"
          ? descRaw.systemInstructionRewrites
          : "",
      searchSystemInstruction:
        typeof descRaw.searchSystemInstruction === "string"
          ? descRaw.searchSystemInstruction
          : "",
      webSearchToolDescription:
        typeof descRaw.webSearchToolDescription === "string"
          ? descRaw.webSearchToolDescription
          : "",
      webSearchToolSnippet:
        typeof descRaw.webSearchToolSnippet === "string" ? descRaw.webSearchToolSnippet : "",
      webSearchToolGuidelines:
        typeof descRaw.webSearchToolGuidelines === "string"
          ? descRaw.webSearchToolGuidelines
          : "",
    },
    defaultRewriteFlags:
      typeof raw.defaultRewriteFlags === "string" && raw.defaultRewriteFlags.trim()
        ? raw.defaultRewriteFlags.trim()
        : "gi",
    systemInstructionRewrites: normalizeRewriteRules(raw.systemInstructionRewrites),
    searchSystemInstruction:
      typeof raw.searchSystemInstruction === "string" ? raw.searchSystemInstruction : "",
    webSearchTool: {
      description: typeof toolRaw.description === "string" ? toolRaw.description : "",
      promptSnippet: typeof toolRaw.promptSnippet === "string" ? toolRaw.promptSnippet : "",
      promptGuidelines: normalizeGuidelines(toolRaw.promptGuidelines),
    },
  });
  bundleCache.set(bundlePath, bundle);
  return bundle;
}

/**
 * Returns the cached built-in prompt defaults bundle.
 */
export function getDefaultPromptsBundle(): BuiltInPromptsBundle {
  return loadDefaultPromptsBundle(DEFAULT_PROMPTS_PATH);
}
