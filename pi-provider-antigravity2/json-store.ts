import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_USER_AGENT } from "./constants.ts";
import { defaultConfigFile } from "./paths.ts";
import type { ProviderFileConfig } from "./ports.ts";

export type { ProviderFileConfig };

/**
 * Loads and parses the provider JSON configuration file, returning undefined if absent or invalid.
 */
export function loadProviderConfig(file = defaultConfigFile()): ProviderFileConfig | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      return raw as ProviderFileConfig;
    }
  } catch {
    // Missing or unreadable config means unconfigured defaults.
  }
  return undefined;
}

/** Resolves a local HTTP User-Agent override, ignoring unusable header values. */
export function resolveAntigravityUserAgent(file = defaultConfigFile()): string {
  const value = loadProviderConfig(file)?.userAgent;
  const trimmed = typeof value === "string" ? value.trim() : "";
  return /^[\x20-\x7e]+$/.test(trimmed) ? trimmed : DEFAULT_USER_AGENT;
}

/**
 * Atomically writes JSON, preserving existing permissions unless a mode is supplied.
 */
export function writeJsonAtomically(file: string, data: unknown, mode?: number): boolean {
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const existingMode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : undefined;
    const fd = fs.openSync(tmp, "wx", mode ?? existingMode);
    try {
      if (mode !== undefined) fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // Nothing left to clean up.
    }
    return false;
  }
}

export function writeProviderConfigAtomically(file: string, data: ProviderFileConfig): boolean {
  return writeJsonAtomically(file, data, data.oauthClientSecret ? 0o600 : undefined);
}

/**
 * Atomically updates keys inside the provider JSON file while preserving unrelated keys.
 */
export function updateProviderConfig(
  file: string,
  mutate: (config: ProviderFileConfig) => void,
): boolean {
  try {
    let data: ProviderFileConfig = {};
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
      data = raw as ProviderFileConfig;
    } catch (err: any) {
      if (err?.code !== "ENOENT") return false;
    }
    mutate(data);
    return writeProviderConfigAtomically(file, data);
  } catch {
    return false;
  }
}

/**
 * Loads persisted state for a named subsystem (`states[subsystem]`).
 */
export function loadSubsystemState<T>(
  subsystem: string,
  file = defaultConfigFile(),
): T | undefined {
  const state = loadProviderConfig(file)?.states?.[subsystem];
  return state && typeof state === "object" && !Array.isArray(state) ? (state as T) : undefined;
}

/**
 * Atomically merges state into `states[subsystem]` while keeping existing settings and states.
 */
export function saveSubsystemState<T extends object>(
  subsystem: string,
  state: T,
  file = defaultConfigFile(),
): boolean {
  return updateProviderConfig(file, (config) => {
    const states =
      config.states && typeof config.states === "object" && !Array.isArray(config.states)
        ? config.states
        : {};
    const current =
      states[subsystem] && typeof states[subsystem] === "object" && !Array.isArray(states[subsystem])
        ? states[subsystem]
        : {};
    states[subsystem] = { ...current, ...state };
    config.states = states;
  });
}
