#!/usr/bin/env python3
"""
Korean ASR benchmark: every engine on the same clips, scored the same way.

Two public sets, 200 clips each, both read speech with a human reference:
  zeroth   zeroth_korean test, the first 200 clips — the clips stt-bench-cer.py and
           nemotron-eval.py already scored, so earlier engines' outputs are reused
  fleurs   FLEURS ko_kr test, the first 200 rows of test.tsv — the set the vendors
           quote (NVIDIA's model card, Cohere's paper), measured here with our scorer

Engines run here (Apple Silicon): Cohere Transcribe 2.0 and 2.0-nano (transformers,
the model card's code), Qwen3-ASR-1.7B (mlx-qwen3-asr, as before), Whisper
large-v3-turbo (mlx-whisper), and AWS Transcribe (ko-KR, ~$0.024 per audio minute,
15 s minimum per clip). Nemotron 3.5 ASR runs on the GPU server (nemotron-eval.py
`fleurs`); its output is read from S3.

Scoring: stt-bench-cer.py's normalise() (punctuation, spacing and digit style out),
corpus CER with an edit distance of our own, a 95% bootstrap interval over clips, and
a paired bootstrap of each engine against the best. FLEURS references write numbers
as digits ("2019년") and add glosses and units in Latin script ("비슈케크(Bishkek)",
"70km") where a speaker says only the Korean: scoring those measures notation, not
recognition. The headline keeps only clips whose reference has no digit, Latin letter
or parenthesis (136 of the 200); the full set is reported beside it.

    python scripts/ko-asr-bench.py prep
    python scripts/ko-asr-bench.py run cohere-transcribe-2.0 fleurs
    python scripts/ko-asr-bench.py score        # writes output/ko-asr-bench/REPORT.md

Needs: transformers>=5.27 (torch, audio), soundfile, pyarrow, numpy, boto3,
mlx-whisper, mlx-qwen3-asr. Limits to carry into any conclusion: both sets are read
speech — clean, one speaker, no crosstalk — not meetings; 200 clips each.
"""
from __future__ import annotations

import importlib.util
import json
import os
import random
import re
import subprocess
import sys
import tarfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
OUT = REPO / "output" / "ko-asr-bench"
N = 200
FLEURS = "https://huggingface.co/datasets/google/fleurs/resolve/main/data/ko_kr"
SETS = ("zeroth", "fleurs")

_spec = importlib.util.spec_from_file_location("bench", REPO / "scripts" / "stt-bench-cer.py")
bench = importlib.util.module_from_spec(_spec)
sys.modules.setdefault("jiwer", type(sys)("jiwer"))  # only normalise() and defects() are used
_spec.loader.exec_module(bench)


# ------------------------------------------------------------------- data

def fleurs_rows(src: Path) -> list[dict]:
    """The first N rows of FLEURS ko_kr test.tsv — the server's nemotron-eval.py takes the same."""
    rows = []
    for line in (src / "test.tsv").read_text(encoding="utf-8").splitlines()[:N]:
        cols = line.split("\t")
        rows.append({"file": cols[1], "text": cols[2]})
    return rows


def prep() -> None:
    import io

    import pyarrow.parquet as pq
    import soundfile as sf

    zdir = OUT / "zeroth"
    zdir.mkdir(parents=True, exist_ok=True)
    table = pq.read_table(REPO / "output" / "nemotron-eval" / "zeroth-test.parquet").slice(0, N).to_pylist()
    refs = []
    for i, row in enumerate(table):
        x, sr = sf.read(io.BytesIO(row["audio"]["bytes"]))
        assert sr == 16000, sr
        sf.write(zdir / f"{i:04d}.wav", x, sr, subtype="PCM_16")
        refs.append({"file": f"{i:04d}.wav", "text": row["text"]})
    (zdir / "refs.json").write_text(json.dumps(refs, ensure_ascii=False))

    src = OUT / "fleurs-src"
    src.mkdir(parents=True, exist_ok=True)
    for name in ("test.tsv", "audio/test.tar.gz"):
        dest = src / Path(name).name
        if not dest.exists():
            subprocess.run(["curl", "-sL", "-o", str(dest), f"{FLEURS}/{name}"], check=True)
    rows = fleurs_rows(src)
    fdir = OUT / "fleurs"
    fdir.mkdir(parents=True, exist_ok=True)
    wanted = {r["file"] for r in rows}
    with tarfile.open(src / "test.tar.gz") as tar:
        for m in tar:
            if Path(m.name).name in wanted:
                (fdir / Path(m.name).name).write_bytes(tar.extractfile(m).read())
    missing = [r["file"] for r in rows if not (fdir / r["file"]).exists()]
    assert not missing, missing[:3]
    (fdir / "refs.json").write_text(json.dumps(rows, ensure_ascii=False))
    print(f"zeroth {len(refs)} clips, fleurs {len(rows)} clips")


