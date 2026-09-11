# meeting-stt

회의를 브라우저에서 바로 녹음하거나 녹음 파일을 올리면, 전사(STT)하고 LLM으로 미팅노트를
만들어 캘린더에 일정 블록으로 넣어 주는 도구. 블록을 클릭하면 전사문과 노트가 나온다.
일·주·월 뷰를 제공하고, **팀 단위로 캘린더를 공유**한다.

일정 제목은 전사 후 노트에서 자동으로 만들어진다. 외부 캘린더 연동은 없다 — 녹음 자체가
캘린더 항목이다.

퍼블릭 액세스는 전부 차단되어 있고, **CloudFront 엔드포인트 하나만** 열려 있다.

## 구성

```
브라우저 ──HTTPS──> CloudFront (외부에 열린 유일한 엔드포인트)
                      ├── default  → S3 site 버킷    [OAC, 퍼블릭 차단]
                      └── /api/*   → Lambda FURL     [AWS_IAM + OAC]
                                       └─ X-Id-Token 검증 (Cognito)

녹음/업로드 → presigned PUT → S3 → EventBridge
   → IngestFn              길이·시작시각 확정, Transcribe 시작
   → TranscribeCompleteFn  화자분리 결과를 대화문으로 변환
   → SummarizeFn           Bedrock(Claude Sonnet 5)으로 노트 + 일정 제목 생성

ReaperFn (10분)  파이프라인 중간에 멈춘 회의 보정
```

STT는 **Amazon Transcribe ko-KR + 화자분리**. 실제 녹음으로 비교했을 때 Bedrock의
Voxtral은 한국어에서 사용 불가 수준이었다(다른 언어가 섞인 출력).

## 배포

```bash
npm install
npm run deploy            # web 빌드 후 cdk deploy (predeploy 훅)
```

출력값 `SiteUrl`이 접속 주소다.

### 첫 관리자 만들기

**셀프 가입은 없다.** 켜 두면 인터넷 누구나 가입해 님의 AWS 계정에 전사·LLM 비용을
발생시킬 수 있다. 대신 관리자가 초대한다.

첫 관리자만 CLI로 만들고, 이후 사용자는 웹의 "사용자 관리"에서 초대하면 된다.

```bash
POOL=<UserPoolId>
aws cognito-idp admin-create-user --user-pool-id $POOL \
  --username you@example.com \
  --user-attributes Name=email,Value=you@example.com Name=email_verified,Value=true \
  --temporary-password '<임시비밀번호>'

# 관리자 권한과 소속 팀 부여
aws cognito-idp create-group --user-pool-id $POOL --group-name admins
aws cognito-idp create-group --user-pool-id $POOL --group-name team-myteam
aws cognito-idp admin-add-user-to-group --user-pool-id $POOL \
  --username you@example.com --group-name admins
aws cognito-idp admin-add-user-to-group --user-pool-id $POOL \
  --username you@example.com --group-name team-myteam
```

### 비밀번호 변경

로그인 후 `⋯` 메뉴 → **비밀번호 변경**. 현재 비밀번호를 확인한 뒤 바꾼다.

Cognito의 셀프서비스 `ChangePassword`는 액세스 토큰에 `aws.cognito.signin.user.admin`
스코프를 요구한다. 그 스코프는 계정 삭제·속성 수정까지 허용하므로, 토큰이 유출됐을 때
가능한 일이 넓어진다. 그래서 이 앱은 그 스코프를 요청하지 않고 **서버에서 변경**한다.

대신 현재 비밀번호를 반드시 검증한다. 이 검증이 없으면 ID 토큰만 훔쳐도 계정 주인을
잠가버릴 수 있다. 검증용으로 앱 클라이언트가 하나 더 있는데(`PasswordCheck`),
OAuth를 완전히 끈 서버 전용이라 호스티드 UI 로그인에는 쓸 수 없다. 브라우저가 쓰는
클라이언트에는 password auth가 없다.

비밀번호를 잊었을 때의 복구(이메일 재설정)는 아직 없다. 관리자가 CLI로 재설정한다:

