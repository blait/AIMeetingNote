#!/usr/bin/env python3
"""
Speaker-attributed transcription on the GPU server: NVIDIA Nemotron 3.5 ASR paired
with Nemotron 3 Diarization, configured as NVIDIA's pairing guide configures them.

    /opt/nemo-speech/.venv/bin/python /opt/nemotron/run.py <audio.wav> <out.json>

Installed on the server as /opt/nemotron/run.py (docs/INFRASTRUCTURE.md). Writes

    {"engine": "...", "turns": [{"speaker", "startSec", "endSec", "text"}, ...]}

— the turn shape of the Transcribe dialogue, so the pipeline handles both alike.
Speakers are renamed `spk_0`, `spk_1`, … in order of first appearance: NVIDIA's
labels skip numbers (`speaker_0`, `speaker_1`, `speaker_3`), and `spk_N` is what the
speaker-naming UI already works with.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

NEMO = Path("/opt/nemo-speech")
SCRIPT = NEMO / "examples/asr/asr_cache_aware_streaming/speech_to_text_multitalker_streaming_infer.py"
ASR_MODEL = "nvidia/nemotron-3.5-asr-streaming-0.6b"
DIAR_MODEL = "nvidia/Nemotron-3-Diarization"
ENGINE = "nemotron-3.5-asr+nemotron-3-diarization"
# The model appends a language tag after every sentence; it is not speech.
LANG_TAG = re.compile(r"\s*<[a-z]{2}-[A-Z]{2}>")


def main(src: str, dest: str) -> None:
    work = Path(dest).resolve().parent
    seglst = work / "seglst.json"
    log = work / "nemo.log"

    cmd = [
        sys.executable, str(SCRIPT),
        f"asr_model={ASR_MODEL}",
        f"diar_model={DIAR_MODEL}",
        f"audio_file={Path(src).resolve()}",
        "max_num_of_spks=8",
        "single_speaker_mode=false",
        "masked_asr=true",
        "parallel_speaker_strategy=true",
        "cache_gating=true",
        "binary_diar_preds=true",
        # 1.12 s chunks: the most context the model offers, and latency is irrelevant
        # for a recording.
        "att_context_size=[56,13]",
        "fifo_len=264",
        "spkcache_update_period=222",
        "target_lang=ko-KR",
        "generate_realtime_scripts=false",
        f"output_path={seglst}",
    ]
    env = dict(
        os.environ,
        HF_HOME=os.environ.get("HF_HOME", "/root/.cache/huggingface"),
        # The checkpoints are cached at install time. Offline, a Hugging Face outage
        # cannot fail a meeting, and no time is spent checking for new revisions.
        HF_HUB_OFFLINE="1",
    )
    # NeMo logs every 1.12 s step — thousands of lines for an hour of audio — so its
    # output goes to its own file and only the tail reaches the job log on failure.
    with open(log, "w") as f:
        rc = subprocess.run(cmd, stdout=f, stderr=subprocess.STDOUT, env=env).returncode
    if rc != 0:
        print("".join(log.read_text(errors="replace").splitlines(keepends=True)[-30:]))
        sys.exit(rc)
    if not seglst.exists():
        # NeMo writes no file at all when it hears no speech ("No segmentation list
        # dictionary found"). That is an empty result, not a failure; the job script
        # reports it as such.
        Path(dest).write_text(json.dumps({"engine": ENGINE, "turns": []}))
        print("no speech found")
        log.unlink()
        return

    raw = json.loads(seglst.read_text())
    segments = raw if isinstance(raw, list) else raw.get("segments", [])
    names: dict[str, str] = {}
    turns = []
    for seg in sorted(segments, key=lambda s: float(s["start_time"])):
        text = LANG_TAG.sub("", seg.get("words") or "").strip()
        if not text:
            continue
        speaker = names.setdefault(str(seg["speaker"]), f"spk_{len(names)}")
        turns.append({
            "speaker": speaker,
            "startSec": round(float(seg["start_time"]), 2),
            "endSec": round(float(seg["end_time"]), 2),
            "text": text,
        })

    Path(dest).write_text(json.dumps({"engine": ENGINE, "turns": turns}, ensure_ascii=False))
    print(f"{len(turns)} turns, {len(names)} speakers, {sum(len(t['text']) for t in turns)} chars")
    log.unlink()
    seglst.unlink()


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
