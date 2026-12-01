#!/usr/bin/env python3
"""
Motion-blur accumulator for render.cjs: reads groups of PNG frames from stdin and writes one averaged
rgb24 frame per group to stdout (raw video for ffmpeg).

  stdin:  repeated [uint32 n] then n x [uint32 length][PNG bytes]   (little endian)
  stdout: one width x height x 3 uint8 frame per group

n = 1 passes a frame through; n = 16 or 32 averages a true shutter (evenly weighted sub-frames).
Needs numpy and Pillow.
"""
import io, struct, sys
import numpy as np
from PIL import Image

inp, out = sys.stdin.buffer, sys.stdout.buffer


def read(n):
    b = inp.read(n)
    if len(b) < n:
        raise EOFError
    return b


while True:
    try:
        (n,) = struct.unpack('<I', read(4))
    except EOFError:
        break
    acc = None
    for _ in range(n):
        (ln,) = struct.unpack('<I', read(4))
        im = np.asarray(Image.open(io.BytesIO(read(ln))).convert('RGB'), dtype=np.float32)
        acc = im if acc is None else acc + im
    frame = acc if n == 1 else acc / n
    out.write(np.clip(frame + 0.5, 0, 255).astype(np.uint8).tobytes())
    out.flush()
