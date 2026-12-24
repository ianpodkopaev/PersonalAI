import { t } from "../../shared/i18n";
import { registerManagedQuit } from "./managed-quit";
import { app, BrowserWindow, nativeTheme, session, shell } from "electron";
import { join } from "path";
import { electronApp, optimizer, is } from "@electron-toolkit/utils";
import icon from "../../../resources/icon.png?asset";
import { getPublicConnectionConfig } from "../config";
import {
  HERMES_HOME,
  HERMES_CONFIG_FILE,
  validateHermesHome,
} from "../installer";
import { ensureApiServerKey, ensureFirstRunModel } from "../first-run";
import {
  ensureEmbeddedRuntimePip,
  repairSandboxedRuntimeExecutables,
} from "../embedded-runtime";
import { ensureBundledServices } from "../bundled-services";
import {
  ensureBundledOllamaServer,
  stopBundledOllamaServer,
} from "../bundled-ollama";
import { startGateway, stopHealthPolling } from "../hermes";
import { beginDashboardShutdown, stopAllDashboards } from "../dashboard";
import { cleanupTempMediaFiles } from "../media";
import { closeDbConnection } from "../db";
import { beginSshTunnelShutdown, stopSshTunnel } from "../ssh-tunnel";
import { disconnectVpn, setVpnStateListener } from "../vpn";
import { VPN_STATE_CHANNEL } from "../../shared/vpn";
import {
  hardenAttachedWebContents,
  hardenWebviewPreferences,
  isAllowedAppNavigationUrl,
  isAllowedExternalUrl,
  isAllowedWebviewUrl,
} from "../security";
import { registerIpcHandlers } from "../ipc/register";
import { setGatewayPromptParent } from "../gatewayPrompt";
import { showChatContextMenu } from "./context-menu";
import { buildMenu } from "./menu";
import { setupUpdater } from "./updater";
import { getAppLocale } from "../locale";

const APP_NAME =
  process.env.HERMES_DESKTOP_APP_NAME?.trim() ||
  t("common.appName", getAppLocale());
const OPEN_DEVTOOLS_ON_START =
  process.env.HERMES_OPEN_DEVTOOLS === "1" ||
  process.env.HERMES_DESKTOP_OPEN_DEVTOOLS === "1";

let mainWindow: BrowserWindow | null = null;
const activeRuns = new Map<string, () => void>();

