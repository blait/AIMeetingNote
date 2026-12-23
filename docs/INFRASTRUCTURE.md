# 인프라 구성 가이드

`npm run deploy` 하나로 Transcribe 기반 파이프라인과 AI 에이전트 연결(MCP)이 완전히 동작한다.
이 문서는 그 위에 **정밀 전사용 GPU 서버**를 올리는 방법과, 그 과정에서 실제로 부딪힌 실패들을
정리한다. MCP 쪽 구조와 시행착오는 [9장](#9-ai-에이전트-연결-mcp--lambda-web-function)에 있다.

실패 목록을 남기는 이유는 하나다 — 이 구성을 다시 만들 때 같은 곳에서 멈추지 않도록 하기
위해서다. 대부분은 문서만 읽고는 예측할 수 없고, 로그를 보고서야 알 수 있었다.

---

## 1. 왜 GPU 서버가 필요한가

정밀 전사 엔진은 **Cohere Transcribe 2.0**(2B, Apache 2.0)이다. 단어와 단어별 시각(시작·끝)을 내고,
화자는 나누지 못한다. transformers로 GPU에서 돌고, 실측으로 7·21·42분 회의가 모델을 불러오는 시간까지
33·29·39초 걸렸다(`gpu.lock` 대기는 빼고).

Transcribe는 그대로 먼저 돈다. 화자는 Transcribe가 나눈 것을 쓴다 — SummarizeFn이 Cohere 단어마다 그
시각에 말하던 Transcribe 화자를 붙인다. 그다음 모델(Opus 5.5)이 Transcribe 전사문과 대조해 단어와 화자를
고치고, 화자마다 고객 쪽·AWS 쪽을 판정한다. Transcribe는 GPU 단계가 실패하거나 꺼져 있을 때의 폴백이기도 하다.

이전 엔진은 Qwen3-ASR-1.7B(vLLM, ~2026-10), 그다음 NVIDIA **Nemotron 3.5 ASR** + **Nemotron 3
Diarization** 결합 파이프라인(~2026-12)이었다. Nemotron은 지금도 `/opt/nemo-speech`에 설치돼 있어
`GPU_ENGINE=nemotron npm run deploy`로 되돌릴 수 있다. 엔진들을 같은 한국어 데이터와 우리 회의로 잰 결과는
README의 측정 결과에 있다.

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
NVIDIA 결합 파이프라인은 VRAM 약 4.7GB만 쓰므로 더 큰 걸 사면 GPU는 그대로인데 돈만 더 낸다. GPU가 늘어나는
건 `12xlarge` 이상이지만 모델 하나를 순차로 돌리는 우리 용도에는 의미가 없다.

`large`는 존재하지 않는다 — `xlarge`가 가장 작은 크기다.

**온디맨드를 쓴다.** 스팟이 약 40% 싸지만($0.54~0.60 관측), 전사 중 중단되면 리퍼의 70분
데드라인까지 기다린 뒤에야 폴백한다. 워커 한 번이 3~7분인데 그 지연을 감수할 만큼의 절약이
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
  --block-device-mappings 'DeviceName=/dev/sda1,Ebs={VolumeSize=150,VolumeType=gp3}' \
  --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=meeting-stt-qwen-server}]' \
  --query 'Instances[0].InstanceId' --output text
