import argparse
import gc
import json
import struct
import sys
import time
import wave

import numpy as np


def emit(**kwargs):
    print(json.dumps(kwargs), flush=True)


def fail(message):
    emit(type="error", message=str(message))
    sys.exit(1)


def crash_message(e):
    """top-level crash handler text: unreadable stderr tails (a bare python
    traceback or an unrelated warnings.warn line) become actionable errors"""
    msg = f"{e}"
    low = msg.lower()
    if "no kernel image" in low or "invalid device function" in low:
        return (
            "GPU engine incompatible with this GPU (compute capability not supported by the "
            "installed engine) — update StemKit or turn off GPU acceleration in Settings"
        )
    return msg[:400] or e.__class__.__name__


def load_wav(path):
    try:
        with wave.open(path, "rb") as w:
            sr = w.getframerate()
            channels = w.getnchannels()
            width = w.getsampwidth()
            frames = w.readframes(w.getnframes())
    except Exception as e:
        fail(f"cannot read wav {path}: {e}")
    if width == 2:
        audio = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
    elif width == 4:
        audio = np.frombuffer(frames, dtype="<f4").astype(np.float32)
    else:
        fail(f"unsupported sample width {width}")
    if channels == 0:
        fail("empty wav")
    audio = audio.reshape(-1, channels).T
    return audio, sr


def save_wav_f32(path, data, sr):
    """write a 32-bit float wav (fmt tag 3); values above 1.0 are preserved"""
    channels, _ = data.shape
    # one transposed contiguous copy written straight from memory: building a
    # bytes payload first would hold a second full copy of the stem in ram
    block = np.ascontiguousarray(data.T, dtype="<f4")
    size = block.nbytes
    block_align = channels * 4
    header = b"RIFF" + struct.pack("<I", 36 + size) + b"WAVE"
    header += b"fmt " + struct.pack(
        "<IHHIIHH", 16, 3, channels, sr, sr * block_align, block_align, 32
    )
    header += b"data" + struct.pack("<I", size)
    with open(path, "wb") as f:
        f.write(header)
        block.tofile(f)


