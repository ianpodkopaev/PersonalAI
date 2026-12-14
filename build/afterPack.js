const { execFileSync, execSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Opt-in (local sandboxed test builds): when ADHOC_ENTITLEMENTS points at an
// entitlements plist, every codesign pass in the hook signs with it — the
// app-sandbox entitlement in particular only takes effect when the final
// bundle signature carries it. Default (unset) behavior is unchanged.
const adhocAppEntitlements = process.env.ADHOC_ENTITLEMENTS;

// Nested code (Helper apps, frameworks, bundled runtime binaries) must not
// repeat the app's sandbox entitlements: it is spawned from the already
// sandboxed main process and needs com.apple.security.inherit, otherwise
// libsecinit tries a second sandbox init and the child traps at dyld init
// ("forbidden-sandbox-reinit"). Mirror the MAS target by signing children
// with the inherit plist; fall back to the old behavior only when it is
// missing.
let adhocChildEntitlements = process.env.ADHOC_ENTITLEMENTS_INHERIT;
if (!adhocChildEntitlements && adhocAppEntitlements) {
  const fallback = path.join(__dirname, "entitlements.mas.inherit.plist");
  adhocChildEntitlements = fs.existsSync(fallback)
    ? "build/entitlements.mas.inherit.plist"
    : adhocAppEntitlements;
}
if (adhocChildEntitlements && !fs.existsSync(path.resolve(adhocChildEntitlements))) {
  console.warn(
    `child entitlements ${adhocChildEntitlements} not found; using app entitlements`,
  );
  adhocChildEntitlements = adhocAppEntitlements;
}

const appEntitlementsFlag = adhocAppEntitlements
  ? ` --entitlements "${adhocAppEntitlements}"`
  : "";
const childEntitlementsFlag = adhocChildEntitlements
  ? ` --entitlements "${adhocChildEntitlements}"`
  : "";

function run(command, appPath) {
  execSync(command, {
    stdio: "inherit",
    shell: "/bin/bash",
    env: { ...process.env, APP: appPath },
  });
}

// ---------------------------------------------------------------------------
// app.asar verification
//
// electron-builder crawls the app directory, writes the asar header (sizes and
// offsets), and then copies file contents into the data section. A file that
// changes size in between leaves the header describing a different layout:
// every following entry then decodes as neighbouring bytes. Electron reads
// Resources/app.asar/package.json while bootstrapping, so a misaligned archive
// makes the main process quit with "Unable to find a valid app" (exit 1, no
// window, no crash report) — indistinguishable from a signing problem in
// TestFlight. lat.md/.cache used to be packaged and is rewritten by `lat check`
// while builds run, which produced exactly that corruption. Exclusions in
// electron-builder.yml keep it out; this check fails the build if any archive
// is still inconsistent.
// ---------------------------------------------------------------------------

function readFully(fd, buffer, position) {
  let read = 0;
  while (read < buffer.length) {
    const n = fs.readSync(fd, buffer, read, buffer.length - read, position + read);
    if (!n) throw new Error("unexpected end of file");
    read += n;
  }
}

/** Parse the asar header pickle: [size pickle: 8][header pickle: 4 size | 4 json length | json | pad][data]. */
function readAsarHeader(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const { size } = fs.fstatSync(fd);
    const prefix = Buffer.alloc(8);
    readFully(fd, prefix, 0);
    const headerPickleSize = prefix.readUInt32LE(4);
    if (!headerPickleSize || headerPickleSize > size - 8) {
      throw new Error(`implausible asar header size ${headerPickleSize}`);
    }
    const headerPickle = Buffer.alloc(headerPickleSize);
    readFully(fd, headerPickle, 8);
    const jsonLength = headerPickle.readUInt32LE(4);
    if (jsonLength > headerPickleSize - 8) {
      throw new Error(`implausible asar header json length ${jsonLength}`);
    }
    const json = headerPickle.subarray(8, 8 + jsonLength).toString("utf8");
    return {
      fd,
      fileSize: size,
      dataStart: 8 + headerPickleSize,
      header: JSON.parse(json),
    };
  } catch (error) {
    try {
      fs.closeSync(fd);
    } catch {}
    throw error;
  }
}

function walkAsarEntries(node, prefix, visit) {
  for (const [name, entry] of Object.entries(node.files || {})) {
    const entryPath = prefix ? `${prefix}/${name}` : name;
    if (entry.files) walkAsarEntries(entry, entryPath, visit);
    else visit(entryPath, entry);
  }
}

function findAsarEntry(header, entryPath) {
  let node = header;
  for (const part of entryPath.split("/")) {
    if (!node.files || !node.files[part]) return null;
    node = node.files[part];
  }
  return node.files ? null : node;
}

const ASAR_PROBLEM_SAMPLE = 6;