def clips(set_name: str) -> list[dict]:
    return json.loads((OUT / set_name / "refs.json").read_text())


# ------------------------------------------------------------------- engines

def run_cohere(repo: str, paths: list[Path]) -> list[str]:
    import torch
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

    processor = AutoProcessor.from_pretrained(repo)
    model = AutoModelForSpeechSeq2Seq.from_pretrained(repo, device_map="auto")
    print(f"  {repo} on {model.device}, {model.dtype}", flush=True)
    out = []
    for i, p in enumerate(paths):
        inputs = processor.apply_transcription_request(str(p), language="ko")
        # Audio over 35 s comes back as several pieces, one row each: all of them, in order.
        order = [k for _, k in inputs.pop("audio_chunk_index")]
        with torch.inference_mode():
            ids = model.generate(**inputs.to(model.device, dtype=model.dtype))
        pieces = processor.decode(ids, skip_special_tokens=True)
        out.append(" ".join(t.strip() for _, t in sorted(zip(order, pieces))).strip())
        if (i + 1) % 25 == 0:
            print(f"    {i + 1}/{len(paths)}", flush=True)
    return out


def run_qwen(paths: list[Path]) -> list[str]:
    exe = Path(sys.executable).parent / "mlx-qwen3-asr"
    out = []
    for i, p in enumerate(paths):
        proc = subprocess.run([str(exe), str(p), "--model", "mlx-community/Qwen3-ASR-1.7B-bf16", "--language", "Korean",
                               "--stdout-only", "--no-progress"], capture_output=True, text=True)
        out.append("\n".join(l for l in proc.stdout.splitlines() if not l.startswith("Model:")).strip())
        if (i + 1) % 25 == 0:
            print(f"    {i + 1}/{len(paths)}", flush=True)
    return out


def run_whisper(paths: list[Path]) -> list[str]:
    import mlx_whisper
    import numpy as np
    import soundfile as sf

    out = []
    for i, p in enumerate(paths):
        # The samples themselves, so mlx-whisper does not need ffmpeg to decode the file.
        x, sr = sf.read(p, dtype="float32")
        assert sr == 16000 and x.ndim == 1, (p, sr, x.shape)
        out.append(mlx_whisper.transcribe(np.asarray(x), path_or_hf_repo="mlx-community/whisper-large-v3-turbo",
                                          language="ko", verbose=False)["text"].strip())
        if (i + 1) % 25 == 0:
            print(f"    {i + 1}/{len(paths)}", flush=True)
    return out


def stack_output(key: str) -> str:
    import boto3

    stack = boto3.client("cloudformation", region_name=os.environ.get("AWS_REGION", "us-east-1")).describe_stacks(
        StackName=os.environ.get("STACK", "MeetingSttStack"))["Stacks"][0]
    return next(o["OutputValue"] for o in stack["Outputs"] if o["OutputKey"] == key)


