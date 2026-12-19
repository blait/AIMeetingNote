#!/usr/bin/env python3
"""
Four Korean ASR engines on our own recordings: Cohere Transcribe 2.0, Qwen3-ASR-1.7B,
Nemotron 3.5 ASR and AWS Transcribe.

Our meetings have no reference transcript, so there is no CER to compute. Two things
can be measured instead, and are kept apart:

  whole meetings  each engine's transcript of the full recording, side by side for a
                  person to read, with what can be counted without a reference: length
                  against the other engines (dropped or invented speech), repetition
                  loops, and how many of the English terms in the meeting's note each
                  engine wrote in English.
  clips           8 clips of 30 s per meeting, the same audio through all four engines.
                  Claude Opus reads the four versions blind (shuffled, unnamed), writes
                  what was most likely said, and counts each version's errors against
                  it. The judge hears nothing, so this measures agreement and sense, not
                  accuracy; listen.html puts each clip's audio beside the four versions
                  so a person can check.

Whole recordings: Transcribe and Nemotron are the pipeline's own outputs for those
meetings (production settings, Nemotron with its speaker pairing); Qwen and Cohere run
on the GPU server through /opt/qwen/run.py and /opt/cohere/run.py (240 s chunks both).

    python scripts/meeting-asr-compare.py server ID...   # GPU server work, ~20 min
    python scripts/meeting-asr-compare.py fetch ID...
    python scripts/meeting-asr-compare.py clips-transcribe   # ~$0.02 per clip
    python scripts/meeting-asr-compare.py judge              # Opus, one call per clip
    python scripts/meeting-asr-compare.py report             # REPORT.md, listen.html

Writes to output/meeting-compare/ (gitignored: meeting content).
"""
from __future__ import annotations

import base64
import concurrent.futures as cf
import html
import importlib.util
import json
import os
import random
import re
import statistics
import sys
import time
from pathlib import Path

import boto3

REPO = Path(__file__).resolve().parent.parent
OUT = REPO / "output" / "meeting-compare"
REGION = os.environ.get("AWS_REGION", "us-east-1")
ENGINES = ["cohere-transcribe-2.0", "qwen3-asr-1.7b", "nemotron-3.5-asr", "transcribe-aws"]
JUDGE_MODEL = os.environ.get("BEDROCK_MODEL_ID", "global.anthropic.claude-opus-5-5")

_spec = importlib.util.spec_from_file_location("bench", REPO / "scripts" / "stt-bench-cer.py")
bench = importlib.util.module_from_spec(_spec)
sys.modules.setdefault("jiwer", type(sys)("jiwer"))
_spec.loader.exec_module(bench)


def outputs() -> dict[str, str]:
    stack = boto3.client("cloudformation", region_name=REGION).describe_stacks(
        StackName=os.environ.get("STACK", "MeetingSttStack"))["Stacks"][0]
    return {o["OutputKey"]: o["OutputValue"] for o in stack["Outputs"]}


def meeting(table, meeting_id: str) -> dict:
    return table.get_item(Key={"pk": f"MEETING#{meeting_id}", "sk": "META"})["Item"]


# ------------------------------------------------------------------- GPU server

