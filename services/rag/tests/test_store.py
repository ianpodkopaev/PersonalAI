import tempfile
import unittest
from pathlib import Path

from hermes_rag.store import Store

# Deterministic stand-in for Ollama: three topical axes by keyword.
_VOCAB = ("apple", "banana", "cherry")


def fake_embed(texts):
    vectors = []
    for text in texts:
        lowered = text.lower()
        vectors.append([1.0 if word in lowered else 0.0 for word in _VOCAB])
    return vectors


class StoreTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.store = Store(home=self.root / "index")

    def tearDown(self):
        self._tmp.cleanup()

    def _write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")
        return path

    def test_index_and_search_rank_by_similarity(self):
        self._write("fruits.md", "apple pie recipe\nbanana bread")
        self._write("other.md", "cherry ice cream")
        result = self.store.index(str(self.root), fake_embed)

        self.assertGreaterEqual(result["chunks_embedded"], 2)
        self.assertFalse(result["has_more"])

        hits = self.store.search("apple", fake_embed, root=str(self.root))
        self.assertTrue(hits)
        self.assertTrue(hits[0]["path"].endswith("fruits.md"))
        self.assertGreaterEqual(hits[0]["score"], hits[-1]["score"])

    def test_identical_content_is_stored_once(self):
        self._write("a.md", "apple apple apple")
        self._write("b.md", "apple apple apple")
        self.store.index(str(self.root), fake_embed)

        status = self.store.status(str(self.root))
        self.assertEqual(status["files"], 2)
        self.assertEqual(status["chunks"], 1)

    def test_reindex_skips_unchanged_files(self):
        self._write("a.md", "apple")
        self.store.index(str(self.root), fake_embed)

        second = self.store.index(str(self.root), fake_embed)
        self.assertEqual(second["files_updated"], 0)
        self.assertEqual(second["chunks_embedded"], 0)

    def test_changed_file_is_reindexed(self):
        path = self._write("a.md", "apple")
        self.store.index(str(self.root), fake_embed)

        path.write_text("banana", encoding="utf-8")
        result = self.store.index(str(self.root), fake_embed)
        self.assertEqual(result["files_updated"], 1)

        hits = self.store.search("banana", fake_embed, root=str(self.root))
        self.assertEqual(hits[0]["path"], str(path.resolve()))

    def test_deleted_file_chunks_are_pruned(self):
        path = self._write("a.md", "apple")
        self._write("b.md", "banana")
        self.store.index(str(self.root), fake_embed)

        path.unlink()
        self.store.index(str(self.root), fake_embed)
        self.assertEqual(self.store.status(str(self.root))["files"], 1)

    def test_binary_files_are_skipped(self):
        (self.root / "blob.bin").write_bytes(b"apple\x00\x00")
        result = self.store.index(str(self.root), fake_embed)
        self.assertEqual(result["files_updated"], 0)

    def test_chunk_cap_reports_has_more(self):
        self._write("big.md", "apple\n" * 200)
        first = self.store.index(
            str(self.root), fake_embed, max_chunks=1, max_chars=100, overlap_chars=20
        )
        self.assertEqual(first["chunks_embedded"], 1)
        self.assertTrue(first["has_more"])

        while self.store.status(str(self.root))["chunks_pending"]:
            self.store.index(
                str(self.root), fake_embed, max_chunks=1, max_chars=100, overlap_chars=20
            )
        self.assertFalse(self.store.status(str(self.root))["chunks_pending"])

    def test_search_scoped_by_root(self):
        other = self.root / "other"
        other.mkdir()
        (other / "c.md").write_text("cherry", encoding="utf-8")
        self._write("a.md", "apple")

        self.store.index(str(self.root), fake_embed)
        self.store.index(str(other), fake_embed)

        scoped = self.store.search("cherry", fake_embed, root=str(self.root))
        for hit in scoped:
            self.assertEqual(hit["root"], str(self.root.resolve()))

    def test_switching_embedding_model_reembeds_and_blocks_mixed_search(self):
        self._write("a.md", "apple")
        self.store.index(str(self.root), fake_embed, model="model-a")
        self.store.index(str(self.root), fake_embed, model="model-b")

        status = self.store.status(str(self.root))
        self.assertEqual(status["model"], "model-b")
        self.assertEqual(status["chunks_pending"], 0)

        with self.assertRaises(ValueError):
            self.store.search("apple", fake_embed, root=str(self.root), model="model-a")

    def test_non_directory_root_is_rejected(self):
        with self.assertRaises(ValueError):
            self.store.index(str(self.root / "missing"), fake_embed)


if __name__ == "__main__":
    unittest.main()
