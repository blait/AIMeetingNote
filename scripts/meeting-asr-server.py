#!/usr/bin/env python3
"""
The GPU-server half of scripts/meeting-asr-compare.py: our own recordings through
Qwen3-ASR-1.7B, Cohere Transcribe 2.0 and Nemotron 3.5 ASR, on the server those
engines are installed on. Each step runs under the venv of the engine it uses:

    python3                             prep ID KEY   recording → audio.wav, 8 clips of 30 s
    /opt/qwen/bin/python                clips-qwen     every clip, Qwen3-ASR-1.7B (model loaded once)
    /opt/cohere/bin/python              clips-cohere   every clip, Cohere Transcribe 2.0
    /opt/nemo-speech/.venv/bin/python   clips-nemotron every clip, Nemotron 3.5 ASR (ko-KR, 1.12 s)
    python3                             upload         results and clips to s3://$DATA_BUCKET/qwen-transcripts/bench/meetings/

Whole recordings go through the engines' own job scripts (/opt/qwen/run.py,
/opt/cohere/run.py) — the driver in meeting-asr-compare.py calls those directly.

Clips sit at the centre of each eighth of the recording, so they spread over the
whole meeting rather than its opening minutes. Nemotron runs plain ASR on clips —
the pipeline's speaker pairing has nothing to do on 30 s — with the pipeline's
ASR settings.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path("/opt/bench/meetings")
CLIPS = ROOT / "clips"
N_CLIPS, CLIP_SEC = 8, 30
BUCKET = os.environ.get("DATA_BUCKET", "")


def sh(*cmd: str) -> str:
    return subprocess.run(cmd, check=True, capture_output=True, text=True).stdout


def prep(meeting_id: str, key: str) -> None:
    d = ROOT / meeting_id
    d.mkdir(parents=True, exist_ok=True)
    CLIPS.mkdir(parents=True, exist_ok=True)
    sh("aws", "s3", "cp", "--no-progress", f"s3://{BUCKET}/{key}", str(d / "source"))
    sh("ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(d / "source"), "-ar", "16000", "-ac", "1",
       "-c:a", "pcm_s16le", str(d / "audio.wav"))
    (d / "source").unlink()
    dur = float(sh("ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(d / "audio.wav")))
    clips = []
    for k in range(N_CLIPS):
        start = max(0.0, dur * (2 * k + 1) / (2 * N_CLIPS) - CLIP_SEC / 2)
        name = f"{meeting_id}-{k}.wav"
        sh("ffmpeg", "-nostdin", "-v", "error", "-y", "-ss", f"{start:.2f}", "-t", str(CLIP_SEC), "-i", str(d / "audio.wav"),
           "-c:a", "pcm_s16le", str(CLIPS / name))
        clips.append({"file": name, "meeting": meeting_id, "startSec": round(start, 2)})
    (d / "clips.json").write_text(json.dumps({"durationSec": round(dur, 2), "clips": clips}))
    print(f"{meeting_id}: {dur / 60:.1f} min, {len(clips)} clips")


def all_clips() -> list[str]:
    return sorted(p.name for p in CLIPS.glob("*.wav"))


def save(engine: str, texts: dict[str, str]) -> None:
    (ROOT / f"clips-{engine}.json").write_text(json.dumps(texts, ensure_ascii=False))
    print(f"{engine}: {len(texts)} clips")


def clips_qwen() -> None:
    from qwen_asr import Qwen3ASRModel  # /opt/qwen venv, as /opt/qwen/run.py loads it

    model = Qwen3ASRModel.LLM(model="Qwen/Qwen3-ASR-1.7B", gpu_memory_utilization=0.75)
    out = {}
    for name in all_clips():
        r = model.transcribe(str(CLIPS / name), language="Korean")
        t = r[0] if isinstance(r, (list, tuple)) else r
        out[name] = (t if isinstance(t, str) else getattr(t, "text", str(t))).strip()
    save("qwen3-asr-1.7b", out)


def clips_cohere() -> None:
    sys.path.insert(0, "/opt/cohere")
    from run import load, transcribe  # /opt/cohere/run.py

    processor, model = load()
    save("cohere-transcribe-2.0", {name: transcribe(processor, model, str(CLIPS / name)) for name in all_clips()})


def clips_nemotron() -> None:
    nemo = Path("/opt/nemo-speech")
    names = all_clips()
    manifest = ROOT / "clips-manifest.json"
    with open(manifest, "w", encoding="utf-8") as f:
        for name in names:
            # NeMo scores WER against `text` at the end; there is no reference, so a placeholder.
            f.write(json.dumps({"audio_filepath": str(CLIPS / name), "duration": CLIP_SEC, "text": "-"}) + "\n")
    out_dir = ROOT / "nemo-out"
    subprocess.run([
        sys.executable, str(nemo / "examples/asr/asr_cache_aware_streaming/speech_to_text_cache_aware_streaming_infer.py"),
        "pretrained_name=nvidia/nemotron-3.5-asr-streaming-0.6b", f"dataset_manifest={manifest}", "batch_size=16",
        "target_lang=ko-KR", "att_context_size=[56,13]", "strip_lang_tags=true", f"output_path={out_dir}",
    ], check=True, stdout=subprocess.DEVNULL)
    (result,) = out_dir.glob("streaming_out_*.json")
    hyps = [json.loads(line)["pred_text"] for line in result.read_text().splitlines()]
    assert len(hyps) == len(names), (len(hyps), len(names))
    save("nemotron-3.5-asr", dict(zip(names, hyps)))


def upload() -> None:
    env = {k: v for k, v in os.environ.items() if k != "AWS_SHARED_CREDENTIALS_FILE"}
    dest = f"s3://{BUCKET}/qwen-transcripts/bench/meetings/"
    for p in sorted(ROOT.rglob("*")):
        if p.is_file() and (p.suffix in (".txt", ".json") or p.parent == CLIPS) and p.name != "audio.wav" \
                and "nemo-out" not in p.parts and p.name != "clips-manifest.json":
            subprocess.run(["aws", "s3", "cp", "--no-progress", str(p), dest + str(p.relative_to(ROOT))],
                           check=True, env=env, stdout=subprocess.DEVNULL)
    print("uploaded")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "prep":
        prep(sys.argv[2], sys.argv[3])
    elif cmd in ("clips-qwen", "clips-cohere", "clips-nemotron", "upload"):
        {"clips-qwen": clips_qwen, "clips-cohere": clips_cohere, "clips-nemotron": clips_nemotron, "upload": upload}[cmd]()
    else:
        sys.exit(__doc__)