def server(ids: list[str]) -> None:
    so = outputs()
    table = boto3.resource("dynamodb", region_name=REGION).Table(so["TableName"])
    keys = {i: meeting(table, i)["audioKey"] for i in ids}
    ec2 = boto3.client("ec2", region_name=REGION)
    tag = os.environ.get("QWEN_SERVER_TAG", "meeting-stt-qwen-server")
    (instance,) = [i["InstanceId"] for r in ec2.describe_instances(Filters=[
        {"Name": "tag:Name", "Values": [tag]}, {"Name": "instance-state-name", "Values": ["running"]}])["Reservations"]
        for i in r["Instances"]]
    b64 = base64.b64encode((REPO / "scripts" / "meeting-asr-server.py").read_bytes()).decode()
    M, S, L = "/opt/bench/meetings", "/opt/bench/meeting-asr-server.py", "/opt/work/gpu.lock"
    lines = [
        "set -u",
        f"export HOME=/root HF_HOME=/root/.cache/huggingface DATA_BUCKET={so['DataBucket']} AWS_DEFAULT_REGION={REGION}",
        "unset AWS_SHARED_CREDENTIALS_FILE",
        f"rm -rf {M} && mkdir -p {M}",
        f"echo {b64} | base64 -d > {S}",
    ]
    lines += [f"python3 {S} prep {i} '{k}' || echo 'FAILED prep {i}'" for i, k in keys.items()]
    # One lock per step, as production jobs take it: a meeting uploaded meanwhile waits
    # for one step, not for the whole comparison.
    for i in ids:
        for eng, py, run in (("qwen3-asr-1.7b", "/opt/qwen/bin/python", "/opt/qwen/run.py"),
                             ("cohere-transcribe-2.0", "/opt/cohere/bin/python", "/opt/cohere/run.py")):
            lines.append(f"flock {L} {py} {run} {M}/{i}/audio.wav {M}/{i}/{eng}.txt > {M}/{i}/{eng}.log 2>&1; "
                         f"echo \"{eng} {i} rc=$?\"; tail -1 {M}/{i}/{eng}.log")
    for step, py in (("clips-qwen", "/opt/qwen/bin/python"), ("clips-cohere", "/opt/cohere/bin/python"),
                     ("clips-nemotron", "/opt/nemo-speech/.venv/bin/python")):
        lines.append(f"flock {L} {py} {S} {step} > {M}/{step}.log 2>&1; echo \"{step} rc=$?\"; tail -1 {M}/{step}.log")
    lines.append(f"python3 {S} upload")
    ssm = boto3.client("ssm", region_name=REGION)
    cid = ssm.send_command(InstanceIds=[instance], DocumentName="AWS-RunShellScript",
                           Parameters={"commands": lines, "executionTimeout": ["7200"]}, TimeoutSeconds=600,
                           Comment="meeting-asr-compare")["Command"]["CommandId"]
    print("command", cid, flush=True)
    while True:
        time.sleep(30)
        try:
            inv = ssm.get_command_invocation(CommandId=cid, InstanceId=instance)
        except ssm.exceptions.InvocationDoesNotExist:
            continue
        if inv["Status"] not in ("Pending", "InProgress", "Delayed"):
            print("status", inv["Status"])
            print(inv["StandardOutputContent"][-5000:])
            print(inv["StandardErrorContent"][-1500:])
            return


# ------------------------------------------------------------------- fetch

def turns_text(s3, bucket: str, key: str) -> str:
    turns = json.loads(s3.get_object(Bucket=bucket, Key=key)["Body"].read())["turns"]
    return "\n".join(t["text"].strip() for t in turns if t.get("text", "").strip())


def fetch(ids: list[str]) -> None:
    so = outputs()
    bucket = so["DataBucket"]
    s3 = boto3.client("s3", region_name=REGION)
    table = boto3.resource("dynamodb", region_name=REGION).Table(so["TableName"])
    prefix = "qwen-transcripts/bench/meetings/"
    keys = [o["Key"] for p in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix)
            for o in p.get("Contents", [])]
    for k in keys:
        dest = OUT / k[len(prefix):]
        dest.parent.mkdir(parents=True, exist_ok=True)
        s3.download_file(bucket, k, str(dest))
    for i in ids:
        m = meeting(table, i)
        (OUT / i).mkdir(parents=True, exist_ok=True)
        # The pipeline's own outputs: Transcribe's turns and the GPU engine's.
        (OUT / i / "transcribe-aws.txt").write_text(turns_text(s3, bucket, m["dialogueKey"]), encoding="utf-8")
        (OUT / i / "nemotron-3.5-asr.txt").write_text(turns_text(s3, bucket, m["gpuTurnsKey"]), encoding="utf-8")
        note = s3.get_object(Bucket=bucket, Key=m["noteKey"])["Body"].read().decode() if m.get("noteKey") else ""
        (OUT / i / "meta.json").write_text(json.dumps({
            "title": m.get("title", ""), "team": (m.get("teams") or [m.get("teamId", "")])[0],
            "durationMin": round(float(m.get("durationSec", 0)) / 60, 1), "speakers": len(m.get("speakers") or []),
            "note": note}, ensure_ascii=False))
    # Meeting audio and text do not stay under the bench prefix once copied here.
    for k in keys:
        s3.delete_object(Bucket=bucket, Key=k)
    print(f"{len(keys)} files fetched and removed from S3; {len(ids)} meetings")


