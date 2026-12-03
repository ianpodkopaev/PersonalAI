const { execSync } = require("child_process");
const path = require("path");

function run(command, appPath) {
  execSync(command, {
    stdio: "inherit",
    shell: "/bin/bash",
    env: { ...process.env, APP: appPath },
  });
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== "darwin") return;
  // Real signing happens after this hook; don't touch it when a certificate is set.
  if (process.env.CSC_LINK || process.env.CSC_NAME) return;

  const appPath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  );

  console.log(`Ad-hoc signing (inside-out): ${appPath}`);

  // Every Mach-O must be signed: Apple Silicon refuses unsigned code, and an
  // unsigned nested binary makes the outer bundle signature fail verification.
  // Intel Electron builds ship unsigned binaries, so leaves come first.
  run(
    `find "$APP" -type f -print0 | while IFS= read -r -d '' f; do ` +
      `if file -b "$f" | grep -q 'Mach-O'; then codesign --force --sign - "$f" || exit 1; fi; ` +
      `done`,
    appPath,
  );

  // Then the bundles wrapping those binaries, then the app itself.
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

  console.log("Ad-hoc signing complete.");
};
