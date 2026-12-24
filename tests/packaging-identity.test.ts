// @vitest-environment node
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { load } from "js-yaml";
import { DebugLogger } from "builder-util";
import { AppInfo } from "app-builder-lib/out/appInfo";
import type { Packager } from "app-builder-lib/out/packager";
import type { Configuration } from "app-builder-lib/out/configuration";
import { validateConfiguration } from "app-builder-lib/out/util/config/config";
import { expandMacro } from "app-builder-lib/out/util/macroExpander";
import { installPrefix } from "app-builder-lib/out/targets/LinuxTargetHelper";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const config = load(
  readFileSync(join(root, "electron-builder.yml"), "utf8"),
) as Configuration;
const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const packager = { config, metadata } as Packager;

describe("platform packaging identity", () => {
  it("accepts the configuration with the installed builder schema", async () => {
    await expect(
      validateConfiguration(config, new DebugLogger()),
    ).resolves.toBeUndefined();
  });

  it("ad-hoc signs macOS builds so an unsigned bundle still opens", () => {
    expect(config.afterPack).toBe("build/afterPack.js");
    expect(existsSync(join(root, "build/afterPack.js"))).toBe(true);
  });

  it("keeps the vendor-signed CuaDriver.app out of the MAS runtime", () => {
    // App Store Connect rejects CuaDriver.app's embedded provisioning profile
    // (error 90283); the macOS runtime builder must not stage it.
    const script = readFileSync(
      join(root, "scripts/build-embedded-runtime.sh"),
      "utf8",
    );
    expect(script).not.toContain("CUA_ENTRY=");
    expect(script).toMatch(/rm -rf "\$BUNDLE"\/tools\/cua-driver-\*/);
    expect(script).toContain("90283");
  });

  it("installs a sandbox-safe mimetypes sitecustomize in the embedded runtime", () => {
    // App Sandbox denies reading /etc/apache2/mime.types during
    // mimetypes.init(), which used to abort gateway startup (EPERM).
    const script = readFileSync(
      join(root, "scripts/build-embedded-runtime.sh"),
      "utf8",
    );
    expect(script).toContain("sitecustomize.py");
    expect(script).toContain("mimetypes.knownfiles = []");
  });

  it("seeds pip into both embedded runtime builders after uv venv", () => {
    // uv venv creates the agent environment without pip; runtime
    // `pip install` needs CPython's bundled ensurepip wheel, which works
    // offline (uv venv --seed/--offline tries to fetch a pinned pip).
    for (const file of [
      "scripts/build-embedded-runtime.sh",
      "scripts/build-embedded-runtime-linux.sh",
    ]) {
      const script = readFileSync(join(root, file), "utf8");
      const venvIndex = script.indexOf('uv venv venv --python "$PY_BIN"');
      const ensurepipIndex = script.indexOf(
        '"$VENV/bin/python" -m ensurepip --upgrade',
      );
      expect(venvIndex).toBeGreaterThan(-1);
      expect(ensurepipIndex).toBeGreaterThan(venvIndex);
    }
  });

  it("installs the documents and voice extras and keeps the bundled office skills", () => {
    // python-docx/python-pptx/... and faster-whisper must ship inside the
    // signed app bundle: MAS rejects pip-installed compiled lxml/ctranslate2/
    // onnxruntime, and the office + voice features depend on those libraries
    // being importable without a runtime pip install.
    for (const file of [
      "scripts/build-embedded-runtime.sh",
      "scripts/build-embedded-runtime-linux.sh",
    ]) {
      const script = readFileSync(join(root, file), "utf8");
      expect(script).toContain("-e '.[all,documents,voice]'");
      expect(script).toContain(
        "uv sync --extra all --extra documents --extra voice --locked",
      );
      expect(script).not.toMatch(
        /rm -rf "\$BUNDLE\/hermes-agent\/skills\/"\*\//,
      );
      expect(script).toContain("skills/productivity/microsoft-office");
      expect(script).toContain("optional-skills/finance/pptx-author");
      expect(script).toContain('prune_bundled_skills "$BUNDLE/hermes-agent"');
    }
  });

  it("predicts and bundles the documents and voice wheels in offline staging", () => {
    const script = readFileSync(
      join(root, "scripts/check-macbuild-staging.sh"),
      "utf8",
    );
    for (const wheel of [
      "python_docx-1.2.0",
      "python_pptx-1.0.2",
      "openpyxl-3.1.5",
      "lxml-",
      "xlsxwriter-",
      "et_xmlfile-",
      "reportlab-5.1.0",
      "pypdf-6.21.4",
      "faster_whisper-1.2.1",
      "ctranslate2-4.8.3",
      "onnxruntime-1.31.0",
      "av-18.1.0",
      "sounddevice-0.5.6",
      "numpy-2.5.4",
      "huggingface_hub-1.33.0",
      "tokenizers-0.23.3",
    ]) {
      expect(script).toContain(wheel);
    }
  });

  it("pre-stages the whisper STT model in both embedded runtime builders", () => {
    // The gateway's default local STT provider (faster-whisper) must work
    // offline: each builder pre-stages the Hugging Face cache into the bundle
    // and records it in the manifest, so materialization copies it into the
    // profile and tuiGatewayEnv can point HF_HUB_CACHE at it.
    for (const file of [
      "scripts/build-embedded-runtime.sh",
      "scripts/build-embedded-runtime-linux.sh",
    ]) {
      const script = readFileSync(join(root, file), "utf8");
      expect(script).toContain(
        'WHISPER_MODEL_TAG="${EMBED_WHISPER_MODEL:-base}"',
      );
      expect(script).toContain("whisper-models");
      expect(script).toContain("EMBED_SKIP_WHISPER");
      expect(script).toContain("snapshot_download");
      expect(script).toContain('"whisperModel":%s');
    }
    const staging = readFileSync(
      join(root, "scripts/check-macbuild-staging.sh"),
      "utf8",
    );
    expect(staging).toContain("whisper-models");
  });

  it("targets macOS 14+ so LargeSegmentedPayload MAS packages validate", () => {
    // App Store Connect rejects --large-payload packages when
    // LSMinimumSystemVersion is below 14.0 (error 90986); the mas target
    // inherits this mac setting.
    expect(config.mac?.minimumSystemVersion).toBe("14.0");
  });

  // @lat: [[desktop-updates#Desktop Updates#Stable and beta release channels#Platform package identity]]
  it("retains the macOS bundle name used by release verification", () => {
    const app = new AppInfo(packager, undefined, config.mac);
    expect(`${app.productFilename}.app`).toBe("BelVEB-PersonalAI.app");
    const extendInfo = config.mac?.extendInfo as Record<string, string>;
    expect(extendInfo.CFBundleName).toBe("BelVEB-PersonalAI");
    expect(extendInfo.CFBundleDisplayName).toBe("BelVEB-PersonalAI");
    const verifier = readFileSync(
      join(root, "scripts/verify-native-module-architecture.sh"),
      "utf8",
    );
    expect(verifier).toContain(`${app.productFilename}.app`);
  });

  // @lat: [[desktop-updates#Desktop Updates#Stable and beta release channels#Mac App Store build#Sandboxed helper entitlements]]
  it("signs MAS helpers with inheriting entitlements, not a second sandbox", () => {
    // Helpers spawned by the sandboxed main process must join its sandbox via
    // com.apple.security.inherit. Repeating app-sandbox without inherit makes
    // libsecinit apply a second sandbox, which the kernel rejects with
    // "forbidden-sandbox-reinit" (helpers trap before any JS runs).
    const mas = config.mas as { entitlements: string; entitlementsInherit: string };
    expect(mas.entitlementsInherit).toBe("build/entitlements.mas.inherit.plist");
    expect((config.masDev as { entitlementsInherit: string }).entitlementsInherit).toBe(
      "build/entitlements.mas.inherit.plist",
    );

    const child = readFileSync(join(root, mas.entitlementsInherit), "utf8");
    expect(child).toMatch(/<key>com\.apple\.security\.app-sandbox<\/key>\s*<true\/>/);
    expect(child).toMatch(/<key>com\.apple\.security\.inherit<\/key>\s*<true\/>/);

    const app = readFileSync(join(root, mas.entitlements), "utf8");
    expect(app).not.toContain("com.apple.security.inherit");
  });

  it("shows BelVEB-PersonalAI in the Linux application menu", () => {
    expect(config.linux?.desktop?.entry?.Name).toBe("BelVEB-PersonalAI");
  });

  it("keeps the Linux install path space-free and delegates package setup to the builder", () => {
    const app = new AppInfo(packager, undefined, config.linux);
    const installPath = `${installPrefix}/${app.sanitizedProductName}`;
    expect(installPath).toBe("/opt/BelVEB-PersonalAI");
    expect(config.deb?.afterInstall).toBeUndefined();
    expect(config.rpm?.afterInstall).toBeUndefined();
  });

  it("produces an RPM filename matched by release upload globs", () => {
    const app = new AppInfo(packager, undefined, config.linux);
    const filename = expandMacro(config.rpm!.artifactName!, "x64", app, {
      ext: "rpm",
      os: "linux",
    });
    expect(filename).toBe(`${metadata.name}-${metadata.version}.rpm`);
  });
});