def clip_names() -> list[str]:
    return sorted(p.name for p in (OUT / "clips").glob("*.wav"))


def clips_transcribe() -> None:
    spec = importlib.util.spec_from_file_location("kb", REPO / "scripts" / "ko-asr-bench.py")
    kb = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(kb)
    names = clip_names()
    texts = kb.run_transcribe("meetings", [OUT / "clips" / n for n in names])
    (OUT / "clips-transcribe-aws.json").write_text(json.dumps(dict(zip(names, texts)), ensure_ascii=False))
    print(f"transcribe-aws: {len(names)} clips")


# ------------------------------------------------------------------- judge

def clip_texts() -> dict[str, dict[str, str]]:
    per = {e: json.loads((OUT / f"clips-{e}.json").read_text()) for e in ENGINES}
    return {n: {e: per[e].get(n, "") for e in ENGINES} for n in clip_names()}


def judge_prompt(title: str, versions: list[str]) -> str:
    body = "\n\n".join(f"[{chr(65 + k)}]\n{v.strip() or '(빈 출력)'}" for k, v in enumerate(versions))
    return f"""같은 회의 녹음의 30초 구간을 음성인식 엔진 4개가 각각 받아 적었습니다. 엔진 이름은 가렸고 순서는 무작위입니다.
오디오는 없습니다. 회의 주제: {title}

{body}

할 일:
1. 네 결과를 대조하고 문맥을 따져, 실제로 말했을 가능성이 가장 높은 내용을 한국어로 재구성하세요.
   - 여러 결과가 같으면 그쪽을 따르고, 뜻이 통하지 않는 말은 오인식으로 보세요.
   - AWS 서비스·인스턴스 이름 같은 영어 용어는 영어로 쓰세요.
   - 어느 결과에도 없는 말을 보태지 마세요. 구간 앞뒤가 잘린 말은 그대로 두세요.
2. 각 결과(A~D)를 재구성과 비교해 세세요.
   - wrong: 잘못 들은 어절 수 (다른 단어로 바뀐 것, 뜻이 통하지 않는 것)
   - missing: 재구성에는 있는데 빠뜨린 어절 수
   - extra: 재구성에 없는데 지어내거나 덧붙인 어절 수
   표기만 다르고 같은 말(띄어쓰기, 숫자 표기, 영어/한글 표기 차이)은 오류로 세지 마세요.

JSON 하나만 답하세요:
{{"reconstruction": "...", "errors": {{"A": {{"wrong": 0, "missing": 0, "extra": 0}}, "B": {{...}}, "C": {{...}}, "D": {{...}}}}}}"""


