"""Real POSIX private finite-input admission; no native Windows claims."""
import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("document_worker", Path(__file__).resolve().parents[1] / "python/document_worker.py")
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class PrivateInput(unittest.TestCase):
    def setUp(self):
        self.storage = tempfile.TemporaryDirectory(prefix="pi-document-private-test-")
        self.root = Path(self.storage.name).resolve()
        self.previous = Path.cwd()
        os.chdir(self.root)
        self.root.chmod(0o700)
        self.path = self.root / "input.pdf"
        self.data = b"%PDF-source-only-data"
        self.path.write_bytes(self.data)
        self.path.chmod(0o600)
        self.sha = hashlib.sha256(self.data).hexdigest()

    def tearDown(self):
        os.chdir(self.previous)
        self.storage.cleanup()

    def read(self, size=None, sha=None):
        return worker.private_input(str(self.path), len(self.data) if size is None else size, self.sha if sha is None else sha)

    def test_exact_20mb_unchanged_source_only(self):
        self.data = b"%PDF-" + b"A" * (worker.MAX_PDF_BYTES - 20) + b"FULL_INPUT_TAIL"
        self.assertEqual(len(self.data), worker.MAX_PDF_BYTES)
        self.path.write_bytes(self.data)
        self.sha = hashlib.sha256(self.data).hexdigest()
        self.assertEqual(self.read(), self.data)
        self.assertEqual(self.path.read_bytes(), self.data)
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_bounds_digest_and_matching_cwd(self):
        for size in [-1, worker.MAX_PDF_BYTES + 1, len(self.data) - 1]:
            with self.assertRaises(ValueError):
                self.read(size=size)
        with self.assertRaises(ValueError):
            self.read(sha="0" * 64)
        os.chdir(self.root.parent)
        with self.assertRaises(ValueError):
            self.read()

    @unittest.skipIf(os.name == "nt", "POSIX permissions only")
    def test_permission_checks(self):
        self.path.chmod(0o644)
        with self.assertRaisesRegex(ValueError, "permissions"):
            self.read()
        self.path.chmod(0o600)
        self.root.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "permissions"):
            self.read()

    def test_symlink_and_hardlink_rejected(self):
        original = self.root / "original.pdf"
        self.path.rename(original)
        self.path.symlink_to(original)
        with self.assertRaises(ValueError):
            self.read()
        self.path.unlink()
        os.link(original, self.path)
        with self.assertRaises(ValueError):
            self.read()

    def test_open_replacement_race_rejected(self):
        real_open = os.open
        def replace(path, flags):
            self.path.rename(self.root / "original.pdf")
            self.path.write_bytes(self.data)
            self.path.chmod(0o600)
            return real_open(path, flags)
        with patch.object(worker.os, "open", side_effect=replace):
            with self.assertRaisesRegex(ValueError, "identity changed"):
                self.read()
        self.assertEqual((self.root / "original.pdf").read_bytes(), self.data)

    def test_contents_mutation_rejected(self):
        self.path.write_bytes(b"X" * len(self.data))
        with self.assertRaisesRegex(ValueError, "contents changed"):
            self.read()


if __name__ == "__main__":
    unittest.main()