```

**태그 `Name=meeting-stt-qwen-server`가 중요하다.** `RefineFn`이 이 태그로 서버를 찾고, IAM
정책도 이 태그로 `ssm:SendCommand` 대상을 제한한다. 태그가 다르면 아무 일도 일어나지 않고
(조용히 Transcribe만으로 폴백) 파이프라인은 계속 동작한다.

**디스크는 150GB.** 75GB로 만든 서버가 96%까지 찼다. DLAMI에 CUDA 툴킷이 네 벌(12.8 /
12.9 / 13.0 / 13.2, 합계 41GB) 들어 있고, 여기에 NeMo 환경 6.1GB와 모델 2.5GB가 더해진다.
이전 엔진(vLLM 환경 9.7GB + 모델 4.4GB)도 되돌릴 때를 위해 남겨 두었다. gp3 볼륨은 운영 중에
늘릴 수 있다(`aws ec2 modify-volume` → `growpart` → `resize2fs`, 재부팅 없음).

### 인터넷 없이 AWS에 닿게 하기 (VPC 엔드포인트)

**이 계정은 VPC 퍼블릭 액세스 차단(`block-ingress`)이 켜져 있다.** 2026-12-22 03:02(KST)에 Amazon 보안
자동화가 켰다. 이 설정에서는 NAT 게이트웨이를 거치지 않고 인터넷 게이트웨이로 나가는 서버가 응답을 받지
못한다. 서버의 SSM 에이전트가 끊기고, RefineFn이 보낸 명령은 `Undeliverable`로 실패한다. 그래서 서버가
쓰는 AWS 서비스는 VPC 안의 통로로 닿게 한다.

| 통로 | 종류 | 쓰는 곳 |
|---|---|---|
| `com.amazonaws.us-east-1.ssm` | 인터페이스, 프라이빗 DNS | SSM 등록, 명령 받기 |
| `com.amazonaws.us-east-1.ssmmessages` | 인터페이스, 프라이빗 DNS | 명령 채널, 세션 |
| `com.amazonaws.us-east-1.s3` | 게이트웨이(기본 라우트 테이블) | 오디오 읽기, 전사문 쓰기 |

`ec2messages`는 만들지 않았다. us-east-1처럼 2024년 이전 리전에서는 SSM 에이전트 3.3.40 이상이면
`ssmmessages`만으로 된다.

```bash
VPC=<서버의 VPC>; SUBNET=<서버의 서브넷>
CIDR=$(aws ec2 describe-vpcs --vpc-ids $VPC --query 'Vpcs[0].CidrBlock' --output text)
RT=$(aws ec2 describe-route-tables --filters Name=vpc-id,Values=$VPC Name=association.main,Values=true \
  --query 'RouteTables[0].RouteTableId' --output text)
SG=$(aws ec2 create-security-group --group-name meeting-stt-gpu-endpoints --vpc-id $VPC \
  --description "HTTPS from the VPC to the SSM interface endpoints" --query GroupId --output text)
aws ec2 authorize-security-group-ingress --group-id $SG --protocol tcp --port 443 --cidr $CIDR
for S in ssm ssmmessages; do
  aws ec2 create-vpc-endpoint --vpc-endpoint-type Interface --vpc-id $VPC \
    --service-name com.amazonaws.us-east-1.$S --subnet-ids $SUBNET --security-group-ids $SG --private-dns-enabled
done
aws ec2 create-vpc-endpoint --vpc-endpoint-type Gateway --vpc-id $VPC \
  --service-name com.amazonaws.us-east-1.s3 --route-table-ids $RT
```

- **비용:** 인터페이스 2개 × $0.01/시간 ≈ 월 $15, 처리 데이터 GB당 $0.01(us-east-1 표시 가격). 게이트웨이는 무료.
- **같은 VPC의 다른 서버도 이 통로를 쓴다.** 프라이빗 DNS는 VPC 전체에 적용되므로, 기본 VPC에 만들면
  그 VPC의 모든 서버가 SSM·S3에 이 통로로 닿는다. 보안 그룹을 VPC 대역의 443으로 연 것은 그래서다.
- **서버는 여전히 인터넷에 나가지 못한다.** 전사 작업은 오프라인(`HF_HUB_OFFLINE=1`)이라 상관없지만
  `apt`, Hugging Face 모델 받기, `uv pip install`은 안 된다. 아래 설치를 다시 해야 하면 그동안만 NAT
  게이트웨이를 거치게 해야 한다. 새 커널도 들어오지 않으니 드라이버가 사라질 일도 줄었다.
- 연결이 살아났는지는 `aws ssm describe-instance-information`의 `PingStatus`가 `Online`인지로 본다.
  이번에는 통로가 준비되고 약 9분 뒤에 다시 붙었다.

### 서버 안에서 한 번만 설치

지금 엔진인 Cohere는 아래 공통 준비(apt, uv, `/opt/work`) 뒤에 [7절 끝](#cohere-transcribe-20-지금-파이프라인-엔진)
순서대로 설치한다. NeMo(Nemotron)는 `GPU_ENGINE=nemotron`으로 되돌릴 때만 필요하다 — 지금 서버에는 둘 다 있다.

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
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq ffmpeg libsndfile1 git

# NeMo 는 Python 3.11 이상이 필요하고 서버 기본은 3.10 이다. uv 가 3.13 을 따로 받아 쓴다.
curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh
git clone --depth 1 https://github.com/NVIDIA-NeMo/Speech.git /opt/nemo-speech   # 검증한 커밋: a3afbd9
cd /opt/nemo-speech
# 드라이버 595 는 CUDA 13 을 지원하므로 cu13. 1분 남짓, 6.1GB
UV_CACHE_DIR=/opt/uv-cache uv sync --python 3.13 --extra asr --extra cu13 --no-dev
rm -rf /opt/uv-cache

mkdir -p /opt/nemotron /opt/work
```

