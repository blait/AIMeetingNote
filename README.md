# meeting-stt

미팅 녹음을 업로드하면 전사(STT)하고 LLM으로 미팅노트를 만들어, 웹 캘린더의 해당 일정에
자동으로 매핑해 주는 도구. 일정을 클릭하면 그 미팅의 전사문과 노트가 나온다.

퍼블릭 액세스는 전부 차단되어 있고, **CloudFront 엔드포인트 하나만** 열려 있다.

## 구성

```
브라우저 ──HTTPS──> CloudFront (외부에 열린 유일한 엔드포인트)
                      ├── default  → S3 site 버킷    [OAC, 퍼블릭 차단]
                      └── /api/*   → Lambda FURL     [AWS_IAM + OAC]
                                       └─ X-Id-Token 검증 (Cognito)

업로드 → presigned PUT → S3 → EventBridge
   → IngestFn        컨테이너에서 실제 녹음 시각 추출, 캘린더 매칭, Transcribe 시작
   → TranscribeCompleteFn  화자분리 결과를 대화문으로 변환
   → SummarizeFn     Bedrock(Claude Sonnet 5)으로 한국어 미팅노트 생성

CalendarSyncFn (15분)  Google Calendar → DynamoDB 캐시, 미매칭 녹음 재매칭
ReaperFn       (10분)  파이프라인 중간에 멈춘 미팅 보정
```

STT는 **Amazon Transcribe ko-KR + 화자분리**. 실제 녹음으로 비교했을 때 Bedrock의
Voxtral은 한국어에서 사용 불가 수준이었다(다른 언어가 섞인 출력).

## 배포

```bash
npm install
npm run deploy            # web 빌드 후 cdk deploy (predeploy 훅)
```

출력값 중 `SiteUrl`이 접속 주소, `GoogleRedirectUri`가 Google 콘솔에 등록할 값이다.

### 사용자 생성

셀프 가입은 꺼져 있다(켜져 있으면 누구나 가입해 API 토큰을 얻을 수 있다).

```bash
aws cognito-idp admin-create-user \
  --user-pool-id <UserPoolId> \
  --username you@example.com \
  --user-attributes Name=email,Value=you@example.com Name=email_verified,Value=true \
  --temporary-password '<임시비밀번호>'
```

### Google Calendar 연결

