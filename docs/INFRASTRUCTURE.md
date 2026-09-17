# 인프라 구성 가이드

`npm run deploy` 하나로 Transcribe 기반 파이프라인이 완전히 동작한다. 이 문서는 그 위에
**정밀 전사용 GPU 서버**를 올리는 방법과, 그 과정에서 실제로 부딪힌 실패들을 정리한다.

실패 목록을 남기는 이유는 하나다 — 이 구성을 다시 만들 때 같은 곳에서 멈추지 않도록 하기
위해서다. 대부분은 문서만 읽고는 예측할 수 없고, 로그를 보고서야 알 수 있었다.

---

## 1. 왜 GPU 서버가 필요한가

Qwen3-ASR-1.7B는 GPU가 필요하다. CPU 경로를 시도했지만 `qwen-asr`와 `transformers` 패키지의
API가 서로 맞지 않아 실패했다(오디오 전달 방식 불일치). macOS에서는 MLX로 잘 돌아가지만
MLX는 Apple 전용이라 EC2에서 쓸 수 없다.

참고로 CPU 성능 자체는 부족하지 않다. Whisper large-v3를 `faster-whisper` int8로 재보니
**1.1× 실시간**(60초 오디오 → 54초)이었다. 전사는 배치 작업이라 이 정도면 충분하다. 문제는
속도가 아니라 Qwen을 CPU에서 실행할 경로가 현재 없다는 점이다.

---

## 2. 인스턴스 선택

`g5.xlarge`를 쓴다.

| 타입 | vCPU | RAM | GPU | VRAM | $/시간 |
|---|---|---|---|---|---|
| **g5.xlarge** | 4 | 16GB | A10G ×1 | 22GB | **1.006** |
| g5.2xlarge | 8 | 32GB | A10G ×1 | 22GB | 1.212 |
| g5.4xlarge | 16 | 64GB | A10G ×1 | 22GB | 1.624 |
| g5.8xlarge | 32 | 128GB | A10G ×1 | 22GB | 2.448 |
| g5.12xlarge | 48 | 192GB | A10G ×4 | 89GB | 5.672 |

**`xlarge`부터 `8xlarge`까지 GPU가 똑같이 A10G 1장(22GB)이다.** 커지는 건 CPU와 RAM뿐이다.
Qwen3-ASR은 VRAM 약 5GB만 쓰므로 더 큰 걸 사면 GPU는 그대로인데 돈만 더 낸다. GPU가 늘어나는
건 `12xlarge` 이상이지만 모델 하나를 순차로 돌리는 우리 용도에는 의미가 없다.

`large`는 존재하지 않는다 — `xlarge`가 가장 작은 크기다.

**온디맨드를 쓴다.** 스팟이 약 40% 싸지만($0.54~0.60 관측), 전사 중 중단되면 리퍼의 70분
데드라인까지 기다린 뒤에야 폴백한다. 워커 한 번이 8~15분인데 그 지연을 감수할 만큼의 절약이
아니다.

---

## 3. AMI와 서브넷

GPU 드라이버가 미리 깔린 AMI를 쓴다:

```bash
aws ec2 describe-images --region us-east-1 --owners amazon \
  --filters "Name=name,Values=Deep Learning Base OSS Nvidia Driver GPU AMI (Ubuntu 22.04)*" \
            "Name=state,Values=available" \
  --query 'reverse(sort_by(Images,&CreationDate))[0].[ImageId,Name]' --output text
```

기본 VPC의 퍼블릭 서브넷이면 된다. 인터넷 접근이 필요하다(모델·패키지 다운로드).

```bash
aws ec2 describe-subnets --region us-east-1 \
  --filters "Name=default-for-az,Values=true" \
  --query 'Subnets[0].[SubnetId,AvailabilityZone]' --output text
```

---

## 4. 서버 만들기

인스턴스 프로파일은 스택이 이미 만들어 둔다(`QwenWorkerProfile`). 필요한 권한은 세 가지뿐이다
— 오디오 읽기, 전사문 쓰기, SSM 등록.