전사 스크립트는 저장소의 `gpu/nemotron_run.py`다. 서버의 `/opt/nemotron/run.py`로 보낸다
(로컬에서):

```bash
B64=$(base64 < gpu/nemotron_run.py | tr -d '\n')
aws ssm send-command --instance-ids <인스턴스ID> --region us-east-1 \
  --document-name AWS-RunShellScript \
  --parameters "commands=[\"echo $B64 | base64 -d > /opt/nemotron/run.py\"]"
```

### 모델 미리 받아두기

**반드시 해야 한다.** `run.py`는 오프라인(`HF_HUB_OFFLINE=1`)으로 돈다 — Hugging Face 장애가
회의를 실패시키지 않게 하고, 실행마다 새 버전을 확인하는 시간도 없앤다. 그래서 모델이 캐시에
없으면 실패한다. 두 모델 모두 Hugging Face 토큰 없이 받아진다.

```bash
# 런타임과 같은 경로로 받아야 캐시 구성이 같다. 1분 남짓, 2.5GB
/opt/nemo-speech/.venv/bin/python -c "
from nemo.collections.asr.models import ASRModel, SortformerEncLabelModel
ASRModel.from_pretrained('nvidia/nemotron-3.5-asr-streaming-0.6b')
SortformerEncLabelModel.from_pretrained('nvidia/Nemotron-3-Diarization')"
```

`huggingface_hub.snapshot_download`로 받으면 저장소의 데모 영상까지 받아 캐시가 6GB로 커진다.

<details>
<summary>이전 엔진: Qwen3-ASR (vLLM) 설치 — 되돌릴 때만 필요</summary>

```bash
apt-get install -y -qq python3-venv ninja-build build-essential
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

모델과 CUDA 커널 컴파일 캐시를 미리 만든다:

```bash
# 아무 오디오로 한 번 돌려 모델(4.4GB)과 CUDA 커널 컴파일 캐시를 만든다
ffmpeg -nostdin -v error -y -f lavfi -i "sine=frequency=440:duration=10" \
  -ar 16000 -ac 1 /opt/work/warmup.wav
/opt/qwen/bin/python /opt/qwen/run.py /opt/work/warmup.wav /opt/work/warmup.txt
```

이 한 번이 이후 모든 회의의 준비 시간을 없앤다. 모델 다운로드 41초 + 로드 43초 + `torch.compile`
51초가 여기서 끝난다.

되돌리려면 NVIDIA로 바꾼 커밋을 `git revert` 하고 배포한다. 이 환경(`/opt/qwen`)과 모델
캐시는 서버에 그대로 남아 있다. 교체 전에 Qwen으로 처리된 회의는 지금도 노트를 다시 만들 때
Qwen 전사문으로 보정된다.

</details>

### 커널 업데이트를 견디게 하기

**이 단계를 빠뜨리면 몇 주 뒤 GPU가 조용히 사라진다.** 실제로 13일 동안 그랬다(아래
[13일간 꺼져 있던 정밀 전사](#13일간-꺼져-있던-정밀-전사)).

```bash
# 1) 커널 메타 패키지의 hold 를 풀어, 새 커널이 올 때 헤더도 함께 오게 한다
apt-mark unhold linux-aws linux-image-aws linux-headers-aws
DEBIAN_FRONTEND=noninteractive apt-get install -y \
  linux-aws linux-image-aws linux-headers-aws "linux-headers-$(uname -r)"

# 2) 쓰지 않는 EFA DKMS 모듈 제거. g5.xlarge 는 EFA 를 지원하지 않고, 새 커널에서 이 모듈
#    빌드가 실패하면 헤더 패키지 설정이 중단돼 이후 모든 apt 작업이 막힌다
for m in $(dkms status | awk -F'[/,]' '/^efa/ {print $1"/"$2}' | sort -u); do
  dkms remove "$m" --all
done