```bash
aws cognito-idp admin-set-user-password --user-pool-id <UserPoolId> \
  --username you@example.com --password '<새 비밀번호>' --permanent
```

### 팀과 권한

팀은 Cognito 그룹이다(`team-<이름>`). 그룹 정보는 ID 토큰의 `cognito:groups` 클레임에
실려 오는데, **이 값은 로그인 시점의 스냅샷**이다. 그래서 팀을 새로 배정받아도 토큰이
갱신되기 전까지는 반영되지 않는다 — 사용자가 로그아웃했다 다시 들어와야 하는 건 알 수
없는 일이므로, 서버가 Cognito를 직접 다시 읽는다(30초 캐시). 덕분에 팀에서 제외했을 때도
토큰 만료를 기다리지 않고 30초 안에 접근이 끊긴다.

- **같은 팀에 속한 사람은 서로의 회의·전사문·노트를 모두 본다.** 올린 사람 이름은
  표시되지만 권한은 팀에서 나온다.
- 회의마다 **공유 범위가 화면에 표시된다** — `👥 <팀> 팀` 또는 `🔒 나만 보기`. 목록에서도
  개인 회의에는 자물쇠가 붙는다.
- **올린 사람과 관리자만** 공유 범위를 바꿀 수 있다(배지 옆 "공유 범위 변경"). 자기가 속한
  팀으로만 공유할 수 있어서, 보이지 않는 팀으로 회의를 넘겨 잃어버리는 일은 없다.
- **한 회의를 여러 팀에 공유할 수 있다.** 같은 리뷰가 두 팀에 모두 필요한 경우가 있고, 복사해
  두면 노트가 갈라진다. 회의를 복제하지 않고 팀별 포인터 항목 하나만 추가하므로, 편집할
  레코드는 언제나 하나다. "나만 보기"는 팀 공유와 함께 고를 수 없다.
- 팀이 없는 사용자는 자기만의 암묵적 개인 팀(`personal-<sub>`)을 갖는다. 공유가 아니라
  비공유가 기본값이라는 뜻이다.
- 한 사람이 여러 팀에 속할 수 있고, 캘린더에는 모든 소속 팀의 회의가 합쳐 보인다.
  새 회의는 첫 번째 팀에 올라간다.
- `admins` 그룹만 "사용자 관리" 화면과 `/api/admin/*` 를 쓸 수 있다.

**사용자 초대**는 웹의 "사용자 관리"에서 이메일과 팀을 입력하면 된다. Cognito가 임시
비밀번호가 담긴 메일을 직접 보내므로 메일 서버를 붙일 필요가 없다. 없는 팀 이름을 적으면
팀이 생성된다.

> Cognito 기본 발신자는 **하루 약 50통**으로 제한된다. 초대용으로는 충분하지만 그
> 이상이 필요하면 SES를 연결해야 한다.

## 사용

**녹음**: "● 녹음 시작"을 누르면 마이크로 녹음한다. 일시정지·계속을 지원하고, 정지하면
바로 업로드되어 전사가 시작된다. 시작 시각은 녹음이 실제로 시작된 순간을 그대로 쓴다.

녹음 데이터는 **5초마다 브라우저의 IndexedDB에 기록**된다. 인터넷이 끊기거나 탭이 닫혀도
오디오는 남아 있고, 다시 접속하면 상단에 "업로드되지 않은 녹음"으로 나타나 **업로드 재시도 ·
파일로 저장 · 삭제**를 선택할 수 있다. 로컬 사본은 업로드가 확인된 뒤에만 지워진다.

**업로드**: 파일을 끌어다 놓거나 선택하면 **회의 시작 일시**(분 단위)를 입력받는다.
회의명과 참석자는 선택 사항이다 — 회의명을 비우면 전사 후 자동 생성되고, 참석자를 넣으면
화자 라벨(spk_0 등)을 실제 이름으로 추정하는 데 쓰인다.

길이는 파일에서 읽어 종료 시각을 계산한다. 아이폰 음성 메모처럼 녹음 시각이 컨테이너에
들어 있으면(mvhd) 그 값을 우선한다 — 파일 mtime은 복사 시각이라 신뢰할 수 없다(샘플
파일에서 4일 차이가 났다).