def run_transcribe(set_name: str, paths: list[Path]) -> list[str]:
    """One job per clip, as stt-bench-cer.py did, under stt-bench/ (no pipeline listens there)."""
    import concurrent.futures as cf

    import boto3

    region = os.environ.get("AWS_REGION", "us-east-1")
    bucket = stack_output("DataBucket")
    s3, tr = boto3.client("s3", region_name=region), boto3.client("transcribe", region_name=region)
    stamp, prefix = int(time.time()), f"stt-bench/{set_name}"

    def one(i: int) -> str:
        key, job = f"{prefix}/{i:04d}.wav", f"kobench-{set_name}-{i:04d}-{stamp}"
        s3.upload_file(str(paths[i]), bucket, key)
        tr.start_transcription_job(TranscriptionJobName=job, LanguageCode="ko-KR", Media={"MediaFileUri": f"s3://{bucket}/{key}"},
                                   OutputBucketName=bucket, OutputKey=f"{prefix}/out/{i:04d}.json")
        for _ in range(240):
            time.sleep(5)
            st = tr.get_transcription_job(TranscriptionJobName=job)["TranscriptionJob"]["TranscriptionJobStatus"]
            if st in ("COMPLETED", "FAILED"):
                break
        text = ""
        if st == "COMPLETED":
            body = s3.get_object(Bucket=bucket, Key=f"{prefix}/out/{i:04d}.json")["Body"].read()
            text = json.loads(body)["results"]["transcripts"][0]["transcript"]
        for k in (key, f"{prefix}/out/{i:04d}.json"):
            s3.delete_object(Bucket=bucket, Key=k)  # test audio does not stay in the data bucket
        tr.delete_transcription_job(TranscriptionJobName=job)
        return text

    with cf.ThreadPoolExecutor(max_workers=10) as pool:
        return list(pool.map(one, range(len(paths))))


ENGINES = {
    "cohere-transcribe-2.0": lambda s, p: run_cohere("CohereLabs/cohere-transcribe-2.0", p),
    "cohere-transcribe-2.0-nano": lambda s, p: run_cohere("CohereLabs/cohere-transcribe-2.0-nano", p),
    "qwen3-asr-1.7b": lambda s, p: run_qwen(p),
    "whisper-large-v3-turbo": lambda s, p: run_whisper(p),
    "transcribe-aws": run_transcribe,
}


def run(engine: str, set_name: str) -> None:
    cs = clips(set_name)
    paths = [OUT / set_name / c["file"] for c in cs]
    started = time.monotonic()
    hyps = ENGINES[engine](set_name, paths)
    secs = round(time.monotonic() - started)
    dest = OUT / "hyps" / set_name / f"{engine}.json"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps({"hyps": hyps, "files": [c["file"] for c in cs], "seconds": secs}, ensure_ascii=False))
    print(f"{engine} on {set_name}: {len(hyps)} in {secs}s → {dest.relative_to(REPO)}")


def fetch_nemotron() -> None:
    """The GPU server's FLEURS output (nemotron-eval.py fleurs), from S3."""
    import boto3

    body = boto3.client("s3", region_name=os.environ.get("AWS_REGION", "us-east-1")).get_object(
        Bucket=stack_output("DataBucket"), Key="qwen-transcripts/bench/bench-nemotron-3.5-asr-fleurs.json")["Body"].read()
    dest = OUT / "hyps" / "fleurs" / "nemotron-3.5-asr.json"
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(body)
    print(f"→ {dest.relative_to(REPO)}")


# ------------------------------------------------------------------- scoring