1. [Google Cloud Console](https://console.cloud.google.com)에서 프로젝트 생성
2. **APIs & Services → Library** → *Google Calendar API* → **Enable**
   (빠뜨리면 모든 호출이 `accessNotConfigured` 403)
3. **OAuth consent screen**: User type **External**, 앱 이름·지원 이메일 입력
4. **Data Access → Add scopes** → `https://www.googleapis.com/auth/calendar.events.readonly`
5. **Audience → Test users**에 본인 계정 추가 → **Publish app**
   (상태가 *In production*이 된다. **"Submit for verification"은 누르지 않는다**)
6. **Credentials → Create OAuth client ID → Web application** → 리디렉트 URI에
   스택 출력값 `GoogleRedirectUri`를 **문자 단위로 정확히** 입력
7. 자격증명 주입:
   ```bash
   aws secretsmanager put-secret-value --secret-id meeting-stt/google-oauth \
     --secret-string '{"clientId":"...","clientSecret":"..."}'
   ```
8. 웹에서 로그인 → "Google 캘린더 연결" → 미검증 경고를 통과해 동의

> **5번이 왜 중요한가**: OAuth 앱을 "Testing"에 두면 Google이 테스트 사용자의 인증을
> **7일 후 만료**시키고 refresh token까지 폐기한다. 심사를 받지 않고 In production으로만
> 올리면 토큰이 만료되지 않는다. 미검증 상태의 대가는 동의 화면의 경고 한 번과
> 신규 사용자 100명 상한뿐이다.

## 사용

웹에서 녹음 파일을 끌어다 놓으면 끝이다. CLI로도 가능하다:

```bash
python3 -m venv .venv && .venv/bin/pip install pycognito
export COGNITO_USERNAME=you@example.com COGNITO_PASSWORD=...
export COGNITO_ID_TOKEN=$(.venv/bin/python scripts/get-token.py)

scripts/upload-recording.sh "New Recording 4.m4a"
scripts/watch-meeting.sh <meetingId>
```

녹음 시각은 입력하지 않는다. MP4 컨테이너의 `mvhd` atom에서 실제 녹음 시각을 읽는다
(파일 mtime은 복사 시각이라 신뢰할 수 없다 — 샘플 파일에서 4일 차이가 났다).
메타데이터가 없는 파일만 UI에서 시각을 직접 지정하면 된다.

## 검증

```bash
npx cdk synth --quiet && python3 scripts/verify-template.py   # 템플릿 보안 설정
COGNITO_ID_TOKEN=$(...) scripts/verify-deployed.sh            # 실제 배포 접근 통제

npx tsx api/test/mvhd.manual.ts "New Recording 4.m4a"         # 녹음 시각 추출
npx tsx api/test/match.manual.ts                              # 캘린더 매칭 로직
npx tsx api/test/diarize.manual.ts <transcribe-output.json>   # 화자분리 변환
```

## 비용

59분 미팅 1건당 약 **$0.43** (Transcribe $0.35 + Bedrock 약 $0.08). 유휴 시 월
**$0.40~0.60** 수준이고, 사실상 전부 Secrets Manager 고정비($0.40/secret/월)다.
나머지는 전부 scale-to-zero이며 로그는 14일 후 만료된다.

## 알아둘 것

구현 중 실제로 부딪힌 것들이다. 코드 주석에도 이유를 남겨 두었다.

- **인증 토큰은 `Authorization`이 아니라 `X-Id-Token`으로 보낸다.** CloudFront OAC가
  origin 요청에 직접 서명하면서 뷰어의 `Authorization` 헤더를 덮어쓴다. `no-override`도
  대안이 아니다(서명을 멈춰 AWS_IAM URL이 403).
- **본문이 있는 요청은 `x-amz-content-sha256`(본문의 SHA-256)이 필요하다.** Lambda
  함수 URL은 unsigned payload를 거부한다. 틀린 해시는 403이 된다.
- **CloudFront에 `errorResponses`를 설정하면 안 된다.** 배포 전역에 적용되어 진짜 API
  401/403까지 200 HTML로 바꿔 버린다.
- **`lambda:InvokeFunctionUrl`만으로는 부족하다.** `lambda:InvokeFunction` 권한도 함께
  줘야 한다(CDK는 전자만 자동 추가한다). 없으면 서명은 맞는데 403이 난다.
- **`global.` Bedrock 프로파일은 프로파일 ARN과 리전 와일드카드 FM ARN 둘 다** 필요하다.
- **Sonnet 5는 `temperature`를 거부한다**(deprecated). 보내면 호출 전체가 실패한다.
- **노트 출력 토큰 한도를 넉넉히 잡아야 한다.** 4096이면 1시간 회의 노트가 문장 중간에서
  잘리는데, 겉보기로는 정상 완료처럼 보인다. 지금은 잘리면 map-reduce로 자동 전환한다.
- **종일 일정은 매칭에서 제외한다.** 하루 전체와 겹치므로 그날 모든 녹음을 가져간다.
- **`syncToken`은 `timeMin`/`timeMax`와 함께 못 쓴다**(400). 증분·전체 동기가 별도 경로다.
- **`singleEvents=true`가 양쪽 모드 모두 필요하다.** 없으면 반복 일정이 미확장 마스터로
  와서 영구히 매칭되지 않는다.
- CloudFront와 Cognito Hosted UI 도메인은 공개 resolvable이다. 여기서 "퍼블릭 차단"은
  *퍼블릭 S3 없음 + 미인증 API 없음*을 뜻하고, URL이 추측 불가하다는 뜻이 아니다.
  정적 셸만 익명으로 받을 수 있고 데이터는 전부 토큰이 필요하다.
