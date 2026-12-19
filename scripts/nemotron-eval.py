#!/usr/bin/env python3
"""
Measures NVIDIA's Nemotron 3.5 ASR and Nemotron 3 Diarization on Korean, on the GPU
server, against the same data the current engines were measured on.

Neither model card reports Korean diarization, and the ASR card reports Korean only on
FLEURS — a different set, normaliser and chunking from ours, so its 7.12% cannot be
set beside Qwen's 3.64% here. This produces numbers that can.

Runs under the NeMo Speech venv (/opt/nemo-speech/.venv), separate from the vLLM venv
that serves production, so nothing here can break the running pipeline.

    prep         zeroth-korean test: the first 200 clips (the same clips
                 stt-bench-cer.py scored) and 15 synthetic conversations of 2–6
                 speakers built from the split's speaker ids, with reference segments
    asr          Nemotron 3.5 ASR on the 200 clips — ko-KR prompt, 1.12 s chunks,
                 the configuration the model card reports
    diar         Nemotron 3 Diarization on the conversations (offline configuration)
    multitalker  both together, as NVIDIA pairs them: speaker-attributed transcripts
    meeting ID KEY  diarization and ASR on a real meeting's audio from S3
    fleurs       Nemotron 3.5 ASR on FLEURS ko_kr test, the first 200 rows of test.tsv
                 (the clips scripts/ko-asr-bench.py scores), same configuration as asr

Results land in /opt/bench/out and are uploaded to
s3://$DATA_BUCKET/qwen-transcripts/bench/ for scoring with scripts/nemotron-score.py.

Limits to carry into any conclusion: the conversations are read speech spliced
together — no crosstalk, no overlap, and each speaker recorded in their own session,
which gives a channel cue a single meeting microphone does not.
"""
from __future__ import annotations

import io
import json
import os
import random
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path("/opt/bench")
OUT = ROOT / "out"
NEMO = Path("/opt/nemo-speech")
PY = str(NEMO / ".venv/bin/python")
SR = 16_000
ASR_MODEL = "nvidia/nemotron-3.5-asr-streaming-0.6b"
DIAR_MODEL = "nvidia/Nemotron-3-Diarization"
PARQUET_URL = (
    "https://huggingface.co/datasets/kresnik/zeroth_korean/"
    "resolve/main/data/test-00000-of-00001.parquet"
)
N_CLIPS = 200
FLEURS_URL = "https://huggingface.co/datasets/google/fleurs/resolve/main/data/ko_kr"
BUCKET = os.environ.get("DATA_BUCKET", "")


def rows() -> list[dict]:
    import pyarrow.parquet as pq

    local = ROOT / "test.parquet"
    if not local.exists():
        subprocess.run(["curl", "-sL", "-o", str(local), PARQUET_URL], check=True)
    return pq.read_table(local).to_pylist()


def decode(row: dict) -> np.ndarray:
    data, sr = sf.read(io.BytesIO(row["audio"]["bytes"]), dtype="float32")
    if data.ndim > 1:
        data = data.mean(axis=1)
    assert sr == SR, f"expected {SR} Hz, got {sr}"
    return data


def trim(x: np.ndarray) -> np.ndarray:
    """Cuts leading and trailing silence, so reference segments mark speech only.

    Untrimmed, every reference segment would include the recording's padding and
    both systems would be scored as missing speech that is not there.
    """
    frame, hop = 400, 160
    if len(x) < frame:
        return x
    win = np.lib.stride_tricks.sliding_window_view(x, frame)[::hop]
    rms = np.sqrt((win**2).mean(axis=1) + 1e-12)
    on = np.flatnonzero(rms >= rms.max() * 0.03)  # within 30 dB of the peak
    pad = int(0.05 * SR)
    return x[max(0, on[0] * hop - pad) : min(len(x), on[-1] * hop + frame + pad)]


def silence(seconds: float) -> np.ndarray:
    return np.zeros(int(seconds * SR), np.float32)