export function startMainProcess(): void {
  process.on("uncaughtException", (err) => {
    console.error("[MAIN UNCAUGHT]", err);
  });

  process.on("unhandledRejection", (reason) => {
    console.error("[MAIN UNHANDLED REJECTION]", reason);
  });

  registerIpcHandlers({
    activeRuns,
    getMainWindow: () => mainWindow,
    notifyConnectionConfigChanged,
    notifyModelLibraryChanged,
    notifyCustomProvidersChanged,
    openExternalUrl,
  });

  // Push VPN state (button colour) to the renderer whenever openconnect
  // spawns, exits, or fails to spawn.
  setVpnStateListener((status) => {
    mainWindow?.webContents.send(VPN_STATE_CHANNEL, status);
  });

  setupUpdater({ getMainWindow: () => mainWindow });

  app.whenReady().then(() => {
    electronApp.setAppUserModelId("com.hermes.desktop");

    // Repair a runtime materialized by an older build whose copied executables
    // lived in the container; App Sandbox only allows exec from the bundle.
    try {
      repairSandboxedRuntimeExecutables(HERMES_HOME);
    } catch (err) {
      console.warn("[START] Failed to repair runtime layout:", err);
    }
    // Older embedded bundles created the agent venv without pip; seed it
    // from CPython's bundled ensurepip wheel so runtime pip installs work.
    try {
      ensureEmbeddedRuntimePip(HERMES_HOME);
    } catch (err) {
      console.warn("[START] Failed to seed runtime pip:", err);
    }

    // Fat MAS bundle: seed the bundled MCP servers (belcal/belmail) and make
    // sure the bundled Ollama server is up so the local model is reachable at
    // the provider-registry's localhost address. Both no-op without a
    // materialized bundle.
    ensureBundledServices(HERMES_HOME, HERMES_CONFIG_FILE).catch(() => {});
    void ensureBundledOllamaServer(HERMES_HOME);

    // A working local install: seed the first-run defaults (generated
    // API_SERVER_KEY, first local Ollama model) and start the agent gateway
    // right away, so the status bar reads online without a first-message
    // round-trip. All steps are idempotent no-ops once configured.
    if (validateHermesHome(HERMES_HOME)) {
      void ensureApiServerKey()
        .then(() => {
          void startGateway();
        })
        .catch(() => {});
      void ensureFirstRunModel().catch(() => {});
    }

    app.on("browser-window-created", (_, window) => {
      optimizer.watchWindowShortcuts(window);
    });

    app.on("web-contents-created", (_event, contents) => {
      if (contents.getType() === "webview") {
        // The web preview webview is the only one allowed to load remote HTTPS.
        // Identify it reliably by its session: a <webview partition="web-preview">
        // shares the singleton in-memory session returned by fromPartition().
        // The partition session is the only dependable signal available in
        // web-contents-created — without it, post-attach redirects/navigations
        // (e.g. google.com -> www.google.com) are wrongly blocked.
        const isWebPreview =
          contents.session === session.fromPartition("web-preview");
        hardenAttachedWebContents(contents, isWebPreview);
      }
    });

    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      const responseHeaders: Record<string, string[]> = {
        ...details.responseHeaders,
        "Content-Security-Policy": [
          "default-src 'self'; " +
            "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; " +
            "worker-src 'self' blob: 'unsafe-inline'; " +
            "style-src 'self' 'unsafe-inline'; " +
            "img-src 'self' data: blob: file: https:; " +
            "media-src 'self' data: blob: file: https:; " +
            "connect-src 'self' blob: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:* https: wss:; " +
            "font-src 'self' data:; " +
            "frame-src 'self' https: http://127.0.0.1:* http://localhost:*; " +
            "object-src 'none'; " +
            "base-uri 'self';",
        ],
      };
      // Registry MCP icons are immutable, content-addressed SVGs. Rewrite their
      // Cache-Control to a year (immutable ⇒ no revalidation) so each is fetched
      // at most once and served from the on-disk HTTP cache thereafter.
      if (
        details.url.startsWith("https://registry.hermesone.org/registry-icon/")
      ) {
        for (const key of Object.keys(responseHeaders)) {
          if (key.toLowerCase() === "cache-control") {
            delete responseHeaders[key];
          }
        }
        responseHeaders["Cache-Control"] = [
          "public, max-age=31536000, immutable",
        ];
      }
      callback({ responseHeaders });
    });

    createWindow();
    buildMenu({ getMainWindow: () => mainWindow });

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  registerManagedQuit(
    app,
    async () => {
      stopHealthPolling();
      for (const abort of activeRuns.values()) abort();
      activeRuns.clear();
      cleanupTempMediaFiles();
      try {
        await stopAllDashboards();
      } finally {
        // Kill the SSH tunnel process on quit — otherwise the `ssh -N -L` child is
        // orphaned (reparented to PID 1) and keeps holding its local port, so each
        // relaunch leaks another tunnel and the port drifts (18642 → 61799 → …).
        stopSshTunnel();
        // Same orphan-prevention for the VPN: a detached openconnect would
        // survive quit and keep the tunnel up.
        disconnectVpn();
        // Same for the bundled Ollama server we started (pid-file guarded —
        // a user-run Ollama is never touched).
        stopBundledOllamaServer(HERMES_HOME);
        closeDbConnection();
      }
    },
    () => {
      beginDashboardShutdown();
      beginSshTunnelShutdown();
    },
  );
}

