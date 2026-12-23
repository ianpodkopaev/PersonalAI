// @lat: [[embedded-runtime#Bundled Ollama server]]
//
// Mac App Store builds carry an Ollama server (HERMES_HOME/ollama/). This
// module starts `ollama serve` detached on launch so the local model is
// reachable at http://127.0.0.1:11434 — the address provider-registry.ts maps
// for the `ollama` provider — without the user installing anything. Thin
// bundles ship no model store, so the server also starts with an empty store
// and the app pulls the default model into HERMES_HOME/ollama-models via the
// Ollama HTTP API (pull / tags / delete).
//
// Guard rails:
//   - No-ops unless the bundle actually materialized a server binary.
//   - If the user already runs their own Ollama on the port, the bundled
//     server stays down and the existing one is used.
//   - A pid file makes repeat launches idempotent and lets managed-quit stop
//     exactly the server we started — never the user's own.
//   - Best-effort throughout: a model-server failure must never block app
//     startup.

import { spawn } from "child_process";
import * as net from "net";
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import type {
  LocalModelPullProgress,
  LocalModelStatus,
  LocalOllamaModel,
} from "../shared/local-models";

/** Production default (arm64 MLX). Kept here for the release switch. */
export const PRODUCTION_LOCAL_MODEL_TAG = "qwen4:35b-a3b-nvfp4";
/** Light default for test builds so the download flow is quick to exercise. */
export const TEST_LOCAL_MODEL_TAG = "qwen2.5:3b";

/** Tag the app offers to download. Override with PERSONALAI_LOCAL_MODEL_TAG
 *  (handy for dev / QA without rebuilding the renderer). */
export function defaultLocalModelTag(): string {
  const override = process.env.PERSONALAI_LOCAL_MODEL_TAG?.trim();
  return override || TEST_LOCAL_MODEL_TAG;
}

/** Port the provider registry advertises for the local `ollama` provider.
 *  Override with EMBEDDED_OLLAMA_PORT (tests use an unused port). */
function ollamaPort(): number {
  const raw = process.env.EMBEDDED_OLLAMA_PORT?.trim();
  const port = raw ? Number.parseInt(raw, 10) : 11434;
  return Number.isFinite(port) && port > 0 ? port : 11434;
}

function ollamaHost(): string {
  return `http://127.0.0.1:${ollamaPort()}`;
}

function serverBin(home: string): string | null {
  const bin = join(home, "ollama", "ollama");
  return existsSync(bin) ? bin : null;
}

function modelsDir(home: string): string {
  return join(home, "ollama-models");
}

function pidFile(home: string): string {
  return join(home, "ollama", "serve.pid");
}