# 3) 부팅 때 드라이버가 없으면 스스로 다시 빌드하는 유닛 (2차 방어)
cat > /usr/local/sbin/nvidia-heal <<'H'
#!/bin/bash
set -u
nvidia-smi -L >/dev/null 2>&1 && exit 0
K=$(uname -r)
for _ in $(seq 1 120); do fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 || break; sleep 5; done
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "linux-headers-$K"
V=$(dkms status nvidia | sed -n 's#^nvidia/\([^,]*\),.*#\1#p' | head -1)
dkms install "nvidia/$V" -k "$K" && modprobe nvidia && modprobe nvidia_uvm
nvidia-smi -L
H
chmod 755 /usr/local/sbin/nvidia-heal
cat > /etc/systemd/system/nvidia-heal.service <<'U'
[Unit]
Description=Rebuild the NVIDIA kernel module if the running kernel lacks it
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nvidia-heal
TimeoutStartSec=1800

[Install]
WantedBy=multi-user.target
U
systemctl daemon-reload && systemctl enable nvidia-heal.service
```

왜 필요한가. 커널은 두 경로로 바뀐다:

- **설치** — Ubuntu의 `apt-daily-upgrade.timer`가 매일 `unattended-upgrade`를 돌려 보안
  업데이트를 설치한다. DLAMI는 `linux-aws`·`linux-image-aws`·`linux-headers-aws`를 hold 해
  두었지만 `linux-modules-extra-aws`는 빠뜨렸고, 이 패키지가 올라가면서 새 커널 이미지를
  끌고 들어왔다. 헤더는 hold 때문에 따라오지 않았다.
- **재부팅** — 계정의 패치 정책(`AWS-RunPatchBaseline`, `RebootIfNeeded`)이 7일마다(지금은
  월요일 17:00 KST 무렵) 모든 인스턴스를 패치하고 필요하면 재부팅한다. 계정 단위 보안
  통제이므로 끄지 말고 견디게 만든다.

새 커널로 부팅했는데 헤더가 없으면 DKMS가 NVIDIA 모듈을 빌드하지 못한다. `nvidia-smi`가
실패하고 vLLM은 `RuntimeError: Device string must not be empty`로 죽는다.

이 문서의 이전 판은 `systemctl disable --now unattended-upgrades`를 권했는데 **효과가 없다.**
그 서비스는 종료 시점 훅일 뿐이고 실제 업그레이드는 위의 타이머가 돌린다. 이전 판에 쓴 원인
("`apt-get install build-essential`이 재부팅을 유발")도 틀렸다. 서버를 만든 지 9분 만의 재부팅은
패치 정책으로 보인다 — SSM 에이전트 로그에 첫 부팅 직후 `AWS-RunPatchBaseline` 실행이 남아
있고, 이 정책은 SSM 등록 즉시 한 번 실행된다(`ApplyOnlyAtCronInterval: false`). 서버를 만든
직후 설치를 시작하면 이 재부팅에 맞을 수 있으니, 첫 재부팅을 확인한 뒤 설치하는 편이 안전하다.

### 스택에 연결

```bash
export QWEN_SERVER_TAG=meeting-stt-qwen-server   # 기본값이라 생략 가능. 이름은 이전 엔진 시절 그대로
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

정지 중에는 EBS 비용만 든다(150GB gp3 ≈ 월 $12). 설치와 모델 캐시는 그대로 남는다.

시작한 뒤에는 GPU가 잡히는지 확인한다. 정지해 있던 동안 새 커널이 설치됐다면 첫 부팅에서
`nvidia-heal`이 드라이버를 다시 빌드하느라 몇 분 걸릴 수 있다 — 그동안 들어온 회의는
Transcribe 전사문으로 노트가 만들어진다.

```bash
aws ssm send-command --instance-ids $IID --region us-east-1 \
  --document-name AWS-RunShellScript --parameters 'commands=["nvidia-smi -L"]'
```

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

### 실패한 미팅

GPU 작업이 실패하면 서버가 `qwen-transcripts/<meetingId>.failed`를 올리고, 그 파일의 도착이
곧바로 노트 생성을 시작시킨다. 노트는 Transcribe 전사문으로 만들어지고, 전사문 화면에
"정밀 전사(GPU 서버)가 실패해 음성인식 원문을 표시합니다"가 뜬다. 사유는 `.failed` 첫 줄의
종료 코드와 같은 이름의 `.log`에 남는다.

| 종료 코드 | 의미 |
|---|---|
| 10 | GPU 잠금 실패 |
| 11 | 오디오 다운로드 실패 |
| 12 | ffmpeg 변환 실패 |
| 13 | GPU 전사 실패(Cohere — `GPU_ENGINE=nemotron`이면 NeMo) |
| 14 | 전사문 업로드 실패 |
| 15 | 전사 결과가 비어 있음(음성이 없는 녹음 포함) |
| 16 | GPU 드라이버 없음(`nvidia-smi` 실패) — 대개 커널 업데이트 |