일정을 클릭하면 노트·전사문을 보고, 제목·시각·참석자를 편집하거나 노트를 재생성할 수
있다. **노트 수정**을 누르면 마크다운 원문을 직접 고칠 수 있다. 손으로 고친 노트는
"직접 수정됨"으로 표시되고, 노트 재생성으로 덮어쓰기 전에 확인을 받는다. 직접 지정한 제목은 노트를 재생성해도 유지된다. **캘린더 접기**를 누르면 캘린더가 목록으로
줄어들고 노트·전사문이 넓게 표시된다(선택은 기억된다).

노트와 전사문은 모두 **마크다운**이다. 전사문은 제목·일시·화자 수 머리말과 화자별 굵은 라벨,
타임스탬프 코드 스팬을 갖는 문서 형태이며, "복사"로 원문을 그대로 가져다 쓸 수 있다.

### CLI

```bash
python3 -m venv .venv && .venv/bin/pip install pycognito
export COGNITO_USERNAME=you@example.com COGNITO_PASSWORD=...
export COGNITO_ID_TOKEN=$(.venv/bin/python scripts/get-token.py)

scripts/upload-recording.sh "New Recording 4.m4a"
scripts/watch-meeting.sh <meetingId>
```

## UI 확인

화면은 **눈으로 확인하고 고친다.** 타입 체크와 테스트가 통과해도 쓸 만한 화면이라는 뜻은
아니다 — 초기 버전은 첫 화면의 90%가 빈 새벽 시간대였고 회의가 한 건도 보이지 않았다.

```bash
export COGNITO_ID_TOKEN=$(...)   # /tmp/idtok 에 저장
node scripts/shoot.mjs           # 주요 화면을 /tmp/shots 에 캡처
```

레이아웃 원칙:

- **노트가 주역이다.** 기본 화면은 가장 최근 회의의 노트이고, 아무것도 클릭하지 않아도
  방금 끝난 회의가 열린다. 목록이 그 옆에서 탐색을 담당한다.
- **캘린더는 보조**다. 날짜로 찾을 때만 펼치고, 열 때는 오늘이 아니라 **가장 최근 회의가
  있는 주**로 이동한다. 시간 격자는 첫 회의 시각(없으면 오전 8시)으로 스크롤한다.
- **녹음만 강조한다.** 사용자 관리·로그아웃은 `⋯` 메뉴 뒤로 보낸다.
- 그리드 트랙에는 `minmax(0, ...)`를 쓴다. 없으면 긴 제목이 트랙을 넓혀 페이지 전체가
  가로로 넘친다.

## 검증

```bash
npx cdk synth --quiet && python3 scripts/verify-template.py   # 템플릿 보안 설정
COGNITO_ID_TOKEN=$(...) scripts/verify-deployed.sh            # 실제 배포 접근 통제

npx tsx web/test/time.manual.ts                               # KST 날짜/뷰 범위 계산
scripts/verify-team-isolation.sh                              # 팀 격리·권한 경계

# 브라우저 측 로직은 번들 후 실행한다 (tsx는 JSX/IndexedDB 설정이 번거롭다)
npx esbuild web/test/recordingStore.manual.ts --bundle --platform=node \
  --format=cjs --outfile=web/test/.store-test.cjs && node web/test/.store-test.cjs
npx esbuild web/test/markdown.manual.tsx --bundle --platform=node --jsx=automatic \
  --format=cjs --outfile=web/test/.md-test.cjs && node web/test/.md-test.cjs
npx tsx api/test/mvhd.manual.ts "New Recording 4.m4a"         # 녹음 시각 추출
npx tsx api/test/diarize.manual.ts <transcribe-output.json>   # 화자분리 변환
```

## 비용

59분 회의 1건당 약 **$0.43** (Transcribe $0.35 + Bedrock 약 $0.08). 유휴 시 월
$0.10 미만이며 전부 scale-to-zero다. 로그는 14일 후 만료된다.

## 알아둘 것

구현 중 실제로 부딪힌 것들이다. 코드 주석에도 이유를 남겨 두었다.

