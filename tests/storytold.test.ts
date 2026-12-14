// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  STORYTOLD_MCP_TEMPLATE,
  renderStorytoldConfigBlock,
  hasStorytoldServer,
  addStorytoldServer,
  removeStorytoldServer,
} from "../src/main/mcp-servers";

describe("storytold — office-document MCP server template", () => {
  // @lat: [[mcp-servers.md#Built-in office-document server (storytold)]]
  it("has the correct default configuration", () => {
    expect(STORYTOLD_MCP_TEMPLATE.name).toBe("storytold");
    expect(STORYTOLD_MCP_TEMPLATE.type).toBe("stdio");
    expect(STORYTOLD_MCP_TEMPLATE.command).toBe("uvx");
    expect(STORYTOLD_MCP_TEMPLATE.args).toEqual([
      "--from",
      "office-docs-rust@0.7.7",
      "storytold",
    ]);
  });

  it("renders a valid config YAML block", () => {
    const block = renderStorytoldConfigBlock();
    expect(block).toContain("storytold:");
    expect(block.some((l) => l.includes('command: "uvx"'))).toBe(true);
    expect(block.some((l) => l.includes("office-docs-rust@0.7.7"))).toBe(true);
    expect(block).toContain("  type: stdio");
    expect(block).toContain("  enabled: true");
  });

  it("detects missing storytold in empty config", () => {
    expect(hasStorytoldServer("")).toBe(false);
    expect(hasStorytoldServer("model: gpt-4o\n")).toBe(false);
  });

  it("detects existing storytold server entry", () => {
    const yaml = `mcp_servers:
  storytold:
    command: "uvx"
    type: stdio
`;
    expect(hasStorytoldServer(yaml)).toBe(true);
  });

  it("does not match unrelated server names", () => {
    const yaml = `mcp_servers:
  graphnosis:
    command: "npx"
`;
    expect(hasStorytoldServer(yaml)).toBe(false);
  });
});
