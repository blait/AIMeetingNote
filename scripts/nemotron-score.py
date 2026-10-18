#!/usr/bin/env python3
"""
Scores the Nemotron evaluation (scripts/nemotron-eval.py) against the engines already
in use, on identical data, and writes output/nemotron-eval/REPORT.md.

    uv venv /tmp/score-env --python 3.12
    uv pip install --python /tmp/score-env/bin/python jiwer pyarrow numpy scipy boto3
    /tmp/score-env/bin/python scripts/nemotron-score.py

Fetches the server's results from s3://<DataBucket>/qwen-transcripts/bench/ and runs AWS
Transcribe on the same synthetic conversations with production settings (ko-KR,
speaker labels, at most 10) — about $0.024 per audio minute, cached after the first run.

Every number is recomputed here from raw outputs, including the earlier engines' CER
from output/stt-compare/bench-*.json, rather than copied from a previous report.

Three measures:
  CER    characters wrong on 200 single-speaker clips — recognition alone
  DER    share of speech time attributed to the wrong speaker, missed, or invented —
         who-spoke-when alone, scored with a 0.25 s collar and the best speaker mapping
  cpCER  CER after concatenating each speaker's words and pairing speakers optimally —
         text and speakers together, which is what a meeting transcript needs
"""
from __future__ import annotations

import importlib.util
import json
import math
import re
import subprocess
import time
import urllib.request
from pathlib import Path

import numpy as np
from rapidfuzz.distance import Levenshtein
from scipy.optimize import linear_sum_assignment

REPO = Path(__file__).resolve().parent.parent
PRIOR = REPO / "output" / "stt-compare"
OUT = REPO / "output" / "nemotron-eval"
PARQUET = OUT / "zeroth-test.parquet"
PRIOR_ENGINES = ["qwen3-asr-1.7b", "transcribe-aws", "whisper-large-v3-turbo", "whisper-large-v3"]

_spec = importlib.util.spec_from_file_location("bench", REPO / "scripts" / "stt-bench-cer.py")
bench = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bench)
normalise, cer, defects = bench.normalise, bench.cer, bench.defects


def stack_output(key: str) -> str:
    return subprocess.run(
        ["aws", "cloudformation", "describe-stacks", "--stack-name", "MeetingSttStack",
         "--region", "us-east-1", "--query", f"Stacks[0].Outputs[?OutputKey=='{key}'].OutputValue",
         "--output", "text"], capture_output=True, text=True, check=True).stdout.strip()


def fetch(bucket: str) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    subprocess.run(["aws", "s3", "sync", "--only-show-errors", "--exclude", "diar/*",
                    f"s3://{bucket}/qwen-transcripts/bench/", str(OUT / "server")], check=True)


# ------------------------------------------------------------------- CER

def references() -> list[str]:
    import pyarrow.parquet as pq

    if not PARQUET.exists():
        subprocess.run(["curl", "-sL", "-o", str(PARQUET), bench.PARQUET_URL], check=True)
    return [r["text"] for r in pq.read_table(PARQUET).slice(0, 200).to_pylist()]


def cer_table() -> list[dict]:
    refs = references()
    engines = {name: json.loads((PRIOR / f"bench-{name}.json").read_text()) for name in PRIOR_ENGINES}
    nemotron = OUT / "server" / "bench-nemotron-3.5-asr.json"
    if nemotron.exists():
        engines["nemotron-3.5-asr"] = json.loads(nemotron.read_text())["hyps"]
    rows = []
    for name, hyps in engines.items():
        assert len(hyps) == len(refs), (name, len(hyps))
        over, empty = defects(refs, hyps)
        rows.append({"engine": name, "cer": cer(refs, hyps), "over": over, "empty": empty})
    return sorted(rows, key=lambda r: r["cer"])


# ------------------------------------------------------------------- DER

STEP = 0.01


