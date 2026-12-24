import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

const LAYOUT = readFileSync(
  join(import.meta.dirname, "../src/renderer/src/screens/Layout/Layout.tsx"),
  "utf-8",
);

const CSS = readFileSync(
  join(import.meta.dirname, "../src/renderer/src/assets/main.css"),
  "utf-8",
);

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.[\]()]/g, "\\$&");
  return (
    CSS.match(new RegExp(`${escaped}\\s*\\{(?<body>[\\s\\S]*?)\\n\\}`))?.groups
      ?.body ?? ""
  );
}

describe("VPN control drag regions", () => {
  // @lat: [[vpn#Drag region ordering]]
  it("does not mount the VPN button while it is hidden from the UI", () => {
    expect(LAYOUT).not.toContain("<VpnControl");
    expect(LAYOUT).not.toContain('from "./VpnControl"');
  });

  it("keeps the hidden component's drag carve-outs ready for re-enable", () => {
    expect(cssRule(".vpn-control")).toContain("-webkit-app-region: no-drag");
    expect(cssRule(".vpn-modal-overlay")).toContain(
      "-webkit-app-region: no-drag",
    );
  });
});
