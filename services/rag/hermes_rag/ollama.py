"""Minimal Ollama /api/embed client (stdlib HTTP, batching, clear errors)."""

import json
import urllib.error
import urllib.request
from typing import List, Sequence

DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434"
DEFAULT_MODEL = "qwen3-embedding:8b"


class Embedder:
    """Embed texts with a model served by a local Ollama instance."""

    def __init__(
        self,
        model: str = DEFAULT_MODEL,
        url: str = DEFAULT_OLLAMA_URL,
        *,
        batch_size: int = 16,
        timeout: float = 600.0,
    ) -> None:
        self.model = model
        self.url = url.rstrip("/")
        self.batch_size = max(1, batch_size)
        self.timeout = timeout

    def embed(self, texts: Sequence[str]) -> List[List[float]]:
        """Return one embedding vector per input text, order preserved."""
        vectors: List[List[float]] = []
        for start in range(0, len(texts), self.batch_size):
            vectors.extend(self._embed_batch(list(texts[start : start + self.batch_size])))
        if len(vectors) != len(texts):
            raise RuntimeError(
                f"Ollama returned {len(vectors)} embeddings for {len(texts)} inputs"
            )
        return vectors

    def _embed_batch(self, texts: List[str]) -> List[List[float]]:
        payload = json.dumps({"model": self.model, "input": texts}).encode("utf-8")
        request = urllib.request.Request(
            f"{self.url}/api/embed",
            data=payload,
            headers={"Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                data = json.load(response)
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                raise RuntimeError(
                    f"Ollama model {self.model!r} is not available — run: "
                    f"ollama pull {self.model}"
                ) from exc
            raise RuntimeError(f"Ollama /api/embed failed: HTTP {exc.code}") from exc
        except urllib.error.URLError as exc:
            raise RuntimeError(
                f"Ollama is unreachable at {self.url} — is `ollama serve` running?"
            ) from exc
        embeddings = data.get("embeddings")
        if not isinstance(embeddings, list):
            raise RuntimeError("Ollama response missing 'embeddings'")
        return embeddings
