// @lat: [[embedded-runtime#Bundled Ollama server]]
//
// The fat MAS bundle carries an Ollama server plus a pulled model store
// (HERMES_HOME/ollama/ and HERMES_HOME/ollama-models/). This module starts
// `ollama serve` detached on launch so the local model is reachable at
// http://127.0.0.1:11434 — the address provider-registry.ts maps for the
// `ollama` provider — without the user installing anything.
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
  rmSync,
  writeFileSync,
} from "fs";
import { join } from "path";

/** Port the provider registry advertises for the local `ollama` provider.
 *  Override with EMBEDDED_OLLAMA_PORT (tests use an unused port). */
function ollamaPort(): number {
  const raw = process.env.EMBEDDED_OLLAMA_PORT?.trim();
  const port = raw ? Number.parseInt(raw, 10) : 11434;
  return Number.isFinite(port) && port > 0 ? port : 11434;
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

/** Start the bundled `ollama serve` when a materialized fat bundle exists and
 *  nothing already owns the Ollama port. Idempotent; never throws. */
export async function ensureBundledOllamaServer(home: string): Promise<void> {
  try {
    const bin = serverBin(home);
    if (!bin) return;
    // A store with no manifests means the build skipped the model pull —
    // serving would idle at zero models; leave it alone.
    if (!existsSync(join(modelsDir(home), "manifests"))) return;

    const pidPath = pidFile(home);
    try {
      const pid = Number.parseInt(readFileSync(pidPath, "utf-8").trim(), 10);
      if (Number.isFinite(pid) && pid > 0 && pidAlive(pid)) return;
    } catch {
      /* no pid file — proceed */
    }

    if (await portInUse(ollamaPort())) return; // user's own Ollama owns it

    mkdirSync(join(home, "ollama"), { recursive: true });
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