```bash
PROFILE=$(aws cloudformation describe-stack-resources --stack-name MeetingSttStack \
  --region us-east-1 --query \
  "StackResources[?LogicalResourceId=='QwenWorkerProfile'].PhysicalResourceId" --output text)

aws ec2 run-instances --region us-east-1 \
  --image-id <위에서 찾은 AMI> \
  --instance-type g5.xlarge \
  --subnet-id <서브넷> \
  --iam-instance-profile Name=$PROFILE \
  --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=120,VolumeType=gp3}' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=meeting-stt-qwen-server}]' \
  --query 'Instances[0].InstanceId' --output text
```

**태그 `Name=meeting-stt-qwen-server`가 중요하다.** `RefineFn`이 이 태그로 서버를 찾고, IAM
정책도 이 태그로 `ssm:SendCommand` 대상을 제한한다. 태그가 다르면 아무 일도 일어나지 않고
(조용히 Transcribe만으로 폴백) 파이프라인은 계속 동작한다.

**디스크는 120GB 이상.** 기본 45GB로는 vLLM(수 GB)과 모델 캐시(4.4GB), 회의별 WAV(59분 =
약 44MB)를 담기에 빡빡하다.

### 서버 안에서 한 번만 설치

SSM으로 접속한다(SSH 키·인바운드 포트 불필요):

```bash
aws ssm start-session --target <인스턴스ID> --region us-east-1
```

```bash
sudo -i

# apt 락 대기 — cloud-init 이 부팅 직후 자기 apt 를 돌린다
for _ in $(seq 1 60); do
  fuser /var/lib/apt/lists/lock /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || break
  sleep 5
done
DEBIAN_FRONTEND=noninteractive apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
  ffmpeg python3-venv ninja-build build-essential

python3 -m venv /opt/qwen
/opt/qwen/bin/pip install -q --upgrade pip
/opt/qwen/bin/pip install -q qwen-asr vllm    # 4~8분

mkdir -p /opt/work
```

전사 스크립트를 `/opt/qwen/run.py`에 만든다:

```python
import subprocess, sys, os, math
from qwen_asr import Qwen3ASRModel

SRC, DEST = sys.argv[1], sys.argv[2]
# 인코더 캐시가 8192 토큰(약 5분)이라 23분 오디오는 15571 토큰으로 거부된다.
# 라이브러리가 긴 입력을 스스로 나누지 않으므로 여기서 자른다.
CHUNK_SEC = 240

dur = float(subprocess.run(
    ["ffprobe","-v","error","-show_entries","format=duration","-of","csv=p=0",SRC],
    capture_output=True, text=True, check=True).stdout.strip())
n = max(1, math.ceil(dur / CHUNK_SEC))
print(f"duration={dur:.0f}s chunks={n}", flush=True)

# 청크는 입력 파일과 같은 디렉터리에 — 동시 실행 시 서로 덮어쓰지 않도록
outdir = os.path.dirname(os.path.abspath(SRC))
parts = []
for i in range(n):
    p = os.path.join(outdir, f"chunk{i:03d}.wav")
    subprocess.run(["ffmpeg","-nostdin","-v","error","-y","-i",SRC,
                    "-ss",str(i*CHUNK_SEC),"-t",str(CHUNK_SEC),
                    "-ar","16000","-ac","1","-c:a","pcm_s16le",p], check=True)
    parts.append(p)

# LLM() 이 vLLM 생성자다. from_pretrained() 는 Transformers 용이고 backend 인자를 거부한다.
model = Qwen3ASRModel.LLM(model="Qwen/Qwen3-ASR-1.7B", gpu_memory_utilization=0.75)

texts = []
for i, p in enumerate(parts):
    r = model.transcribe(p, language="Korean")   # "ko" 는 거부된다
    t = r[0] if isinstance(r,(list,tuple)) else r
    t = t if isinstance(t,str) else getattr(t,"text",str(t))
    texts.append(t.strip())
    print(f"chunk {i+1}/{n} -> {len(t)} chars", flush=True)

with open(DEST,"w",encoding="utf-8") as f:
    f.write("\n".join(x for x in texts if x))
print(f"done total={sum(len(x) for x in texts)} chars", flush=True)
```

