// @vitest-environment node
import { load as loadYaml } from "js-yaml";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, expect, it, vi } from "vitest";

import {
  seedBundledMcpServers,
  ensurePlaywrightEnv,
} from "../src/main/bundled-services";

const tempRoots: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/** A materialized fat-bundle home carrying the belcal venv + both scripts. */
function makeBelcalHome(): string {
  const home = tempDir("bundled-services-home-");
  mkdirSync(join(home, "belcal", "venv", "bin"), { recursive: true });
  const python = join(home, "belcal", "venv", "bin", "python");
  writeFileSync(python, "#!/bin/sh\n");
  for (const script of ["belcal_mcp.py", "mail_mcp.py"]) {
    writeFileSync(join(home, "belcal", script), "# script\n");
  }
  return home;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.PLAYWRIGHT_BROWSERS_PATH;
  while (tempRoots.length) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

it("seeds belcal and belmail MCP entries into config.yaml", async () => {
  const home = makeBelcalHome();
  const configFile = join(home, "config.yaml");

  const wrote = await seedBundledMcpServers(home, configFile);
  expect(wrote).toBe(true);
  expect(existsSync(configFile)).toBe(true);

  const parsed = loadYaml(readFileSync(configFile, "utf-8")) as {
    mcp_servers?: Record<string, { command?: string; args?: string[] }>;
  };
  expect(parsed.mcp_servers?.belcal?.command).toBe(
    join(home, "belcal", "venv", "bin", "python"),
  );
  expect(parsed.mcp_servers?.belcal?.args).toEqual([
    join(home, "belcal", "belcal_mcp.py"),
  ]);
  expect(parsed.mcp_servers?.belmail?.command).toBe(
    join(home, "belcal", "venv", "bin", "python"),
  );
  expect(parsed.mcp_servers?.belmail?.args).toEqual([
    join(home, "belcal", "mail_mcp.py"),
  ]);
});

it("is idempotent: a second seed leaves one entry per server", async () => {
  const home = makeBelcalHome();
  const configFile = join(home, "config.yaml");

  expect(await seedBundledMcpServers(home, configFile)).toBe(true);
  const first = readFileSync(configFile, "utf-8");
  expect(await seedBundledMcpServers(home, configFile)).toBe(false);
  expect(readFileSync(configFile, "utf-8")).toBe(first);

  const parsed = loadYaml(readFileSync(configFile, "utf-8")) as {
    mcp_servers?: Record<string, unknown>;
  };
  expect(Object.keys(parsed.mcp_servers ?? {}).sort()).toEqual([
    "belcal",
    "belmail",
  ]);
});

it("no-ops without the bundled belcal venv", async () => {
  const home = tempDir("no-belcal-home-");
  const configFile = join(home, "config.yaml");
  expect(await seedBundledMcpServers(home, configFile)).toBe(false);
  expect(existsSync(configFile)).toBe(false);
});

it("ensurePlaywrightEnv points at the bundle's browser store without clobbering", () => {
  const home = tempDir("playwright-home-");
  // No store → no-op.
  ensurePlaywrightEnv(home);
  expect(process.env.PLAYWRIGHT_BROWSERS_PATH).toBeUndefined();

  mkdirSync(join(home, "playwright-browsers"), { recursive: true });
  ensurePlaywrightEnv(home);
  expect(process.env.PLAYWRIGHT_BROWSERS_PATH).toBe(
    join(home, "playwright-browsers"),
  );

  // An operator-set value wins.
  process.env.PLAYWRIGHT_BROWSERS_PATH = "/custom/store";
  ensurePlaywrightEnv(home);
  expect(process.env.PLAYWRIGHT_BROWSERS_PATH).toBe("/custom/store");
});
