import unittest

from hermes_rag.chunker import chunk_text


class ChunkTextTests(unittest.TestCase):
    def test_empty_text_produces_no_chunks(self):
        self.assertEqual(chunk_text(""), [])

    def test_short_text_is_one_chunk(self):
        chunks = chunk_text("hello\nworld\n")
        self.assertEqual(len(chunks), 1)
        self.assertEqual(chunks[0].text, "hello\nworld\n")
        self.assertEqual(chunks[0].start_line, 1)

    def test_long_text_splits_with_overlap_and_line_numbers(self):
        lines = [f"line {i:03d} " + "x" * 40 + "\n" for i in range(40)]
        chunks = chunk_text("".join(lines), max_chars=300, overlap_chars=80)

        self.assertGreater(len(chunks), 1)
        self.assertTrue(all(len(c.text) <= 300 for c in chunks))
        self.assertEqual(chunks[0].start_line, 1)
        # Start lines strictly increase and every chunk is non-empty.
        starts = [c.start_line for c in chunks]
        self.assertEqual(starts, sorted(set(starts)))
        self.assertTrue(all(c.text.strip() for c in chunks))
        # Overlap: a later chunk starts before the previous one's end.
        for previous, current in zip(chunks, chunks[1:]):
            self.assertLess(current.start_line, previous.start_line + previous.text.count("\n") + 1)

    def test_single_huge_line_is_hard_split(self):
        chunks = chunk_text("y" * 1000, max_chars=250, overlap_chars=50)
        self.assertEqual(len(chunks), 4)
        self.assertTrue(all(len(c.text) <= 250 for c in chunks))
        self.assertEqual("".join(c.text for c in chunks), "y" * 1000)

    def test_rejects_non_positive_budget(self):
        with self.assertRaises(ValueError):
            chunk_text("x", max_chars=0)


if __name__ == "__main__":
    unittest.main()