### 첫 실행으로 모델 미리 받아두기

```bash
# 아무 오디오로 한 번 돌려 모델(4.4GB)과 CUDA 커널 컴파일 캐시를 만든다
ffmpeg -nostdin -v error -y -f lavfi -i "sine=frequency=440:duration=10" \
  -ar 16000 -ac 1 /opt/work/warmup.wav
/opt/qwen/bin/python /opt/qwen/run.py /opt/work/warmup.wav /opt/work/warmup.txt
```

이 한 번이 이후 모든 회의의 준비 시간을 없앤다. 모델 다운로드 41초 + 로드 43초 + `torch.compile`
51초가 여기서 끝난다.

### 자동 업데이트 끄기

```bash
systemctl disable --now unattended-upgrades
```

`apt-get install build-essential`이 재부팅을 유발해 전사 중이던 프로세스가 사라진 적이 있다.
`/var/log/cloud-init-output.log`에 `Up 9.41 seconds`가 찍혀 있어 알아냈다.

### 스택에 연결

```bash
export QWEN_SERVER_TAG=meeting-stt-qwen-server   # 기본값이라 생략 가능
npm run deploy
```

`RefineFn`은 이 태그로 `running` 상태 인스턴스를 찾는다. 없으면 경고만 남기고 Transcribe
전사문으로 노트를 만든다.

---

## 5. 운영

### 시작·정지

```bash
IID=$(aws ec2 describe-instances --region us-east-1 \
  --filters "Name=tag:Name,Values=meeting-stt-qwen-server" \
  --query 'Reservations[].Instances[].InstanceId' --output text)

aws ec2 stop-instances  --instance-ids $IID --region us-east-1
aws ec2 start-instances --instance-ids $IID --region us-east-1
```

정지 중에는 EBS 비용만 든다(120GB gp3 ≈ 월 $10). 설치와 모델 캐시는 그대로 남는다.

### 진행 상황 보기

```bash
aws ssm send-command --instance-ids $IID --region us-east-1 \
  --document-name AWS-RunShellScript \
  --parameters 'commands=["for d in /opt/work/*/; do echo \"$(basename $d): $(tail -1 $d/run.log)\"; done","nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader"]' \
  --query 'Command.CommandId' --output text
# 15초 후
aws ssm get-command-invocation --command-id <ID> --instance-id $IID --region us-east-1 \
  --query StandardOutputContent --output text
```

실패한 회의의 로그는 S3에도 올라간다: `qwen-transcripts/<meetingId>.log`.

### 멈춘 미팅

`REFINING`에서 70분이 지나면 리퍼가 Transcribe 전사문만으로 노트를 만들고 넘긴다. 즉시
처리하려면:

```bash
aws lambda invoke --function-name <RefineFn> --region us-east-1 \
  --payload "$(printf '{"meetingId":"%s"}' <ID> | base64)" /tmp/out.json
```

---

## 6. 겪은 실패들

### GPU 워커 — 순서대로 하나씩 드러났다

로그를 종료 시점에만 S3에 올리도록 만든 것이 가장 큰 실수였다. 실행 중에는 어느 단계인지 볼
수 없어서 매번 "죽을 때까지 기다린 뒤 사후 부검"을 반복했고, 각 확인에 8~20분이 걸렸다.
주기적으로 로그를 올렸다면 한 번의 실행에서 네 오류를 다 봤을 것이다.

