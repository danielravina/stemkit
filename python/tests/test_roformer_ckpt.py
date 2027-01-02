import os
import sys
import tempfile
import types
import unittest
import zipfile
from pathlib import Path

PYTHON_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PYTHON_DIR))

try:
    import torch  # noqa: F401
    fake_torch = False
except ImportError:
    sys.modules.setdefault("torch", types.ModuleType("torch"))
    fake_torch = True

import roformer  # noqa: E402

if fake_torch:
    sys.modules.pop("torch", None)


class CheckpointValidationTest(unittest.TestCase):
    def test_rejects_wrong_size_non_zip_and_truncated_files(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "ckpt"
            p.write_bytes(b"not a checkpoint")
            self.assertFalse(roformer.checkpoint_valid(str(p)))

            good = Path(d) / "good"
            with zipfile.ZipFile(good, "w") as z:
                z.writestr("archive/data.pkl", b"x")
            old = roformer.CKPT_BYTES
            try:
                roformer.CKPT_BYTES = good.stat().st_size
                self.assertTrue(roformer.checkpoint_valid(str(good)))
                # same content truncated: exact-size check rejects it
                roformer.CKPT_BYTES += 1
                self.assertFalse(roformer.checkpoint_valid(str(good)))
                # exact size but not a zip: rejects corrupt data
                bad = Path(d) / "bad"
                bad.write_bytes(b"\0" * good.stat().st_size)
                roformer.CKPT_BYTES = bad.stat().st_size
                self.assertFalse(roformer.checkpoint_valid(str(bad)))
            finally:
                roformer.CKPT_BYTES = old


if __name__ == "__main__":
    unittest.main()