작업이 아무 파일도 남기지 않고 멈추면 `REFINING`에서 70분 뒤 리퍼가 같은 폴백을 한다. 두 가지 예외가 있다.

- **서버가 SSM과 끊겨 있으면** 명령이 서버에 닿지도 않는다(`aws ssm list-command-invocations`의
  상태가 `Undeliverable`). 서버는 `running`이라 `RefineFn`이 알아채지 못하고, 회의는 70분을 기다린다.
- **「나만 보기」로 바꾼 회의는** 리퍼가 찾지 못해 70분이 지나도 `REFINING`에 남는다. 리퍼는 등록된
  팀(`pk = TEAMS`)만 훑는데, 공유 범위를 바꿀 때는 새 범위를 등록하지 않는다. 아래처럼 손으로 다시 보낸다.

서버를 고친 뒤 정밀 전사를 다시 받으려면 `RefineFn`을 직접 호출한다. **노트가 다시
만들어지므로 직접 수정한 내용은 덮어써진다.**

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
| 설치 도중 재부팅 | 계정 패치 정책이 SSM 등록 직후 실행돼 패치 후 재부팅 (처음엔 unattended-upgrades 탓으로 오진) | 첫 재부팅 뒤에 설치 |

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

### 13일간 꺼져 있던 정밀 전사