def der(ref: list, hyp: list, duration: float, collar: float) -> dict:
    """Frame-level DER with optimal one-to-one speaker mapping.

    Hypotheses may overlap (a frame can carry several speakers); the reference here
    never does. Frames within `collar` of a reference boundary are not scored, as in
    NIST md-eval, because the exact edge of an utterance is not well defined.
    """
    n = int(math.ceil(duration / STEP)) + 1
    rl = sorted({s[2] for s in ref})
    hl = sorted({s[2] for s in hyp})
    R = np.zeros((len(rl), n), bool)
    H = np.zeros((max(1, len(hl)), n), bool)
    for s, e, lab, *_ in ref:
        R[rl.index(lab), int(round(s / STEP)) : int(round(e / STEP))] = True
    for s, e, lab, *_ in hyp:
        H[hl.index(lab), int(round(s / STEP)) : int(round(e / STEP))] = True
    scored = np.ones(n, bool)
    c = int(round(collar / STEP))
    if c:
        for s, e, *_ in ref:
            for b in (s, e):
                i = int(round(b / STEP))
                scored[max(0, i - c) : i + c] = False
    R, H = R[:, scored], H[:, scored]
    overlap = R.astype(np.int64) @ H.T.astype(np.int64)
    ri, hi = linear_sum_assignment(-overlap)
    correct = overlap[ri, hi].sum()
    nref, nhyp = R.sum(0), H.sum(0)
    total = nref.sum()
    miss = np.maximum(nref - nhyp, 0).sum()
    fa = np.maximum(nhyp - nref, 0).sum()
    conf = np.minimum(nref, nhyp).sum() - correct
    return {"der": (miss + fa + conf) / total, "miss": miss / total,
            "fa": fa / total, "conf": conf / total}


def transcribe_mixes(bucket: str, mixes: list[dict]) -> dict[str, dict]:
    """Production Transcribe settings on each conversation; raw JSON cached on disk."""
    import boto3

    cache = OUT / "transcribe"
    cache.mkdir(parents=True, exist_ok=True)
    client = boto3.client("transcribe", region_name="us-east-1")
    pending = {}
    for mix in mixes:
        if (cache / f"{mix['name']}.json").exists():
            continue
        job = f"nemotron-eval-{mix['name']}-{int(time.time())}"
        client.start_transcription_job(
            TranscriptionJobName=job, LanguageCode="ko-KR", MediaFormat="wav",
            Media={"MediaFileUri": f"s3://{bucket}/qwen-transcripts/bench/diar/{mix['name']}.wav"},
            Settings={"ShowSpeakerLabels": True, "MaxSpeakerLabels": 10})
        pending[job] = mix["name"]
    while pending:
        time.sleep(15)
        for job, name in list(pending.items()):
            j = client.get_transcription_job(TranscriptionJobName=job)["TranscriptionJob"]
            if j["TranscriptionJobStatus"] == "COMPLETED":
                with urllib.request.urlopen(j["Transcript"]["TranscriptFileUri"]) as r:
                    (cache / f"{name}.json").write_bytes(r.read())
                del pending[job]
            elif j["TranscriptionJobStatus"] == "FAILED":
                raise RuntimeError(f"{name}: {j.get('FailureReason')}")
        print(f"  Transcribe: {len(pending)} jobs left", flush=True)
    return {m["name"]: json.loads((cache / f"{m['name']}.json").read_text()) for m in mixes}


def transcribe_segments(doc: dict) -> list[list]:
    return [[float(s["start_time"]), float(s["end_time"]), s["speaker_label"]]
            for s in doc["results"]["speaker_labels"]["segments"]]


def transcribe_words(doc: dict) -> list[tuple[float, str, str]]:
    """(start, speaker, word) for every recognised word."""
    segs = transcribe_segments(doc)
    out = []
    for it in doc["results"]["items"]:
        if it["type"] != "pronunciation":
            continue
        t = float(it["start_time"])
        spk = it.get("speaker_label") or next(
            (s[2] for s in segs if s[0] <= t < s[1] + 1e-6), "unknown")
        out.append((t, spk, it["alternatives"][0]["content"]))
    return out


# ----------------------------------------------------------------- cpCER

def cp_cer(ref_by_spk: dict[str, str], hyp_by_spk: dict[str, str]) -> float:
    """Speaker-attributed CER: pair speakers to minimise total edits.

    A reference speaker left unpaired costs all their characters (deleted); a surplus
    hypothesis speaker costs all theirs (inserted).
    """
    R = [normalise(t) for t in ref_by_spk.values()]
    H = [normalise(t) for t in hyp_by_spk.values()]
    n = max(len(R), len(H))
    cost = np.zeros((n, n))
    for i in range(n):
        for j in range(n):
            cost[i, j] = Levenshtein.distance(R[i] if i < len(R) else "", H[j] if j < len(H) else "")
    ri, hi = linear_sum_assignment(cost)
    return cost[ri, hi].sum() / sum(len(r) for r in R)


def by_speaker(items: list[tuple[float, str, str]]) -> dict[str, str]:
    out: dict[str, list[str]] = {}
    for _, spk, text in sorted(items, key=lambda x: x[0]):
        out.setdefault(spk, []).append(text)
    return {k: " ".join(v) for k, v in out.items()}


