import "./system-ca-trust";
import { app } from "electron";
import { applyGpuPreferences, installGpuCrashGuard } from "./gpu-fallback";
import { startMainProcess } from "./app/start";
import { loadDotEnvForDev } from "./load-env";
import { envProxyUrl } from "./proxy";

// Dev only: make process.env reflect the project `.env` so runtime env reads
// (e.g. the BelVEB-PersonalAI API endpoint) pick up edits on relaunch without a
// rebuild. Packaged builds carry their config baked in and ship no `.env`.
if (!app.isPackaged) loadDotEnvForDev();

applyGpuPreferences();
installGpuCrashGuard();

// Route Chromium's own requests (renderer <img> icon tiles, net module)
// through a corporate proxy when one is configured in the environment.
// Node's global fetch does NOT go through this stack — the community-registry
// fetch is proxied separately (see proxy.ts / registry-integrity.ts).
// Chromium's default bypass keeps localhost direct, so local gateway traffic
// is unaffected. Skip when auth is embedded (--proxy-server rejects userinfo).
const proxyTarget = envProxyUrl();
if (proxyTarget && !proxyTarget.includes("@")) {
  app.commandLine.appendSwitch(
    "proxy-server",
    proxyTarget.replace(/^https?:\/\//i, ""),
  );
  const bypass = (process.env.NO_PROXY || process.env.no_proxy || "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(",");
  if (bypass) app.commandLine.appendSwitch("proxy-bypass-list", bypass);
}

if (process.env.ENABLE_CDP === "1") {
  app.commandLine.appendSwitch(
    "remote-debugging-port",
    process.env.CDP_PORT || "9222",
  );
}

startMainProcess();