def lev(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def hyps_for(set_name: str) -> dict[str, dict]:
    found = {}
    if set_name == "zeroth":  # measured before on these same clips
        for name in ("qwen3-asr-1.7b", "transcribe-aws", "whisper-large-v3-turbo", "whisper-large-v3"):
            found[name] = {"hyps": json.loads((REPO / f"output/stt-compare/bench-{name}.json").read_text()), "when": "2026-09"}
        nemo = json.loads((REPO / "output/nemotron-eval/server/bench-nemotron-3.5-asr.json").read_text())
        found["nemotron-3.5-asr"] = {"hyps": nemo["hyps"], "when": "2026-10"}
    for f in sorted((OUT / "hyps" / set_name).glob("*.json")):
        d = json.loads(f.read_text())
        name = f.stem if f.stem not in found else f"{f.stem} (재측정)"
        found[name] = {"hyps": d["hyps"], "files": d.get("files"), "when": "2026-12"}
    return found


def score() -> None:
    rng = random.Random(20261219)
    lines = ["# 한국어 음성인식 — 같은 문장, 같은 채점", "",
             "CER = 글자 오류율(낮을수록 좋음). 정규화: 구두점·띄어쓰기 제거, 아라비아 숫자를 한글로(stt-bench-cer.py의 normalise).",
             "95% 구간은 문장 단위 부트스트랩 4,000회. ‘1위와 차이’는 같은 문장을 짝지어 뽑은 부트스트랩.", ""]
    for set_name in SETS:
        cs = clips(set_name)
        refs = [bench.normalise(c["text"]) for c in cs]
        subsets = {"all": list(range(len(cs)))}
        if set_name == "fleurs":
            subsets = {"plain": [i for i, c in enumerate(cs) if not re.search(r"[\dA-Za-z(]", c["text"])], **subsets}
        engines = hyps_for(set_name)
        for name, e in engines.items():
            assert len(e["hyps"]) == len(cs), (set_name, name, len(e["hyps"]))
            if e.get("files"):
                assert e["files"] == [c["file"] for c in cs], (set_name, name, "different clips")
        per = {n: [(lev(refs[i], bench.normalise(h)), len(refs[i])) for i, h in enumerate(e["hyps"])] for n, e in engines.items()}
        for sub, idx in subsets.items():
            idx = [i for i in idx if refs[i]]

            def cer(n, pick):
                return 100 * sum(per[n][i][0] for i in pick) / sum(per[n][i][1] for i in pick)

            boots = [[rng.choice(idx) for _ in idx] for _ in range(4000)]
            rows = sorted(((cer(n, idx), n) for n in engines), key=lambda r: r[0])
            best = rows[0][1]
            title = {"zeroth": "Zeroth (낭독)", "fleurs": "FLEURS (낭독)"}[set_name]
            note = {"plain": f" — 정답에 숫자·영문·괄호가 없는 {len(idx)}문장", "all": f" — {len(idx)}문장 전체(표기 차이도 오류로 셈)"}[sub]
            lines += [f"## {title}{note}", "", "| 순위 | 엔진 | CER | 95% 구간 | 1위와 차이(95% 구간) | 과생성·빈 출력 | 측정 |",
                      "|---|---|---|---|---|---|---|"]
            for rank, (c, n) in enumerate(rows, 1):
                own = sorted(cer(n, b) for b in boots)
                gap = sorted(cer(n, b) - cer(best, b) for b in boots)
                over, empty = bench.defects([cs[i]["text"] for i in idx], [engines[n]["hyps"][i] for i in idx])
                gap_txt = "—" if n == best else f"+{c - cer(best, idx):.2f} ({gap[100]:+.2f} ~ {gap[3900]:+.2f})"
                lines.append(f"| {rank} | {n} | {c:.2f}% | {own[100]:.2f}~{own[3900]:.2f} | {gap_txt} | {over}/{empty} | {engines[n]['when']} |")
            lines.append("")
    lines += ["## 한계", "",
              "- 두 세트 모두 낭독 음성이다(조용한 환경, 한 명, 겹침 없음). 회의 음성(자유 발화·영어 용어·끼어들기)과 다르다.",
              "- 세트마다 200문장. 구간이 겹치는 엔진끼리의 순위는 이 표만으로 정할 수 없다.",
              "- Zeroth의 2026-09/10 값은 그때 출력을 그대로 다시 채점한 것이고, 2026-12 값은 이번에 새로 돌린 것이다.",
              "- Cohere·Qwen·Whisper는 이 Mac(Apple Silicon), 네모트론은 GPU 서버, Transcribe는 AWS에서 돌렸다. 속도는 비교하지 않는다."]
    (OUT / "REPORT.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "prep":
        prep()
    elif cmd == "run":
        run(sys.argv[2], sys.argv[3])
    elif cmd == "fetch-nemotron":
        fetch_nemotron()
    elif cmd == "score":
        score()
    else:
        sys.exit(__doc__)
