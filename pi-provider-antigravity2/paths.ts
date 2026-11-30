import * as os from "node:os";
import * as path from "node:path";

export const PROVIDER_CONFIG_FILE = "pi-provider-antigravity.json";
export const ANSI_FG_RESET = "\x1b[39m";

/**
 * Resolves Pi's agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`).
 */
export function getAgentDir(
  env: NodeJS.ProcessEnv = process.env,
  agentDirOverride?: string,
): string {
  const raw = (agentDirOverride && agentDirOverride.trim()) || (env.PI_CODING_AGENT_DIR || "").trim();
  if (raw) {
    if (raw === "~") return os.homedir();
    if (raw.startsWith("~/") || raw.startsWith("~\\")) {
      return path.join(os.homedir(), raw.slice(2));
    }
    return raw;
  }
  return path.join(os.homedir(), ".pi", "agent");
}

/**
 * Resolves the config file path inside Pi's agent directory (`PI_CODING_AGENT_DIR` or `~/.pi/agent`).
 */
export function defaultConfigFile(
  env: NodeJS.ProcessEnv = process.env,
  agentDirOverride?: string,
): string {
  return path.join(getAgentDir(env, agentDirOverride), PROVIDER_CONFIG_FILE);
}
