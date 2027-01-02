"""Run long 1-D convolutions on Apple GPUs.

torch's MPS backend refuses any convolution whose output has a dimension above
65536. demucs's time branch works on about 86,000 steps at once, so every split
died on the first layer and fell back to the CPU, many times slower. The same
convolution computed in tiles gives the same result and stays under the limit.
"""

import torch
import torch.nn.functional as F

LIMIT = 1 << 16
# output steps per tile; any value under LIMIT works
TILE = 1 << 15


def _one(v):
    return v[0] if isinstance(v, (tuple, list)) else v


def _tiled_conv1d(conv, x, weight, bias, stride, padding, dilation, groups):
    if padding:
        x = F.pad(x, (padding, padding))
    span = dilation * (weight.shape[-1] - 1) + 1
    length = (x.shape[-1] - span) // stride + 1
    parts = []
    for start in range(0, length, TILE):
        stop = min(length, start + TILE)
        piece = x[..., start * stride : (stop - 1) * stride + span]
        parts.append(conv(piece, weight, bias, stride, 0, dilation, groups))
    return torch.cat(parts, dim=-1)


def _tiled_conv_transpose1d(
    conv, x, weight, bias, stride, padding, output_padding, groups, dilation
):
    span = dilation * (weight.shape[-1] - 1) + 1
    steps = x.shape[-1]
    full = (steps - 1) * stride + span + output_padding
    out = x.new_zeros(*x.shape[:-2], weight.shape[1] * groups, full)
    tile = max(1, (TILE - span) // stride)
    for start in range(0, steps, tile):
        # no bias here: neighbouring tiles overlap and would add it twice
        part = conv(x[..., start : start + tile], weight, None, stride, 0, 0, groups, dilation)
        at = start * stride
        out[..., at : at + part.shape[-1]] += part
    out = out[..., padding : full - padding]
    return out if bias is None else out + bias[:, None]


def install(device_type="mps", limit=LIMIT):
    """patch torch's 1-D convolutions; inputs on other devices, and outputs
    within the limit, go straight to the original"""
    conv1d, conv_transpose1d = F.conv1d, F.conv_transpose1d

    def patched_conv1d(input, weight, bias=None, stride=1, padding=0, dilation=1, groups=1):
        if input.device.type == device_type and not isinstance(padding, str):
            s, p, d = _one(stride), _one(padding), _one(dilation)
            length = (input.shape[-1] + 2 * p - d * (weight.shape[-1] - 1) - 1) // s + 1
            if length > limit:
                return _tiled_conv1d(conv1d, input, weight, bias, s, p, d, groups)
        return conv1d(input, weight, bias, stride, padding, dilation, groups)

    def patched_conv_transpose1d(
        input, weight, bias=None, stride=1, padding=0, output_padding=0, groups=1, dilation=1
    ):
        if input.device.type == device_type:
            s, p, op, d = _one(stride), _one(padding), _one(output_padding), _one(dilation)
            length = (input.shape[-1] - 1) * s - 2 * p + d * (weight.shape[-1] - 1) + op + 1
            if max(length, input.shape[-1]) > limit:
                return _tiled_conv_transpose1d(
                    conv_transpose1d, input, weight, bias, s, p, op, groups, d
                )
        return conv_transpose1d(
            input, weight, bias, stride, padding, output_padding, groups, dilation
        )

    F.conv1d, F.conv_transpose1d = patched_conv1d, patched_conv_transpose1d
