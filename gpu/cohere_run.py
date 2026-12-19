#!/usr/bin/env python3
"""
Cohere Transcribe 2.0 on the GPU server — for comparing engines on our own recordings
(scripts/meeting-asr-compare.py). The pipeline does not call it.

    /opt/cohere/bin/python /opt/cohere/run.py <audio.wav> <out.txt>

Installed as /opt/cohere/run.py (docs/INFRASTRUCTURE.md). The same interface and
chunking as /opt/qwen/run.py, so the two are compared on equal terms: the recording is
cut into 240 s pieces, each transcribed in Korean, and the text joined by newlines.
The model further splits anything over 35 s at quiet points and returns one row per
split — every row is kept, in order (reading only the first loses the rest).
"""
import math
import os
import subprocess
import sys

import torch
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

MODEL = "CohereLabs/cohere-transcribe-2.0"
CHUNK_SEC = 240


def load():
    processor = AutoProcessor.from_pretrained(MODEL)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(MODEL, device_map="cuda", dtype=torch.bfloat16)
    return processor, model


def transcribe(processor, model, path: str) -> str:
    inputs = processor.apply_transcription_request(path, language="ko")
    order = [k for _, k in inputs.pop("audio_chunk_index")]
    with torch.inference_mode():
        ids = model.generate(**inputs.to(model.device, dtype=model.dtype))
    pieces = processor.decode(ids, skip_special_tokens=True)
    return " ".join(t.strip() for _, t in sorted(zip(order, pieces))).strip()


def main(src: str, dest: str) -> None:
    dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src],
                               capture_output=True, text=True, check=True).stdout.strip())
    n = max(1, math.ceil(dur / CHUNK_SEC))
    print(f"duration={dur:.0f}s chunks={n}", flush=True)
    work = os.path.dirname(os.path.abspath(dest))
    processor, model = load()
    texts = []
    for i in range(n):
        p = os.path.join(work, f"cohere-chunk{i:03d}.wav")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-ss", str(i * CHUNK_SEC), "-t", str(CHUNK_SEC),
                        "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", p], check=True)
        texts.append(transcribe(processor, model, p))
        os.remove(p)
        print(f"chunk {i + 1}/{n} -> {len(texts[-1])} chars", flush=True)
    with open(dest, "w", encoding="utf-8") as f:
        f.write("\n".join(t for t in texts if t))
    print(f"done total={sum(len(t) for t in texts)} chars", flush=True)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
