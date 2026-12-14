import { randomUUID } from "crypto";
import {
  getApiServerKeyStatus,
  getModelConfig,
  setEnvValue,
  setModelConfig,
} from "./config";

const OLLAMA_BASE_URL = "http://localhost:11434/v1";

/** Whether the profile's agent gateway is currently running. Dynamic import:
 *  hermes.ts imports installer.ts, and installer.ts seeds through this module,
 *  so a static import here would close a cycle. */
async function gatewayRunning(profile?: string): Promise<boolean> {
  try {
    const { isGatewayRunning } = await import("./hermes");
    return isGatewayRunning(profile);
  } catch {
    return false;
  }
}

/** First-run seeding: a fresh install comes out immediately usable — a
 *  generated API_SERVER_KEY so the gateway authenticates from its first
 *  start, and the first model the local Ollama advertises so the chat picker
 *  is not empty. Both are idempotent no-ops once configured, and both no-op
 *  when the profile's gateway is already running (never desync a live one).
 */
export async function seedFirstRunDefaults(profile?: string): Promise<void> {
  await ensureApiServerKey(profile);
  await ensureFirstRunModel(profile);
  // Bring the agent gateway up right away so the status bar reads online
  // without a first-message round-trip. Dynamic import: hermes.ts imports
  // installer.ts, and installer.ts seeds through this module.
  const { startGateway } = await import("./hermes");
  startGateway(profile);
}

/** Generate and persist an API_SERVER_KEY when none of the six sources
 *  resolves one yet. Writes to the profile .env (what the gateway reads) and,
 *  for named profiles, the default .env as well. Returns true when it wrote. */
export async function ensureApiServerKey(profile?: string): Promise<boolean> {
  if (getApiServerKeyStatus(profile).hasKey) return false;
  if (await gatewayRunning(profile)) return false;
  const key = `desk-${randomUUID()}`;
  setEnvValue("API_SERVER_KEY", key, profile);
  if (profile && profile !== "default") setEnvValue("API_SERVER_KEY", key);
  return true;
}

/** When no model is selected yet, pick the first model the local Ollama
 *  server advertises (OpenAI-compatible /v1/models) and select it — any
 *  model beats an empty picker on a fresh install. No-op when no local
 *  server answers or it has no models. */
export async function ensureFirstRunModel(profile?: string): Promise<boolean> {
  const mc = getModelConfig(profile);
  if (mc.model) return false;
  if (await gatewayRunning(profile)) return false;

  let first: string | null = null;
  try {
    const res = await fetch(`${OLLAMA_BASE_URL}/models`, {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const data = (await res.json()) as { data?: { id?: string }[] };
      first = data?.data?.find((m) => m.id)?.id ?? null;
    }
  } catch {
    return false;
  }
  if (!first) return false;
  setModelConfig("custom", first, OLLAMA_BASE_URL, profile);
  return true;
}
