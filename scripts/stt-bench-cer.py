#!/usr/bin/env python3
"""
Measures Korean CER on a public labelled set, which our own recordings cannot give.

`stt-compare.py` counts spelling and readability on real meetings, but it can never
report accuracy: there is no reference transcript for them. This script supplies the
missing half by scoring against `zeroth_korean` (CC BY 4.0), where every clip has a
human transcript.

CER, not WER, because Korean is agglutinative: dropping a postposition ("결과가" →
"결과") is a 50% word error but a 3% character error, and the meaning survives. Korean
spacing also has several acceptable answers, so WER swings on spacing alone. OpenAI
scored Korean with CER for the same reason in the Whisper large-v3 release notes.

Caveat to carry into any conclusion: zeroth-korean is *read* speech — clean, single
speaker, no crosstalk. Our meetings are spontaneous, multi-speaker, with English
loanwords. A model that wins here is not guaranteed to win on our audio, which is
exactly why `stt-compare.py` exists alongside it.

Usage:
    .venv-stt/bin/python scripts/stt-bench-cer.py --n 200
    .venv-stt/bin/python scripts/stt-bench-cer.py --n 200 --with-aws   # +$0.10
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
OUT = REPO / "output" / "stt-compare"

WHISPER_MODELS = {
    "whisper-large-v3": "mlx-community/whisper-large-v3-mlx",
    "whisper-large-v3-turbo": "mlx-community/whisper-large-v3-turbo",
}
QWEN = ("qwen3-asr-1.7b", "mlx-community/Qwen3-ASR-1.7B-bf16")


# zeroth-korean writes every number in Hangul ("스물 센티미터"), verified: 0 of 200
# references contain an Arabic numeral. Models write "20cm" in ~35 of them. Scoring
# those as errors would measure formatting convention, not recognition, so digits and
# the units that follow them are spelled out before comparing.
_DIGITS = {"0": "영", "1": "일", "2": "이", "3": "삼", "4": "사",
           "5": "오", "6": "육", "7": "칠", "8": "팔", "9": "구"}
_UNITS = {
    "cm": "센티미터", "mm": "밀리미터", "km": "킬로미터", "kg": "킬로그램",
    "m": "미터", "g": "그램", "%": "퍼센트", "℃": "도", "$": "달러",
}


def _spell_numbers(s: str) -> str:
    for unit, korean in sorted(_UNITS.items(), key=lambda kv: -len(kv[0])):
        s = re.sub(re.escape(unit), korean, s, flags=re.IGNORECASE)
    return "".join(_DIGITS.get(ch, ch) for ch in s)


def normalise(s: str) -> str:
    """Strips only what is not being measured: punctuation, spacing, digit style.

    Korean spacing is ambiguous enough that leaving it in would penalise models for
    a choice with no single right answer, so spaces go too — this is the "no-space
    CER" convention used in Korean ASR papers.
    """
    s = re.sub(r"[.,!?…·\"'“”‘’()\[\]{}~\-–—:;/\\]", "", s)
    s = _spell_numbers(s)
    return re.sub(r"\s+", "", s).strip()


def cer(refs: list[str], hyps: list[str]) -> float:
    import jiwer

    pairs = [(normalise(r), normalise(h)) for r, h in zip(refs, hyps)]
    pairs = [(r, h) for r, h in pairs if r]  # an empty reference cannot be scored
    return jiwer.cer([r for r, _ in pairs], [h for _, h in pairs])


def defects(refs: list[str], hyps: list[str]) -> tuple[int, int]:
    """Counts clips where the model invented text, or produced none.

    Reported separately from CER because they are different failure modes with the
    same effect on the score. Whisper large-v3 appended sentences that are not in the
    audio on 17 of 200 clips here ("또 말씀하셔가지고. 아직 익숙지가 않아요."), which is a
    liability in a meeting note regardless of the aggregate error rate.
    """
    over = empty = 0
    for r, h in zip(refs, hyps):
        rn, hn = normalise(r), normalise(h)
        if not rn:
            continue
        if not hn:
            empty += 1
        elif len(hn) > len(rn) * 1.3:
            over += 1
    return over, empty


PARQUET_URL = (
    "https://huggingface.co/datasets/kresnik/zeroth_korean/"
    "resolve/main/data/test-00000-of-00001.parquet"
)


def load_clips(n: int, cache: Path) -> list[tuple[Path, str]]:
    """Materialises n clips as 16 kHz wav files plus their reference text.

    Reads the parquet file directly rather than going through `datasets`, whose
    audio decoding now requires torchcodec — and torchcodec's prebuilt dylib fails
    to load against this machine's FFmpeg. The rows already carry raw FLAC bytes, so
    ffmpeg (which we need anyway) does the decoding.
    """
    cache.mkdir(parents=True, exist_ok=True)
    manifest = cache / "manifest.json"
    if manifest.exists():
        rows = json.loads(manifest.read_text())
        if len(rows) >= n:
            return [(Path(r["path"]), r["text"]) for r in rows[:n]]

    import pyarrow.parquet as pq

    local = cache / "test.parquet"
    if not local.exists():
        print("zeroth_korean test 파케이 다운로드 중…", flush=True)
        subprocess.run(["curl", "-sL", "-o", str(local), PARQUET_URL], check=True)

    table = pq.read_table(local)
    print(f"{table.num_rows}개 중 {n}개 준비 중…", flush=True)
    rows = []
    for i, row in enumerate(table.slice(0, n).to_pylist()):
        flac = cache / f"{i:04d}.flac"
        wav = cache / f"{i:04d}.wav"
        if not wav.exists():
            flac.write_bytes(row["audio"]["bytes"])
            subprocess.run(
                ["ffmpeg", "-v", "error", "-y", "-i", str(flac),
                 "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(wav)],
                check=True,
            )
            flac.unlink()
        rows.append({"path": str(wav), "text": row["text"]})
        if (i + 1) % 50 == 0:
            print(f"  {i + 1}/{n}", flush=True)
    manifest.write_text(json.dumps(rows, ensure_ascii=False))
    return [(Path(r["path"]), r["text"]) for r in rows]


def run_whisper_batch(repo: str, clips: list[tuple[Path, str]]) -> tuple[list[str], float]:
    import mlx_whisper

    out, started = [], time.monotonic()
    for i, (path, _) in enumerate(clips):
        r = mlx_whisper.transcribe(str(path), path_or_hf_repo=repo,
                                   language="ko", verbose=False)
        out.append(r["text"].strip())
        if (i + 1) % 25 == 0:
            print(f"    {i + 1}/{len(clips)}", flush=True)
    return out, time.monotonic() - started


def run_qwen_batch(repo: str, clips: list[tuple[Path, str]], bindir: Path
                   ) -> tuple[list[str], float]:
    out, started = [], time.monotonic()
    for i, (path, _) in enumerate(clips):
        proc = subprocess.run(
            [str(bindir / "mlx-qwen3-asr"), str(path), "--model", repo,
             "--language", "Korean", "--stdout-only", "--no-progress"],
            capture_output=True, text=True,
        )
        lines = [l for l in proc.stdout.splitlines() if not l.startswith("Model:")]
        out.append("\n".join(lines).strip())
        if (i + 1) % 25 == 0:
            print(f"    {i + 1}/{len(clips)}", flush=True)
    return out, time.monotonic() - started


def run_aws_batch(clips: list[tuple[Path, str]], bucket: str) -> tuple[list[str], float]:
    """Transcribe needs each clip in S3 and one job per clip — slow but comparable."""
    import concurrent.futures as cf

    prefix = "stt-bench"
    started = time.monotonic()

    def one(idx_path):
        idx, path = idx_path
        key = f"{prefix}/{idx:04d}.wav"
        job = f"bench-{idx:04d}-{int(started)}"
        subprocess.run(["aws", "s3", "cp", str(path), f"s3://{bucket}/{key}", "--quiet"],
                       check=True)
        subprocess.run(
            ["aws", "transcribe", "start-transcription-job",
             "--transcription-job-name", job, "--language-code", "ko-KR",
             "--media", f"MediaFileUri=s3://{bucket}/{key}",
             "--output-bucket-name", bucket,
             "--output-key", f"{prefix}/out/{idx:04d}.json"],
            capture_output=True, check=True)
        for _ in range(120):
            time.sleep(5)
            st = json.loads(subprocess.run(
                ["aws", "transcribe", "get-transcription-job",
                 "--transcription-job-name", job],
                capture_output=True, text=True, check=True).stdout
            )["TranscriptionJob"]["TranscriptionJobStatus"]
            if st in ("COMPLETED", "FAILED"):
                break
        if st != "COMPLETED":
            return idx, ""
        raw = subprocess.run(
            ["aws", "s3", "cp", f"s3://{bucket}/{prefix}/out/{idx:04d}.json", "-"],
            capture_output=True, text=True, check=True).stdout
        return idx, json.loads(raw)["results"]["transcripts"][0]["transcript"]

    results: dict[int, str] = {}
    with cf.ThreadPoolExecutor(max_workers=10) as pool:
        for idx, text in pool.map(one, [(i, p) for i, (p, _) in enumerate(clips)]):
            results[idx] = text
            if (idx + 1) % 25 == 0:
                print(f"    {idx + 1}/{len(clips)}", flush=True)
    return [results.get(i, "") for i in range(len(clips))], time.monotonic() - started


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--n", type=int, default=200)
    ap.add_argument("--with-aws", action="store_true",
                    help="AWS Transcribe 도 같은 샘플로 측정 (약 $0.10)")
    ap.add_argument("--bucket")
    args = ap.parse_args()

    clips = load_clips(args.n, Path("/tmp/sttenv/zeroth"))
    refs = [t for _, t in clips]
    print(f"샘플 {len(clips)}개 준비 완료\n")

    rows: list[tuple[str, float | None, float, str]] = []
    bindir = Path(__import__("sys").executable).parent

    for name, repo in WHISPER_MODELS.items():
        print(f"{name} 실행 중…", flush=True)
        hyps, secs = run_whisper_batch(repo, clips)
        rows.append((name, cer(refs, hyps), secs, ""))
        (OUT / f"bench-{name}.json").write_text(
            json.dumps(hyps, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"  CER {rows[-1][1] * 100:.2f}%  {secs:.0f}초\n", flush=True)

    print(f"{QWEN[0]} 실행 중…", flush=True)
    hyps, secs = run_qwen_batch(QWEN[1], clips, bindir)
    rows.append((QWEN[0], cer(refs, hyps), secs, ""))
    (OUT / f"bench-{QWEN[0]}.json").write_text(
        json.dumps(hyps, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"  CER {rows[-1][1] * 100:.2f}%  {secs:.0f}초\n", flush=True)

    if args.with_aws:
        bucket = args.bucket or subprocess.run(
            ["aws", "cloudformation", "describe-stacks", "--stack-name", "MeetingSttStack",
             "--query", "Stacks[0].Outputs[?OutputKey=='DataBucket'].OutputValue",
             "--output", "text"], capture_output=True, text=True, check=True).stdout.strip()
        print("transcribe-aws 실행 중… (S3 업로드 + 잡 대기)", flush=True)
        hyps, secs = run_aws_batch(clips, bucket)
        empty = sum(1 for h in hyps if not h.strip())
        note = f"{empty}개 실패" if empty else ""
        rows.append(("transcribe-aws", cer(refs, hyps), secs, note))
        (OUT / "bench-transcribe-aws.json").write_text(
            json.dumps(hyps, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"  CER {rows[-1][1] * 100:.2f}%  {secs:.0f}초 {note}\n", flush=True)

    rows.sort(key=lambda r: r[1] if r[1] is not None else 1e9)
    doc = [
        "# 공개 데이터셋 CER — zeroth-korean",
        "",
        f"샘플 {len(clips)}개 · test 스플릿 · CC BY 4.0 · 구두점·띄어쓰기 제거 후 계산",
        "",
        "| 순위 | 모델 | CER | 처리 시간 | 비고 |",
        "|---|---|---|---|---|",
    ]
    for i, (name, c, secs, note) in enumerate(rows, 1):
        doc.append(f"| {i} | {name} | **{c * 100:.2f}%** | {secs:.0f}초 | {note or '—'} |")
    doc += [
        "",
        "## 이 숫자를 읽을 때의 한계",
        "",
        "- zeroth-korean 은 **낭독체**입니다 — 조용한 환경, 한 명, 겹침 없음.",
        "  우리 회의 녹음(자유발화·다화자·영어 차용어)과 조건이 다릅니다.",
        "- 따라서 여기 1위가 우리 회의에서도 1위라는 보장은 없습니다.",
        "  실제 회의 품질은 `metrics.md`(용어 표기·일관성)를 함께 보십시오.",
        "- 정규화는 구두점과 띄어쓰기를 제거했습니다. 한국어 띄어쓰기는 정답이",
        "  여럿이라, 남겨두면 측정되지 않아야 할 것을 벌하게 됩니다.",
    ]
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "cer-bench.md").write_text("\n".join(doc), encoding="utf-8")
    print("\n".join(doc[3:]))
    print(f"\n보고서: {OUT / 'cer-bench.md'}")


if __name__ == "__main__":
    main()
