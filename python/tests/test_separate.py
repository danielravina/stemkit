import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from separate import models_needed

SOURCES = ["drums", "bass", "other", "vocals"]
ONE_EACH = [[1.0, 0, 0, 0], [0, 1.0, 0, 0], [0, 0, 1.0, 0], [0, 0, 0, 1.0]]


class ModelsNeeded(unittest.TestCase):
    def test_skips_models_for_stems_nobody_asked_for(self):
        self.assertEqual(models_needed(ONE_EACH, SOURCES, ["drums", "bass", "other"]), [0, 1, 2])
        self.assertEqual(models_needed(ONE_EACH, SOURCES, ["vocals"]), [3])

    def test_keeps_every_model_that_contributes(self):
        blended = [[1.0, 1.0, 1.0, 1.0], [0, 1.0, 0, 1.0]]
        self.assertEqual(models_needed(blended, SOURCES, ["bass"]), [0, 1])

    def test_keeps_all_without_a_valid_request(self):
        self.assertEqual(models_needed(ONE_EACH, SOURCES, []), [0, 1, 2, 3])
        self.assertEqual(models_needed(ONE_EACH, SOURCES, ["kazoo"]), [0, 1, 2, 3])


if __name__ == "__main__":
    unittest.main()
