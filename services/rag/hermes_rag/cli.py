"""Command line entry point for the Hermes RAG service."""

import argparse
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

from .ollama import DEFAULT_MODEL, DEFAULT_OLLAMA_URL, Embedder
from .store import Store

UNIT_NAME = "hermes-rag.service"


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="hermes-rag", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    serve = sub.add_parser("serve", help="run the MCP server")
    serve.add_argument("--host", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8643)

    index = sub.add_parser("index", help="index a folder from the terminal")
    index.add_argument("root")
    index.add_argument("--max-chunks", type=int, default=200)

    search = sub.add_parser("search", help="query the index from the terminal")
    search.add_argument("query")
    search.add_argument("-k", type=int, default=8)
    search.add_argument("--root")

    status = sub.add_parser("status", help="show index statistics")
    status.add_argument("--root")

    service = sub.add_parser(
        "install-service", help="install and start the systemd user unit"
    )
    service.add_argument("--port", type=int, default=8643)

    mcp = sub.add_parser(
        "mcp-config", help="print (or write) the hermes config.yaml snippet"
    )
    mcp.add_argument("--write", action="store_true", help="patch the config file")
    mcp.add_argument("--config", default=None, help="config.yaml path")
    mcp.add_argument("--port", type=int, default=8643)
    return parser


def _embedder() -> Embedder:
    return Embedder(
        model=os.environ.get("HERMES_RAG_MODEL", DEFAULT_MODEL),
        url=os.environ.get("HERMES_RAG_OLLAMA_URL", DEFAULT_OLLAMA_URL),
    )


def _unit_text(python: str, port: int) -> str:
    model = os.environ.get("HERMES_RAG_MODEL", DEFAULT_MODEL)
    ollama_url = os.environ.get("HERMES_RAG_OLLAMA_URL", DEFAULT_OLLAMA_URL)
    return f"""[Unit]
Description=Hermes RAG — local embeddings and chunk index
After=network-online.target

[Service]
Type=simple
ExecStart={python} -m hermes_rag serve --host 127.0.0.1 --port {port}
Environment=HERMES_RAG_MODEL={model}
Environment=HERMES_RAG_OLLAMA_URL={ollama_url}
Restart=on-failure
RestartSec=3
MemoryMax=4G
PrivateTmp=true
ProtectSystem=full
NoNewPrivileges=true

[Install]
WantedBy=default.target
"""


def install_service(port: int = 8643) -> int:
    unit_dir = Path.home() / ".config" / "systemd" / "user"
    unit_dir.mkdir(parents=True, exist_ok=True)
    unit_path = unit_dir / UNIT_NAME
    unit_path.write_text(_unit_text(sys.executable, port), encoding="utf-8")
    print(f"wrote {unit_path}")

    systemctl = shutil.which("systemctl")
    if not systemctl:
        print("systemctl not found; enable the unit manually on this platform.")
        return 1
    for args in (
        ["daemon-reload"],
        ["enable", "--now", UNIT_NAME],
    ):
        subprocess.run([systemctl, "--user", *args], check=True)
    print(f"hermes-rag service listening on http://127.0.0.1:{port}/mcp")
    return 0


def write_mcp_config(config_path: str | None, port: int = 8643) -> int:
    """Insert the hermes_rag entry into config.yaml, keeping a timestamped backup."""
    path = (
        Path(config_path).expanduser()
        if config_path
        else Path.home() / ".hermes" / "config.yaml"
    )
    if not path.is_file():
        print(f"no config at {path}; add the block manually (hermes-rag mcp-config)")
        return 1
    text = path.read_text(encoding="utf-8")
    if "hermes_rag:" in text:
        print(f"hermes_rag already configured in {path}")
        return 0

    block = (
        "  # Local semantic retrieval over linked folders (hermes-rag).\n"
        "  hermes_rag:\n"
        f'    url: "http://127.0.0.1:{port}/mcp"\n'
        "    timeout: 600\n"
        "    enabled: true\n"
    )
    lines = text.splitlines(keepends=True)
    index = next(
        (i for i, line in enumerate(lines) if line.rstrip() == "mcp_servers:"),
        None,
    )
    if index is None:
        if lines and not lines[-1].endswith("\n"):
            lines[-1] += "\n"
        lines.append("mcp_servers:\n")
        index = len(lines) - 1
    lines.insert(index + 1, block)

    backup = path.with_name(path.name + ".bak")
    backup.write_text(text, encoding="utf-8")
    path.write_text("".join(lines), encoding="utf-8")
    print(f"added hermes_rag to {path} (backup: {backup})")
    return 0


def mcp_config(port: int = 8643) -> str:
    return (
        "mcp_servers:\n"
        "  hermes_rag:\n"
        f'    url: "http://127.0.0.1:{port}/mcp"\n'
        "    timeout: 600\n"
        "    enabled: true\n"
    )


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)

    if args.command == "serve":
        from .server import run

        run(host=args.host, port=args.port)
        return 0

    if args.command == "index":
        store = Store()
        embedder = _embedder()
        result = store.index(
            args.root,
            embedder.embed,
            max_chunks=args.max_chunks,
            model=embedder.model,
        )
        print(json.dumps(result, indent=2))
        return 0

    if args.command == "search":
        embedder = _embedder()
        hits = Store().search(
            args.query,
            embedder.embed,
            root=args.root,
            k=args.k,
            model=embedder.model,
        )
        print(json.dumps(hits, indent=2))
        return 0

    if args.command == "status":
        print(json.dumps(Store().status(args.root), indent=2))
        return 0

    if args.command == "install-service":
        return install_service(args.port)

    if args.command == "mcp-config":
        if args.write:
            return write_mcp_config(args.config, args.port)
        print(mcp_config(args.port))
        return 0

    return 2
