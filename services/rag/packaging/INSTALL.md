# Hermes RAG — install from this bundle

Local semantic retrieval for Hermes Agent: indexes folders into a content-hashed
SQLite store, embeds with Ollama, and exposes `rag_index` / `rag_search` to the
agent over loopback MCP. No Python packages need the network — the wheels are in
this folder.

## Quick start

```bash
sh install.sh --write-config
ollama pull qwen3-embedding:8b
```

The installer:

1. creates a venv at `~/.local/share/hermes-rag/venv` and installs from `wheels/`;
2. installs and starts the `hermes-rag` systemd user service on `127.0.0.1:8643`;
3. with `--write-config`, adds the `hermes_rag` entry to `~/.hermes/config.yaml`
   (a `.bak` copy is kept).

## Verify

```bash
systemctl --user is-active hermes-rag
curl -s http://127.0.0.1:8643/health
hermes mcp test hermes_rag
```

`hermes mcp test` should report 2 tools: `rag_index` and `rag_search`.

## Use

In Hermes, link a working folder to a chat and ask it to search or index that
folder. The agent calls `rag_index` (bounded, incremental) and `rag_search`
(top-k cosine over the indexed chunks).

## Company Exchange MCP servers (optional)

The drive root also has `belmcp/` — two unrelated MCP servers for a corporate
Exchange account over EWS+NTLM: `belcal` (calendar, read-only) and `belmail`
(mail: inbox/sent search, attachments, sending). `install.sh` does not install
them.

```bash
cp -r <mount>/belmcp ~/belmcp
```

Set `BELCAL_USER` (`DOMAIN\user`), `BELCAL_PASSWORD`, `BELCAL_SERVER` and
`BELCAL_MAILBOX` in the `mcp_servers` entries of `~/.hermes/config.yaml` — the
YAML block and verification steps are in `opencode.md` step 8, and
`~/belmcp/README.md` has the full reference. `uv` downloads the three Python
dependencies on first start; that is the only network use.

## Options

| Flag | Meaning |
| --- | --- |
| `--write-config` | patch `~/.hermes/config.yaml` automatically |
| `--port N` | MCP port (default 8643) |
| `--model NAME` | Ollama embedding model (default `qwen3-embedding:8b`) |
| `--install-dir PATH` | venv location |
| `--no-service` | skip systemd (run `hermes-rag serve` yourself) |
| `--online` | fall back to pip's network if wheels don't match this Python |

Requires Python 3.11+ with `python3-venv`, and Ollama for embeddings. The
service unit starts with your user session; use `loginctl enable-linger $USER`
to start it at boot.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `No compatible offline wheels` | Re-run with `--online`, or use Python 3.11–3.14. |
| `Ollama model ... is not available` | `ollama pull qwen3-embedding:8b` |
| `Ollama is unreachable` | `ollama serve` (or start the Ollama service). |
| Port 8643 busy | `sh install.sh --port 8644` and update `mcp_servers.hermes_rag.url`. |
| Service cannot see a folder under `/tmp` | The unit sets `PrivateTmp=true`; index folders under your home. |
| No systemd (WSL, macOS) | Use `--no-service` and run `hermes-rag serve` in a terminal or launcher. |

## Uninstall

```bash
systemctl --user disable --now hermes-rag
rm ~/.config/systemd/user/hermes-rag.service
rm -rf ~/.local/share/hermes-rag ~/.local/state/hermes/rag
```

Then remove the `hermes_rag` entry from `~/.hermes/config.yaml`.