def judge() -> None:
    dest = OUT / "judge.json"
    done = json.loads(dest.read_text()) if dest.exists() else {}
    texts = clip_texts()
    metas = {p.parent.name: json.loads(p.read_text()) for p in OUT.glob("*/meta.json")}
    client = boto3.client("bedrock-runtime", region_name=REGION)

    def one(name: str):
        order = ENGINES[:]
        random.Random(name).shuffle(order)  # fixed per clip, so a rerun asks the same question
        meeting_id = name.rsplit("-", 1)[0]
        prompt = judge_prompt(metas[meeting_id]["title"], [texts[name][e] for e in order])
        for attempt in range(5):
            try:
                res = client.converse(
                    modelId=JUDGE_MODEL, messages=[{"role": "user", "content": [{"text": prompt}]}],
                    inferenceConfig={"maxTokens": 8000},
                    additionalModelRequestFields={"thinking": {"type": "adaptive"}, "output_config": {"effort": "medium"}})
                break
            except client.exceptions.ThrottlingException:
                time.sleep(2 ** attempt * 3)
        text = "".join(c.get("text", "") for c in res["output"]["message"]["content"])
        parsed = json.loads(text[text.index("{"): text.rindex("}") + 1])
        errors = {order[ord(k) - 65]: v for k, v in parsed["errors"].items()}
        assert set(errors) == set(ENGINES), (name, parsed["errors"].keys())
        return name, {"order": order, "reconstruction": parsed["reconstruction"], "errors": errors,
                      "usage": res.get("usage", {})}

    todo = [n for n in clip_names() if n not in done]
    with cf.ThreadPoolExecutor(max_workers=4) as pool:
        for name, r in pool.map(one, todo):
            done[name] = r
            dest.write_text(json.dumps(done, ensure_ascii=False))
    tin = sum(r["usage"].get("inputTokens", 0) for r in done.values())
    tout = sum(r["usage"].get("outputTokens", 0) for r in done.values())
    print(f"judged {len(done)} clips; tokens in={tin} out={tout}")


# ------------------------------------------------------------------- report

