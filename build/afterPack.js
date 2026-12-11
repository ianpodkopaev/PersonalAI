const { execFileSync, execSync } = require("child_process");
const path = require("path");

function run(command, appPath) {
  execSync(command, {
    stdio: "inherit",
    shell: "/bin/bash",
    env: { ...process.env, APP: appPath },
  });
}

function signInsideOut(appPath) {
  // Sign loose Mach-O leaves first. Bundle main executables are skipped:
  // codesign resolves them to their enclosing bundle, which must be signed
  // after everything inside it.
  run(
    `find "$APP" -type f -print0 | while IFS= read -r -d '' f; do ` +
      `case "$f" in */Contents/MacOS/*) continue;; esac; ` +
      `if [[ "$f" =~ /([^/]+)\\.framework/Versions/[^/]+/([^/]+)$ ]] && [[ "\${BASH_REMATCH[1]}" == "\${BASH_REMATCH[2]}" ]]; then continue; fi; ` +
      `if file -b "$f" | grep -q 'Mach-O'; then codesign --force --sign - "$f" || exit 1; fi; ` +
      `done`,
    appPath,
  );

  // Bundles wrapping those binaries, inside-out, then the app itself.
  run(
    `find "$APP/Contents/Frameworks" -mindepth 1 -maxdepth 4 \\( -name "*.xpc" -o -name "*.app" \\) -prune | ` +
      `while IFS= read -r b; do codesign --force --sign - "$b" || exit 1; done`,
    appPath,
  );
  run(
    `find "$APP/Contents/Frameworks" -mindepth 1 -maxdepth 1 -name "*.framework" | ` +
      `while IFS= read -r b; do codesign --force --sign - "$b" || exit 1; done`,
    appPath,
  );
  run(`codesign --force --sign - "$APP"`, appPath);
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  // MAS builds are always signed by electron-builder after this hook (the
  // identity may be auto-detected from the keychain without CSC_* env vars),
  // so an ad-hoc pass here would just be re-signed — skip it entirely.
  if (context.electronPlatformName === "mas") return;
  // Real signing happens after this hook; don't touch it when a certificate is set.
  if (process.env.CSC_LINK || process.env.CSC_NAME) return;

  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  );
  const isArm64 = context.appOutDir.includes("arm64");

  console.log(`Ad-hoc signing: ${appPath}`);
  try {
    signInsideOut(appPath);
  } catch (error) {
    console.warn(`inside-out signing failed: ${error.message}`);
    console.warn("retrying with codesign --deep");
    try {
      execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], {
        stdio: "inherit",
      });
    } catch (deepError) {
      // Intel Macs still run unsigned apps; never block the release for x64.
      if (isArm64) throw deepError;
      console.warn(
        `ad-hoc signing failed, shipping unsigned x64: ${deepError.message}`,
      );
      return;
    }
  }

  console.log("Ad-hoc signing complete.");
};
