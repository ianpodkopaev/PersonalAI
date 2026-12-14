// @vitest-environment node
import { createHash } from "crypto";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { tmpdir } from "os";
import { join } from "path";
import { afterAll, describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const require = createRequire(import.meta.url);

type AsarProblem = string;
const { verifyAsarArchive } = require(join(root, "build/afterPack.js")) as {
  verifyAsarArchive: (asarPath: string, log?: (message: string) => void) => AsarProblem[];
};

const workdir = mkdtempSync(join(tmpdir(), "asar-verify-"));
afterAll(() => rmSync(workdir, { recursive: true, force: true }));

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * Write the smallest archive shaped like `@electron/asar` output:
 * [uint32 4][uint32 headerPickleSize][uint32 payloadSize][uint32 jsonLength][json][pad][data]
 */
function buildAsar(files: Record<string, string | Buffer>): Buffer {
  const header: { files: Record<string, unknown> } = { files: {} };
  const payloads: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const hash = sha256(data);
    const parts = name.split("/");
    let node = header;
    for (const dir of parts.slice(0, -1)) {
      node.files[dir] ??= { files: {} };
      node = node.files[dir] as typeof header;
    }
    node.files[parts[parts.length - 1]] = {
      size: data.length,
      offset: String(offset),
      integrity: {
        algorithm: "SHA256",
        hash,
        blockSize: 4194304,
        blocks: [hash],
      },
    };
    payloads.push(data);
    offset += data.length;
  }

  const json = Buffer.from(JSON.stringify(header), "utf8");
  const padding = (4 - (json.length % 4)) % 4;
  const headerPickle = Buffer.alloc(8 + json.length + padding);
  headerPickle.writeUInt32LE(headerPickle.length - 4, 0);
  headerPickle.writeUInt32LE(json.length, 4);
  json.copy(headerPickle, 8);

  const prefix = Buffer.alloc(8);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(headerPickle.length, 4);

  return Buffer.concat([prefix, headerPickle, ...payloads]);
}

let sequence = 0;
function writeAsar(bytes: Buffer): string {
  sequence += 1;
  const asarPath = join(workdir, `app-${sequence}.asar`);
  writeFileSync(asarPath, bytes);
  return asarPath;
}

const healthyFiles = {
  "package.json": JSON.stringify({ name: "belveb-personalai", main: "./out/main/index.js" }),
  "out/main/index.js": "console.log('boot');\n",
};

describe("app.asar verification", () => {
  // @lat: [[desktop-updates#Desktop Updates#Stable and beta release channels#Mac App Store build#Corrupt app.asar guard]]
  it("accepts an archive whose header matches its data", () => {
    const asarPath = writeAsar(buildAsar(healthyFiles));
    const logged: string[] = [];
    expect(verifyAsarArchive(asarPath, (message) => logged.push(message))).toEqual([]);
    expect(logged.join("\n")).toMatch(/app\.asar OK/);
  });

  it("produces fixtures that the real asar reader accepts", () => {
    const asarPath = writeAsar(buildAsar(healthyFiles));
    // Cross-check the hand-built fixture against electron-builder's own reader
    // so a format mistake cannot silently make every check pass.
    let electronAsar: { extractFile(archive: string, filename: string): Buffer } | null = null;
    try {
      electronAsar = require("@electron/asar") as typeof electronAsar;
    } catch {
      electronAsar = null;
    }
    if (!electronAsar) return;
    expect(electronAsar.extractFile(asarPath, "package.json").toString("utf8")).toBe(
      healthyFiles["package.json"],
    );
    expect(electronAsar.extractFile(asarPath, "out/main/index.js").toString("utf8")).toBe(
      healthyFiles["out/main/index.js"],
    );
  });

  // @lat: [[desktop-updates#Desktop Updates#Stable and beta release channels#Mac App Store build#Corrupt app.asar guard]]
  it("rejects a package.json that the bootstrap cannot parse", () => {
    // Symptom of a misaligned archive: Electron reads bytes from the previous
    // entry and quits with "Unable to find a valid app" before any app code.
    const files = {
      ...healthyFiles,
      "package.json": "// single quoted keys\n      ]\n    };\n",
    };
    const problems = verifyAsarArchive(writeAsar(buildAsar(files)), () => {});
    expect(problems.join("\n")).toMatch(/package\.json is not valid JSON/);
  });

  // @lat: [[desktop-updates#Desktop Updates#Stable and beta release channels#Mac App Store build#Corrupt app.asar guard]]
  it("rejects entries whose bytes drifted away from the header", () => {
    const bytes = buildAsar(healthyFiles);
    // The last payload is out/main/index.js; corrupt one byte of it.
    bytes[bytes.length - 1] ^= 0xff;
    const problems = verifyAsarArchive(writeAsar(bytes), () => {});
    expect(problems.join("\n")).toMatch(/out\/main\/index\.js: content does not match/);
  });

  it("rejects an archive whose main entry is missing", () => {
    const files = {
      "package.json": JSON.stringify({ name: "belveb-personalai", main: "./out/main/index.js" }),
    };
    const problems = verifyAsarArchive(writeAsar(buildAsar(files)), () => {});
    expect(problems.join("\n")).toMatch(/main "out\/main\/index\.js" is missing/);
  });
});