function logFile(home: string): string {
  return join(home, "ollama", "serve.log");
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** True when something accepts connections on 127.0.0.1:port within a
 *  short timeout. Used to detect a user-run Ollama we must not duplicate. */
function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    let settled = false;
    const done = (up: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(1500);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** Start the bundled `ollama serve` when a materialized server exists and
 *  nothing already owns the Ollama port. Starts with an empty store too:
 *  thin bundles pull their model at runtime. Idempotent; never throws. */
export async function ensureBundledOllamaServer(home: string): Promise<void> {
  try {
    const bin = serverBin(home);
    if (!bin) return;

    const pidPath = pidFile(home);
    try {
      const pid = Number.parseInt(readFileSync(pidPath, "utf-8").trim(), 10);
      if (Number.isFinite(pid) && pid > 0 && pidAlive(pid)) return;
    } catch {
      /* no pid file — proceed */
    }

    if (await portInUse(ollamaPort())) return; // user's own Ollama owns it

    mkdirSync(join(home, "ollama"), { recursive: true });
    mkdirSync(modelsDir(home), { recursive: true });
    const fd = openSync(logFile(home), "a");
    const child = spawn(bin, ["serve"], {
      env: {
        ...process.env,
        OLLAMA_MODELS: modelsDir(home),
        OLLAMA_HOST: `127.0.0.1:${ollamaPort()}`,
      },
      stdio: ["ignore", fd, fd],
      detached: true,
      windowsHide: true,
    });
    child.unref();
    writeFileSync(pidPath, String(child.pid), "utf-8");
  } catch (err) {
    console.error("[bundled-ollama] failed to start serve:", err);
  }
}

/** Best-effort stop of the server this app started (pid-file guarded, so a
 *  user-run Ollama is never touched). Called from managed quit. */
export function stopBundledOllamaServer(home: string): void {
  try {
    const pidPath = pidFile(home);
    const pid = Number.parseInt(readFileSync(pidPath, "utf-8").trim(), 10);
    if (Number.isFinite(pid) && pid > 0 && pidAlive(pid)) {
      process.kill(pid, "SIGTERM");
    }
    rmSync(pidPath, { force: true });
  } catch {
    /* nothing running */
  }
}

/** True when a local Ollama server answers /api/version. */
export async function isLocalOllamaRunning(timeoutMs = 2000): Promise<boolean> {
  try {
    const res = await fetch(`${ollamaHost()}/api/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Poll until a local Ollama server answers or `timeoutMs` elapses. */
export async function waitForOllamaReady(timeoutMs = 60_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await isLocalOllamaRunning(1500)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

/** True when the OLLAMA_MODELS store holds at least one manifest file. */
export function storeHasManifests(home: string): boolean {
  const root = join(modelsDir(home), "manifests");
  const walk = (dir: string): boolean => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      if (entry.isFile()) return true;
      if (entry.isDirectory() && walk(join(dir, entry.name))) return true;
    }
    return false;
  };
  return walk(root);
}

/** Models installed in the local Ollama server (`GET /api/tags`). Throws when
 *  the server is unreachable or returns an error. */
export async function listLocalOllamaModels(): Promise<LocalOllamaModel[]> {
  const res = await fetch(`${ollamaHost()}/api/tags`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Ollama /api/tags failed: HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    models?: Array<{
      name?: unknown;
      model?: unknown;
      size?: unknown;
      modified_at?: unknown;
    }>;
  };
  const raw = Array.isArray(data.models) ? data.models : [];
  const models: LocalOllamaModel[] = [];
  for (const entry of raw) {
    const name =
      typeof entry.name === "string" && entry.name
        ? entry.name
        : typeof entry.model === "string"
          ? entry.model
          : "";
    if (!name) continue;
    models.push({
      name,
      size: typeof entry.size === "number" ? entry.size : 0,
      ...(typeof entry.modified_at === "string"
        ? { modifiedAt: entry.modified_at }
        : {}),
    });
  }
  return models;
}

/** Status snapshot for the setup / Providers UI. Never throws. */
export async function getLocalModelStatus(
  home: string,
): Promise<LocalModelStatus> {
  const bundled = serverBin(home) !== null;
  let serverRunning = false;
  let models: LocalOllamaModel[] = [];
  if (await isLocalOllamaRunning(1500)) {
    serverRunning = true;
    try {
      models = await listLocalOllamaModels();
    } catch {
      models = [];
    }
  }
  return {
    bundled,
    serverRunning,
    hasModels: models.length > 0 || storeHasManifests(home),
    models,
    defaultTag: defaultLocalModelTag(),
  };
}

const MODEL_TAG_RE =
  /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}(?::[A-Za-z0-9._-]{1,64})?$/;

function assertValidModelTag(tag: string): string {
  const trimmed = tag.trim();
  if (!trimmed || trimmed.includes("..") || !MODEL_TAG_RE.test(trimmed)) {
    throw new Error(`Invalid model tag: ${tag}`);
  }
  return trimmed;
}

/** Start the local server if it is not already answering (bundled binary or
 *  the user's own server). */
async function ensureLocalServer(home: string, waitMs: number): Promise<void> {
  if (await isLocalOllamaRunning(1500)) return;
  await ensureBundledOllamaServer(home);
  if (!(await waitForOllamaReady(waitMs))) {
    throw new Error(
      "Local Ollama server is not responding — launch the app once so the bundled runtime materializes.",
    );
  }
}

export interface PullLocalModelOptions {
  onProgress?: (progress: LocalModelPullProgress) => void;
  signal?: AbortSignal;
  /** How long to wait for a just-spawned server (tests shorten this). */
  serverWaitMs?: number;
}

/** Pull a model into the local Ollama store via `POST /api/pull`, streaming
 *  NDJSON progress lines to `onProgress`. */
export async function pullLocalModel(
  home: string,
  tag: string,
  opts: PullLocalModelOptions = {},
): Promise<void> {
  const modelTag = assertValidModelTag(tag);
  await ensureLocalServer(home, opts.serverWaitMs ?? 60_000);
  if (opts.signal?.aborted) throw new Error("cancelled");

  let res: Response;
  try {
    res = await fetch(`${ollamaHost()}/api/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: modelTag, stream: true }),
      signal: opts.signal,
    });
  } catch (err) {
    if (opts.signal?.aborted) throw new Error("cancelled");
    throw err;
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Ollama pull failed (HTTP ${res.status})${body ? `: ${body.trim()}` : ""}`,
    );
  }
  if (!res.body) throw new Error("Ollama pull returned no response body");

  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: {
      error?: unknown;
      status?: unknown;
      digest?: unknown;
      total?: unknown;
      completed?: unknown;
    };
    try {
      msg = JSON.parse(trimmed) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.error === "string" && msg.error) {
      throw new Error(msg.error);
    }
    const total = typeof msg.total === "number" ? msg.total : undefined;
    const completed =
      typeof msg.completed === "number" ? msg.completed : undefined;
    const percent =
      total !== undefined && total > 0 && completed !== undefined
        ? Math.max(0, Math.min(100, Math.round((completed / total) * 100)))
        : undefined;
    opts.onProgress?.({
      ...(typeof msg.status === "string" ? { status: msg.status } : {}),
      ...(typeof msg.digest === "string" ? { digest: msg.digest } : {}),
      ...(total !== undefined ? { total } : {}),
      ...(completed !== undefined ? { completed } : {}),
      ...(percent !== undefined ? { percent } : {}),
    });
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleLine(buffer);
  } catch (err) {
    if (opts.signal?.aborted) throw new Error("cancelled");
    throw err;
  } finally {
    reader.releaseLock();
  }
}

/** Delete a model from the local Ollama store via `DELETE /api/delete`.
 *  Ollama removes only blobs no remaining manifest references. */
export async function deleteLocalModel(
  home: string,
  tag: string,
  opts: { serverWaitMs?: number } = {},
): Promise<void> {
  const modelTag = assertValidModelTag(tag);
  await ensureLocalServer(home, opts.serverWaitMs ?? 15_000);
  const res = await fetch(`${ollamaHost()}/api/delete`, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: modelTag }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(
      `Ollama delete failed (HTTP ${res.status})${body ? `: ${body.trim()}` : ""}`,
    );
  }
}