def prep() -> None:
    all_rows = rows()

    clips = ROOT / "zeroth"
    clips.mkdir(parents=True, exist_ok=True)
    with open(clips / "manifest.json", "w", encoding="utf-8") as f:
        for i, row in enumerate(all_rows[:N_CLIPS]):
            x = decode(row)
            path = clips / f"{i:04d}.wav"
            sf.write(path, x, SR, subtype="PCM_16")
            f.write(json.dumps({"audio_filepath": str(path), "duration": len(x) / SR,
                                "text": row["text"]}, ensure_ascii=False) + "\n")
    print(f"{N_CLIPS} clips written")

    by_speaker: dict[str, list[dict]] = defaultdict(list)
    for row in all_rows:
        by_speaker[str(row["speaker_id"])].append(row)
    speakers = sorted(by_speaker)
    rng = random.Random(20261018)

    diar = ROOT / "diar"
    diar.mkdir(parents=True, exist_ok=True)
    mixes = []
    for k in (2, 3, 4, 5, 6):
        for _ in range(3):
            chosen = rng.sample(speakers, k)
            pools = {s: rng.sample(by_speaker[s], len(by_speaker[s])) for s in chosen}
            used = {s: 0 for s in chosen}
            # Everyone speaks once early, then turns alternate at random with no
            # speaker following themselves — a turn is one or two utterances.
            order = rng.sample(chosen, k)
            while len(order) < rng.randint(22, 30):
                order.append(rng.choice([s for s in chosen if s != order[-1]]))

            pieces = [silence(0.5)]
            n = len(pieces[0])
            segments = []
            for s in order:
                for u in range(rng.choice((1, 1, 2))):
                    if u:
                        pieces.append(silence(rng.uniform(0.15, 0.3)))
                        n += len(pieces[-1])
                    row = pools[s][used[s] % len(pools[s])]
                    used[s] += 1
                    x = trim(decode(row))
                    # The text rides along so speaker-attributed output can be scored.
                    segments.append([round(n / SR, 3), round((n + len(x)) / SR, 3), s, row["text"]])
                    pieces.append(x)
                    n += len(x)
                pieces.append(silence(rng.uniform(0.25, 1.0)))
                n += len(pieces[-1])
            audio = np.concatenate(pieces)
            name = f"mix{len(mixes):02d}-{k}spk"
            sf.write(diar / f"{name}.wav", audio, SR, subtype="PCM_16")
            mixes.append({"name": name, "speakers": k, "duration": round(len(audio) / SR, 2),
                          "segments": segments})
    (diar / "reference.json").write_text(json.dumps(mixes, ensure_ascii=False, indent=1))
    with open(diar / "manifest.json", "w") as f:
        for mix in mixes:
            f.write(json.dumps({"audio_filepath": str(diar / f"{mix['name']}.wav"),
                                "duration": mix["duration"], "text": ""}) + "\n")
    total = sum(m["duration"] for m in mixes)
    print(f"{len(mixes)} conversations, {total / 60:.1f} min total")


def upload(path: Path, key: str) -> None:
    if not BUCKET:
        print(f"DATA_BUCKET unset; leaving {path} on the server")
        return
    env = {k: v for k, v in os.environ.items() if k != "AWS_SHARED_CREDENTIALS_FILE"}
    subprocess.run(["aws", "s3", "cp", "--no-progress", str(path),
                    f"s3://{BUCKET}/qwen-transcripts/bench/{key}"], check=True, env=env,
                   stdout=subprocess.DEVNULL)


