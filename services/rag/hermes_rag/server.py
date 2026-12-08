"""MCP server exposing the local RAG index to Hermes Agent.

Runs as an HTTP (streamable) MCP server so the agent connects to a long-lived
systemd service instead of spawning a process per session. Tools:

* ``rag_index``  — incrementally index a folder, bounded per call
* ``rag_search`` — semantic top-k retrieval over indexed folders
"""

import asyncio
import functools
import json
import os
from typing import Optional

from anyio import to_thread
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from starlette.requests import Request
from starlette.responses import JSONResponse

from .ollama import DEFAULT_MODEL, DEFAULT_OLLAMA_URL, Embedder
from .store import Store

SERVICE_NAME = "hermes-rag"
CONTENT_PREVIEW_CHARS = 1500

server = MCPServer(
    name=SERVICE_NAME,
    instructions=(
        "Local semantic retrieval over folders on this machine. Use rag_index "
        "to index a folder, then rag_search to find relevant passages. Results "
        "include exact file paths and line numbers for follow-up reads."
    ),
)

_store: Optional[Store] = None
_embedder: Optional[Embedder] = None


def _deps() -> tuple[Store, Embedder]:
    global _store, _embedder
    if _store is None:
        _store = Store()
    if _embedder is None:
        _embedder = Embedder(
            model=os.environ.get("HERMES_RAG_MODEL", DEFAULT_MODEL),
            url=os.environ.get("HERMES_RAG_OLLAMA_URL", DEFAULT_OLLAMA_URL),
        )
    return _store, _embedder


@server.tool(
    description=(
        "Index a folder for semantic search (incremental, content-hashed). "
        "Call before rag_search on a new folder. Large folders are indexed in "
        "bounded passes: if the result says has_more=true, call again with the "
        "same root to continue."
    )
)
async def rag_index(root: str, max_chunks: int = 200) -> str:
    store, embedder = _deps()
    try:
        result = await to_thread.run_sync(
            functools.partial(
                store.index,
                root,
                embedder.embed,
                max_chunks=max(1, min(int(max_chunks), 5000)),
                model=embedder.model,
            )
        )
    except (ValueError, RuntimeError) as exc:
        raise ToolError(str(exc)) from exc
    return json.dumps(result)


@server.tool(
    description=(
        "Semantic search over folders indexed by rag_index. Pass root to scope "
        "the search to one folder (the linked working folder); omit it to search "
        "every indexed folder. Returns the top-k passages with absolute paths, "
        "start line numbers, and cosine scores."
    )
)
async def rag_search(query: str, root: Optional[str] = None, k: int = 8) -> str:
    store, embedder = _deps()
    k = max(1, min(int(k), 50))
    try:
        if root:
            status = await to_thread.run_sync(store.status, root)
            if status["chunks"] == 0:
                # Lazy first pass: make a fresh linked folder immediately searchable.
                await to_thread.run_sync(
                    functools.partial(
                        store.index,
                        root,
                        embedder.embed,
                        max_chunks=200,
                        model=embedder.model,
                    )
                )
        hits = await to_thread.run_sync(
            functools.partial(
                store.search,
                query,
                embedder.embed,
                root=root,
                k=k,
                model=embedder.model,
            )
        )
    except (ValueError, RuntimeError) as exc:
        raise ToolError(str(exc)) from exc
    for hit in hits:
        content = hit["content"]
        if len(content) > CONTENT_PREVIEW_CHARS:
            hit["content"] = content[:CONTENT_PREVIEW_CHARS] + "\n… [truncated]"
    return json.dumps({"query": query, "root": root, "results": hits})


@server.custom_route("/health", methods=["GET"], include_in_schema=False)
async def health(_: Request) -> JSONResponse:
    store, embedder = _deps()
    status = await to_thread.run_sync(store.status)
    return JSONResponse(
        {
            "ok": True,
            "embedding_model": embedder.model,
            **{key: value for key, value in status.items() if key != "model"},
        }
    )


def run(host: str = "127.0.0.1", port: int = 8643) -> None:
    """Serve MCP over streamable HTTP on a loopback address."""
    asyncio.run(
        server.run_streamable_http_async(
            host=host, port=port, stateless_http=True
        )
    )