def multitalker_items(doc) -> dict[str, list[tuple[float, str, str]]]:
    """NeMo SegLST → per-session (start, speaker, text)."""
    records = doc if isinstance(doc, list) else doc.get("segments") or doc.get("results") or []
    out: dict[str, list] = {}
    for r in records:
        sess = Path(str(r.get("session_id") or r.get("audio_filepath") or "only")).stem
        text = r.get("words") if isinstance(r.get("words"), str) else r.get("text", "")
        # The model appends a language tag after each sentence; it is not speech.
        text = re.sub(r"<[a-z]{2}-[A-Z]{2}>", " ", text or "")
        out.setdefault(sess, []).append((float(r.get("start_time", 0)), str(r.get("speaker")), text))
    return out


# --------------------------------------------------------- real meetings

def meeting_rows(bucket: str) -> list[str]:
    """Speaker counts and agreement on real meetings, which have no reference.

    Transcribe's raw output expires after 30 days, so its turns come from the stored
    dialogue: each turn runs until the next one starts, capped by its text length.
    Agreement is measured only where both systems hear exactly one speaker, after
    pairing their labels optimally — it says whether they split the room the same
    way, not which of them is right.
    """
    files = sorted((OUT / "server").glob("meeting-*-diar.json"))
    if not files:
        return []
    rows = ["## 3. 실제 회의 — 정답이 없어 두 시스템의 일치도만", "",
            "| 회의 | 길이 | Transcribe 화자 | Nemotron 화자 | 발화 비율 Transcribe | 발화 비율 Nemotron | 화자 판정 일치 |",
            "|---|---|---|---|---|---|---|"]
    for f in files:
        mid = f.stem.split("-")[1]
        doc = json.loads(f.read_text())
        dur, nem = doc["duration"], doc["segments"]
        dialogue = json.loads(subprocess.run(
            ["aws", "s3", "cp", f"s3://{bucket}/transcripts/{mid}/dialogue.json", "-"],
            capture_output=True, text=True, check=True).stdout)["turns"]
        trn = []
        for i, t in enumerate(dialogue):
            nxt = dialogue[i + 1]["startSec"] if i + 1 < len(dialogue) else dur
            trn.append([t["startSec"], min(nxt, t["startSec"] + len(t["text"]) * 0.25 + 1.0), t["speaker"]])

        n = int(math.ceil(dur / STEP)) + 1

        def grid(segs):
            labels = sorted({s[2] for s in segs})
            g = np.zeros((len(labels), n), bool)
            for s, e, lab, *_ in segs:
                g[labels.index(lab), int(s / STEP) : int(e / STEP)] = True
            return g

        T, N = grid(trn), grid(nem)
        both = (T.sum(0) == 1) & (N.sum(0) == 1)
        overlap = T[:, both].astype(np.int64) @ N[:, both].T.astype(np.int64)
        ri, hi = linear_sum_assignment(-overlap)
        agree = overlap[ri, hi].sum() / max(1, both.sum())
        share = lambda g: "/".join(f"{x:.0f}" for x in sorted(g.sum(1) / g.sum() * 100, reverse=True))
        rows.append(f"| {mid[-6:]} | {dur / 60:.0f}분 | {T.shape[0]} | {N.shape[0]} "
                    f"| {share(T)}% | {share(N)}% | {agree * 100:.0f}% |")
    return rows + [""]


# ---------------------------------------------------------------- report

