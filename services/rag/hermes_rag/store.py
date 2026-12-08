"""Content-addressed SQLite chunk store with incremental re-indexing.

Chunks are keyed by ``sha256(content)`` so identical text across files is
embedded and stored once, and a file is re-indexed only when its mtime/size
changes. Vectors live as little-endian float32 BLOBs and search is a
brute-force cosine scan (no vector-DB dependency; folder-scale corpora are
tiny). Embeddings are injected as a callable so tests never touch Ollama.
"""

import hashlib
import os
import sqlite3
from pathlib import Path
from typing import Callable, Iterable, List, Optional, Sequence

import numpy as np

from .chunker import DEFAULT_MAX_CHARS, DEFAULT_OVERLAP_CHARS, chunk_text

Embed = Callable[[Sequence[str]], List[List[float]]]

MAX_FILE_BYTES = 2_000_000

_IGNORED_DIRS = {
    ".git", ".hg", ".svn", ".tox", ".mypy_cache", ".pytest_cache", ".ruff_cache",
    ".venv", "venv", "env", "node_modules", "__pycache__", "dist", "out", "build",
    ".next", ".nuxt", ".cache", ".gradle", ".terraform", "target", "coverage",
}

_BINARY_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svgz", ".pdf",
    ".zip", ".gz", ".bz2", ".xz", ".7z", ".rar", ".tar", ".tgz", ".whl", ".jar",
    ".mp3", ".mp4", ".m4a", ".wav", ".ogg", ".webm", ".mov", ".avi", ".mkv",
    ".ttf", ".otf", ".woff", ".woff2", ".eot", ".pyc", ".pyo", ".so", ".dylib",
    ".dll", ".exe", ".bin", ".o", ".a", ".class", ".db", ".sqlite", ".sqlite3",
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS files (
  root TEXT NOT NULL,
  rel  TEXT NOT NULL,
  mtime REAL NOT NULL,
  size  INTEGER NOT NULL,
  PRIMARY KEY (root, rel)
);
CREATE TABLE IF NOT EXISTS chunks (
  hash      TEXT PRIMARY KEY,
  content   TEXT NOT NULL,
  embedding BLOB
);
CREATE TABLE IF NOT EXISTS file_chunks (
  root       TEXT NOT NULL,
  rel        TEXT NOT NULL,
  hash       TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  PRIMARY KEY (root, rel, hash)
);
CREATE INDEX IF NOT EXISTS file_chunks_hash ON file_chunks(hash);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
"""


def default_home() -> Path:
    """Index directory: ``$HERMES_RAG_HOME`` or the XDG state dir."""
    override = os.environ.get("HERMES_RAG_HOME")
    if override:
        return Path(override).expanduser()
    state = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
    return Path(state) / "hermes" / "rag"


class Store:
    """SQLite index rooted at ``<home>/index.db``."""

    def __init__(self, home: Optional[Path] = None) -> None:
        self.home = Path(home) if home else default_home()
        self.home.mkdir(parents=True, exist_ok=True)
        self.db_path = self.home / "index.db"
        # check_same_thread=False: MCP handlers run on a worker thread while
        # the Uvicorn loop owns the process; one short-lived connection per call
        # plus SQLite's own file locking keeps that safe.
        with self._connect() as conn:
            conn.executescript(_SCHEMA)

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=30, check_same_thread=False)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        return conn

    # -- indexing ---------------------------------------------------------

    def index(
        self,
        root: str,
        embed: Embed,
        *,
        max_chunks: int = 400,
        max_chars: int = DEFAULT_MAX_CHARS,
        overlap_chars: int = DEFAULT_OVERLAP_CHARS,
        model: Optional[str] = None,
    ) -> dict:
        """Bring *root* up to date and embed up to *max_chunks* new chunks.

        Hitting the cap leaves the rest pending (``has_more``), so a large
        folder trickles in across repeated calls instead of blocking one turn.
        Passing a different *model* than the one that built the index drops the
        stale vectors and re-embeds (vectors from two models cannot be mixed).
        """
        root_path = Path(root).expanduser().resolve()
        if not root_path.is_dir():
            raise ValueError(f"not a directory: {root_path}")
        root_key = str(root_path)

        files = list(_walk(root_path))
        seen = {str(path.relative_to(root_path)) for path, _ in files}
        files_updated = 0

        with self._connect() as conn:
            self._ensure_model(conn, model)
            for path, rel in files:
                stat = path.stat()
                row = conn.execute(
                    "SELECT mtime, size FROM files WHERE root=? AND rel=?",
                    (root_key, rel),
                ).fetchone()
                if row and row[0] == stat.st_mtime and row[1] == stat.st_size:
                    continue

                text = _read_text(path)
                if text is None:
                    continue
                chunks = chunk_text(
                    text, max_chars=max_chars, overlap_chars=overlap_chars
                )
                conn.execute(
                    "DELETE FROM file_chunks WHERE root=? AND rel=?", (root_key, rel)
                )
                for chunk in chunks:
                    digest = hashlib.sha256(chunk.text.encode("utf-8")).hexdigest()
                    conn.execute(
                        "INSERT OR IGNORE INTO chunks(hash, content) VALUES (?, ?)",
                        (digest, chunk.text),
                    )
                    conn.execute(
                        "INSERT OR IGNORE INTO file_chunks(root, rel, hash, start_line)"
                        " VALUES (?, ?, ?, ?)",
                        (root_key, rel, digest, chunk.start_line),
                    )
                conn.execute(
                    "INSERT INTO files(root, rel, mtime, size) VALUES (?, ?, ?, ?)"
                    " ON CONFLICT(root, rel) DO UPDATE SET"
                    " mtime=excluded.mtime, size=excluded.size",
                    (root_key, rel, stat.st_mtime, stat.st_size),
                )
                files_updated += 1

            # Drop files that disappeared since the last pass.
            stale = [
                rel
                for (rel,) in conn.execute(
                    "SELECT rel FROM files WHERE root=?", (root_key,)
                )
                if rel not in seen
            ]
            for rel in stale:
                conn.execute(
                    "DELETE FROM file_chunks WHERE root=? AND rel=?", (root_key, rel)
                )
                conn.execute(
                    "DELETE FROM files WHERE root=? AND rel=?", (root_key, rel)
                )

            pending_rows = conn.execute(
                "SELECT hash, content FROM chunks WHERE embedding IS NULL"
                " ORDER BY rowid LIMIT ?",
                (max(0, max_chunks),),
            ).fetchall()
            embedded = 0
            if pending_rows:
                vectors = embed([content for _, content in pending_rows])
                for (digest, _), vector in zip(pending_rows, vectors):
                    conn.execute(
                        "UPDATE chunks SET embedding=? WHERE hash=?",
                        (_vector_to_blob(vector), digest),
                    )
                embedded = len(pending_rows)

            conn.execute(
                "DELETE FROM chunks WHERE hash NOT IN"
                " (SELECT DISTINCT hash FROM file_chunks)"
            )
            pending = conn.execute(
                "SELECT COUNT(*) FROM chunks WHERE embedding IS NULL"
            ).fetchone()[0]
            total = conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]

        return {
            "root": root_key,
            "files_scanned": len(files),
            "files_updated": files_updated,
            "chunks_embedded": embedded,
            "chunks_total": total,
            "chunks_pending": pending,
            "has_more": pending > 0,
        }

    # -- retrieval --------------------------------------------------------

    def search(
        self,
        query: str,
        embed: Embed,
        *,
        root: Optional[str] = None,
        k: int = 8,
        model: Optional[str] = None,
    ) -> List[dict]:
        """Return the *k* chunks most similar to *query* (cosine similarity)."""
        if k < 1:
            return []
        query_vector = _unit_vector(embed([query])[0])

        where = "c.embedding IS NOT NULL"
        params: list = []
        if root:
            root_key = str(Path(root).expanduser().resolve())
            where += " AND fc.root=?"
            params.append(root_key)

        with self._connect() as conn:
            if model:
                stored = self._stored_model(conn)
                if stored and stored != model:
                    raise ValueError(
                        f"index was built with {stored!r}, not {model!r}; "
                        "call rag_index on the folder to re-embed it"
                    )
            rows = conn.execute(
                "SELECT fc.root, fc.rel, fc.start_line, c.content, c.embedding"
                f" FROM file_chunks fc JOIN chunks c ON c.hash = fc.hash"
                f" WHERE {where}",
                params,
            ).fetchall()

        if not rows:
            return []
        matrix = np.vstack(
            [np.frombuffer(row[4], dtype="<f4") for row in rows]
        )
        scores = matrix @ query_vector
        order = np.argsort(-scores)[:k]
        return [
            {
                "path": str(Path(rows[i][0]) / rows[i][1]),
                "root": rows[i][0],
                "start_line": rows[i][2],
                "score": round(float(scores[i]), 4),
                "content": rows[i][3],
            }
            for i in order
        ]

    def status(self, root: Optional[str] = None) -> dict:
        """Chunk/file counts for one root or the whole index."""
        with self._connect() as conn:
            model = self._stored_model(conn)
            if root:
                root_key = str(Path(root).expanduser().resolve())
                files = conn.execute(
                    "SELECT COUNT(*) FROM files WHERE root=?", (root_key,)
                ).fetchone()[0]
                total, pending = conn.execute(
                    "SELECT COUNT(DISTINCT c.hash),"
                    " COUNT(DISTINCT CASE WHEN c.embedding IS NULL THEN c.hash END)"
                    " FROM chunks c JOIN file_chunks fc ON fc.hash = c.hash"
                    " WHERE fc.root=?",
                    (root_key,),
                ).fetchone()
                return {
                    "root": root_key,
                    "files": files,
                    "chunks": total,
                    "chunks_pending": pending or 0,
                    "model": model,
                }
            files, roots = conn.execute(
                "SELECT COUNT(*), COUNT(DISTINCT root) FROM files"
            ).fetchone()
            total, pending = conn.execute(
                "SELECT COUNT(*),"
                " SUM(CASE WHEN embedding IS NULL THEN 1 ELSE 0 END) FROM chunks"
            ).fetchone()
            return {
                "roots": roots,
                "files": files,
                "chunks": total,
                "chunks_pending": pending or 0,
                "model": model,
                "db": str(self.db_path),
            }

    # -- model identity ---------------------------------------------------

    @staticmethod
    def _stored_model(conn: sqlite3.Connection) -> Optional[str]:
        row = conn.execute(
            "SELECT value FROM meta WHERE key='embedding_model'"
        ).fetchone()
        return row[0] if row else None

    def _ensure_model(self, conn: sqlite3.Connection, model: Optional[str]) -> None:
        """Track the embedding model; drop stale vectors when it changes."""
        if not model:
            return
        stored = self._stored_model(conn)
        if stored == model:
            return
        if stored:
            conn.execute("UPDATE chunks SET embedding=NULL")
        conn.execute(
            "INSERT INTO meta(key, value) VALUES ('embedding_model', ?)"
            " ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (model,),
        )


def _walk(root: Path) -> Iterable[tuple[Path, str]]:
    """Yield (absolute_path, root-relative path) for indexable text files."""
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(
            name for name in dirnames if name not in _IGNORED_DIRS
        )
        for name in sorted(filenames):
            path = Path(dirpath) / name
            if path.suffix.lower() in _BINARY_EXT:
                continue
            try:
                if path.is_symlink() or path.stat().st_size > MAX_FILE_BYTES:
                    continue
            except OSError:
                continue
            yield path, str(path.relative_to(root))


def _read_text(path: Path) -> Optional[str]:
    """Decoded UTF-8 text, or None for unreadable/binary files."""
    try:
        data = path.read_bytes()
    except OSError:
        return None
    if b"\x00" in data[:4096]:
        return None
    return data.decode("utf-8", errors="replace")


def _vector_to_blob(vector: Sequence[float]) -> bytes:
    return _unit_vector(vector).astype("<f4").tobytes()


def _unit_vector(vector: Sequence[float]) -> np.ndarray:
    array = np.asarray(vector, dtype=np.float32)
    norm = float(np.linalg.norm(array))
    return array / norm if norm else array
