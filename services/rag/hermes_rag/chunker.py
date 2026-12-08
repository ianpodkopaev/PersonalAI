"""Deterministic, line-aligned text chunking.

The chunker is deliberately model-agnostic and dependency-free so its behaviour
is covered by unit tests without Ollama or a network.
"""

from dataclasses import dataclass
from typing import List

DEFAULT_MAX_CHARS = 1600
DEFAULT_OVERLAP_CHARS = 200


@dataclass(frozen=True)
class Chunk:
    """One indexable window of text and its 1-based first line."""

    text: str
    start_line: int


def chunk_text(
    text: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    overlap_chars: int = DEFAULT_OVERLAP_CHARS,
) -> List[Chunk]:
    """Split *text* into line-aligned windows of at most *max_chars*.

    Windows overlap by up to *overlap_chars* so a fact split across a boundary
    is still retrievable from either side. A single line longer than the budget
    is hard-split on character boundaries.
    """
    if max_chars < 1:
        raise ValueError("max_chars must be positive")
    overlap_chars = max(0, min(overlap_chars, max_chars - 1))

    lines = text.splitlines(keepends=True)
    if not lines:
        return []

    chunks: List[Chunk] = []
    window: list[tuple[int, str]] = []
    size = 0

    for lineno, line in enumerate(lines, 1):
        pieces = [
            line[i : i + max_chars] for i in range(0, len(line), max_chars)
        ] or [""]
        for piece in pieces:
            if window and size + len(piece) > max_chars:
                chunks.append(
                    Chunk("".join(part for _, part in window), window[0][0])
                )
                while window and size > overlap_chars:
                    _, dropped = window.pop(0)
                    size -= len(dropped)
            window.append((lineno, piece))
            size += len(piece)

    if window:
        chunks.append(Chunk("".join(part for _, part in window), window[0][0]))
    return chunks