10월 5일 새 커널로 재부팅된 뒤 10월 18일 복구까지, 모든 GPU 작업이 vLLM 시작 단계에서
`RuntimeError: Device string must not be empty`로 실패했다. 원인은 위
[커널 업데이트를 견디게 하기](#커널-업데이트를-견디게-하기)에 적은 그대로다 — 새 커널에 맞는
NVIDIA 모듈이 없었다.

아무도 몰랐다. 파이프라인이 설계대로 Transcribe 전사문으로 노트를 만들었기 때문이다. 대가는
이랬다(DynamoDB 타임스탬프로 계산):

| | 업로드 → 노트 | 회의 길이 | 전사문 |
|---|---|---|---|
| 정상(9/29, 5건) | 9.8~23.1분 | 19~49분 | 두 엔진 대조 보정본 |
| 장애 기간(10/6~10/13, 5건) | 71.9~77.8분 | 6초~9분 | Transcribe 원문 |

9분짜리 회의가 78분을 기다렸다. 실패한 작업이 아무것도 알리지 않아서, 매번 리퍼의 70분
기한이 지나서야 폴백했다.

**고친 것:**

1. 커널 헤더가 커널을 따라오게 하고, 부팅 때 드라이버를 스스로 다시 빌드한다.
2. 작업이 실패하면 `.failed` 표식을 올려 즉시 폴백한다. 표식이 도착하고 4초 뒤 노트 생성이
   시작됐다(70분 대기가 사라졌다).
3. 작업 시작 전에 `nvidia-smi`를 확인한다. 드라이버가 없으면 2분짜리 vLLM 기동을 기다리지
   않고 즉시 `exit 16`으로 끝난다.
4. 전사문 화면이 "정밀 전사(GPU 서버)가 실패해 음성인식 원문을 표시합니다"라고 말한다.
   서버가 꺼져 있어서 건너뛴 경우와 구분된다.

교훈은 하나다. **폴백은 실패를 숨긴다.** 사용자에게 피해가 가지 않게 만든 장치가 바로
그 이유로 13일간 장애를 가렸다. 폴백할 때는 폴백했다는 사실이 보여야 한다.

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

### NVIDIA로 교체하며

| 문제 | 원인 | 해결 |
|---|---|---|
| 보정 구간 하나가 8분 걸리고 잘림 | Sonnet 5는 기본으로 답 전에 추론하고, 그 토큰이 출력 한도에서 나간다. 151개 짧은 구간을 대조하다 12k 한도를 보이는 글자 하나 없이 다 썼다 | 보정 호출만 추론을 끔(`thinking: disabled`). 같은 구간이 84초, 8.4k 토큰 |
| Opus 5.5로 바꾸자 보정 호출이 400 | Opus 5.5는 추론을 끌 수 없다(`thinking: disabled` 거부) | 적응형 추론 + `output_config.effort: low`. 2시간 회의 기준 보정 237초, 노트 81초(로컬 측정) |
| 무음 녹음이 GPU 실패로 기록됨 | NeMo가 음성을 못 찾으면 결과 파일을 아예 만들지 않는다 | 빈 결과로 처리 → `exit 15` |
| 모델 캐시가 6GB | `snapshot_download`가 저장소의 데모 영상까지 받음 | 런타임과 같은 `from_pretrained`로 받음(2.5GB) |
| NVIDIA 화자 번호가 건너뜀(`speaker_0, 1, 3`) | 모델의 출력 채널 번호 그대로 | 첫 등장 순서로 `spk_0, spk_1, …` — 화자 이름 지정 UI가 쓰는 형식 |

### Cohere로 교체하며 (2026-12)

| 문제 | 원인 | 해결 |
|---|---|---|
| 긴 녹음의 35초 뒤가 사라짐 | 모델이 35초 넘는 음성을 다시 나눠 조각마다 한 줄씩 돌려주는데 첫 줄만 읽었다 | `audio_chunk_index` 순서로 전부 잇는다. 공개셋 문장은 25.8초 이하라 앞서 잰 CER은 영향 없음 |
| 맞장구 "예."가 189번 | 디코더가 짧은 단어에서 반복에 빠짐 | 같은 단어 3번 넘게 이어지면 3번만 남김(`collapsed`로 기록) |
| 긴 발언의 시각이 몇 분 앞당겨짐 | 화자가 안 바뀌면 한 줄로 이어져, 몇 분짜리 줄의 시각이 첫 단어 시각 하나뿐이었다 | 30초가 지나면 문장 끝에서, 60초면 무조건 줄을 나눈다 |
| 보정 뒤 시각 기준이 사라짐 | 모델이 같은 화자의 줄을 합쳤다 | 프롬프트에 "A의 줄과 시각을 그대로, 합치지 말 것" |
| 구간 경계에서 같은 말이 두 번 들어감 | 대조용 Transcribe 줄이 길어 구간 밖 내용이 끼어들었다 | Transcribe도 같은 규칙(단어 → 30·60초)으로 줄을 만들어 대조 |
| 고객/AWS 판정이 돌릴 때마다 바뀜 | 12줄 표본, 낮은 effort | 전사문 전체(12만 자까지), effort `medium`. 두 번 돌려 같은 결과 |
| 오래된 회의를 다시 만들 때 실패 | Transcribe 원본 JSON은 30일 뒤 지워진다(수명 주기 규칙) | 원본이 없으면 Transcribe 대화문의 발언 구간으로 화자를 붙인다 |

### 보안 자동화가 인터넷을 막은 날 (2026-12-22)

| 문제 | 원인 | 해결 |
|---|---|---|
| 회의가 GPU 단계에서 1시간 넘게 멈춤 | 03:02 보안 자동화가 VPC 퍼블릭 액세스 차단을 켰다. 서버의 SSM 에이전트가 03:01을 마지막으로 끊겼고, RefineFn의 명령은 `Undeliverable` | VPC 엔드포인트([4절](#인터넷-없이-aws에-닿게-하기-vpc-엔드포인트)) |
| 재부팅해도 그대로 | 원인이 서버가 아니라 계정 설정이었다. 보안 그룹·NACL·라우트는 그대로였다 | 콘솔 출력의 `dial tcp …:443: i/o timeout`을 보고 CloudTrail에서 `ModifyVpcBlockPublicAccessOptions`를 찾았다 |
| 서버가 끊겨도 RefineFn이 모름 | 인스턴스가 `running`인지만 보고 명령을 보낸다 | 아직 그대로. 70분 뒤 리퍼가 Transcribe만으로 넘긴다 |
| 70분이 지나도 넘어가지 않음 | 회의를 「나만 보기」로 바꾸면 리퍼가 그 범위를 모른다. 리퍼는 등록된 팀만 훑는데, 공유 범위를 바꿀 때는 등록하지 않는다 | 이번엔 통로를 만든 뒤 RefineFn을 손으로 다시 불렀다. 코드 수정은 아직 |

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

## 7. 모델 평가 다시 하기

`scripts/nemotron-eval.py`를 서버의 NeMo 환경에서(`prep` → `asr` → `diar` → `multitalker`),
`scripts/nemotron-score.py`를 로컬에서 돌린다. 공개셋 200문장 CER, 합성 대화 15개의 DER과
cpCER, 실제 회의에서의 화자 일치도를 낸다.

엔진끼리 한국어 CER을 견주는 표는 `scripts/ko-asr-bench.py`가 만든다(`prep` → `run 엔진 세트` →
`score`). Nemotron만 서버에서 `nemotron-eval.py fleurs`로 돌리고 `fetch-nemotron`으로 가져온다.
서버는 `uploads/`를 읽을 수 있지만 거기 올린 파일은 회의 처리가 시작되므로, 시험 음성은 서버가
Hugging Face에서 직접 받는다.

평가 작업도 운영 작업과 같은 `flock /opt/work/gpu.lock`으로 감싸야 한다. 그 사이 회의가
올라오면 두 프로세스가 GPU 메모리를 두고 다투다 실패할 수 있다.

---

### Cohere Transcribe 2.0 (지금 파이프라인 엔진)

`/opt/cohere`에 따로 설치했다. 이전 엔진 환경(`/opt/qwen`, `/opt/nemo-speech`)과 섞이지 않는다.
RefineFn이 `/opt/cohere/bin/python /opt/cohere/run.py <audio.wav> <out.json>`을 `gpu.lock` 안에서 부른다.
단어별 시각에는 `torchaudio`가 필요하다(정렬 기능이 쓴다).

```bash
uv venv /opt/cohere --python 3.12
uv pip install --python /opt/cohere/bin/python "transformers[torch,audio]>=5.27.0" soundfile torchaudio
# gpu/cohere_run.py → /opt/cohere/run.py (nemotron_run.py와 같은 방법으로 보낸다)
/opt/cohere/bin/python -c "from huggingface_hub import snapshot_download as s; s('CohereLabs/cohere-transcribe-2.0')"
```

녹음을 240초 단위로 잘라 넣는다. 출력 파일이 `.json`이면 단어와 시각
(`{"engine","words":[{"text","startSec","endSec"}],"unaligned","collapsed"}`), `.txt`면 글만 쓴다(엔진
비교용). 35초가 넘는 음성은 모델이 다시 나눠 조각마다 한 줄씩 돌려주므로, 첫 줄만 읽으면 나머지를
잃는다 — 전부 순서대로 잇고, 단어 시각은 조각과 240초 단위의 시작만큼 밀어 녹음 기준으로 맞춘다.

같은 단어가 3번 넘게 이어지면 3번만 남긴다. 우리 회의 한 건에서 맞장구 "예."를 189번 반복하는 환각이
나왔기 때문이다. 지운 개수는 `collapsed`로 남고 SummarizeFn 로그에 찍힌다.

우리 회의로 엔진을 견주는 건 `scripts/meeting-asr-compare.py`다(`server 회의ID…` → `fetch` →
`clips-transcribe` → `judge` → `report`). 서버 단계는 작업마다 `gpu.lock`을 잡았다 놓아, 그사이
올라온 회의가 한 단계만 기다린다.

---

## 8. GPU 없이 쓰기

`QWEN_SERVER_TAG`를 빈 값으로 배포하거나 서버를 정지해 두면 정밀 전사 단계를 건너뛴다.

```bash
QWEN_SERVER_TAG= npm run deploy
```

이 경우 Transcribe 전사문만으로 노트를 만들고, 화자 구분도 Transcribe(최대 10명) 것을 쓴다.
보정 효과(영어 용어 복원, 표기 통일)는 없어지지만 파이프라인은 완전히 동작하고, 고객/AWS 판정도 그대로
한다. 우리 회의 5건 비교에서 Transcribe는 Cohere 다음이었다(재구성 대비 CER 16.94% 대 8.85% — README
「측정 결과」).

---

## 9. AI 에이전트 연결 (MCP) — Lambda Web Function

`npm run deploy`에 포함되어 있다. 따로 만들 것은 없다. 여기에는 왜 이런 모양인지와, 만들면서 걸린
것들을 적는다.

### 왜 Function URL이 아닌가

MCP 클라이언트(Streamable HTTP)는 모든 메시지를 POST로 보낸다. 그런데 CloudFront OAC 뒤의 Lambda
Function URL은 POST마다 **클라이언트가** `x-amz-content-sha256`(본문의 SHA-256)을 보내야 받아
준다. 웹 UI는 그걸 계산해서 보내지만(`web/src/api.ts`), 에이전트 설정에는 고정 헤더밖에 못 넣는다.

Lambda Web Function 원본은 다르다(OAC `SigningBehavior: always-amz-auth`):

- CloudFront가 POST를 `UNSIGNED-PAYLOAD`로 서명한다. 클라이언트는 해시를 보내지 않아도 된다.
- 뷰어의 `Authorization` 헤더를 덮어쓰지 않는다(CloudFront 서명은 별도 헤더로 간다). 그래서 표준
  `Authorization: Bearer <키>`를 그대로 쓴다. 웹 API가 `X-Id-Token`을 쓰는 이유가 여기선 없다.
- 엔드포인트는 `IamAuth`, 리소스 정책은 `cloudfront.amazonaws.com` + `aws:SourceArn`=이 배포만.
  도메인은 인터넷에서 보이지만 서명 없이는 403 — Function URL과 같은 수준이다.

본 스택에 넣기 전에 시험용 스택으로 확인한 것: 직접 호출 403, CloudFront 경유 POST(해시 헤더 없이)
200에 Bearer 헤더 그대로 도착, 200KB 본문 손실 없음, 코드 교체 중 1초 간격 요청 58회 실패 0,
이전 리비전 자동 삭제, `cdk destroy` 깨끗.

### 연결 키의 수명

| 시점 | 무엇이 일어나나 |
|---|---|
| 발급 | 현재 비밀번호 재확인 후 `mtn_` + 32바이트 난수. DynamoDB에는 SHA-256만(`pk MCPKEY#<hash>`) |
| 사용 | 매 요청: 키 조회(강한 일관성) → 만료 확인 → Cognito `AdminGetUser`(활성·같은 `sub`) → 실시간 팀 |
| 폐기 | 항목 삭제 → 다음 요청 403 |
| 만료 | 다음 요청 403. 일주일 뒤 TTL로 항목 정리 |
| 비밀번호 변경 / 관리자의 계정 삭제 | 그 사용자의 키 전부 폐기 |
| 같은 이메일로 재가입 | 새 계정은 `sub`가 달라 예전 키가 안 붙는다 |

**긴급 차단**: 엔드포인트 `ThrottleConfig.RateLimit`을 0으로 → 모든 요청 거부. 키를 하나하나
지울 필요 없이 기능 전체가 멈춘다(`infra/lib/web-function.ts`의 `rateLimit`).

### 응답 코드는 클라이언트가 하는 일에 맞췄다

- **401은 키를 아예 안 보냈을 때만.** 여러 클라이언트가 401을 받으면 OAuth 흐름을 시작하는데,
  OAuth 메타데이터가 없으니 막다른 길이다. 키를 안 보낸 경우라면 어차피 OAuth로도 못 고친다.
- **403은 보낸 키가 안 될 때 전부**(모름·만료·폐기·비활성·재가입). 한 가지 메시지라 어느
  경우인지 떠볼 수 없다.
- **503은 DynamoDB·Cognito가 답을 못 할 때.** 접근은 거부하되 키가 나쁘다고 하지 않는다.

### 겪은 것들

| 문제 | 원인 | 해결 |
|---|---|---|
| POST가 전부 403 (설계 단계에서 발견) | Function URL + OAC는 클라이언트가 본문 해시를 보내야 함 | Web Function + `always-amz-auth` |
| CDK 자산 버킷을 코드 위치로 못 씀 | Lambda 서비스가 직접 읽는데, 그 버킷은 AWS 관리형 KMS 키(`aws/s3`) — 지원 안 됨 | 전용 버킷(SSE-S3, 버저닝, `revision/*`만 허용하는 정책) |
| `CfnResource`끼리 순서가 안 잡힘 | CDK 2.268에 L1이 없어 참조로 의존성을 못 만듦 | 이름으로 넘기고 `addDependency`. 리비전은 버킷 정책·역할·로그 그룹 뒤 |
| MCP SDK 1.x가 새 클라이언트와 안 맞음 | 2026-07-28 개정판이 초기화 단계를 없앰. 1.x는 2025판까지 | v2(`@modelcontextprotocol/server` + `node`) — 신·구 클라이언트 모두 |
| 검사 스크립트가 도구 응답을 못 읽음 | 2025판 요청에는 서버가 SSE 한 덩어리로 답함 | 검사 쪽이 SSE도 읽게(실제 클라이언트는 원래 둘 다 읽음) |
| 무엇을 확인해야 "됐다"고 할 수 있나 | 서버가 기동에 실패해도 리비전은 Active로 보임 | 배포 후 `platform.initReport`의 `status: success` 확인 + `verify-deployed.sh` |

### 확인 방법

```bash
bash scripts/verify-deployed.sh                    # /mcp 경계 5개 포함 13개
python3 scripts/verify-template.py                 # always-amz-auth는 웹함수 origin에만 등 46개
.venv/bin/python scripts/verify-mcp-isolation.py   # 키 발급~에이전트 호출 32개, 임시 데이터만
```