/** Validate one app.asar; returns a list of human-readable problems (empty when healthy). */
function verifyAsarArchive(asarPath, log = console.log) {
  const problems = [];
  const { fd, fileSize, dataStart, header } = readAsarHeader(asarPath);
  try {
    const pkgEntry = findAsarEntry(header, "package.json");
    let pkg = null;
    if (!pkgEntry) {
      problems.push("package.json is missing (Electron reports 'Unable to find a valid app')");
    } else {
      const buf = Buffer.alloc(Number(pkgEntry.size));
      readFully(fd, buf, dataStart + Number(pkgEntry.offset));
      try {
        pkg = JSON.parse(buf.toString("utf8"));
      } catch (error) {
        problems.push(
          `package.json is not valid JSON (${error.message}) — the header layout does not match the data`,
        );
      }
    }
    if (pkg) {
      const main = String(pkg.main || "index.js").replace(/^\.\//, "");
      if (!findAsarEntry(header, main)) {
        problems.push(`package.json main "${main}" is missing from the archive`);
      }
    }

    let entries = 0;
    let verified = 0;
    let mismatched = 0;
    const chunk = Buffer.alloc(1 << 20);
    walkAsarEntries(header, "", (entryPath, entry) => {
      entries += 1;
      const integrity = entry.integrity;
      if (entry.unpacked || !integrity || !integrity.hash || !entry.size) return;
      const size = Number(entry.size);
      const start = dataStart + Number(entry.offset);
      if (start + size > fileSize) {
        mismatched += 1;
        if (mismatched <= ASAR_PROBLEM_SAMPLE) {
          problems.push(`${entryPath}: entry extends past the end of the archive`);
        }
        return;
      }
      const hash = crypto.createHash("sha256");
      for (let pos = 0; pos < size; pos += chunk.length) {
        const length = Math.min(chunk.length, size - pos);
        const slice = chunk.subarray(0, length);
        readFully(fd, slice, start + pos);
        hash.update(slice);
      }
      verified += 1;
      if (hash.digest("hex") !== integrity.hash) {
        mismatched += 1;
        if (mismatched <= ASAR_PROBLEM_SAMPLE) {
          problems.push(`${entryPath}: content does not match the header hash`);
        }
      }
    });
    if (mismatched > ASAR_PROBLEM_SAMPLE) {
      problems.push(`... and ${mismatched - ASAR_PROBLEM_SAMPLE} more inconsistent entries`);
    }
    if (!problems.length) {
      log(
        `app.asar OK: ${verified}/${entries} entries hash-verified, package.json parses`,
      );
    }
  } finally {
    fs.closeSync(fd);
  }
  return problems;
}

function appAsarPath(context) {
  const { productFilename } = context.packager.appInfo;
  const isMac =
    context.electronPlatformName === "darwin" || context.electronPlatformName === "mas";
  return isMac
    ? path.join(context.appOutDir, `${productFilename}.app`, "Contents", "Resources", "app.asar")
    : path.join(context.appOutDir, "resources", "app.asar");
}

/** Verify the packed archive; throws so a corrupt asar never reaches a signed artifact. */
function verifyPackedAsar(context) {
  const asarPath = appAsarPath(context);
  if (!fs.existsSync(asarPath)) {
    console.warn(`No app.asar at ${asarPath}; skipping archive verification.`);
    return;
  }
  const problems = verifyAsarArchive(asarPath);
  if (problems.length > 0) {
    throw new Error(
      `Corrupt app.asar (${asarPath}):\n  ${problems.join("\n  ")}\n` +
        "The archive header does not describe the packed data. Most often a file " +
        "changed size while the build ran — check that nothing writes into the " +
        "packaged tree (e.g. lat.md cache files) and rebuild.",
    );
  }
}

function signInsideOut(appPath) {
  // Sign loose Mach-O leaves first. Bundle main executables are skipped:
  // codesign resolves them to their enclosing bundle, which must be signed
  // after everything inside it.
  run(
    `find "$APP" -type f -print0 | while IFS= read -r -d '' f; do ` +
      `case "$f" in */Contents/MacOS/*) continue;; esac; ` +
      `if [[ "$f" =~ /([^/]+)\\.framework/Versions/[^/]+/([^/]+)$ ]] && [[ "\${BASH_REMATCH[1]}" == "\${BASH_REMATCH[2]}" ]]; then continue; fi; ` +
      `if file -b "$f" | grep -q 'Mach-O'; then codesign --force --sign -${childEntitlementsFlag} "$f" || exit 1; fi; ` +
      `done`,
    appPath,
  );

  // Bundles wrapping those binaries, inside-out, then the app itself.
  run(
    `find "$APP/Contents/Frameworks" -mindepth 1 -maxdepth 4 \\( -name "*.xpc" -o -name "*.app" \\) -prune | ` +
      `while IFS= read -r b; do codesign --force --sign -${childEntitlementsFlag} "$b" || exit 1; done`,
    appPath,
  );
  run(
    `find "$APP/Contents/Frameworks" -mindepth 1 -maxdepth 1 -name "*.framework" | ` +
      `while IFS= read -r b; do codesign --force --sign -${childEntitlementsFlag} "$b" || exit 1; done`,
    appPath,
  );
  run(`codesign --force --sign -${appEntitlementsFlag} "$APP"`, appPath);
}

exports.default = async function afterPack(context) {
  // Runs before signing on every platform so a misaligned archive can never be
  // shipped (see verifyAsarArchive).
  verifyPackedAsar(context);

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
      const deepArgs = ["--force", "--deep"];
      if (process.env.ADHOC_ENTITLEMENTS) {
        deepArgs.push("--entitlements", process.env.ADHOC_ENTITLEMENTS);
      }
      deepArgs.push("--sign", "-", appPath);
      execFileSync("codesign", deepArgs, {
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

// Exported for tests/packaging-asar.test.ts (electron-builder only uses default).
exports.readAsarHeader = readAsarHeader;
exports.verifyAsarArchive = verifyAsarArchive;
exports.appAsarPath = appAsarPath;