def lev(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


LOOP = re.compile(r"(.{6,40}?)\1{3,}", re.S)
LATIN = re.compile(r"[A-Za-z][A-Za-z0-9.\-]*[A-Za-z0-9]|[A-Za-z]")


def latin_terms(text: str) -> set[str]:
    return {t.lower() for t in LATIN.findall(text) if len(t) >= 2}


def report() -> None:
    metas = {p.parent.name: json.loads(p.read_text()) for p in sorted(OUT.glob("*/meta.json"))}
    L = ["# 우리 녹음 5개 — 음성인식 엔진 4개 비교", "",
         "실제 회의에는 정답 전사문이 없다. 그래서 CER 대신, 정답 없이 셀 수 있는 것과 Opus 블라인드 대조를 따로 적는다.", ""]
    L += ["## 회의", "", "| 회의 | 팀 | 길이 | 화자 |", "|---|---|---|---|"]
    for i, m in metas.items():
        L.append(f"| {m['title']} | {m['team']} | {m['durationMin']}분 | {m['speakers']} |")

    # ---- whole meetings
    L += ["", "## 1. 회의 전체 전사문", "",
          "글자 수는 띄어쓰기를 뺀 것. ‘중앙값 대비’는 같은 회의 네 엔진의 중앙값에 대한 비율 — 크게 낮으면 빠뜨린 말, 크게 높으면 반복·지어낸 말을 의심한다.",
          "영어 용어는 회의 노트에 영어로 나온 용어(2글자 이상) 중 그 엔진 전사문에 영어로 적힌 비율.", ""]
    head = "| 회의 | " + " | ".join(ENGINES) + " |"
    L += ["### 글자 수 (중앙값 대비)", "", head, "|---|" + "---|" * len(ENGINES)]
    totals = {e: {"terms_hit": 0, "terms": 0, "loops": 0} for e in ENGINES}
    term_rows, loop_rows = [], []
    for i, m in metas.items():
        txt = {e: (OUT / i / f"{e}.txt").read_text(encoding="utf-8") if (OUT / i / f"{e}.txt").exists() else "" for e in ENGINES}
        n = {e: len(re.sub(r"\s", "", t)) for e, t in txt.items()}
        med = statistics.median(n.values())
        L.append(f"| {m['title'][:22]} | " + " | ".join(f"{n[e]:,} ({n[e] / med:.2f})" for e in ENGINES) + " |")
        glossary = latin_terms(m["note"]) - {"aws"}
        hits = {e: len(glossary & latin_terms(txt[e])) for e in ENGINES}
        loops = {e: len(LOOP.findall(re.sub(r"\s", "", txt[e]))) for e in ENGINES}
        for e in ENGINES:
            totals[e]["terms_hit"] += hits[e]
            totals[e]["terms"] += len(glossary)
            totals[e]["loops"] += loops[e]
        term_rows.append(f"| {m['title'][:22]} ({len(glossary)}개) | " + " | ".join(f"{hits[e]}" for e in ENGINES) + " |")
        loop_rows.append(f"| {m['title'][:22]} | " + " | ".join(str(loops[e]) for e in ENGINES) + " |")
    L += ["", "### 노트의 영어 용어를 영어로 적은 개수", "", head, "|---|" + "---|" * len(ENGINES)] + term_rows
    L.append("| **합계** | " + " | ".join(f"**{totals[e]['terms_hit']}/{totals[e]['terms']}**" for e in ENGINES) + " |")
    L += ["", "### 같은 구절이 4번 넘게 연달아 반복된 곳 (환각 반복)", "", head, "|---|" + "---|" * len(ENGINES)] + loop_rows

    # ---- clips
    judged = json.loads((OUT / "judge.json").read_text())
    texts = clip_texts()
    names = sorted(judged)
    per = {e: [] for e in ENGINES}
    counts = {e: {"wrong": 0, "missing": 0, "extra": 0} for e in ENGINES}
    best = {e: 0 for e in ENGINES}
    for n in names:
        ref = bench.normalise(judged[n]["reconstruction"])
        errs = {}
        for e in ENGINES:
            hyp = bench.normalise(texts[n][e])
            per[e].append((lev(ref, hyp), len(ref)))
            c = judged[n]["errors"][e]
            for k in counts[e]:
                counts[e][k] += int(c.get(k, 0))
            errs[e] = sum(int(c.get(k, 0)) for k in ("wrong", "missing", "extra"))
        low = min(errs.values())
        for e in ENGINES:
            best[e] += errs[e] == low
    rng = random.Random(20261219)
    boots = [[rng.randrange(len(names)) for _ in names] for _ in range(4000)]

    def cer(e, pick):
        return 100 * sum(per[e][i][0] for i in pick) / max(1, sum(per[e][i][1] for i in pick))

    rows = sorted(ENGINES, key=lambda e: cer(e, range(len(names))))
    top = rows[0]
    L += ["", f"## 2. 같은 30초 구간 {len(names)}개 — Opus 블라인드 대조", "",
          "네 결과를 이름을 가리고 순서를 섞어 Opus에게 주고, 실제로 말했을 가능성이 가장 높은 내용을 재구성하게 한 뒤 각 결과의 오류를 세게 했다.",
          "Opus는 소리를 듣지 않는다 — 다른 엔진들과 얼마나 맞고 뜻이 통하는지를 잰 것이지 정확도가 아니다. 직접 들어 보려면 listen.html.", "",
          "| 순위 | 엔진 | 재구성 대비 CER | 95% 구간 | 1위와 차이(95% 구간) | 잘못 들음 | 빠뜨림 | 지어냄 | 가장 적게 틀린 구간 |",
          "|---|---|---|---|---|---|---|---|---|"]
    for rank, e in enumerate(rows, 1):
        own = sorted(cer(e, b) for b in boots)
        gap = sorted(cer(e, b) - cer(top, b) for b in boots)
        gap_txt = "—" if e == top else f"+{cer(e, range(len(names))) - cer(top, range(len(names))):.2f} ({gap[100]:+.2f} ~ {gap[3900]:+.2f})"
        c = counts[e]
        L.append(f"| {rank} | {e} | {cer(e, range(len(names))):.2f}% | {own[100]:.2f}~{own[3900]:.2f} | {gap_txt} | "
                 f"{c['wrong']} | {c['missing']} | {c['extra']} | {best[e]}/{len(names)} |")
    L += ["", "### 엔진끼리 얼마나 같게 적었나 (서로 간 CER, 낮을수록 비슷)", "", "| | " + " | ".join(ENGINES) + " |",
          "|---|" + "---|" * len(ENGINES)]
    for a in ENGINES:
        cells = []
        for b in ENGINES:
            if a == b:
                cells.append("—")
                continue
            ed = sum(lev(bench.normalise(texts[n][a]), bench.normalise(texts[n][b])) for n in names)
            ln = sum(len(bench.normalise(texts[n][a])) for n in names)
            cells.append(f"{100 * ed / max(1, ln):.1f}%")
        L.append(f"| {a} | " + " | ".join(cells) + " |")
    L += ["", "## 한계", "",
          "- 정답 전사문이 없다. 1의 숫자는 정확도가 아니라 이상 징후(빠뜨림·반복·영어 용어)이고, 2는 소리를 듣지 않은 판정자의 대조다.",
          "- 영어 용어 기준인 회의 노트는 지금 파이프라인(Nemotron 기준 + Transcribe 대조 + Opus 보정)이 만든 것이라, 두 엔진에 조금 유리할 수 있다.",
          "- 회의 전체에서 Transcribe·Nemotron은 운영 결과(Nemotron은 화자 분리 결합 모드), Qwen·Cohere는 이번에 240초 단위로 돌린 결과다. 구간 비교는 네 엔진이 같은 30초 음성을 받았고 Nemotron은 화자 분리 없이 돌렸다.",
          f"- 회의 {len(metas)}개, 구간 {len(names)}개. 구간이 겹치는 엔진끼리의 순위는 이것만으로 정할 수 없다."]
    (OUT / "REPORT.md").write_text("\n".join(L) + "\n", encoding="utf-8")

    # ---- listening sheet
    cards = []
    for n in names:
        mid = n.rsplit("-", 1)[0]
        start = json.loads((OUT / mid / "clips.json").read_text())
        st = next(c["startSec"] for c in start["clips"] if c["file"] == n)
        j = judged[n]
        versions = "".join(f"<div class=v><b>{chr(65 + k)}</b> {html.escape(texts[n][e]) or '<i>(빈 출력)</i>'}</div>"
                           for k, e in enumerate(j["order"]))
        reveal = "".join(f"<li><b>{chr(65 + k)}</b> = {e} — 잘못 {j['errors'][e].get('wrong', 0)}, 빠뜨림 {j['errors'][e].get('missing', 0)}, "
                         f"지어냄 {j['errors'][e].get('extra', 0)}</li>" for k, e in enumerate(j["order"]))
        cards.append(f"<section><h3>{html.escape(metas[mid]['title'])} · {int(st // 60)}:{int(st % 60):02d}</h3>"
                     f"<audio controls preload=none src='clips/{n}'></audio>{versions}"
                     f"<details><summary>엔진 이름과 Opus 판정 보기</summary><p class=r>Opus 재구성: {html.escape(j['reconstruction'])}</p>"
                     f"<ul>{reveal}</ul></details></section>")
    (OUT / "listen.html").write_text(
        "<!doctype html><meta charset=utf-8><title>음성인식 비교 — 듣고 확인</title><style>"
        "body{font:15px/1.6 -apple-system,'Apple SD Gothic Neo',sans-serif;max-width:900px;margin:24px auto;padding:0 16px;background:#0d0f13;color:#e8eaee}"
        "section{border:1px solid #292f3a;border-radius:10px;padding:12px 16px;margin:14px 0;background:#16191f}"
        "h3{margin:0 0 8px;font-size:14px;color:#b4bcc9}audio{width:100%;margin-bottom:8px}.v{padding:4px 0;border-top:1px solid #252a34}"
        ".v b{display:inline-block;width:22px;color:#5b95ff}.r{color:#b4bcc9}summary{cursor:pointer;color:#5b95ff;margin-top:6px}</style>"
        "<h1>음성인식 비교 — 듣고 확인</h1><p>각 구간을 들어 보고 A~D 중 맞는 것을 고른 뒤, ‘엔진 이름 보기’를 여세요.</p>"
        + "".join(cards), encoding="utf-8")
    print("\n".join(L))


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "server":
        server(sys.argv[2:])
    elif cmd == "fetch":
        fetch(sys.argv[2:])
    elif cmd == "clips-transcribe":
        clips_transcribe()
    elif cmd == "judge":
        judge()
    elif cmd == "report":
        report()
    else:
        sys.exit(__doc__)