- **인증 토큰은 `Authorization`이 아니라 `X-Id-Token`으로 보낸다.** CloudFront OAC가
  origin 요청에 직접 서명하면서 뷰어의 `Authorization` 헤더를 덮어쓴다. `no-override`도
  대안이 아니다(서명을 멈춰 AWS_IAM URL이 403).
- **본문이 있는 요청은 `x-amz-content-sha256`(본문의 SHA-256)이 필요하다.** Lambda
  함수 URL은 unsigned payload를 거부한다. 본문 없는 POST/PATCH/DELETE도 빈 문자열의
  해시를 보내야 한다.
- **CloudFront에 `errorResponses`를 설정하면 안 된다.** 배포 전역에 적용되어 진짜 API
  401/403까지 200 HTML로 바꿔 버린다.
- **`lambda:InvokeFunctionUrl`만으로는 부족하다.** `lambda:InvokeFunction` 권한도 함께
  줘야 한다(CDK는 전자만 자동 추가한다). 없으면 서명은 맞는데 403이 난다.
- **`global.` Bedrock 프로파일은 프로파일 ARN과 리전 와일드카드 FM ARN 둘 다** 필요하다.
- **Sonnet 5는 `temperature`를 거부한다**(deprecated). 보내면 호출 전체가 실패한다.
- **노트 출력 토큰 한도를 넉넉히 잡아야 한다.** 4096이면 1시간 회의 노트가 문장 중간에서
  잘리는데, 겉보기로는 정상 완료처럼 보인다. 지금은 16k로 잡고, 잘리면 map-reduce로
  전환하며 잘림 자체를 에러로 처리한다.
- **Transcribe `MediaFormat`을 하드코딩하면 안 된다.** 브라우저 녹음은 Chrome·Firefox가
  `webm`, Safari가 `mp4`를 내놓는다. `m4a`로 고정하면 모든 브라우저 녹음이 Transcribe
  호출에서 실패한다. 업로드의 MIME 타입에서 도출한다.
- **`datetime-local` 값을 `toISOString().slice(0,16)`으로 만들면 9시간 틀린다.**
  입력은 서울 벽시계 시각이므로 오프셋을 명시해 파싱해야 한다.
- **녹음 청크를 메모리 배열에만 두면 안 된다.** 세션이 끊기거나 탭이 닫히면 회의가 통째로
  사라지고 흔적조차 남지 않는다. 도착하는 즉시 IndexedDB에 쓰고, 업로드가 확인된 뒤에만
  지운다. 업로드 실패도 삭제 사유가 아니다.
- **마크다운을 `dangerouslySetInnerHTML`로 렌더하지 않는다.** 전사문에는 발화자가 말한
  내용이 그대로 들어가므로, React 엘리먼트로만 만들어 주입 자체를 불가능하게 한다.
- **팀 밖의 회의는 403이 아니라 404로 답한다.** 403은 "그 ID가 존재한다"는 정보를
  흘리기 때문이다.
- CloudFront와 Cognito Hosted UI 도메인은 공개 resolvable이다. 여기서 "퍼블릭 차단"은
  *퍼블릭 S3 없음 + 미인증 API 없음*을 뜻하고, URL이 추측 불가하다는 뜻이 아니다.
  정적 셸만 익명으로 받을 수 있고 데이터는 전부 토큰이 필요하다.

### 브라우저 녹음 제약

- 마이크 접근은 HTTPS(또는 localhost)에서만 허용된다. CloudFront 경유라 문제없다.
- **탭에서 들리는 소리는 녹음되지 않는다.** 마이크 입력만 담기므로, 화상회의는 스피커로
  들으며 녹음하거나 회의 도구 자체의 녹음 기능을 쓰고 그 파일을 업로드해야 한다.
- 녹음 중 탭을 닫으면 경고가 뜨고, 이미 기록된 오디오는 IndexedDB에 남아 다시 접속했을 때
  복구된다. 최악의 손실은 마지막 5초 구간이다.
- 로컬 보관분은 브라우저 저장소에 있으므로 **사이트 데이터를 지우면 함께 사라진다.** 오래
  두지 말고 업로드하거나 "파일로 저장"으로 내려두는 편이 안전하다.