| 증상 | 원인 | 해결 |
|---|---|---|
| `exit 12`, 1분 만에 종료 | cloud-init이 apt 락을 잡고 있어 `apt-get install`이 즉시 실패 | 락 해제 대기 루프 |
| `ensurepip is not available` | DLAMI에 `python3-venv` 없음 | apt 목록에 추가 |
| `__init__() got an unexpected keyword argument 'backend'` | `from_pretrained(backend="vllm")`는 존재하지 않는 API | `Qwen3ASRModel.LLM(model=...)` |
| `FileNotFoundError: 'ninja'` (모델 로드 **성공 후**) | vLLM이 엔진 시작 시 CUDA 커널을 컴파일 | `ninja-build`, `build-essential` |
| `Unsupported language: Ko` | 언어 이름을 전체 단어로 받는다 | `"ko"` → `"Korean"` |
| `exceeds the pre-allocated encoder cache size 8192` | 23분 오디오 = 15571 토큰, 라이브러리가 스스로 안 나눔 | 4분 단위 청킹 |
| 전사 중 오디오 파일이 사라짐 | systemd가 `/tmp`를 청소 | `/opt/work` 사용 |
| `bash: wen/bin/python: No such file` | `ffmpeg`가 stdin(=파이프로 들어온 스크립트)을 읽어 다음 줄 앞부분을 먹음 | `-nostdin` + 스크립트를 파일로 실행 |
| `Illegal option -o pipefail` | SSM `AWS-RunShellScript`는 `sh`로 실행 | base64로 감싸 `bash`에 전달 |
| 재부팅으로 프로세스 소멸 | `apt-get install`이 unattended-upgrades를 깨움 | 서비스 비활성 |

### 동시 실행 — 파일 경로를 공유해서 서로 덮어썼다

회의 4개를 몇 초 안에 올렸더니 넷이 한 GPU에서 동시에 돌았다. 모든 실행이 같은 경로를 썼다:

```
/opt/work/audio.wav     ← 4개가 서로 덮어씀
/opt/work/out.txt
/opt/qwen-job.sh        ← SSM 명령 스크립트까지 공유
```

증거는 로그에 그대로 남았다 — A 미팅의 로그 안에 B 미팅의 다운로드 기록이 있었고, 두 번째로
시작한 vLLM은 첫 번째가 GPU 메모리를 잡고 있어 `Engine core initialization failed`로 죽었다.

더 고약한 변종도 있었다. 같은 녹음을 두 번 올렸을 때 **두 번째 미팅의 전사문이 첫 번째 키로
업로드**돼 두 번째가 영구히 `REFINING`에 갇혔다. `/opt/qwen-job.sh`가 고정 경로라, 두 번째
요청이 GPU 잠금을 기다리는 동안 그 파일을 덮어써서 첫 번째 셸이 두 번째의 스크립트를 실행한
것이다.

**해결**: 미팅별 디렉터리(`/opt/work/<meetingId>/`), 미팅별 스크립트 파일
(`/opt/work/job-<meetingId>.sh`), 그리고 `flock`으로 GPU를 한 번에 하나만 쓰게 했다. 동시에
올려도 실패하지 않고 줄을 선다.

### 보정이 회의의 96%를 조용히 버렸다

전사문 전체를 다시 쓰면서 노트까지 한 번에 요청했다. 59분 회의는 전사문만 약 25k 토큰이라
16k 한도를 넘고, 응답이 잘렸다. 그런데 코드가 "잘린 것이라도 살리자"고 되어 있어서
**24,590자가 860자로 줄고 노트가 앞 3분만 보고 작성됐다.** 로그에는 `Reconcile truncated;
keeping 1 parsed turns`가 남아 있었다.

**해결**: 전사문 보정과 노트 생성을 두 번의 호출로 분리하고, 보정은 6,000자 단위 윈도우로
나눠 처리한다. 윈도우 하나가 실패하면 그 구간은 원본 Transcribe 턴을 그대로 남긴다. 재측정
결과 24,803자(101% 보존), 마지막 턴 58분으로 끝까지 살아 있었다.

윈도우를 전부 병렬로 던졌다가 4개가 함께 `ServiceUnavailableException`으로 재시도 예산을
소진한 적도 있다. 지금은 2개씩 처리한다.

