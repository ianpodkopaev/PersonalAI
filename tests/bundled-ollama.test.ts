// @vitest-environment node
import { EventEmitter } from "events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { createServer, type Server } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, expect, it, vi } from "vitest";

const spawnState = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[]; env?: NodeJS.ProcessEnv }>,
}));
vi.mock("child_process", async (original) => ({
  ...(await original<typeof import("child_process")>()),
  spawn: (
    cmd: string,
    args: string[],
    options?: { env?: NodeJS.ProcessEnv },
  ) => {
    spawnState.calls.push({ cmd, args, env: options?.env });
    // Inert detached child: the real one would serve models; tests only
    // care that (and how) it was spawned.
    return Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      unref: () => undefined,
      pid: 424242,
    });
  },
}));

import {
  ensureBundledOllamaServer,
  stopBundledOllamaServer,
} from "../src/main/bundled-ollama";

const tempRoots: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/** A materialized fat bundle home: ollama/ollama binary + pulled model store. */
function makeFatHome(): string {
  const home = tempDir("bundled-ollama-home-");
  mkdirSync(join(home, "ollama"), { recursive: true });
  writeFileSync(join(home, "ollama", "ollama"), "binary");
  mkdirSync(join(home, "ollama-models", "manifests"), { recursive: true });
  return home;
}

/** Bind an ephemeral port and hand it back; the server stays listening so
 *  portInUse() sees it. Caller closes it. */
async function occupiedPort(): Promise<{ port: number; server: Server }> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no port");
  return { port: address.port, server };
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.EMBEDDED_OLLAMA_PORT;
  spawnState.calls.length = 0;
  while (tempRoots.length) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

it("no-ops without a bundled server binary or model store", async () => {
  await ensureBundledOllamaServer(tempDir("empty-home-"));
  expect(spawnState.calls).toHaveLength(0);

  // Binary present but the model pull was skipped at build time → stay down.
  const home = tempDir("thin-home-");
  mkdirSync(join(home, "ollama"), { recursive: true });
  writeFileSync(join(home, "ollama", "ollama"), "binary");
  await ensureBundledOllamaServer(home);
  expect(spawnState.calls).toHaveLength(0);
});

it("spawns the bundled serve with OLLAMA_MODELS pointed at the profile store", async () => {
  const { port, server } = await occupiedPort();
  server.close(); // free the port; the spawn must proceed
  const home = makeFatHome();
  process.env.EMBEDDED_OLLAMA_PORT = String(port);

  await ensureBundledOllamaServer(home);

  expect(spawnState.calls).toHaveLength(1);
  const call = spawnState.calls[0];
  expect(call.cmd).toBe(join(home, "ollama", "ollama"));
  expect(call.args).toEqual(["serve"]);
  expect(call.env?.OLLAMA_MODELS).toBe(join(home, "ollama-models"));
  expect(call.env?.OLLAMA_HOST).toBe(`127.0.0.1:${port}`);
  // Pid file records the child so repeat launches and quit stay idempotent.
  expect(readFileSync(join(home, "ollama", "serve.pid"), "utf-8")).toBe(
    "424242",
  );
});

it("skips the spawn when a live pid file already records a server", async () => {
  const home = makeFatHome();
  mkdirSync(join(home, "ollama"), { recursive: true });
  writeFileSync(join(home, "ollama", "serve.pid"), String(process.pid));

  await ensureBundledOllamaServer(home);
  expect(spawnState.calls).toHaveLength(0);
});

it("skips the spawn when something already serves the Ollama port", async () => {
  const { port, server } = await occupiedPort();
  const home = makeFatHome();
  process.env.EMBEDDED_OLLAMA_PORT = String(port);

  await ensureBundledOllamaServer(home);
  expect(spawnState.calls).toHaveLength(0);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("stop terminates the recorded pid and removes the pid file", () => {
  const home = makeFatHome();
  mkdirSync(join(home, "ollama"), { recursive: true });
  writeFileSync(join(home, "ollama", "serve.pid"), "424242");
  const killSpy = vi
    .spyOn(process, "kill")
    .mockImplementation(() => true as never);

  stopBundledOllamaServer(home);

  expect(killSpy).toHaveBeenCalledWith(424242, "SIGTERM");
  expect(existsSync(join(home, "ollama", "serve.pid"))).toBe(false);
});

it("stop is a quiet no-op with no pid file", () => {
  const home = tempDir("no-pid-home-");
  expect(() => stopBundledOllamaServer(home)).not.toThrow();
});
