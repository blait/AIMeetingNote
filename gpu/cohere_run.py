#!/usr/bin/env python3
"""
Cohere Transcribe 2.0 on the GPU server: the pipeline's words.

    /opt/cohere/bin/python /opt/cohere/run.py <audio.wav> <out.json>   # words with times (the pipeline)
    /opt/cohere/bin/python /opt/cohere/run.py <audio.wav> <out.txt>    # plain text (engine comparisons)

Installed as /opt/cohere/run.py (docs/INFRASTRUCTURE.md). The JSON is

    {"engine": "cohere-transcribe-2.0", "words": [{"text", "startSec", "endSec"}, ...],
     "unaligned": N, "collapsed": N}

Cohere does no speaker diarization; the summarizer gives each word the speaker
Transcribe heard at that moment. The recording is cut into 240 s pieces (as
/opt/qwen/run.py does, so the two compare on equal terms); the model splits each
further at quiet points above 35 s and returns one row per split — every row is
kept, in order, and its word times shifted to the piece and then the recording.

One guard, found on our own recordings: the decoder can loop on a short word —
a meeting's "예예예. 예예." became "예." 189 times. More than three of the same word
in a row is cut to three; how many were cut is reported.
"""
import json
import math
import os
import re
import subprocess
import sys

import torch
from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

MODEL = "CohereLabs/cohere-transcribe-2.0"
ENGINE = "cohere-transcribe-2.0"
CHUNK_SEC = 240
MAX_RUN = 3


def load():
    processor = AutoProcessor.from_pretrained(MODEL)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(MODEL, device_map="cuda", dtype=torch.bfloat16)
    return processor, model


def transcribe(processor, model, path: str) -> str:
    """Plain text of one file, every row in order."""
    inputs = processor.apply_transcription_request(path, language="ko")
    order = [k for _, k in inputs.pop("audio_chunk_index")]
    with torch.inference_mode():
        ids = model.generate(**inputs.to(model.device, dtype=model.dtype))
    pieces = processor.decode(ids, skip_special_tokens=True)
    return " ".join(t.strip() for _, t in sorted(zip(order, pieces))).strip()


def transcribe_words(processor, model, path: str, offset: float) -> tuple[list[dict], int]:
    """Words of one file with times in the recording, and how many could not be timed."""
    inputs = processor.apply_transcription_request(path, language="ko")
    index = inputs.pop("audio_chunk_index")
    dev = inputs.to(model.device, dtype=model.dtype)
    with torch.inference_mode():
        out = model.generate(**dev, return_alignment_logits=True)
    texts = processor.decode(out.sequences, skip_special_tokens=True)
    # With the chunk index, the rows of one audio are joined and their times shifted
    # by the start of each split; one result per audio, and there is one audio here.
    result = processor.align_word_timestamps(texts, out.alignment_logits, dev["attention_mask"], language="ko",
                                             audio_chunk_index=index)
    result = result[0] if isinstance(result, list) else result
    words = [{"text": c["text"].strip(), "startSec": round(offset + c["timestamp"][0], 2),
              "endSec": round(offset + c["timestamp"][1], 2)} for c in result["chunks"] if c["text"].strip()]
    return words, len(result["unaligned_words"])


def collapse_loops(words: list[dict]) -> tuple[list[dict], int]:
    """Cuts runs of the same word longer than MAX_RUN down to MAX_RUN."""
    norm = lambda w: re.sub(r"[^\w]", "", w["text"])
    out, run, cut = [], 0, 0
    for w in words:
        run = run + 1 if out and norm(w) and norm(w) == norm(out[-1]) else 1
        if run > MAX_RUN:
            cut += 1
            continue
        out.append(w)
    return out, cut


def main(src: str, dest: str) -> None:
    dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src],
                               capture_output=True, text=True, check=True).stdout.strip())
    n = max(1, math.ceil(dur / CHUNK_SEC))
    print(f"duration={dur:.0f}s chunks={n}", flush=True)
    work = os.path.dirname(os.path.abspath(dest))
    as_words = dest.endswith(".json")
    processor, model = load()
    texts, words, unaligned = [], [], 0
    for i in range(n):
        p = os.path.join(work, f"cohere-chunk{i:03d}.wav")
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", src, "-ss", str(i * CHUNK_SEC), "-t", str(CHUNK_SEC),
                        "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", p], check=True)
        if as_words:
            w, u = transcribe_words(processor, model, p, i * CHUNK_SEC)
            words += w
            unaligned += u
            print(f"chunk {i + 1}/{n} -> {len(w)} words", flush=True)
        else:
            texts.append(transcribe(processor, model, p))
            print(f"chunk {i + 1}/{n} -> {len(texts[-1])} chars", flush=True)
        os.remove(p)
    if as_words:
        words, cut = collapse_loops(words)
        with open(dest, "w", encoding="utf-8") as f:
            json.dump({"engine": ENGINE, "words": words, "unaligned": unaligned, "collapsed": cut}, f, ensure_ascii=False)
        print(f"done words={len(words)} unaligned={unaligned} collapsed={cut}", flush=True)
    else:
        with open(dest, "w", encoding="utf-8") as f:
            f.write("\n".join(t for t in texts if t))
        print(f"done total={sum(len(t) for t in texts)} chars", flush=True)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
