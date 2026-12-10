// @lat: [[embedded-runtime#Bundled services seeding]]
//
// First-run wiring for the fat MAS bundle: the belcal/belmail Exchange MCP
// servers and the Playwright browser path live inside the app bundle, so the
// desktop has to point the agent's config.yaml and environment at them. Both
// operations are idempotent and no-op on thin bundles / non-MAS installs.
//
// Credentials are deliberately NOT bundled: BELCAL_USER/BELCAL_PASSWORD are
// per-user corporate secrets, entered once in the app's MCP server UI (the
// same flow as any other stdio server with required env).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { bundledBinPath } from "./embedded-runtime";

/** Seed config.yaml with the belcal/belmail MCP entries when the materialized
 *  bundle carries them (belcal/venv/bin/python + the two scripts). Returns
 *  true when at least one entry was written.
 *
 *  `upsertMcpServerInConfig` is imported lazily: mcp-servers → hermes → … →
 *  attachment-staging reads HERMES_HOME from installer.ts at module scope, so
 *  a static import here would close a load-time cycle through installer.ts
 *  and hit the TDZ. Call-time import resolves after every module initialized. */
export async function seedBundledMcpServers(
  home: string,
  configFile: string,
): Promise<boolean> {
  const venvPython = bundledBinPath(
    home,
    join("belcal", "venv", "bin", "python"),
  );
  if (!venvPython) return false;

  let content = "";
  try {
    content = readFileSync(configFile, "utf-8");
  } catch {
    content = "";
  }
  const original = content;

  const { upsertMcpServerInConfig } = await import("./mcp-servers");
  const servers: Array<{ name: string; script: string }> = [
    { name: "belcal", script: "belcal_mcp.py" },
    { name: "belmail", script: "mail_mcp.py" },
  ];
  for (const server of servers) {
    const scriptPath = join(home, "belcal", server.script);
    if (!existsSync(scriptPath)) continue;
    content = upsertMcpServerInConfig(content, {
      name: server.name,
      type: "stdio",
      command: venvPython,
      args: [scriptPath],
    });
  }

  if (content === original) return false;
  try {
    mkdirSync(dirname(configFile), { recursive: true });
    writeFileSync(configFile, content, "utf-8");
    return true;
  } catch (err) {
    console.error("[bundled-services] failed to write config.yaml:", err);
    return false;
  }
}

/** Point Playwright at the bundle's browser store so agent browser automation
 *  never downloads on first use. No-op when the bundle has none. */
export function ensurePlaywrightEnv(home: string): void {
  const dir = join(home, "playwright-browsers");
  if (existsSync(dir) && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = dir;
  }
}

/** Run all idempotent first-run wiring for a materialized bundle. Safe to
 *  call on every launch and on every platform (no-ops without a bundle). */
export async function ensureBundledServices(
  home: string,
  configFile: string,
): Promise<void> {
  await seedBundledMcpServers(home, configFile);
  ensurePlaywrightEnv(home);
}