### 그 외

| 문제 | 원인 | 해결 |
|---|---|---|
| CloudFormation 순환 참조 | ApiFn ↔ Distribution ↔ Cognito | Parameter Store로 끊음(synth 시점에 이름 고정) |
| Function URL 403 | `lambda:InvokeFunctionUrl`만으로 부족 | `lambda:InvokeFunction` 권한 추가 |
| Sonnet이 요청을 거부 | `temperature`가 더 이상 허용되지 않음 | 파라미터 제거 |
| 노트가 문장 중간에서 끝남 | 4096 토큰 한도, 잘려도 완성된 것처럼 보였다 | 16k로 올리고 truncation을 오류로 취급 |
| 성공적으로 재시도한 뒤에도 실패 사유가 남음 | `updateMeeting`이 undefined를 무시 | `REMOVE` 절 사용 |
| 전사 후 미팅이 목록에서 사라짐 | `ingest.ts`가 GSI 키에 팀 대신 owner를 넣음(둘 다 문자열이라 타입 검사를 통과) | 키 수정 + 복구 스크립트 |
| 노트 첫 저장 시 "Internal error" | API가 `notes/*`를 읽을 수만 있고 쓸 수 없었음 | IAM에 write 추가 |
| IndexedDB "object stores was not found" | 복구 코드가 버전 없이 `indexedDB.open()` 해서 스토어 0개 DB를 만들고, 본 코드가 v1로 열어 업그레이드가 안 뜸 | 버전 2 + 스토어 없으면 재생성 |
| 전사 중 열어둔 노트가 8초마다 깜빡임 | `useEffect` 의존성에 객체·배열이 있어 폴링마다 새 참조로 판정 → 노트를 지우고 재요청 | 값 기준 문자열 키 + 목록 갱신 시 객체 신원 유지 + `memo` |

### 놓쳤던 보안 문제 두 건

파이프라인 문제는 아니지만 같은 성격의 기록으로 남긴다.

**팀에서 제외해도 30초간 접근이 유지됐다.** `liveTeams()`에 30초 캐시를 두었는데, 그 함수가
"새로 들어간 팀을 보여주기"용이면서 동시에 접근 권한 판정에도 쓰이고 있었다. 제외된 사용자가
캐시 만료 전까지 그 팀 미팅의 읽기·수정·**삭제** 권한을 그대로 유지했다. 40/40 재현됐고,
검증 중 실제 미팅 레코드가 삭제됐다(PITR로 복원). 캐시를 제거해 해결했다.

**남의 "나만 보기" 노트를 볼 수 있었다.** "나만 보기"는 팀 ID를 `personal-<Cognito sub>`로
만드는데, sub는 API 응답에 그대로 나온다. 그리고 팀 판정이 `team-` 으로 시작하는 그룹 이름을
그대로 인정했다. 그래서 `team-personal-<남의 sub>` 라는 이름의 그룹을 만들어 들어가면 남의
개인 노트를 읽고·수정하고·지울 수 있었다. API에는 `personal-` 팀 생성을 막는 검사가 있었지만
콘솔·CLI로는 그룹을 만들 수 있어 우회됐다 — 검사가 잘못된 위치에 있었다. 그룹 이름이 팀으로
변환되는 모든 지점에서 걸러내도록 고쳤고, 회귀 검사를
`scripts/verify-team-isolation.sh`에 추가했다.

---

## 7. GPU 없이 쓰기

`QWEN_SERVER_TAG`를 빈 값으로 배포하거나 서버를 정지해 두면 정밀 전사 단계를 건너뛴다.

```bash
QWEN_SERVER_TAG= npm run deploy
```

이 경우 Transcribe 전사문만으로 노트를 만든다. 보정 효과(영어 용어 복원, 표기 통일)는
없어지지만 파이프라인은 완전히 동작하고, 공개셋 CER 기준으로 Transcribe는 4.34%로 2위다.
