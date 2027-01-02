import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

try:
    import torch
except ImportError:
    torch = None


@unittest.skipIf(torch is None, "needs torch")
class TiledConvolutions(unittest.TestCase):
    """tiled results must match torch's own, checked on the cpu"""

    def check(self, layer, channels, steps):
        import mps_compat
        import torch.nn.functional as F

        x = torch.randn(1, channels, steps, dtype=torch.float64)
        layer = layer.double()
        expected = layer(x)
        saved = F.conv1d, F.conv_transpose1d
        try:
            mps_compat.install(device_type="cpu", limit=1000)
            actual = layer(x)
        finally:
            F.conv1d, F.conv_transpose1d = saved
        self.assertEqual(expected.shape, actual.shape)
        self.assertLess((expected - actual).abs().max().item(), 1e-10)

    def test_conv(self):
        self.check(torch.nn.Conv1d(2, 4, 8, stride=4, padding=2), 2, 343980)
        self.check(torch.nn.Conv1d(4, 4, 3, padding=2, dilation=2, groups=2), 4, 85995)
        self.check(torch.nn.Conv1d(4, 8, 1, bias=False), 4, 65537)

    def test_conv_transpose(self):
        self.check(torch.nn.ConvTranspose1d(4, 2, 8, stride=4), 4, 85995)
        self.check(
            torch.nn.ConvTranspose1d(4, 4, 5, 3, padding=2, output_padding=1, groups=2), 4, 70001
        )


if __name__ == "__main__":
    unittest.main()
