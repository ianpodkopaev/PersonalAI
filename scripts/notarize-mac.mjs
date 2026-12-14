#!/usr/bin/env node
/**
 * afterSign hook for electron-builder (electron-builder v26).
 * 
 * electron-builder v26 calls the afterSign hook with a single "context" object.
 * If this script throws, electron-builder aborts and the build fails.
 * With no Developer ID certificate we must silently skip signing
 * so that `--dir` / `build:unpack` still produces a runnable app.
 */

import { execSync } from "child_process";
import fs from "fs";

// electron-builder v26 passes a single object (or just the path).
let args = process.argv.slice(2);
let appPath;

if (args.length >= 1 && typeof args[0] === "string") {
  // Legacy: afterSign(appPath, ...rest)
  appPath = args[0];
} else if (args.length >= 1 && typeof args[0] === "object" && args[0] !== null) {
  // New v26: afterSign(context)
  appPath = args[0].appPath || args[0].executablePath;
}

if (!appPath || !fs.existsSync(appPath)) {
  process.exit(0);
}

try {
  console.log("[afterSign] No Developer ID cert — skipping signing.");
  try {
    execSync(`xattr -d com.apple.quarantine "${appPath}"`, { stdio: "pipe" });
    console.log("[afterSign] Quarantine removed");
  } catch {
    // quarantine may not exist — silently skip.
  }
} catch (err) {
  console.error("[afterSign] Signing failed (ignored):", err?.message || err);
}

process.exit(0);