def asr(manifest: Path = ROOT / "zeroth/manifest.json", out: Path = OUT / "asr",
        dest: Path = OUT / "bench-nemotron-3.5-asr.json", extra: dict | None = None) -> None:
    started = time.monotonic()
    subprocess.run([
        PY, str(NEMO / "examples/asr/asr_cache_aware_streaming/"
                       "speech_to_text_cache_aware_streaming_infer.py"),
        f"pretrained_name={ASR_MODEL}",
        f"dataset_manifest={manifest}",
        "batch_size=32",
        "target_lang=ko-KR",
        "att_context_size=[56,13]",
        "strip_lang_tags=true",
        f"output_path={out}",
    ], check=True)
    secs = time.monotonic() - started
    (result,) = out.glob("streaming_out_*.json")
    hyps = [json.loads(line)["pred_text"] for line in result.read_text().splitlines()]
    assert len(hyps) == N_CLIPS, len(hyps)
    dest.write_text(json.dumps({"hyps": hyps, "seconds": round(secs), **(extra or {})}, ensure_ascii=False))
    upload(dest, dest.name)
    print(f"{len(hyps)} hypotheses in {secs:.0f}s")


def fleurs() -> None:
    """FLEURS ko_kr test, first N_CLIPS rows of test.tsv, in that order — the clips
    ko-asr-bench.py scores. The file names go into the output so the scorer can check
    both sides used the same clips."""
    import tarfile

    src = ROOT / "fleurs"
    src.mkdir(parents=True, exist_ok=True)
    for name in ("test.tsv", "audio/test.tar.gz"):
        dest = src / Path(name).name
        if not dest.exists():
            subprocess.run(["curl", "-sL", "-o", str(dest), f"{FLEURS_URL}/{name}"], check=True)
    rows = [line.split("\t") for line in (src / "test.tsv").read_text(encoding="utf-8").splitlines()[:N_CLIPS]]
    files = [r[1] for r in rows]
    wanted = set(files)
    with tarfile.open(src / "test.tar.gz") as tar:
        for m in tar:
            if Path(m.name).name in wanted:
                (src / Path(m.name).name).write_bytes(tar.extractfile(m).read())
    manifest = src / "manifest.json"
    with open(manifest, "w", encoding="utf-8") as f:
        for name, r in zip(files, rows):
            x, sr = sf.read(src / name)
            f.write(json.dumps({"audio_filepath": str(src / name), "duration": len(x) / sr, "text": r[2]},
                               ensure_ascii=False) + "\n")
    asr(manifest, OUT / "asr-fleurs", OUT / "bench-nemotron-3.5-asr-fleurs.json", {"files": files})


def load_diarizer():
    from nemo.collections.asr.models import SortformerEncLabelModel

    model = SortformerEncLabelModel.from_pretrained(DIAR_MODEL)
    model.eval()
    # The card's offline configuration: a 30.4 s input buffer. Latency does not
    # matter for a recorded meeting, so the most context wins.
    model.sortformer_modules.chunk_len = 340
    model.sortformer_modules.chunk_right_context = 40
    model.sortformer_modules.fifo_len = 40
    model.sortformer_modules.spkcache_update_period = 300
    model._check_streaming_parameters()
    return model


def segments_of(raw) -> list[list]:
    """`diarize()` output → `[start, end, speaker]`, whatever its element shape."""
    out = []
    for seg in raw:
        parts = seg.split() if isinstance(seg, str) else list(seg)
        nums, labels = [], []
        for p in parts:
            try:
                nums.append(float(p))
            except (TypeError, ValueError):
                labels.append(str(p))
        out.append([nums[0], nums[1], labels[0]])
    return out


# Post-processing NeMo ships for the previous streaming Sortformer, tuned on CALLHOME
# and DIHARD III. None exists for Nemotron 3 yet; these are tried so the raw
# thresholds are not the only chance it gets.
POSTPROCESSING = NEMO / "examples/speaker_tasks/diarization/conf/post_processing"
VARIANTS = {
    "": None,
    "-callhome": POSTPROCESSING / "diar_streaming_sortformer_4spk-v2_callhome-part1.yaml",
    "-dihard3": POSTPROCESSING / "diar_streaming_sortformer_4spk-v2_dihard3-dev.yaml",
}


