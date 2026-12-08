# RAG pipeline

Local semantic retrieval for linked working folders: a standalone systemd service indexes folders into a content-addressed SQLite store, embeds with Ollama, and exposes two MCP tools to the agent.

The desktop app itself is unchanged — the agent connects to the service through its existing `mcp_servers` config, so retrieval works in local and remote-gateway setups without touching the Electron process.

## Service topology

The service is an HTTP streamable-MCP server on `127.0.0.1:8643`, run by a hardened systemd user unit so embedding and indexing stay out of the agent process.

[[services/rag/hermes_rag/server.py#run]] starts the server; [[services/rag/hermes_rag/cli.py#install_service]] writes the unit, enables it, and starts it. [[services/rag/hermes_rag/cli.py#mcp_config]] prints the `mcp_servers` block the agent reads from `~/.hermes/config.yaml`.

## Indexing and hashing

Chunks are content-addressed: each chunk's `sha256` is its identity, so identical text is embedded once and re-indexing only touches files whose mtime or size changed.

[[services/rag/hermes_rag/chunker.py#chunk_text]] produces line-aligned windows with overlap, keeping the 1-based start line for follow-up reads. [[services/rag/hermes_rag/store.py#Store#index]] walks a root, upserts changed files, prunes deleted ones, and embeds a bounded batch per call (`has_more` signals remaining work). The embedding model is recorded in the index so a model switch invalidates stale vectors rather than mixing vector spaces.

## Retrieval

[[services/rag/hermes_rag/store.py#Store#search]] embeds the query, normalizes it, and returns the top-k chunks by cosine similarity, optionally scoped to one root. Vectors are stored as little-endian float32 blobs and scored with a brute-force NumPy matrix multiply.

[[services/rag/hermes_rag/server.py#rag_search]] lazily indexes a previously unseen root before searching it, so a freshly linked folder is searchable without an explicit indexing step.

## Embeddings

[[services/rag/hermes_rag/ollama.py#Embedder]] batches texts through Ollama's `/api/embed` and surfaces actionable errors (model missing, Ollama not running) as MCP tool errors the model can read.

The default model is `qwen3-embedding:8b`; `HERMES_RAG_MODEL` and `HERMES_RAG_OLLAMA_URL` override it.

## Agent tools

`rag_index(root, max_chunks)` and `rag_search(query, root?, k)` are registered on the MCP server in [[services/rag/hermes_rag/server.py]]. The agent sees them as `mcp_*` tools once `hermes_rag` is listed under `mcp_servers`.

## Portable bundle

A self-contained bundle for offline machines and Ventoy drives is built by [[services/rag/packaging/build-bundle.sh]], which vendors wheels for Python 3.11–3.14 and ships the installer plus an OpenCode instruction.

[[services/rag/packaging/install.sh]] creates the venv, installs from the wheelhouse, optionally patches `~/.hermes/config.yaml`, and installs the systemd unit. Only the Ollama model download needs a network connection.

The same drive root carries the separate `belmcp/` bundle (belcal calendar + belmail Exchange MCP servers, EWS+NTLM); step 8 of the OpenCode instruction and the `Company Exchange MCP servers` section of INSTALL.md wire it up. It is not part of `install.sh` and needs PyPI on first start.

## Isolation

The unit runs with `ProtectSystem=full`, `PrivateTmp=true`, `NoNewPrivileges=true`, and `MemoryMax=4G`. Index data lives under `~/.local/state/hermes/rag` (`HERMES_RAG_HOME` overrides).

The listener is loopback-only and unauthenticated; add a bearer token before exposing it.

Tests: [[services/rag/tests/test_store.py]] covers deduplication, incremental re-indexing, deletion pruning, chunk caps, root scoping, and model switching with a deterministic fake embedder; [[services/rag/tests/test_chunker.py]] covers chunk boundaries and overlap.
