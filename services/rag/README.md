# Hermes RAG

Local semantic retrieval for Hermes Agent. Indexes folders into a
content-addressed SQLite store, embeds with a local [Ollama](https://ollama.com)
model, and serves two MCP tools to the agent over loopback HTTP. Runs as a
hardened systemd user service so indexing and embedding never load the agent
process.

## Prerequisites

```bash
ollama pull qwen3-embedding:8b   # default model; any Ollama embedding model works
```

## Install

```bash
python3 -m venv ~/.local/share/hermes-rag/venv
~/.local/share/hermes-rag/venv/bin/pip install -e services/rag
~/.local/share/hermes-rag/venv/bin/hermes-rag install-service
```

`install-service` writes `~/.config/systemd/user/hermes-rag.service`, enables
it, and starts it on `http://127.0.0.1:8643/mcp`. User units start with your
session; run `loginctl enable-linger $USER` if it should start at boot.

Register the server with Hermes (`hermes-rag mcp-config` prints the block):

```yaml
# ~/.hermes/config.yaml
mcp_servers:
  hermes_rag:
    url: "http://127.0.0.1:8643/mcp"
    timeout: 600
    enabled: true
```

Verify:

```bash
hermes mcp test hermes_rag        # connected + 2 tools
curl -s http://127.0.0.1:8643/health
```

## Agent tools

| Tool | Purpose |
| --- | --- |
| `rag_index(root, max_chunks=200)` | Incremental index of a folder. Bounded per call: `has_more=true` means call again. |
| `rag_search(query, root?, k=8)` | Cosine top-k over indexed folders, returning absolute paths + start lines. Passing `root` indexes a fresh folder lazily. |

The linked working folder of a chat is the natural `root`; the agent already
knows it as its session cwd.

## CLI

```bash
hermes-rag index <folder> [--max-chunks N]
hermes-rag search "query" [-k N] [--root FOLDER]
hermes-rag status [--root FOLDER]
hermes-rag serve [--host H --port P]
hermes-rag mcp-config
hermes-rag install-service
```

## How it works

- **Chunking**: line-aligned windows of 1600 chars with 200 chars of overlap
  (`hermes_rag/chunker.py`). Long single lines are hard-split.
- **Hashing**: chunks are keyed by `sha256(content)`, so identical text across
  files is embedded once. A file is re-indexed only when its mtime/size
  changes; deleted files and orphaned chunks are pruned.
- **Storage**: `~/.local/state/hermes/rag/index.db` (override with
  `HERMES_RAG_HOME`). Vectors are normalized float32 blobs; search is a
  brute-force cosine scan, which is plenty for folder-scale corpora.
- **Model identity**: the embedding model is recorded in the index. Switching
  models invalidates the stored vectors and re-embeds; searching with the old
  model raises instead of mixing vector spaces.
- **Skip rules**: `node_modules`, `.git`, build output, binaries, and files
  over 2 MB are skipped.

## Configuration

| Env var | Default |
| --- | --- |
| `HERMES_RAG_MODEL` | `qwen3-embedding:8b` |
| `HERMES_RAG_OLLAMA_URL` | `http://127.0.0.1:11434` |
| `HERMES_RAG_HOME` | `$XDG_STATE_HOME/hermes/rag` |

## Isolation and limits

The systemd unit runs with `ProtectSystem=full`, `PrivateTmp=true`,
`NoNewPrivileges=true`, and `MemoryMax=4G`. Notes:

- `PrivateTmp=true` means the service cannot see folders under `/tmp`.
- The service reads indexed folders with your user's permissions; it is not a
  filesystem sandbox around your own data.
- No authentication: the listener is loopback-only. Add a bearer token before
  exposing the port beyond localhost.
- `MemoryMax=4G` caps the service, not Ollama — the embedding model runs in
  Ollama's own process.

## Portable bundle (Ventoy / offline machines)

`packaging/build-bundle.sh [COPY_TO_DIR]` builds `dist/hermes-rag-bundle/` with
offline wheels for Python 3.11–3.14, the installer, `INSTALL.md`, and an
`opencode.md` instruction, then optionally copies it to a mounted drive:

```bash
./packaging/build-bundle.sh /run/media/$USER/Ventoy/hermes-desktop
sh /run/media/$USER/Ventoy/hermes-desktop/hermes-rag/install.sh --write-config
```

On the target machine only the Ollama model needs the network
(`ollama pull qwen3-embedding:8b`).

## Tests

```bash
cd services/rag && ~/.local/share/hermes-rag/venv/bin/python -m unittest discover -s tests
```

The tests use a deterministic fake embedder, so they need neither Ollama nor a
network.
