#!/usr/bin/env python3
"""
Compares Korean STT models on our own meeting recordings.

Why this exists: Amazon Transcribe placed 6th of 10 (11.11% CER) on Return Zero's
published Korean benchmark, and our own transcripts show the symptoms — the same
word spelled two ways ("배드락" 9x vs "베드락" 2x, both Bedrock), AWS product names
transliterated rather than written in English, and 576 filler words in a 59-minute
meeting.

This does NOT change the pipeline. It writes each model's transcript to a file so
a Korean speaker can read them side by side and decide.

Scope note on scoring: there is no reference transcript for our meetings, so this
never reports an accuracy figure for them. It counts only what is objectively
countable — term spelling, self-consistency, fillers, repetition, length. Accuracy
in the CER sense is measured separately, on a public labelled set (--bench).

Requires the MLX environment (Apple Silicon):
    uv venv --python 3.12 .venv-stt
    uv pip install --python .venv-stt/bin/python mlx-whisper mlx-qwen3-asr jiwer

Usage:
    .venv-stt/bin/python scripts/stt-compare.py --meeting 01M2220KNW3AFN2HNMAFJYAEQE
    .venv-stt/bin/python scripts/stt-compare.py --all
    .venv-stt/bin/python scripts/stt-compare.py --recount output/stt-compare/<id>
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
OUT_ROOT = REPO / "output" / "stt-compare"

# Models under test. `bf16` for Qwen deliberately: a quantised build would confound
# an accuracy comparison with quantisation loss.
WHISPER_MODELS = {
    "whisper-large-v3": "mlx-community/whisper-large-v3-mlx",
    "whisper-large-v3-turbo": "mlx-community/whisper-large-v3-turbo",
}
QWEN_MODEL = ("qwen3-asr-1.7b", "mlx-community/Qwen3-ASR-1.7B-bf16")

# The baseline is not re-run: its output is already in S3 from the live pipeline.
BASELINE = "transcribe-aws"


# ---------------------------------------------------------------- metrics

# Each entry is one concept the recording actually discusses, with the correct
# English form and the transliterations seen in practice. Counting both tells us
# whether a model writes `Bedrock` or spells it out in Hangul.
TERMS: dict[str, list[str]] = {
    "Bedrock": ["배드락", "베드락", "베드록", "배드록"],
    "Lambda": ["람다", "럼다"],
    "AgentCore": ["에이전트 코어", "에이전트코어", "이전 코어"],
    "Shared Responsibility": ["셰어드 리스폰서빌리티", "셰어드 리스폰서", "쉐어드 리스폰시빌리티"],
    "OpenSearch": ["오픈서치", "오픈 서치"],
    "ElastiCache": ["일래스틱캐시", "엘라스틱 캐시", "일래스틱 캐시"],
    "CloudWatch": ["클라우드워치", "클라우드 워치"],
    "GuardDuty": ["가드듀티", "가드 듀티"],
    "runbook": ["런북", "럼북"],
}

# Spoken-Korean fillers. A transcript full of these is faithful but hard to read;
# the note prompt asks the model to clean them up, so fewer is better input.
FILLERS = ["어 ", "음 ", "그 ", "뭐 ", "이제 ", "좀 "]


@dataclass
class Metrics:
    name: str
    chars: int = 0
    words: int = 0
    seconds: float | None = None
    fillers: dict[str, int] = field(default_factory=dict)
    repeats: int = 0
    latin_words: int = 0
    term_english: dict[str, int] = field(default_factory=dict)
    term_hangul: dict[str, int] = field(default_factory=dict)
    failed: str | None = None

    @property
    def filler_total(self) -> int:
        return sum(self.fillers.values())

    @property
    def english_rate(self) -> float | None:
        """Share of term mentions written in English rather than transliterated."""
        en = sum(self.term_english.values())
        ko = sum(self.term_hangul.values())
        return None if en + ko == 0 else en / (en + ko)

    @property
    def inconsistent(self) -> dict[str, list[str]]:
        """Terms this model spelled more than one way — pure self-contradiction."""
        out = {}
        for term, variants in TERMS.items():
            seen = [v for v in variants if self.term_hangul.get(v, 0) > 0]
            if self.term_english.get(term, 0) > 0:
                seen = seen + [term]
            if len(seen) > 1:
                out[term] = seen
        return out


def measure(name: str, text: str, seconds: float | None = None) -> Metrics:
    """Counts everything from the raw text, never from a previous report."""
    m = Metrics(name=name, seconds=seconds)
    if not text.strip():
        m.failed = "빈 출력"
        return m

    m.chars = len(text)
    words = text.split()
    m.words = len(words)
    m.fillers = {f.strip(): text.count(f) for f in FILLERS}
    m.repeats = sum(
        1 for i in range(len(words) - 2) if words[i] == words[i + 1] == words[i + 2]
    )
    m.latin_words = len(re.findall(r"[A-Za-z]{2,}", text))

    lowered = text.lower()
    for term, variants in TERMS.items():
        # Case-insensitive: models vary on `bedrock` vs `Bedrock`, which is not the
        # distinction being measured here.
        m.term_english[term] = len(
            re.findall(re.escape(term.lower()), lowered)
        )
        for v in variants:
            n = text.count(v)
            if n:
                m.term_hangul[v] = n

    # A longer transliteration contains the shorter one ("에이전트 코어" also matches
    # inside itself only, but "셰어드 리스폰서" is a prefix of the fuller form), so
    # subtract prefixes to avoid double counting.
    for variants in TERMS.values():
        for a in variants:
            for b in variants:
                if a != b and a in b and m.term_hangul.get(b):
                    m.term_hangul[a] = max(0, m.term_hangul.get(a, 0) - m.term_hangul[b])
    m.term_hangul = {k: v for k, v in m.term_hangul.items() if v > 0}
    return m


# ---------------------------------------------------------------- transcription

def to_wav16k(src: Path, dest: Path) -> None:
    """Models expect 16 kHz mono; our recordings are 48 kHz AAC or WebM/Opus."""
    dest.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", "-i", str(src),
         "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(dest)],
        check=True,
    )


def run_whisper(repo: str, wav: Path) -> tuple[str, float]:
    import mlx_whisper

    started = time.monotonic()
    result = mlx_whisper.transcribe(
        str(wav), path_or_hf_repo=repo, language="ko", verbose=False
    )
    return result["text"].strip(), time.monotonic() - started


def run_qwen(repo: str, wav: Path, python: str) -> tuple[str, float]:
    """Qwen ships a CLI rather than a library entry point, so shell out to it.

    No `--context` is passed on purpose. Biasing the model toward our AWS vocabulary
    would make it look better than the others for reasons that have nothing to do
    with its Korean recognition.
    """
    started = time.monotonic()
    proc = subprocess.run(
        [str(Path(python).parent / "mlx-qwen3-asr"), str(wav),
         "--model", repo, "--language", "Korean", "--stdout-only", "--no-progress"],
        capture_output=True, text=True, check=True,
    )
    elapsed = time.monotonic() - started
    # The CLI prints a model banner to stdout before the transcript.
    lines = [l for l in proc.stdout.splitlines() if not l.startswith("Model:")]
    return "\n".join(lines).strip(), elapsed


# ---------------------------------------------------------------- reporting

def fmt_secs(s: float | None) -> str:
    if s is None:
        return "—"
    return f"{int(s // 60)}분 {int(s % 60)}초" if s >= 60 else f"{s:.0f}초"


def metrics_table(rows: list[Metrics], audio_sec: float | None) -> str:
    out: list[str] = []
    out.append("| 지표 | " + " | ".join(r.name for r in rows) + " |")
    out.append("|---|" + "---|" * len(rows))

    def line(label: str, vals: list[str]) -> None:
        out.append(f"| {label} | " + " | ".join(vals) + " |")

    line("글자수", [f"{r.chars:,}" if not r.failed else "실패" for r in rows])
    line("처리 시간", [fmt_secs(r.seconds) for r in rows])
    if audio_sec:
        line("실시간 배수", [
            f"{audio_sec / r.seconds:.1f}×" if r.seconds else "—" for r in rows
        ])
    line("영어 표기율", [
        "—" if r.english_rate is None else f"{r.english_rate * 100:.0f}%" for r in rows
    ])
    line("간투사", [str(r.filler_total) if not r.failed else "—" for r in rows])
    line("3연속 반복", [str(r.repeats) if not r.failed else "—" for r in rows])
    line("표기 불일치 용어", [str(len(r.inconsistent)) if not r.failed else "—" for r in rows])
    line("라틴 문자 단어", [str(r.latin_words) if not r.failed else "—" for r in rows])
    return "\n".join(out)


def terms_table(rows: list[Metrics]) -> str:
    out = ["| 용어 | " + " | ".join(r.name for r in rows) + " |",
           "|---|" + "---|" * len(rows)]
    for term in TERMS:
        cells = []
        for r in rows:
            en = r.term_english.get(term, 0)
            ko = {k: v for k, v in r.term_hangul.items() if k in TERMS[term]}
            parts = []
            if en:
                parts.append(f"**{term}** {en}")
            parts += [f"{k} {v}" for k, v in sorted(ko.items())]
            cells.append(", ".join(parts) if parts else "—")
        if any(c != "—" for c in cells):
            out.append(f"| {term} | " + " | ".join(cells) + " |")
    return "\n".join(out)


def excerpt_table(texts: dict[str, str], chars: int = 700) -> str:
    """Same opening passage from every model, for reading side by side."""
    out = []
    for name, text in texts.items():
        out.append(f"### {name}\n")
        out.append("```")
        out.append(text[:chars].strip() or "(빈 출력)")
        out.append("```\n")
    return "\n".join(out)


def write_report(dest: Path, texts: dict[str, str], rows: list[Metrics],
                 audio_sec: float | None, title: str) -> None:
    doc = [
        f"# STT 모델 비교 — {title}",
        "",
        "지표는 전사문 원문에서 매번 다시 계산합니다. 이 표의 숫자를 다른 문서로 옮겨 적지 마십시오.",
        "",
        "## 지표",
        "",
        metrics_table(rows, audio_sec),
        "",
        "- **영어 표기율**: AWS 용어를 `Bedrock`처럼 원문으로 쓴 비율. 높을수록 노트 품질이 좋습니다.",
        "- **표기 불일치 용어**: 같은 단어를 두 가지 이상으로 적은 개수. 0이어야 정상입니다.",
        "- **간투사**: `어/음/그/뭐/이제/좀`. 적을수록 읽기 쉽지만, 과도하게 적으면 내용 누락일 수 있습니다.",
        "- 정확도(CER)는 여기 없습니다 — 이 녹음에는 정답 전사문이 없습니다. `--bench`를 쓰십시오.",
        "",
        "## 용어별 표기",
        "",
        terms_table(rows),
        "",
        "## 같은 구간 비교 (앞부분)",
        "",
        excerpt_table(texts),
    ]
    failures = [r for r in rows if r.failed]
    if failures:
        doc[4:4] = ["> **실패한 모델이 있습니다**: "
                    + ", ".join(f"{r.name}({r.failed})" for r in failures)
                    + " — 빈 출력을 '간투사 0회'로 읽지 마십시오.", ""]
    dest.write_text("\n".join(doc), encoding="utf-8")


# ---------------------------------------------------------------- drivers

def baseline_from_s3(meeting_id: str, bucket: str, work: Path) -> tuple[str, int | None]:
    """Pulls the live pipeline's Transcribe output as the comparison baseline."""
    raw = work / "transcribe-raw.json"
    subprocess.run(
        ["aws", "s3", "cp", f"s3://{bucket}/raw-transcripts/{meeting_id}.json",
         str(raw), "--quiet"], check=True,
    )
    data = json.loads(raw.read_text())
    text = data["results"]["transcripts"][0]["transcript"]
    speakers = data["results"].get("speaker_labels", {}).get("speakers")
    return text, speakers


