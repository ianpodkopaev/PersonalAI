# `storytold` — Office Document MCP Server

A self-contained Model Context Protocol (MCP) server written in Rust for creating and manipulating office documents — **DOCX**, **PPTX**, and **XLSX** — entirely offline.

## Overview

`storytold` implements the [MCP specification](https://modelcontextprotocol.io/specification/2024-11-05) using stdio as the transport layer. It runs as a single binary that reads JSON-RPC requests from stdin and writes responses to stdout.

### Features

| Format | Tools | Description |
|--------|-------|-------------|
| **DOCX** | `docx_create`, `docx_add_heading`, `docx_add_paragraph`, `docx_add_list`, `docx_add_footnote` | Word documents with headings, styled paragraphs, numbered/bulleted lists, and footnotes |
| **PPTX** | `pptx_create`, `pptx_add_slide`, `pptx_add_bullet`, `pptx_add_chart` | PowerPoint presentations with slides, bullets, bar/pie charts |
| **XLSX** | `xlsx_create`, `xlsx_add_sheet`, `xlsx_write_cell`, `xlsx_add_formula`, `xlsx_apply_color_scale` | Excel spreadsheets with formulas (`=SUM`, `=AVERAGE`), numeric cells, color-scale conditional formatting |

### Architecture

```
storytold/
├── Cargo.toml           # Crate manifest; tokio + serde + zip dependencies
├── src/
│   ├── main.rs          # Entry point + MCP stdio server loop
│   ├── docx.rs          # DOCX module — headings, paragraphs, lists, footnotes
│   ├── pptx.rs          # PPTX module — slides, bullets, bar/pie charts
│   └── xlsx.rs          # XLSX module — sheets, cells, formulas, color scales
├── tests/
│   └── integration.rs   # End-to-end pipeline tests across all formats
└── examples/
    └── demo.rs          # Full workflow example (budget report)
```

### Usage from PersonalAI

PersonalAI consumes `storytold` as a **stdio JSON-RPC MCP server**. It is configured in `config.yaml`:

```yaml
mcp_servers:
  storytold:
    command: "uvx"
    args: ["--from", "office-docs-rust@0.7.7", "storytold"]
    type: stdio
```

When PersonalAI starts, it launches `storytold` as a child process and connects via stdio pipes. The server exposes tools through the `tools/list` method and handles calls via `tools/call`.

## Building

```bash
cargo build --release -p storytold
```

Dependencies: Rust 1.75+, tokio runtime, serde + serde_json for JSON serialization, zip crate for ZIP package I/O.