def diar() -> None:
    model = load_diarizer()
    mixes = json.loads((ROOT / "diar/reference.json").read_text())
    for suffix, yaml in VARIANTS.items():
        result, started = {}, time.monotonic()
        for mix in mixes:
            raw = model.diarize(audio=[str(ROOT / "diar" / f"{mix['name']}.wav")], batch_size=1,
                                postprocessing_yaml=str(yaml) if yaml else None)[0]
            result[mix["name"]] = segments_of(raw)
        dest = OUT / f"diar-nemotron{suffix}.json"
        dest.write_text(json.dumps({"segments": result, "seconds": round(time.monotonic() - started)}))
        upload(dest, dest.name)
        print(f"diar{suffix or ' (raw)'}: {time.monotonic() - started:.0f}s", flush=True)
    upload(ROOT / "diar/reference.json", "diar-reference.json")
    for mix in mixes:
        upload(ROOT / "diar" / f"{mix['name']}.wav", f"diar/{mix['name']}.wav")


def multitalker(manifest: Path, dest: Path) -> None:
    """NVIDIA's own pairing of the two models, settings from their guide."""
    subprocess.run([
        PY, str(NEMO / "examples/asr/asr_cache_aware_streaming/"
                       "speech_to_text_multitalker_streaming_infer.py"),
        f"asr_model={ASR_MODEL}",
        f"diar_model={DIAR_MODEL}",
        f"manifest_file={manifest}",
        "max_num_of_spks=8",
        "single_speaker_mode=false",
        "masked_asr=true",
        "parallel_speaker_strategy=true",
        "cache_gating=true",
        "binary_diar_preds=true",
        "att_context_size=[56,13]",
        "fifo_len=264",
        "spkcache_update_period=222",
        "target_lang=ko-KR",
        "generate_realtime_scripts=false",
        f"output_path={dest}",
    ], check=True)
    upload(dest, dest.name)


def meeting(meeting_id: str, audio_key: str) -> None:
    work = ROOT / "meetings" / meeting_id
    work.mkdir(parents=True, exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k != "AWS_SHARED_CREDENTIALS_FILE"}
    src, wav = work / "audio", work / "audio.wav"
    if not wav.exists():
        subprocess.run(["aws", "s3", "cp", "--no-progress", f"s3://{BUCKET}/{audio_key}", str(src)],
                       check=True, env=env, stdout=subprocess.DEVNULL)
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(src),
                        "-ar", str(SR), "-ac", "1", "-c:a", "pcm_s16le", str(wav)], check=True)
        src.unlink()
    duration = sf.info(str(wav)).duration

    started = time.monotonic()
    yaml = VARIANTS[os.environ.get("DIAR_VARIANT", "")]
    segs = segments_of(load_diarizer().diarize(audio=[str(wav)], batch_size=1,
                                               postprocessing_yaml=str(yaml) if yaml else None)[0])
    diar_secs = time.monotonic() - started
    dest = OUT / f"meeting-{meeting_id}-diar.json"
    dest.write_text(json.dumps({"segments": segs, "seconds": round(diar_secs),
                                "duration": duration}))
    upload(dest, dest.name)
    print(f"diarization: {len({s[2] for s in segs})} speakers, {diar_secs:.0f}s", flush=True)

    manifest = work / "manifest.json"
    manifest.write_text(json.dumps({"audio_filepath": str(wav), "duration": duration,
                                    "text": ""}) + "\n")
    started = time.monotonic()
    multitalker(manifest, OUT / f"meeting-{meeting_id}-multitalker.json")
    print(f"multitalker: {time.monotonic() - started:.0f}s", flush=True)
    wav.unlink()


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "prep":
        prep()
    elif cmd == "asr":
        asr()
    elif cmd == "diar":
        diar()
    elif cmd == "multitalker":
        multitalker(ROOT / "diar/manifest.json", OUT / "multitalker-mixes.json")
    elif cmd == "fleurs":
        fleurs()
    elif cmd == "meeting":
        meeting(sys.argv[2], sys.argv[3])
    else:
        sys.exit(__doc__)
