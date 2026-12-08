# OpenCode instruction — install Hermes RAG

You are installing the local RAG service for Hermes Agent from a Ventoy bundle.
Follow these steps in order; stop and report if a step fails. Step 8 is optional
and sets up the two Exchange MCP servers that travel on the same drive.

## 1. Locate the bundle

```bash
findmnt -o TARGET | grep -i ventoy
```

The bundle is at `<mount>/hermes-desktop/hermes-rag/`. Check that it contains
`install.sh`, `wheels/`, and `hermes-rag/` (source). If the drive is not mounted,
ask the user to plug it in.

## 2. Check prerequisites

```bash
python3 --version          # must be 3.11+
command -v ollama || echo "install Ollama first"
```

## 3. Install

```bash
sh <bundle>/install.sh --write-config
```

This is offline for Python packages (wheels are bundled). If it prints
`No compatible offline wheels`, re-run with `--online`.

## 4. Pull the embedding model

```bash
ollama pull qwen3-embedding:8b
```

Do not substitute a different model unless the user asks; the service stores
which model built the index and re-embeds on change.

## 5. Verify

```bash
systemctl --user is-active hermes-rag          # -> active
curl -s http://127.0.0.1:8643/health           # -> {"ok":true,...}
hermes mcp test hermes_rag                     # -> 2 tools
```

If `hermes` is not on PATH, use `~/.hermes/hermes-agent/venv/bin/hermes`.

## 6. Confirm Hermes config

`~/.hermes/config.yaml` must contain:

```yaml
mcp_servers:
  hermes_rag:
    url: "http://127.0.0.1:8643/mcp"
    timeout: 600
    enabled: true
```

`--write-config` adds it (backup: `config.yaml.bak`). If the file has no
`mcp_servers:` key, the installer creates it.

## 7. Smoke test retrieval

```bash
hermes-rag index ~/some-folder
hermes-rag search "what does this project do" --root ~/some-folder
```

Then in a Hermes chat: link the folder and ask "search the linked folder for …".
The agent should call `rag_index` / `rag_search`.

## 8. Optional: belcal / belmail (company Exchange)

The drive root also carries `belmcp/` — two MCP servers for a corporate
Exchange account over EWS+NTLM. `belcal` is calendar (read-only: `get_events`,
`search_events`, `resolve_person`); `belmail` is mail (`inbox_messages`,
`inbox_by_sender`, `sent_messages`, `search_mail`, `get_mail_in_window`,
`get_attachment`, `send_mail`). They are independent of RAG; `install.sh` does
not touch them.

```bash
cp -r <mount>/belmcp ~/belmcp
```

They run with `uv` (PEP 723 metadata is in the files), which needs the network
on the first start to fetch `mcp`, `exchangelib` and `urllib3`; afterwards the
packages come from `~/.cache/uv`. Full option list: `~/belmcp/README.md`.

Credentials come only from the environment — there are no defaults, and the
server exits with `set BELCAL_USER before starting…` if one is missing:

```bash
BELCAL_USER='CORP\jdoe'      # domain-qualified login
BELCAL_PASSWORD='...'
BELCAL_SERVER='mail.example.com'   # no scheme, no /EWS
BELCAL_MAILBOX='jdoe@example.com'  # primary SMTP address
```

Add both entries under the same `mcp_servers:` block that `--write-config`
used, then restart Hermes:

```yaml
mcp_servers:
  belcal:
    command: "uv"
    args: ["run", "--quiet", "/home/<user>/belmcp/belcal_mcp.py"]
    env:
      BELCAL_USER: "CORP\\jdoe"
      BELCAL_PASSWORD: "..."
      BELCAL_SERVER: "mail.example.com"
      BELCAL_MAILBOX: "jdoe@example.com"
    enabled: true
  belmail:
    command: "uv"
    args: ["run", "--quiet", "/home/<user>/belmcp/mail_mcp.py"]
    env:
      BELCAL_USER: "CORP\\jdoe"
      BELCAL_PASSWORD: "..."
      BELCAL_SERVER: "mail.example.com"
      BELCAL_MAILBOX: "jdoe@example.com"
    enabled: true
```

Verify:

```bash
hermes mcp test belcal     # 3 tools
hermes mcp test belmail    # 7 tools, send_mail included
```

`send_mail` really sends mail. Both servers disable TLS certificate
verification (`NoVerifyHTTPAdapter`) because the Exchange server uses a
self-signed certificate — use them only on a trusted network.

## Failure handling

| Output | Action |
| --- | --- |
| `Python 3.11+ is required` | Install python3 + python3-venv and rerun. |
| `No compatible offline wheels` | Rerun `install.sh --online`. |
| `Ollama model ... is not available` | `ollama pull qwen3-embedding:8b`. |
| `Ollama is unreachable` | Start Ollama (`systemctl --user start ollama` or `ollama serve`). |
| `systemctl not found` | Platform lacks systemd; use `--no-service` and run `~/.local/share/hermes-rag/venv/bin/hermes-rag serve` in the background. |
| `Address already in use` | Rerun with `--port 8644` and fix the URL in `config.yaml`. |
| Tools missing after `hermes mcp test` | Restart Hermes/gateway so it re-reads `mcp_servers`. |
| `set BELCAL_... before starting this MCP server` | A `BELCAL_*` variable is missing from that `mcp_servers` entry's `env`. |
| belcal/belmail: `401 Unauthorized` / `InvalidCredentials` | `BELCAL_USER` must be `DOMAIN\user`; the account must allow NTLM. |
| belcal/belmail time out | Raise `BELCAL_TIMEOUT` (seconds, default 300) in the entry's `env`. |
| `uv: command not found` | Install uv (`curl -LsSf https://astral.sh/uv/install.sh \| sh`) or run the script from a Python 3.11+ venv with the deps from its PEP 723 header. |

Report the installed version, port, model, and the output of the three verify
commands when done.