function notifyConnectionConfigChanged(): void {
  mainWindow?.webContents.send(
    "connection-config-changed",
    getPublicConnectionConfig(),
  );
}

function notifyModelLibraryChanged(): void {
  mainWindow?.webContents.send("model-library-changed");
}

function notifyCustomProvidersChanged(): void {
  mainWindow?.webContents.send("custom-providers-changed");
}

function openExternalUrl(rawUrl: unknown): void {
  if (!isAllowedExternalUrl(rawUrl)) {
    console.warn("[SECURITY] Blocked unsafe external URL");
    return;
  }
  shell.openExternal(rawUrl).catch((err) => {
    console.error("[SECURITY] Failed to open external URL:", err);
  });
}

function createWindow(): void {
  const rendererHtmlPath = join(__dirname, "../renderer/index.html");
  // Default the vibrancy material to dark (the app's default theme) so the
  // first paint isn't a light, milky frost; the renderer overrides this to
  // match the stored theme as soon as ThemeProvider mounts.
  nativeTheme.themeSource = "dark";
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 850,
    minWidth: 900,
    title: APP_NAME,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : undefined,
    // macOS: translucent window material so the sidebar reads as frosted glass.
    // The material's light/dark tone follows `nativeTheme.themeSource`, which
    // the renderer keeps in step with the app theme (default dark below) — so a
    // dark theme never renders a light, milky sidebar.
    ...(process.platform === "darwin"
      ? {
          trafficLightPosition: { x: 16, y: 16 },
          vibrancy: "under-window" as const,
          visualEffectState: "active" as const,
          backgroundColor: "#00000000",
        }
      : {}),
    ...(process.platform === "linux" ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: true,
    },
  });

  mainWindow.on("ready-to-show", () => mainWindow?.show());
  mainWindow.webContents.once("did-finish-load", () => {
    if (OPEN_DEVTOOLS_ON_START) {
      mainWindow?.webContents.openDevTools({ mode: "detach" });
    }
  });

  // Let mid-turn gateway sudo/secret prompts parent their modal to this window.
  setGatewayPromptParent(() => mainWindow);

  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    console.error(
      "[CRASH] Renderer process gone:",
      details.reason,
      details.exitCode,
    );
  });
  mainWindow.webContents.on("console-message", (details) => {
    // Electron ≥35 passes a single event object (level is now a string);
    // the old positional `(event, level, message, line, sourceId)` signature
    // is deprecated.
    if (details.level === "error") {
      console.error(
        `[RENDERER ERROR] ${details.message} (${details.sourceId}:${details.lineNumber})`,
      );
    }
  });
  mainWindow.webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription) => {
      console.error("[LOAD FAIL]", errorCode, errorDescription);
    },
  );
  mainWindow.webContents.setWindowOpenHandler((details) => {
    openExternalUrl(details.url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (
      isAllowedAppNavigationUrl(
        url,
        rendererHtmlPath,
        is.dev ? process.env["ELECTRON_RENDERER_URL"] : undefined,
      )
    )
      return;
    event.preventDefault();
    openExternalUrl(url);
  });
  mainWindow.webContents.on(
    "will-attach-webview",
    (event, webPreferences, params) => {
      const isWebPreview = params.partition === "web-preview";
      if (!isAllowedWebviewUrl(params.src, isWebPreview)) {
        event.preventDefault();
        console.warn("[SECURITY] Blocked webview attachment for untrusted URL");
        return;
      }
      hardenWebviewPreferences(webPreferences);
    },
  );
  mainWindow.webContents.on("context-menu", (_event, params) => {
    showChatContextMenu(mainWindow, params);
  });

  // Clear the mainWindow reference when the window is closed to allow GC and
  // prevent the process from lingering after close.
  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    mainWindow.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    mainWindow.loadFile(rendererHtmlPath);
  }
}