def audio_from_s3(meeting_id: str, bucket: str, work: Path) -> Path:
    listing = subprocess.run(
        ["aws", "s3", "ls", f"s3://{bucket}/uploads/{meeting_id}/"],
        capture_output=True, text=True, check=True,
    ).stdout.split()
    name = listing[-1]
    dest = work / name
    if not dest.exists():
        subprocess.run(
            ["aws", "s3", "cp", f"s3://{bucket}/uploads/{meeting_id}/{name}",
             str(dest), "--quiet"], check=True,
        )
    return dest


def duration_of(path: Path) -> float | None:
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "csv=p=0", str(path)],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
        return float(out)
    except Exception:
        return None


def compare_meeting(meeting_id: str, bucket: str, python: str,
                    only: list[str] | None = None) -> Path:
    out_dir = OUT_ROOT / meeting_id
    out_dir.mkdir(parents=True, exist_ok=True)
    work = out_dir / "work"
    work.mkdir(exist_ok=True)

    print(f"\n=== {meeting_id} ===", flush=True)
    base_text, speakers = baseline_from_s3(meeting_id, bucket, work)
    (out_dir / f"{BASELINE}.txt").write_text(base_text, encoding="utf-8")
    print(f"  기준선 Transcribe: {len(base_text):,}자, 화자 {speakers}명", flush=True)

    audio = audio_from_s3(meeting_id, bucket, work)
    audio_sec = duration_of(audio)
    wav = work / "audio16k.wav"
    if not wav.exists():
        to_wav16k(audio, wav)
    print(f"  오디오: {audio.name}, {fmt_secs(audio_sec)}", flush=True)

    texts = {BASELINE: base_text}
    rows = [measure(BASELINE, base_text)]

    jobs: list[tuple[str, str, str]] = [
        (name, repo, "whisper") for name, repo in WHISPER_MODELS.items()
    ]
    jobs.append((QWEN_MODEL[0], QWEN_MODEL[1], "qwen"))

    for name, repo, kind in jobs:
        if only and name not in only:
            continue
        target = out_dir / f"{name}.txt"
        if target.exists() and target.stat().st_size > 0:
            print(f"  {name}: 이미 있음, 건너뜀", flush=True)
            text = target.read_text(encoding="utf-8")
            texts[name] = text
            rows.append(measure(name, text))
            continue

        print(f"  {name}: 전사 중…", flush=True)
        try:
            if kind == "whisper":
                text, secs = run_whisper(repo, wav)
            else:
                text, secs = run_qwen(repo, wav, python)
            target.write_text(text, encoding="utf-8")
            texts[name] = text
            rows.append(measure(name, text, secs))
            print(f"    → {len(text):,}자, {fmt_secs(secs)}", flush=True)
        except Exception as exc:  # a failed model must be reported, not hidden
            msg = f"{type(exc).__name__}: {exc}"[:160]
            print(f"    ✗ 실패 — {msg}", flush=True)
            m = measure(name, "")
            m.failed = msg
            rows.append(m)

    write_report(out_dir / "metrics.md", texts, rows, audio_sec, meeting_id)
    print(f"  보고서: {out_dir / 'metrics.md'}", flush=True)
    return out_dir