def main() -> None:
    bucket = stack_output("DataBucket")
    fetch(bucket)
    lines = ["# Nemotron 평가 — 같은 데이터로 잰 결과", ""]

    print("CER…", flush=True)
    rows = cer_table()
    lines += ["## 1. 음성 인식 — zeroth-korean 200문장 (CER)", "",
              "| 순위 | 엔진 | CER | 과생성(>1.3×) | 빈 출력 |", "|---|---|---|---|---|"]
    for i, r in enumerate(rows, 1):
        lines.append(f"| {i} | {r['engine']} | {r['cer'] * 100:.2f}% | {r['over']}/200 | {r['empty']}/200 |")
    lines.append("")

    ref_path = OUT / "server" / "diar-reference.json"
    variants = {p.stem.removeprefix("diar-nemotron").lstrip("-") or "raw": json.loads(p.read_text())["segments"]
                for p in sorted((OUT / "server").glob("diar-nemotron*.json"))}
    if ref_path.exists() and variants:
        mixes = json.loads(ref_path.read_text())
        print("Transcribe on conversations…", flush=True)
        trn = transcribe_mixes(bucket, mixes)
        systems = {f"Nemotron 3 Diarization ({k})": v for k, v in variants.items()}
        systems["Transcribe (운영 설정)"] = {m["name"]: transcribe_segments(trn[m["name"]]) for m in mixes}
        w = np.array([m["duration"] for m in mixes])
        big = [i for i, m in enumerate(mixes) if m["speakers"] >= 5]
        small = [i for i, m in enumerate(mixes) if m["speakers"] <= 4]

        def wavg(xs, idx=None):
            idx = list(range(len(mixes))) if idx is None else idx
            return float(sum(xs[i] * w[i] for i in idx) / w[idx].sum())

        total_min = w.sum() / 60
        lines += [f"## 2. 화자 분리 — 합성 대화 15개 (2~6명 각 3개, 총 {total_min:.0f}분)", "",
                  "DER: collar 0.25초(따로 표시한 열 제외), 최적 화자 매칭, 대화 길이 가중 평균.", "",
                  "| 시스템 | DER 전체 | DER 2~4명 | DER 5~6명 | DER (collar 0) | 그중 화자 혼동 "
                  "| 그중 음성 누락 | 화자 수 일치 |",
                  "|---|---|---|---|---|---|---|---|"]
        per_mix = {}
        for name, hyp in systems.items():
            d25 = [der(m["segments"], hyp[m["name"]], m["duration"], 0.25) for m in mixes]
            d0 = [der(m["segments"], hyp[m["name"]], m["duration"], 0.0)["der"] for m in mixes]
            found = [len({s[2] for s in hyp[m["name"]]}) for m in mixes]
            per_mix[name] = (d25, found)
            hits = sum(f == m["speakers"] for f, m in zip(found, mixes))
            ders = [d["der"] for d in d25]
            lines.append(
                f"| {name} | {wavg(ders) * 100:.1f}% | {wavg(ders, small) * 100:.1f}% "
                f"| {wavg(ders, big) * 100:.1f}% | {wavg(d0) * 100:.1f}% "
                f"| {wavg([d['conf'] for d in d25]) * 100:.1f}% | {wavg([d['miss'] for d in d25]) * 100:.1f}% "
                f"| {hits}/15 |")

        names = list(systems)
        lines += ["", "대화별 (DER collar 0.25초 / 찾은 화자 수):", "",
                  "| 대화 | 실제 화자 | " + " | ".join(names) + " |",
                  "|---|---|" + "---|" * len(names)]
        for i, m in enumerate(mixes):
            cells = [f"{per_mix[n][0][i]['der'] * 100:.1f}% / {per_mix[n][1][i]}" for n in names]
            lines.append(f"| {m['name']} | {m['speakers']} | " + " | ".join(cells) + " |")

        mt_path = OUT / "server" / "multitalker-mixes.json"
        if mt_path.exists():
            mt = multitalker_items(json.loads(mt_path.read_text()))
            ref_text = {m["name"]: by_speaker([(s[0], s[2], s[3]) for s in m["segments"]]) for m in mixes}
            tc = [cp_cer(ref_text[m["name"]], by_speaker(transcribe_words(trn[m["name"]]))) for m in mixes]
            nc = [cp_cer(ref_text[m["name"]], by_speaker(mt.get(m["name"], []))) for m in mixes]
            lines += ["", "### 화자별 전사 정확도 — cpCER (글자와 화자를 함께 채점)", "",
                      "| 화자 수 | Nemotron 결합 파이프라인 | Transcribe |", "|---|---|---|"]
            for k in (2, 3, 4, 5, 6):
                idx = [i for i, m in enumerate(mixes) if m["speakers"] == k]
                lines.append(f"| {k}명 | {wavg(nc, idx) * 100:.1f}% | {wavg(tc, idx) * 100:.1f}% |")
            lines += [f"| **전체** | **{wavg(nc) * 100:.1f}%** | **{wavg(tc) * 100:.1f}%** |", "",
                      "Nemotron 결합 파이프라인은 NVIDIA 가이드 설정 그대로다 (Nemotron 3.5 ASR + Nemotron 3",
                      "Diarization, masked ASR, 1.12초 청크, ko-KR). Transcribe 는 운영과 같은 설정이다.", ""]
    lines += meeting_rows(bucket)
    lines += [
        "## 한계",
        "",
        "- zeroth-korean 은 낭독체다. 회의 음성(자유발화·영어 차용어)과 조건이 다르다.",
        "- 합성 대화는 겹침이 없고, 화자마다 녹음 세션이 달라 채널 차이가 화자 단서가 된다.",
        "  실제 회의(한 마이크, 끼어들기)보다 쉬운 조건이다 — 두 시스템에 똑같이 적용된다.",
        "- 실제 회의에는 화자 정답이 없어 정확도를 잴 수 없다.",
    ]
    (OUT / "REPORT.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("\n".join(lines))


if __name__ == "__main__":
    main()
