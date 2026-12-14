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
  it("renders the VPN button after the draggable tab strip", () => {
    const bar = LAYOUT.indexOf("<ActiveSessionsBar");
    const button = LAYOUT.indexOf("<VpnControl");

    expect(bar).toBeGreaterThan(-1);
    expect(button).toBeGreaterThan(-1);
    // Electron applies app-region rects in document order (later wins), so the
    // button's no-drag carve-out must be declared after the strip's drag rect.
    expect(button).toBeGreaterThan(bar);
  });

  it("opts the button and its modal overlay out of the drag region", () => {
    expect(cssRule(".vpn-control")).toContain("-webkit-app-region: no-drag");
    expect(cssRule(".vpn-modal-overlay")).toContain(
      "-webkit-app-region: no-drag",
    );
  });
});