def models_needed(weights, sources, wanted):
    """indexes of the bag's models that contribute to the wanted stems. Each
    htdemucs_ft model is kept for a single stem, so a model whose stem nobody
    asked for only costs time. Everything is needed when no stems are named,
    and for unknown names, which are reported later"""
    if not wanted or any(s not in sources for s in wanted):
        return list(range(len(weights)))
    columns = [sources.index(s) for s in wanted]
    return [i for i, row in enumerate(weights) if any(row[c] for c in columns)]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--model", default="htdemucs")
    parser.add_argument("--device", default="auto")
    parser.add_argument("--shifts", type=int, default=1)
    parser.add_argument("--overlap", type=float, default=0.25)
    parser.add_argument("--only", default="")
    args = parser.parse_args()

    import torch
    import types

    def release_device_memory(device):
        """torch's caching allocators keep blocks that refcounts already
        dropped, so a cpu fallback that rebuilds the model gets charged for the
        same ram twice — which is how one device failure turns into an
        out-of-memory on the retry"""
        try:
            if device == "cuda" and torch.cuda.is_available():
                torch.cuda.empty_cache()
            elif device == "mps" and getattr(torch.backends, "mps", None):
                if torch.backends.mps.is_available():
                    torch.mps.empty_cache()
        except Exception:
            pass

    # torch>=2.6 defaults torch.load(weights_only=True), which rejects demucs's
    # pickled full-model checkpoints (htdemucs.th / htdemucs_ft.th); restore
    # the legacy behavior — the weights come from the official demucs releases
    _torch_load = torch.load

    def _load_any(*a, **k):
        k.setdefault("weights_only", False)
        return _torch_load(*a, **k)

    torch.load = _load_any

    import demucs.apply as dapply

    raw_tqdm = dapply.tqdm
    is_module = not hasattr(raw_tqdm, "update")
    real_tqdm = raw_tqdm.tqdm if is_module else raw_tqdm

    # demucs runs one tqdm per "leg" (bag model x shift), each sweeping 0-100
    # on its own. The UI expects a single monotonic sweep for the whole call,
    # so legs are counted globally: pct = (legs_done + leg_frac) / legs.
    # legs_total is filled in once the model is loaded (the patch installs
    # before that point)
    leg_state = {"done": 0, "total": 0, "last": -1.0, "legs": 0}

    class ProgressTqdm(real_tqdm):
        def __init__(self, *a, **kw):
            super().__init__(*a, **kw)
            if self.total:
                leg_state["total"] = self.total

        def update(self, n=1):
            super().update(n)
            self._report(False)

        def close(self):
            # tqdm closes a bar twice, at the end of the loop and again when
            # the object is freed; counting both showed 99% at the halfway mark
            if not getattr(self, "disable", True):
                self._report(True)
                if self.total and self.n >= self.total:
                    leg_state["done"] += 1
            super().close()

        def _report(self, force):
            legs = leg_state["legs"]
            if not legs:
                return
            total = leg_state["total"] or self.total or 0
            if not total:
                return
            frac = min(1.0, max(0.0, self.n / total))
            now = time.time()
            if force or now - leg_state["last"] >= 0.5:
                global_pct = int(
                    ((leg_state["done"] + frac) / legs) * 100
                )
                emit(type="progress", stage="separate", pct=min(99, global_pct))
                leg_state["last"] = now

    dapply.tqdm = types.SimpleNamespace(tqdm=ProgressTqdm) if is_module else ProgressTqdm

    if args.device == "auto":
        if torch.cuda.is_available():
            device = "cuda"
        elif torch.backends.mps.is_available():
            device = "mps"
        else:
            device = "cpu"
    else:
        device = args.device
    if device == "cuda" and not torch.cuda.is_available():
        fail("GPU engine not available (no supported NVIDIA/AMD GPU, or the GPU build of torch is not installed)")
    emit(type="progress", stage="model", pct=0, message=f"loading {args.model} on {device}")

    from demucs.apply import apply_model
    from demucs.pretrained import get_model

    try:
        model = get_model(args.model)
    except Exception as e:
        fail(f"model load failed: {e}")
    if device == "mps":
        import mps_compat

        mps_compat.install()
    cpu_threads = torch.get_num_threads()
    if device == "mps":
        # the gpu does the heavy work; more cpu threads than this burn several
        # times the cpu time without finishing any sooner
        torch.set_num_threads(min(2, cpu_threads))
    if hasattr(model, "models"):
        requested = [s.strip() for s in args.only.split(",") if s.strip()]
        keep = models_needed(model.weights, model.sources, requested)
        model.models = torch.nn.ModuleList([model.models[i] for i in keep])
        model.weights = [model.weights[i] for i in keep]
    model.to(device)
    model.eval()
    leg_state["legs"] = max(1, len(getattr(model, "models", [1]))) * max(1, args.shifts)

    audio, sr = load_wav(args.input)
    target_sr = model.samplerate
    if sr != target_sr:
        import torchaudio

        t = torch.from_numpy(audio)
        t = torchaudio.functional.resample(t, sr, target_sr)
        audio = t.numpy()
        sr = target_sr
    if audio.shape[0] == 1:
        audio = np.repeat(audio, 2, axis=0)

    mix = torch.from_numpy(audio).to(device)[None]
    del audio

    emit(type="progress", stage="separate", pct=0, message="separating")
    try:
        sources = apply_model(
            model,
            mix,
            device=device,
            shifts=args.shifts,
            split=True,
            overlap=args.overlap,
            progress=True,
        )
    except Exception as e:
        if device == "mps":
            emit(
                type="progress",
                stage="separate",
                pct=0,
                message=f"mps failed ({e}), falling back to cpu",
            )
            # both rebinds drop the device copies; without the collector and
            # the empty_cache the retry is still charged for them, so a
            # recoverable mps error comes back as an out-of-memory
            model = model.cpu()
            mix = mix.cpu()
            device = "cpu"
            torch.set_num_threads(cpu_threads)
            # the cpu run starts over, so its progress does too
            leg_state["done"] = 0
            gc.collect()
            release_device_memory("mps")
            sources = apply_model(
                model,
                mix,
                device=device,
                shifts=args.shifts,
                split=True,
                overlap=args.overlap,
                progress=True,
            )
        else:
            fail(f"separation failed: {e}")

    del mix

    import os

    wanted = None
    if args.only:
        wanted = [s.strip() for s in args.only.split(",") if s.strip()]
        unknown = [s for s in wanted if s not in model.sources]
        if unknown:
            fail(f"unknown stems requested: {', '.join(unknown)}")
        if not wanted:
            fail("no valid stems requested")
        emit(type="progress", stage="separate", pct=0, message=f"writing {len(wanted)} stems")

    names = list(model.sources)
    os.makedirs(args.out, exist_ok=True)
    # the host copy below is song-length per stem, so the weights and the
    # device-side sources go first: keeping them through the write phase
    # doubles the peak for nothing
    del model
    out_cpu = sources[0].cpu().numpy()
    del sources
    gc.collect()
    release_device_memory(device)
    written = []
    for i, name in enumerate(names):
        if wanted is not None and name not in wanted:
            continue
        path = os.path.join(args.out, f"{name}.wav")
        save_wav_f32(path, out_cpu[i], sr)
        written.append(name)
        emit(type="stem", name=name)

    emit(type="done", stems=written, out_dir=args.out)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        fail(crash_message(e))
