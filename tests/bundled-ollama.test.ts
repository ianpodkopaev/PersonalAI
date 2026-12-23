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
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from "http";
import { createServer, type Server } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, expect, it, vi } from "vitest";
import type { LocalModelPullProgress } from "../src/shared/local-models";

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
  TEST_LOCAL_MODEL_TAG,
  defaultLocalModelTag,
  deleteLocalModel,
  ensureBundledOllamaServer,
  getLocalModelStatus,
  pullLocalModel,
  storeHasManifests,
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

/** A thin bundle home: binary materialized, no model store yet. */
function makeThinHome(): string {
  const home = tempDir("bundled-ollama-thin-");
  mkdirSync(join(home, "ollama"), { recursive: true });
  writeFileSync(join(home, "ollama", "ollama"), "binary");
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

interface StubOllama {
  port: number;
  server: HttpServer;
  close: () => Promise<void>;
  requests: Array<{ method?: string; url?: string; body?: unknown }>;
}

async function startOllamaStub(
  models: Array<{ name: string; size: number }> = [
    { name: "qwen2.5:3b", size: 1_900_000_000 },
  ],
): Promise<StubOllama> {
  const requests: StubOllama["requests"] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as unknown) : undefined;
      requests.push({ method: req.method, url: req.url, body });
      if (req.url === "/api/version") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ version: "0.40.21" }));
        return;
      }
      if (req.url === "/api/tags") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            models: models.map((m) => ({
              name: m.name,
              size: m.size,
              modified_at: "2026-12-22T00:00:00Z",
            })),
          }),
        );
        return;
      }
      if (req.url === "/api/pull" && req.method === "POST") {
        const requested = (body as { model?: string } | undefined)?.model;
        res.setHeader("content-type", "application/x-ndjson");
        if (requested === "missing:tag") {
          res.write(JSON.stringify({ error: "model not found" }) + "\n");
          res.end();
          return;
        }
        res.write(JSON.stringify({ status: "pulling manifest" }) + "\n");
        res.write(
          JSON.stringify({
            status: "pulling sha256:abc",
            digest: "sha256:abc",
            total: 100,
            completed: 50,
          }) + "\n",
        );
        res.write(JSON.stringify({ status: "success" }) + "\n");
        res.end();
        return;
      }
      if (req.url === "/api/delete" && req.method === "DELETE") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({}));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no port");
  return {
    port: address.port,
    server,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.EMBEDDED_OLLAMA_PORT;
  delete process.env.PERSONALAI_LOCAL_MODEL_TAG;
  spawnState.calls.length = 0;
  while (tempRoots.length) {
    const dir = tempRoots.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

it("no-ops without a bundled server binary", async () => {
  await ensureBundledOllamaServer(tempDir("empty-home-"));
  expect(spawnState.calls).toHaveLength(0);
});

it("starts the bundled server for a thin bundle with an empty model store", async () => {
  const { port, server } = await occupiedPort();
  server.close();
  const home = makeThinHome();
  process.env.EMBEDDED_OLLAMA_PORT = String(port);

  await ensureBundledOllamaServer(home);

  expect(spawnState.calls).toHaveLength(1);
  expect(spawnState.calls[0].cmd).toBe(join(home, "ollama", "ollama"));
  expect(existsSync(join(home, "ollama-models"))).toBe(true);
  expect(readFileSync(join(home, "ollama", "serve.pid"), "utf-8")).toBe(
    "424242",
  );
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

it("defaultLocalModelTag defaults to the light test tag and honors the env override", () => {
  expect(defaultLocalModelTag()).toBe(TEST_LOCAL_MODEL_TAG);
  process.env.PERSONALAI_LOCAL_MODEL_TAG = "qwen4:35b-a3b-nvfp4";
  expect(defaultLocalModelTag()).toBe("qwen4:35b-a3b-nvfp4");
});

it("detects manifests in the OLLAMA_MODELS store", () => {
  const home = tempDir("manifests-home-");
  expect(storeHasManifests(home)).toBe(false);
  const manifestDir = join(
    home,
    "ollama-models",
    "manifests",
    "registry.ollama.ai",
    "library",
    "qwen2.5",
  );
  mkdirSync(manifestDir, { recursive: true });
  expect(storeHasManifests(home)).toBe(false);
  writeFileSync(join(manifestDir, "3b"), "{}");
  expect(storeHasManifests(home)).toBe(true);
});

it("reports local model status from the Ollama server and store", async () => {
  const stub = await startOllamaStub();
  process.env.EMBEDDED_OLLAMA_PORT = String(stub.port);
  const home = makeThinHome();

  const status = await getLocalModelStatus(home);

  expect(status.bundled).toBe(true);
  expect(status.serverRunning).toBe(true);
  expect(status.hasModels).toBe(true);
  expect(status.models).toEqual([
    {
      name: "qwen2.5:3b",
      size: 1_900_000_000,
      modifiedAt: "2026-12-22T00:00:00Z",
    },
  ]);
  expect(status.defaultTag).toBe(TEST_LOCAL_MODEL_TAG);
  await stub.close();
});

it("pulls a model, streams progress, and posts the expected body", async () => {
  const stub = await startOllamaStub([]);
  process.env.EMBEDDED_OLLAMA_PORT = String(stub.port);
  const home = makeThinHome();
  const progress: LocalModelPullProgress[] = [];

  await pullLocalModel(home, "qwen2.5:3b", {
    onProgress: (p) => progress.push(p),
  });

  const pullRequest = stub.requests.find((r) => r.url === "/api/pull");
  expect(pullRequest?.method).toBe("POST");
  expect(pullRequest?.body).toEqual({ model: "qwen2.5:3b", stream: true });
  expect(progress.map((p) => p.status)).toEqual([
    "pulling manifest",
    "pulling sha256:abc",
    "success",
  ]);
  expect(progress[1]).toMatchObject({
    digest: "sha256:abc",
    total: 100,
    completed: 50,
    percent: 50,
  });
  await stub.close();
});

it("surfaces an error line from the pull stream and rejects invalid tags", async () => {
  const stub = await startOllamaStub([]);
  process.env.EMBEDDED_OLLAMA_PORT = String(stub.port);
  const home = makeThinHome();

  await expect(pullLocalModel(home, "missing:tag")).rejects.toThrow(
    /model not found/,
  );
  await expect(pullLocalModel(home, "bad tag;rm -rf")).rejects.toThrow(
    /Invalid model tag/,
  );
  await stub.close();
});

it("deletes a model via the Ollama delete API", async () => {
  const stub = await startOllamaStub();
  process.env.EMBEDDED_OLLAMA_PORT = String(stub.port);
  const home = makeThinHome();

  await deleteLocalModel(home, "qwen2.5:3b");

  const deleteRequest = stub.requests.find((r) => r.url === "/api/delete");
  expect(deleteRequest?.method).toBe("DELETE");
  expect(deleteRequest?.body).toEqual({ model: "qwen2.5:3b" });
  await stub.close();
});