def recount(directory: Path) -> None:
    """Re-derives every metric from the .txt files, to catch transcription drift."""
    texts = {}
    for f in sorted(directory.glob("*.txt")):
        texts[f.stem] = f.read_text(encoding="utf-8")
    if not texts:
        sys.exit(f"{directory} 에 전사문(.txt)이 없습니다")
    rows = [measure(n, t) for n, t in texts.items()]
    print(metrics_table(rows, None))
    print()
    print(terms_table(rows))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--meeting", action="append", help="미팅 ID (여러 번 지정 가능)")
    ap.add_argument("--all", action="store_true", help="S3 의 모든 미팅")
    ap.add_argument("--bucket", help="데이터 버킷 (기본값은 스택 출력에서 조회)")
    ap.add_argument("--only", action="append", help="특정 모델만 실행")
    ap.add_argument("--recount", type=Path, help="기존 전사문으로 지표만 재계산")
    args = ap.parse_args()

    if args.recount:
        recount(args.recount)
        return

    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg 가 필요합니다 (brew install ffmpeg)")

    bucket = args.bucket or subprocess.run(
        ["aws", "cloudformation", "describe-stacks", "--stack-name", "MeetingSttStack",
         "--query", "Stacks[0].Outputs[?OutputKey=='DataBucket'].OutputValue",
         "--output", "text"], capture_output=True, text=True, check=True,
    ).stdout.strip()

    meetings = args.meeting or []
    if args.all:
        listing = subprocess.run(
            ["aws", "s3", "ls", f"s3://{bucket}/raw-transcripts/"],
            capture_output=True, text=True, check=True,
        ).stdout
        meetings = [l.split()[-1].removesuffix(".json") for l in listing.splitlines() if l.strip()]
    if not meetings:
        sys.exit("--meeting 또는 --all 을 지정하세요")

    done = [compare_meeting(m, bucket, sys.executable, args.only) for m in meetings]
    print("\n완료:")
    for d in done:
        print(f"  {d}")


if __name__ == "__main__":
    main()
