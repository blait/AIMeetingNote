# MONOLITH

회의 녹음을 전사해 한국어 미팅노트로 정리하고, 회의에서 나온 할 일을 TODO로 모으고, 회의를 가로질러
검색·관계 그래프(ONTOLOGY)로 엮는 웹 도구. AWS 서버리스로 동작하고, 퍼블릭 엔드포인트는 CloudFront 

## 아키텍처

![MONOLITH 인프라 아키텍처](docs/architecture.png)

세 단으로 나뉜다. 그림의 원본은 [docs/architecture.html](docs/architecture.html)(브라우저로 열기).

1. **요청 경로** — 브라우저와 AI 에이전트는 CloudFront 하나로만 들어온다. `/`는 S3의 정적 사이트,
   `/api/*`는 ApiFn(Lambda Function URL), `/mcp`는 MCP 서버(Lambda Web Function)로 간다. 둘 다 OAC
   서명 없이는 직접 호출할 수 없다. 로그인은 Cognito, 팀은 Cognito 그룹이고 매 요청 다시 확인한다.
   회의 메타는 DynamoDB, 오디오·전사문·노트는 S3에 있다. 오디오는 브라우저가 S3로 직접 올린다.
2. **녹음 처리 파이프라인** — S3에 오디오가 도착하면 EventBridge로 단계가 이어진다. Amazon
   Transcribe가 먼저 전사하며 화자를 나누고, GPU 서버(EC2 g5.xlarge, Cohere Transcribe 2.0)가 SSM 명령으로
   단어와 단어별 시각을 다시 받아 적는다. SummarizeFn이 Cohere의 단어에 Transcribe의 화자를 시각으로
   붙이고, Claude Opus 5.5(Bedrock)가 두 전사문을 대조해 단어와 화자를 문맥에 맞게 고친 뒤 화자마다
   고객 쪽인지 AWS 쪽인지 판정하고 노트를 쓴다. GPU가 꺼져 있으면 Transcribe만으로 노트를 만들고,
   ReaperFn이 10분마다 멈춘 회의를 다시 시작한다.
3. **지식·검색·할 일** — 노트가 끝나면 비동기로 세 가지가 돈다. TaskExtractFn이 할 일(담당·기한·고객사)을
   뽑아 DynamoDB의 그 회의 파티션에 넣는다. ExtractGraphFn이 대상·관계·근거를
   뽑아 Neptune(RDF)에 넣고(나갈 길 없는 VPC 안, GraphFn만 접근), SearchIndexFn이 제목·노트·전사문을
   문단으로 잘라 Titan 임베딩과 함께 OpenSearch Serverless에 넣는다. ApiFn과 MCP 서버는 그래프·검색을
   읽을 때 항상 "그 사용자가 읽을 수 있는 회의 ID"를 먼저 정하고 그 ID로만 묻는다. 그래프와 색인에는
   권한 정보가 없어서 공유·팀 변경이 다음 요청부터 바로 반영된다.

자세한 구성(함수별 사양, 비용, 설계 이유)은 아래 [아키텍처](#아키텍처-1)와 [인프라 구성](#인프라-구성),
측정 기록은 [docs/INFRASTRUCTURE.md](docs/INFRASTRUCTURE.md).

두 개의 음성인식 엔진을 함께 돌리는 것이 이 프로젝트의 핵심이다 — 단어는 Cohere Transcribe 2.0,
화자는 Amazon Transcribe가 맡는다(Cohere는 화자를 나누지 못한다). Claude Opus 5.5가 둘을 대조해
단어와 화자를 고치고, 화자마다 고객 쪽·AWS 쪽을 판정한 뒤 노트를 만든다. GPU 서버가 꺼져 있거나
실패하면 Transcribe만으로 노트를 만든다.

---

## 기능

**녹음과 업로드**
- 브라우저에서 바로 녹음. MediaRecorder가 5초마다 조각을 IndexedDB에 저장하므로 탭이 죽거나
  인터넷이 끊겨도 마지막 5초만 잃는다.
- 파일 업로드(드래그 앤 드롭). `m4a`, `mp4`, `webm`, `mp3`, `wav`, `flac`, `ogg`, `amr`.
- 업로드 전 녹음은 목록에서 확인·다운로드·재업로드할 수 있다.
- 녹음 시각은 파일 내부 메타데이터(mp4 `mvhd`)에서 읽는다. 파일 mtime은 복사 시각이라 쓰지 않는다.

**전사와 노트**
- 화자 분리는 Transcribe(최대 10명), 단어와 발언 시각은 Cohere Transcribe 2.0. Opus 5.5가 문맥을 보고
  화자를 한 번 더 정리한다 — 한 줄에 섞인 질문과 대답을 나누고, 끊긴 문장을 잇고, 맞장구를 떼어 낸다.
  Transcribe가 찾은 화자 안에서만 고치고 새 화자를 만들지 않는다.
- 두 엔진의 전사문을 Opus 5.5가 대조해 오인식을 보정한다. 영어 기술 용어를 원문 표기로 복원하는
  것이 실제로 가장 큰 차이다 — 아래 [측정 결과](#측정-결과) 참고.
- 노트는 `요약 / 논의사항 / 결정사항 / 액션아이템(담당·기한) / 후속 확인 필요` 형식. 제목은
  모델이 캘린더 일정용으로 30자 이내로 만든다.
- 노트는 노션 스타일 WYSIWYG 편집기로 수정한다. 마크다운 문법이 화면에 보이지 않는다.
- 전사문은 카카오톡 같은 말풍선 UI. 화자별 색·아바타, 연속 발언 묶기. **왼쪽은 고객 쪽, 오른쪽은
  AWS 쪽 화자**다. Opus 5.5가 전사문 전체를 읽고 화자마다 판정한다. 근거가 약하면 「모름」으로 두고
  왼쪽에 놓는다. AWS 사람끼리 한 회의는 모두 오른쪽이다.
- 화자 라벨(`spk_0`)에 실제 이름을 지정하면 전사문에는 바로, 노트에는 「노트 재생성」을 누른 뒤에
  반영된다. 소속(고객/AWS/모름)도 같은 곳에서 고친다. 손으로 고친 소속은 노트를 다시 만들어도 그대로다.

**회의 검색**
- 왼쪽 검색창 하나로 제목·노트·전사문 전체를 찾는다. 단어 검색과 의미 검색을 함께 한다.
  - 단어 검색: 한국어는 두 글자씩 겹쳐 자른 조각으로 찾아 「마이그레이션을」에서도 「마이그레이션」이
    걸리고, 「M8I」 같은 영문·숫자는 통째로 찾는다.
  - 의미 검색: 표기가 달라도(오딘/Odin), 음성 인식이 잘못 받아 적었어도(「오인 마이그레이션」) 뜻이
    가까운 곳을 찾는다. 그 단어가 없고 뜻만 비슷한 곳은 「뜻이 비슷한 곳」으로 따로 표시한다.
- 결과는 회의별로 묶고, 어디서 걸렸는지(제목 / 노트 / 전사문 몇 분·누가)와 발췌문을 보여 준다.
  찾은 단어는 강조한다.
- 입력하면 불러온 목록의 제목·미리보기로 먼저 거르고, 본문 결과가 도착하면 그것으로 바꾼다.
- 볼 수 있는 회의만 찾는다(목록과 같은 규칙). 웹은 목록과 같은 최근 180일을 찾는다.

**할 일 (TODO)**
- 노트가 만들어지면 AI(Claude Opus 5.5)가 회의에서 누가 하기로 했거나 요청받은 일을 찾아 할 일로 넣는다.
  할 일마다 담당, 기한, 고객사(회사), 프로젝트(게임·서비스)와 그 일이 나온 전사문 문장·시각이 붙는다.
  「이번 주 금요일」 같은 말은 회의 날짜를 기준으로 날짜로 바꾼다.
- 상단 「TODO」 탭. 고객사별로 묶여 보이고, 공유 범위·고객사·기간(회의 날짜)으로 거른다. 기한은
  「지남 3일 / 오늘 / D-2」로 보인다.
- 완료하면 목록에서 사라진다(지우지는 않으므로 「완료한 일 보기」와 되돌리기가 된다). 잘못 뽑힌 일은
  삭제한다. 제목·내용·담당·기한·고객사·프로젝트는 누구나 고칠 수 있고, 직접 추가할 수도 있다.
- 캘린더에 「회의 일정 / 할 일」 두 탭. 할 일 탭은 기한이 있는 할 일을 그날에 고객사 색으로 보여 준다.
- 볼 수 있는 범위는 회의와 같다. 회의에서 나온 할 일은 그 회의를 볼 수 있는 사람만 보고 고칠 수 있고,
  공유를 풀면 함께 안 보인다. 직접 추가한 할 일은 고른 팀(또는 나만 보기)에 속한다.
- 노트를 다시 만들면 할 일도 다시 뽑는다. 사람이 고치거나 완료한 할 일은 그대로 두고, 같은 문장에서
  나온 할 일은 다시 넣지 않는다.

**일정과 공유**
- 일별·주별·월별 캘린더. 접을 수 있고 기본 화면은 최근 노트 목록이다.
- 팀(Cognito 그룹) 단위 공유. 한 노트를 여러 팀에 동시 공유할 수 있고 "나만 보기"도 된다.
- 다른 팀 노트는 목록·캘린더·직접 접근 모두 차단된다. 403이 아니라 404로 응답해 ID 존재 여부도
  노출하지 않는다.

**계정**
- 자체 회원가입 없음. 관리자가 계정을 만들어 임시 비밀번호를 직접 전달한다.
- 로그인 후 비밀번호 변경, 관리자용 사용자·팀 관리 화면.
- 매 요청마다 계정 상태와 팀을 Cognito에서 다시 읽는다. 계정을 비활성화·삭제하거나 팀에서 빼면
  다음 요청부터 바로 반영된다(로그인 토큰이 남아 있어도).

**ONTOLOGY (관계 그래프)**
- 회의마다 무엇이 무엇과 어떻게 얽혀 있는지(고객사 · 워크로드 · 마일스톤 · 이슈 · AWS 리소스 ·
  대응·결정·약속 · 사람, 그리고 막음 · 영향 · 대응 · 정함 · 담당 같은 관계)를 뽑아 회의를 가로지르는
  그래프로 잇는다. 같은 이름은 회의가 달라도 한 점이다.
- 상단 「ONTOLOGY」 탭. 공유 범위·기간·종류로 좁히고 이름으로 찾는다. 점을 누르면 연결마다
  근거 — 어느 회의, 몇 분, 원문 한 줄 — 가 나오고 누르면 그 회의로 간다.
- 대상이 150개를 넘으면 전체를 다 그리지 않는다(회의 75건이면 1,100개쯤 된다). 연결이 많은 것만 그리고
  몇 개를 뺐는지 적는다. 점을 누르거나 이름을 찾으면 그 대상과 바로 이어진 것만 다시 그린다.
- 연결은 두 단계로 표시한다. **실선**은 회의에서 직접 말했고 그 문장이 전사문에서 확인된 것,
  **점선**은 AI가 추론했거나 원문을 찾지 못한 것이다. 점선은 사실처럼 쓰지 않는다.
- 볼 수 있는 범위는 목록과 같다. 내 팀과 "나만 보기" 회의의 그래프만 보이고, 같은 이름의 대상이라도
  다른 팀 회의에서 나온 근거는 오지 않는다.

**AI 에이전트 연결 (MCP)**
- Claude Code·Cursor·Claude Desktop 같은 AI 에이전트가 **내가 볼 수 있는** 미팅노트와 전사문을
  조회한다. 읽기 전용.
- 웹에서 연결 키를 발급받아 에이전트 설정에 붙여 넣으면 끝. 키 유효기간은 30/90/365일.
- 도구 6개: `list_meetings`(최신순 목록), `search_meetings`(제목·노트 검색), `get_meeting_note`,
  `get_meeting_transcript`(화자별 전사문, 길면 나눠서), `search_graph`(관계 그래프에서 대상 찾기),
  ※ `search_meetings`는 위 「회의 검색」과 같은 색인을 쓴다(제목·노트·전사문, 단어+의미).
  `graph_connections`(한 대상의 모든 연결과 근거).
- 키를 폐기하거나, 팀에서 빠지거나, 비밀번호를 바꾸면 에이전트는 다음 요청부터 바로 볼 수 없다.

**처리 상태**
- `업로드 → 음성 인식 → 정밀 전사 → 보정·노트 작성` 4단계를 진행률 바로 표시한다.
- 퍼센트는 쓰지 않는다. Transcribe가 완료율을 주지 않으므로 만들면 거짓 숫자가 된다.

---

## 사용 방법

### 처음 들어갔을 때

1. 관리자에게 받은 주소로 접속 → **로그인** → 임시 비밀번호로 첫 로그인 시 새 비밀번호를 정한다.
2. **녹음 시작**을 누르면 마이크 권한을 묻는다. 허용하면 녹음이 시작된다.
3. 회의가 끝나면 **정지** → **업로드**. 이후는 자동이다.
4. 처리가 끝나면 목록에 노트가 나타난다. 화면을 열어두면 자동으로 갱신된다.

이미 녹음한 파일이 있으면 **파일 업로드**를 쓰거나 창에 끌어다 놓는다. 이때 회의 일정
(년월일·시간)을 지정할 수 있다.

### 노트 다루기

- **미팅노트 / 전사문** 탭으로 전환.
- **노트 수정** — WYSIWYG 편집기가 열린다. `/`를 입력하면 제목·목록·표를 삽입할 수 있다.
- **노트 재생성** — 전사문에서 노트를 다시 만든다. 직접 수정한 노트가 있으면 경고한다.
- **화자 이름 지정** — `spk_0` 같은 라벨에 실제 이름을 넣고, 소속(고객/AWS/모름)을 고른다.
- **공유 범위 변경** — 팀 배지 옆 버튼. 본인이 속한 팀만 선택할 수 있다.
- **공유 범위로 보기** — 왼쪽 목록의 각 회의는 공유 범위(팀, 나만 보기)마다 색 띠와 이름표를
  단다. 검색창 아래 드롭다운으로 한 범위만 골라 보고, 옆의 **색상**으로 범위별 색을 바꾼다. 색은
  계정에 저장되어 어느 기기에서나 같다.

### 팀 만들기 · 사용자 초대

우측 상단 `···` → **팀 만들기 · 사용자 초대**. 누구나 쓸 수 있다.

- **새 팀 만들기** — 만든 사람이 첫 팀원이 된다. 이미 있는 이름이나 예전에 쓰던 이름은 쓸 수
  없다. 지운 팀의 회의는 팀 이름을 그대로 달고 남아 있어서, 같은 이름을 다시 만들면 그 회의가
  새 팀에 보이기 때문이다.

- 내가 속한 팀으로만 초대할 수 있고, 관리자 권한은 줄 수 없다. 이미 계정이 있는 사람은 관리자가
  팀에 추가한다.
- 초대받은 사람은 그 팀의 회의·전사문·노트를 모두 보게 된다.
- 결과 화면의 임시 비밀번호는 저장되지 않으므로 그 자리에서 복사해 전달한다.
- **복사** — 전문을 클립보드로 가져간다.

### 관리자

우측 상단 `···` → **사용자 관리**.

- **계정 만들기** — 이메일과 팀을 지정한다. 아무 팀이나 고르거나 새 팀을 만들 수 있고 관리자
  권한도 줄 수 있다는 점이 「사용자 초대」와 다르다. 결과 화면의 임시 비밀번호는 **저장되지 않으므로 그
  자리에서 복사해 전달**해야 한다. 「안내문 전체 복사」가 주소·아이디·비밀번호를 한 번에 담아 준다.
- **팀 추가** — 기존 팀은 드롭다운에서 고르고, 새 팀은 `＋ 새 팀` 버튼으로 만든다. 타이핑으로만
  추가하면 오타 하나가 중복 팀을 만든다.
- **비밀번호 재발급** — 임시 비밀번호 7일 기한이 지난 계정에 쓴다.

메일 발송은 쓰지 않는다. Cognito 기본 발신자는 Gmail이 버리고 SES는 도메인 DKIM이 필요해서,
초대 정보를 직접 전달하는 방식으로 정착했다.

### Mac 앱

브라우저 대신 독(Dock)에 둔 앱으로 쓸 수 있다. 사이트를 macOS 자체 WebKit 창에 띄우는 작은 앱(설치 파일
약 190KB, Apple Silicon·Intel 공용)이고, 기능은 웹과 같다 — 화면을 고치면 앱도 바로 바뀐다.

- **받는 곳:** 사이트 오른쪽 위 「⋯ → Mac 앱 받기」. 버전·크기와 설치 방법이 함께 나온다(Mac 앱 안에서는 이 메뉴가 숨는다).
- **새 버전 올리기:** `Info.plist`의 `CFBundleShortVersionString`을 올리고 빌드한 뒤 게시한다.

```bash
SITE_URL=https://<배포 도메인> desktop/macos/build.sh     # → desktop/macos/dist/MONOLITH-<버전>.dmg
.venv/bin/python desktop/macos/publish.py               # 사이트의 /downloads/ 에 올리고 mac.json 갱신
```

  설치 파일은 사이트 버킷의 `downloads/` 아래에 있고, 사이트 배포는 이 경로를 건드리지 않는다(`exclude`).
  사이트의 다른 정적 파일처럼 로그인 없이 받을 수 있다 — 안에 든 것은 사이트 주소뿐이다.
- dmg를 열어 MONOLITH를 「응용 프로그램」으로 끌어 넣는다. 처음 녹음할 때 마이크 권한을 묻는다.
- Apple 공증을 받지 않은 앱이라, 다른 Mac에서 내려받은 사본은 처음 열 때 막힌다. 시스템 설정 →
  개인정보 보호 및 보안 → 「그래도 열기」를 한 번 누르면 된다.
- 창을 닫아도 녹음은 계속된다(독 아이콘으로 다시 연다). 녹음 중에 종료하면 한 번 묻는다.
- 「파일 업로드」, 확인 창, 업로드 전 녹음 내려받기(다운로드 폴더), ⌘C/⌘V, ⌘R 새로고침,
  「보기 → 브라우저에서 열기」가 된다. 사이트 밖 링크는 기본 브라우저로 연다.
- `build.sh --test`는 빌드한 앱을 잠깐 띄워 사이트가 뜨는지와 녹음 기능(MediaRecorder·마이크 API)이
  있는지 확인하고 닫는다.

### AI 에이전트에 연결하기

1. 우측 상단 `⋯` → **AI 에이전트 연결**.
2. 키 이름(예: 「회사 노트북 Claude Code」), 유효기간, **현재 비밀번호**를 넣고 **키 발급**.
   비밀번호를 다시 묻는 이유: 로그인 세션은 8시간이지만 키는 1년까지 가므로, 세션만 탈취돼서는
   키를 만들 수 없어야 한다.
3. 발급 화면에서 쓰는 에이전트의 설정을 **복사**한다. 키는 이 화면에서 한 번만 보인다(서버에는
   해시만 남는다).
   - **Claude Code** — 터미널에 붙여 넣는다:
     `claude mcp add --scope user --transport http meeting-notes <URL> --header "Authorization: Bearer <키>"`
   - **Cursor·VS Code 등** — `mcp.json`에 붙여 넣는다.
   - **Claude Desktop** — `claude_desktop_config.json`에 붙여 넣는다(`mcp-remote` 경유, Node.js 필요).
4. 에이전트에게 묻는다: 「지난주 Redis 관련 회의에서 정한 거 정리해줘」,
   「CDP 킥오프 회의 액션아이템 중 내 담당만 뽑아줘」.

키 목록에서 마지막 사용 시각을 보고, 쓰지 않는 키는 **폐기**한다. 키는 비밀번호처럼 다루고 저장소에
커밋하지 않는다(`--scope user`가 키를 프로젝트 밖에 두는 이유다).

#### 등록 확인

```bash
claude mcp list
# meeting-notes: https://<배포 도메인>/mcp (HTTP) - ✔ Connected
```

등록한 뒤에는 Claude Code 세션을 새로 열어야 도구가 보인다(실행 중인 세션은 새 MCP 서버를
자동으로 불러오지 않는다). 대화를 이어가려면 `claude --continue`. 세션에서 `/mcp`로 연결 상태를
볼 수 있다.

#### 써 보면 — 에이전트가 도구를 어떻게 엮는가

실제 Claude Code 세션에서 확인한 흐름이다. 에이전트가 질문에 맞춰 도구를 스스로 고르고 이어 부른다.

| 질문 | 에이전트가 한 일 |
|---|---|
| 「○○ 팀 최근 미팅 내용 요약해줘」 | `list_meetings(team=○○, limit=5)` → 가장 최근 회의의 `get_meeting_note` → 배경·결정사항·액션아이템·미확인 사항으로 요약 |
| 「○○ 관련해서 지원했던 것들을 시간순으로, 무슨 문제였고 어떻게 해결했는지 정리해줘」 | `search_meetings(query=○○)`로 관련 회의 8건을 찾고 → 같은 녹음이 두 번 올라간 중복을 걸러 → 5건의 `get_meeting_note`를 읽은 뒤 회의별 「문제 → 조치/결과」 표와 "아직 확인 안 된 것"으로 재구성 |

잘 되는 질문의 형태:

- **기간·팀으로 좁히기** — 「지난주 ○○ 팀 회의」, 「10월에 있었던 회의 목록」
- **주제로 찾기** — 「Redis 관련 회의 다 찾아서 결정사항만」 (제목과 노트 본문을 검색한다)
- **여러 회의를 엮기** — 「○○ 건이 어떻게 진행됐는지 회의 순서대로」, 「액션아이템 중 아직 안 끝난 것」
- **누가 무슨 말을 했는지** — 「그 회의에서 비용 얘기는 누가 했어?」 (`get_meeting_transcript`로 화자별
  전사문을 읽는다. 길면 `next_offset`으로 나눠 읽는다)

알아둘 점:

- 노트에 화자 이름을 지정하지 않았으면 `spk_0` 같은 라벨로 답한다. 웹의 「화자 이름 지정」에서
  넣어 두면 다음 조회부터 이름으로 나온다.
- 검색은 최근 회의부터 최대 200건의 노트를 본다. 더 오래된 회의는 `from`/`to`로 기간을 지정한다.
- 정밀 전사가 실패한 회의(GPU 장애 기간 등)는 보정 전 원문으로 만든 노트라, 에이전트가 그 사실을
  전사문 머리말에서 알 수 있다.

---

## 아키텍처

```
브라우저 ──HTTPS──> CloudFront ─┬─ default → S3 (정적 SPA)       [OAC, 퍼블릭 차단]
                                ├─ /api/*  → Lambda Function URL [AWS_IAM + OAC]
                                │             └─ X-Id-Token 검증
AI 에이전트 ──HTTPS──────────────┘─ /mcp     → Lambda Web Function [IamAuth + OAC always-amz-auth]
                                              └─ Authorization: Bearer <연결 키> 검증

로그인: 앱 화면에서 Cognito 사용자 풀에 직접(SRP, Amplify Auth) — 비밀번호는 브라우저 밖으로 안 나감

업로드: POST /api/uploads → presigned PUT → S3 uploads/
          │ S3 → EventBridge (Object Created)
          ▼
   IngestFn ── mvhd 파싱 → Transcribe 시작 (ko-KR, 화자분리)
          │ EventBridge (Transcribe Job State Change)
          ▼
   TranscribeCompleteFn ── 화자별 대화문 생성 → RefineFn 호출
          ▼
   RefineFn ── SSM SendCommand → GPU 서버에서 Cohere Transcribe 2.0 전사 (단어 + 단어별 시각)
          │ S3 → EventBridge (qwen-transcripts/*.turns.json, 실패 시 *.failed 도착)
          ▼
   SummarizeFn ── Cohere 단어 + Transcribe 화자(시각으로 맞춤) → Opus 5.5 가 Transcribe 와 대조해
                  단어·화자 보정 → 화자별 고객/AWS 판정 + 노트 → DONE
          │ 비동기 호출
          ▼
   ExtractGraphFn ── Opus 5.5 가 대상·관계·근거 추출 → 온톨로지·원문 대조 → GraphFn(put)
   TaskExtractFn ── Opus 5.5(effort low)가 할 일·담당·기한·고객사 추출 → DynamoDB (MEETING#id / TASK#id)

   GraphFn (VPC, 외부 경로 없음) ──SPARQL 8182, IAM──> Neptune (RDF, 회의마다 named graph)
      ▲ ApiFn(GET /api/graph) · MCP 서버가 "읽을 수 있는 회의 ID 목록"을 넘겨 호출

   SearchIndexFn ── 노트 작성·수정, 제목 변경, 삭제 때 비동기 호출
          │ 제목·노트·전사문을 문단 단위로 자르고 Titan V2로 임베딩
          ▼
   OpenSearch Serverless (NextGen, 벡터 컬렉션) ── 한국어 단어 + 의미 검색
      ▲ ApiFn(GET /api/search) · MCP search_meetings 가 읽을 수 있는 회의 ID로 걸러 조회

   ReaperFn (10분 주기) ── 중간에 멈춘 미팅 보정
```

### 왜 이런 구조인가

**CloudFront 하나만 노출.** S3 버킷 두 개 모두 퍼블릭 완전 차단이고, API는 Function URL을
`AWS_IAM`으로 잠근 뒤 OAC로만 접근한다. 데이터는 전부 JWT가 필요하다.

**토큰이 `Authorization`이 아니라 `X-Id-Token`에 실린다.** OAC가 `SigningBehavior: always`로
origin 요청에 직접 서명하면서 뷰어의 `Authorization` 헤더를 덮어쓴다. `no-override`로 피할 수도
없다 — 그러면 CloudFront가 서명을 하지 않고 `AWS_IAM` Function URL이 403을 반환한다.

**POST/PUT은 브라우저가 body 해시를 계산한다.** Lambda Function URL은 unsigned payload를
지원하지 않으므로 프런트가 `x-amz-content-sha256`을 직접 채운다. 빠뜨리면 모든 변경 요청이
`InvalidSignatureException`이 된다.

**MCP는 Function URL이 아니라 Lambda Web Function이다.** MCP 클라이언트는 모든 메시지를 POST로
보내는데, OAC 뒤의 Function URL은 POST마다 클라이언트가 본문 해시를 보내야 한다 — 고정 헤더만
설정할 수 있는 에이전트로는 불가능하다. Web Function 원본에서는 CloudFront가 본문을
`UNSIGNED-PAYLOAD`로 대신 서명하고 뷰어의 `Authorization` 헤더를 그대로 넘긴다. 엔드포인트는
`IamAuth`이고 리소스 정책이 이 배포만 허용하므로 Function URL과 같은 수준으로 잠겨 있다.

**그래프는 RDF, 회의 하나가 named graph 하나.** 권한이 회의 단위라서 저장 단위도 회의다. 읽을 때
API와 MCP 서버가 목록과 같은 규칙으로 읽을 수 있는 회의를 먼저 고르고, 그 ID만 GraphFn에 넘긴다.
GraphFn은 `VALUES ?g`로 그 그래프들만 묻는다 — 쿼리 안에 팀 조건을 넣지 않으므로 조건을 빠뜨려
새는 경로가 없다. 사용자나 에이전트가 SPARQL을 직접 쓰는 길은 없다. 관계 하나하나는 근거 문장·
발언 시각·추론 여부를 단 Assertion 노드이고, 직접 말했고 원문에서 확인된 것만 평범한 트리플로도
쓴다. 어휘(클래스 7개, 관계 10개)와 SHACL 모양은 `api/src/graph/ontology.ts` 한 곳에서 나온다.

**검색 색인에는 권한 정보가 없다.** 문단마다 회의 ID만 붙어 있다. 읽을 때 API와 MCP 서버가
목록과 같은 규칙으로 읽을 수 있는 회의 ID를 먼저 정하고, 그 ID로만 걸러서 묻는다. 그래서 공유를
풀거나 팀에서 빠지면 색인을 고칠 것 없이 다음 검색부터 바로 안 보인다. 색인에 쓰는 것은
SearchIndexFn 하나이고, API와 MCP 서버는 읽기 권한만 있다(데이터 접근 정책으로 강제). 공개 엔드포인트
지만 이 세 역할의 SigV4 서명 없이는 들어갈 수 없고, 대시보드는 네트워크 정책에서 아예 열지 않았다.

**한국어 형태소 분석만으로는 부족했다.** OpenSearch의 nori 분석기는 「M8I」를 m/8/i로,
「알파라이」를 알파/라/이로 자르고, 「이었으나」「거죠」「입니다」에서 나온 「이」가 거의 모든 문단에
걸렸다. 그래서 주 검색은 두 글자 조각(영문·숫자는 통째로)으로 하고, nori는 구절 일치에만 쓴다.
의미 검색의 기준값(유사도 0.27)은 실제 문단 2,141개로 쟀다. 엉뚱한 질문 4개(양자컴퓨터·야유회·축구·
배당금)의 최고점이 0.19~0.24였고, 실제 질문의 관련 문단은 0.29~0.64였다(「오인 마이그레이션」은
0.385). 질문 9개로 잰 출발점이라 회의가 쌓이면 다시 잰다.

**Neptune은 나갈 길이 없는 VPC 안에 있다.** 서브넷은 isolated, NAT·IGW·라우트가 없다. Neptune
보안그룹은 GraphFn 보안그룹에서 오는 8182만 받고, GraphFn은 Neptune 8182로만 나간다. IAM 인증이라
비밀번호도 없다. VPC 안에서 도는 함수는 GraphFn 하나뿐이다(나머지가 VPC 밖에 있어야 Bedrock·
Cognito를 NAT 없이 쓴다).

**Step Functions 대신 EventBridge.** Step Functions에는 Transcribe용 `.sync` 통합이 없어서 결국
폴링 루프를 손으로 짜게 된다. `Transcribe Job State Change`가 네이티브 완료 신호이고 실패 시
사유까지 실어 준다. 단 이 이벤트는 **best-effort 전달**이므로 `ReaperFn`이 필수 보정 장치다
(선택적 장식이 아니다).

**전사문·노트 본문은 S3에, DynamoDB에는 키와 프리뷰만.** 단어별 타임스탬프가 붙은 diarization
JSON이 수백 KB로 DynamoDB 400KB 항목 한계를 넘는다.

**GPU는 상주 인스턴스 한 대, SSM으로 작업 전달.** 회의마다 인스턴스를 띄우면 엔진 설치와 모델
로딩에 15~20분이 들어(이전 엔진 vLLM 기준 실측) 실제 전사보다 준비가 비싸다. 상주 서버는 그 상태를 따뜻하게
유지한다. HTTP 서비스를 띄우지 않은 이유는 인바운드 포트·보안그룹·프로세스 관리가 전부
불필요해지기 때문이다.

---

## 인프라 구성

| 구성요소 | 사양 |
|---|---|
| S3 | 2개 버킷(정적 사이트, 데이터). 모두 `BLOCK_ALL`, SSE-S3, HTTPS 강제 |
| CloudFront | PriceClass 200(서울 포함), OAC 3개(S3, API, MCP), `errorResponses` 없음 |
| DynamoDB | 단일 테이블, on-demand, PK `pk` / SK `sk`, GSI1(팀·시각), TTL, PITR 35일 |
| Cognito | 사용자 풀(Essentials, 자체가입 차단), 앱 안 로그인(SRP), 팀 = `team-*` 그룹, 관리자 = `admins`. 관리형 로그인 페이지도 앱 색으로 꾸며 두었지만 앱은 쓰지 않음 |
| Lambda | 10개 · Node 22 · ARM64 · 로그 보존 14일 |
| Lambda Web Function | MCP 서버 1개 · nodejs24.x · 초당 100요청 상한 · 실행 환경 최대 2개 |
| Transcribe | batch, `ko-KR`, `ShowSpeakerLabels`, 최대 10명 |
| Bedrock | `global.anthropic.claude-opus-5-5` (Converse API). 보정은 effort `low`, 노트는 `high` |
| GPU 서버 | g5.xlarge (A10G 22GB) 1대 상주, Cohere Transcribe 2.0 (transformers). NVIDIA Nemotron도 설치돼 있어 `GPU_ENGINE=nemotron`으로 되돌릴 수 있다 |
| EventBridge | 규칙 4개(업로드, Transcribe 완료, GPU 전사문·실패 표식 도착, 리퍼 10분) |
| Neptune | Database 1.5.0.1, db.t4g.medium 1대, IAM 인증, 저장 암호화, 삭제 보호, 백업 7일 |
| VPC | 그래프 전용. isolated 서브넷 2개(AZ 2개), NAT·IGW 없음 |
| OpenSearch Serverless | NextGen 컬렉션 그룹(10분 쉬면 0으로, 최대 OCU 검색 2·색인 2), 벡터 컬렉션 1개, AWS 소유 키 암호화 |
| Bedrock 임베딩 | `amazon.titan-embed-text-v2:0`, 1024차원 |

| 함수 | 메모리 | 타임아웃 | 역할 |
|---|---|---|---|
| `ApiFn` | 512MB | 29s | 단일 API 라우터 (CloudFront origin 타임아웃 아래로) |
| `IngestFn` | 1024MB | 60s | mvhd 파싱, Transcribe 시작 |
| `TranscribeCompleteFn` | 1024MB | 120s | 화자별 대화문 생성 |
| `RefineFn` | 256MB | 60s | GPU 서버에 SSM 명령 전달만 |
| `SummarizeFn` | 512MB | 900s | 단어·화자 맞춤, Opus 5.5 보정·소속 판정 + 노트 생성 |
| `ReaperFn` | 512MB | 300s | 멈춘 미팅 복구 |
| `ExtractGraphFn` | 512MB | 900s | 관계 추출, 검증, 그래프 기록 (재시도 없음 — 실패는 `graphStatus: FAILED`) |
| `GraphFn` | 512MB | 60s | Neptune에 닿는 유일한 함수. 쓰기·지우기·읽을 회의만 묶어 읽기 |
| `TaskExtractFn` | 512MB | 300s | 회의의 할 일 추출 (재시도 없음 — 실패는 `tasksStatus: FAILED`) |
| `SearchIndexFn` | 512MB | 300s | 검색 색인에 쓰는 유일한 함수. 회의를 문단으로 잘라 임베딩해 쓰고, 남은 문단·지운 회의를 정리 |

### 비용 (59분 회의 1건)

| 항목 | 비용 |
|---|---|
| Transcribe batch 58.7분 × $0.006 | $0.352 |
| Bedrock 단어·화자 정리 + 소속 판정 + 노트 (Opus 5.5) | ~$1.29 (추정 — 아래) |
| GPU g5.xlarge 전사 약 1.5분 (Cohere, 39·87분 회의 실측 88·95초) | ~$0.03 |
| Bedrock 관계 추출 (Opus 5.5, effort high) | ~$0.25 (이 회의가 아니라 회의 75건의 실측 중앙값, 최대 $0.66) |
| Bedrock 할 일 추출 (Opus 5.5, effort low) | ~$0.08 (회의 81회 실측 중앙값, 최대 $0.25) |
| Bedrock 검색 임베딩 (Titan V2, 1K 토큰당 $0.00002) | 반올림 오차 (기존 회의 75건 전부가 약 2센트, 추정) |
| S3 · Lambda · DynamoDB · CloudFront | 반올림 오차 |
| **합계** | **약 $2.0** |

Bedrock 줄은 2026-12-22에 처리한 회의 두 건의 실측(토큰 수 × Bedrock global 표시 가격, 입력 $4 · 출력
$20 / 100만 토큰)에서 분당 비용을 내어 58.7분으로 환산한 값이다. 39분 회의는 입력 81,638 · 출력 26,186
토큰으로 $0.85, 87분 회의는 입력 196,433 · 출력 56,350 토큰으로 $1.91이었다(분당 $0.022). 출력이 큰
까닭은 Opus가 전사문 전체를 정리해 다시 쓰기 때문이다(비용의 약 60%가 출력 토큰). **「노트 재생성」도 이 비용이
다시 든다.**

**GPU 서버를 켜둔 시간이 실질적인 고정비다.** g5.xlarge는 $1.006/시간이므로 하루 종일이면
$24다. 쓸 때만 켜는 것을 권한다:

```bash
aws ec2 stop-instances  --instance-ids <id> --region us-east-1
aws ec2 start-instances --instance-ids <id> --region us-east-1
```

GPU 서버가 SSM·S3에 닿는 VPC 엔드포인트 2개가 월 $15쯤 더 든다(인터페이스 $0.01/시간 × 2, us-east-1
표시 가격). 이 계정은 인터넷 게이트웨이로 나가는 길이 보안 설정으로 막혀 있어서 필요하다
([docs/INFRASTRUCTURE.md](docs/INFRASTRUCTURE.md) 4절).

**Neptune도 고정비다.** db.t4g.medium $0.093/시간 × 730시간 ≈ 월 $68, 여기에 저장 GB당 월 $0.10과
I/O 요청 100만 건당 $0.20이 붙는다(us-east-1 표시 가격). 회의 4건을 넣었을 때 트리플이 1,190개였으니
회의 수백 건까지는 저장·I/O 비용이 인스턴스 비용에 비해 무시할 만하다(추정).
쓰지 않는 동안 줄이려면 `aws neptune stop-db-cluster`로 멈출 수 있지만 7일 뒤 자동으로 다시 켜진다.

**검색은 쓰는 동안 시간당 $0.72다.** OpenSearch Serverless는 OCU 시간당 $0.24이고, 쓰는 동안 검색 2 +
색인 1 OCU가 떠 있었다(CloudWatch 실측). 10분간 아무도 검색하지 않으면 0으로 내려가 저장 비용만
남는다(문단 2,141개면 벡터와 본문을 합쳐 약 10MB, 추정). 업무 시간 내내 누군가 검색하면 하루 약 $6, 하루 1~2시간이면
$1 안팎이다(추정). 대신 한동안 안 쓰다가 하는 첫 검색은 느리다 — 아래 「알려진 제약」.

정지해도 설치와 모델 캐시는 EBS에 남는다. 서버가 꺼져 있으면 `RefineFn`이 자동으로 Transcribe
전사문만으로 노트를 만들므로 회의를 잃지 않는다. GPU를 제외한 나머지는 전부 scale-to-zero다.

---

## 측정 결과

### 공개 라벨링셋 — 한국어 CER (같은 문장, 같은 채점)

두 세트 모두 사람이 받아 적은 정답이 있는 **낭독** 음성이다. 정규화는 구두점·띄어쓰기 제거와
숫자 표기 통일. FLEURS는 정답에 "2019년", "비슈케크(Bishkek)", "70km"처럼 말한 대로가 아닌
표기가 섞여 있어, 그런 문장을 뺀 136개를 기준으로 하고 200개 전체도 함께 적었다.

| 모델 | 가중치 | Zeroth 200 | FLEURS 136 | FLEURS 200 전체 |
|---|---|---|---|---|
| Cohere Transcribe 2.0 (2B) — 지금 GPU 엔진 | 공개, Apache 2.0 | 3.76% | **0.70%** | **3.63%** |
| Qwen3-ASR-1.7B | 공개, Apache 2.0 | **3.64%** | 1.17% | 4.18% |
| Cohere Transcribe 2.0 nano (0.45B) | 공개, Apache 2.0 | 4.31% | 1.23% | 4.06% |
| AWS Transcribe | 관리형 API | 4.34% | 1.06% | 4.09% |
| Whisper large-v3-turbo | 공개, MIT | 4.43% | 1.25% | 4.30% |
| NVIDIA Nemotron 3.5 ASR (0.6B) — 이전 GPU 엔진 | 공개 | 5.02% | 3.41% | 7.68% |
| Whisper large-v3 | 공개, MIT | 10.23% | — | — |

- **Zeroth에서는 Qwen3-ASR과 Cohere 2.0이 사실상 동률**이다(차이 0.12%p, 95% 구간 −0.29~+0.56).
  Qwen3-ASR을 2026-12에 다시 돌려도 3.66%로 9월 값과 같았다.
- **FLEURS에서는 Cohere 2.0이 다른 모든 엔진보다 낮다**(짝지은 부트스트랩 구간이 모두 0을 넘음).
- Nemotron의 FLEURS 200개 7.68%는 모델 카드의 한국어 수치(FLEURS 전체, CER 7.12%)와 가깝다 —
  설정 문제가 아니라 모델의 한국어 실력이다. 모델 카드가 보고하는 설정(ko-KR, 1.12초 청크)으로 쟀다.
- 낭독 음성이다. 회의(자유 발화·영어 용어·끼어들기)에서의 순위는 따로 재야 안다.

### 우리 회의 5건 (8~72분, 정답 전사문 없음)

정답이 없어 CER은 잴 수 없다. 대신 30초 구간 40개(회의마다 8개, 회의 전체에 고르게)를 네 엔진에
똑같이 넣고, Claude Opus가 엔진 이름을 가리고 순서를 섞은 채 네 결과를 대조해 실제로 말했을
내용을 재구성하고 각 결과의 오류를 셌다. **Opus는 소리를 듣지 않는다** — 정확도가 아니라
일치도와 뜻이 통하는지를 잰 것이다.

| 엔진 | 재구성 대비 CER | 가장 적게 틀린 구간(동점은 각자) | 노트의 영어 용어를 영어로 적음 |
|---|---|---|---|
| Cohere Transcribe 2.0 | **8.85%** | **34/40** | **90/195** |
| AWS Transcribe | 16.94% | 6/40 | 86/195 |
| Qwen3-ASR-1.7B | 17.33% | 3/40 | 81/195 |
| NVIDIA Nemotron 3.5 ASR | 30.84% | 0/40 | 0/195 |

- 판정자 없이 엔진끼리 비교해도 Cohere가 Qwen·Transcribe 모두와 가장 가깝다(서로 간 CER 15.5%, 15.0%;
  Qwen–Transcribe는 21.5%, Nemotron은 셋 모두와 28~33%).
- Nemotron은 영어 용어를 한글 소리로 적는다(5건 전사문 43,972자 중 영문자 88자). Nemotron을 쓰던
  파이프라인이 Transcribe 대조와 Opus 보정으로 영어 용어를 되살려야 했던 이유다.
- Cohere는 한 회의에서 맞장구 "예."를 189번 반복하는 환각이 한 번 나왔다. 다른 엔진에는 없었다.
  그래서 GPU 서버의 `gpu/cohere_run.py`가 같은 단어가 3번 넘게 이어지면 3번만 남긴다.
- 이 결과로 2026-12에 GPU 엔진을 Nemotron에서 Cohere로 바꿨다. 화자는 Transcribe가 나눈다.
- 스크립트: `scripts/meeting-asr-compare.py`(이 Mac) + `scripts/meeting-asr-server.py`(GPU 서버).
  회의 내용은 `output/meeting-compare/`에만 남고, `listen.html`에서 구간을 들으며 확인할 수 있다.

한국어는 CER(글자 오류율)로 잰다. 교착어라서 조사가 빠지면 WER은 50% 오류로 잡지만 CER은 3%고,
띄어쓰기 정답이 여럿이라 WER이 요동친다. OpenAI도 Whisper large-v3 발표 때 한국어만 CER로
측정했다.

**Whisper large-v3는 후보에서 제외했다** — 정확도 최하, 환각 최다. 오디오에 없는 문장을
덧붙인다: `…계산이 나옵니다.` **`또 말씀하셔가지고. 아직 익숙지가 않아요.`**

낭독체 데이터셋이므로 회의 음성(자유발화·다화자·영어 차용어)과 조건이 다르다. 아래 실제 회의
지표를 함께 봐야 한다.

### 실제 회의 (59분, 4화자)

| 지표 | Transcribe | Qwen3-ASR | Whisper turbo |
|---|---|---|---|
| 3연속 단어 반복(환각) | 3 | **1** | 92 |
| 표기 불일치 용어 | 3 | **1** | 3 |
| 영어 표기율 | 0% | 2% | **22%** |

긴 회의일수록 Whisper 환각이 심해진다. 68분 회의에서 `Q.` × 111회 연속, `네` × 76회 연속이
나왔다. Qwen은 0건이다.

### Sonnet 보정 후 (같은 59분 회의, 교체 전 Qwen3-ASR 엔진 기준)

| | Transcribe 원문 | 보정 후 |
|---|---|---|
| 글자수 | 24,590 | 24,803 (101% 보존) |
| 화자 | 4명 | 4명 유지 |
| 음차 | 배드락 9 / 베드락 2, 람다 11, 셰어드 리스폰서빌리티 | **전부 사라짐** |
| 영어 표기 | 0 | Bedrock 11, AgentCore 30, Lambda 13, OpenSearch 4, ElastiCache 2, CloudWatch 2 |

Transcribe만 쓰면 같은 단어를 `배드락`과 `베드락`으로 섞어 쓴다. 두 엔진을 대조하면 문맥상 맞는
쪽을 고르고 영어 원문으로 복원한다.

### 화자 분리 — NVIDIA Nemotron 3 Diarization과 비교

화자 정답이 있는 한국어 회의 데이터가 공개돼 있지 않아서, zeroth-korean 테스트셋의 화자
10명으로 2~6명 대화 15개(총 70분)를 합성해 정답 구간과 함께 만들었다. 같은 파일을 두 시스템에
넣었다.

| | Nemotron 3 Diarization | Transcribe (운영 설정) |
|---|---|---|
| DER — 2~4명 대화 9개 | 3.7% | 3.8% |
| DER — 5~6명 대화 6개 | **10.5%** | 3.8% |
| DER — 전체 | 6.3% | **3.8%** |
| 화자 수를 정확히 맞춘 대화 | 11/15 | **14/15** |
| 화자별 전사 정확도 (cpCER) | 10.9% | **5.3%** |

- DER은 0.25초 collar, 최적 화자 매칭. pyannote.metrics와 대조해 같은 값을 확인했다.
- Nemotron은 NeMo가 제공하는 후처리 설정 세 가지 중 가장 좋은 것(callhome)의 결과다.
  후처리 없이는 DER 10.0%였다.
- cpCER은 텍스트와 화자를 함께 채점한다. Nemotron 쪽은 NVIDIA 가이드의 결합
  파이프라인(Nemotron 3.5 ASR + Nemotron 3 Diarization) 출력이다. 6명 대화에서 26.6%까지
  올라간다.

**2~4명까지는 동률, 5명부터 Nemotron이 무너진다.** 합성 대화는 낭독체를 이어 붙인 것이라
겹침이 없고 화자마다 녹음 환경이 달라, 한 마이크로 녹음한 실제 회의보다 쉬운 조건이다.

이 측정 뒤 정밀 전사 엔진을 Qwen3-ASR에서 NVIDIA 결합 파이프라인으로 교체했다(2026-10). 화자와
단어가 한 엔진에서 함께 나왔다. 2026-12에는 단어를 Cohere Transcribe 2.0으로 바꾸면서(위
[우리 회의 5건](#우리-회의-5건-872분-정답-전사문-없음)) 화자를 다시 Transcribe에 맡겼다. Cohere는
화자를 나누지 못하고, 위 표에서 Transcribe가 5명 이상 대화에 더 강했다.

실제 회의 3건(23~68분)에는 화자 정답이 없어 정확도 대신 일치도를 봤다. 두 시스템이 모두 한
사람의 목소리를 들은 구간의 94~96%에서 같은 화자로 판정했다. Nemotron은 회의마다 화자를 한두
명 더 찾았는데, 모두 발화 시간의 1~3%짜리였다. 진짜 짧게 말한 사람인지 한 화자가 쪼개진
것인지는 정답 없이 가릴 수 없다.

### Cohere 단어 + Transcribe 화자 — 실제 회의 3건 미리 돌려 보기

운영에 넣기 전에 실제 회의 3건(7·21·42분)을 지금 파이프라인 그대로 돌려 보고, 결과는 이 Mac에만
저장했다(회의 데이터는 건드리지 않음). 회의마다 두 번씩 돌렸다.

| | 7분 | 21분 | 42분 |
|---|---|---|---|
| 화자 줄 수 (시각으로 맞춘 직후 → Opus 정리 후) | 28 → 43, 43 | 151 → 235, 240 | 123 → 153, 157 |
| 글자 수 비율 (정리 후 ÷ 정리 전) | ×0.986, ×0.983 | ×0.960, ×0.960 | ×0.997, ×1.001 |
| 5분 구간별 글자 수 변화 중 가장 큰 것 (두 번 중 큰 값) | 2.4% | 6.0% | 1.8% |
| 같은 문장이 두 번 들어간 줄 | 0 | 0 | 0 |
| 고객/AWS 판정 (두 번 모두 같음) | 전원 AWS | 고객 1 · AWS 2 | 전원 AWS |
| Opus 정리 + 판정에 걸린 시간 | 30초 | 65~66초 | 91~92초 |

- 줄이 늘어난 것은 Opus가 한 줄에 섞인 질문과 대답, 맞장구를 나눴기 때문이다. 글자 수는 거의 그대로라
  내용을 빼거나 지어내지 않았다고 본다. 21분 회의의 ×0.960은 Cohere가 반복한 맞장구를 지운 몫이 크다.
- 판정은 Claude가 전사문을 따로 읽고 내린 판단과 같았다. 정답 데이터가 있는 것은 아니다. AWS 사람끼리
  한 두 회의는 전원 AWS로 나왔다.
- 3건뿐이다. 판정이 어려운 회의(고객이 자기소개를 하지 않는 회의, 파트너사가 낀 회의)는 아직 재보지 않았다.
- 스크립트: `api/test/pipeline-preview.manual.ts`(읽기만 하고 로컬 폴더에 쓴다).

측정 스크립트: `scripts/ko-asr-bench.py`(위 표: 두 공개셋, 엔진 전부 — Nemotron만
`scripts/nemotron-eval.py fleurs`로 GPU 서버에서), `scripts/stt-compare.py`(회의 녹음 비교),
`scripts/nemotron-eval.py` + `scripts/nemotron-score.py`(Nemotron 화자 분리, GPU 서버에서 실행).

---

## 배포

전제: Node 22, AWS CLI 자격증명, CDK bootstrap 완료.

```bash
npm install
npm run deploy            # web 빌드 → cdk deploy

# 첫 관리자 만들기
POOL=<UserPoolId 출력값>
aws cognito-idp admin-create-user --user-pool-id $POOL \
  --username you@example.com \
  --user-attributes Name=email,Value=you@example.com Name=email_verified,Value=true \
  --temporary-password '<TempPw!23456>'
aws cognito-idp create-group --user-pool-id $POOL --group-name admins
aws cognito-idp create-group --user-pool-id $POOL --group-name team-yourteam
aws cognito-idp admin-add-user-to-group --user-pool-id $POOL \
  --username you@example.com --group-name admins
aws cognito-idp admin-add-user-to-group --user-pool-id $POOL \
  --username you@example.com --group-name team-yourteam
```

출력된 `SiteUrl`로 접속한다. 이 상태로 Transcribe만 쓰는 파이프라인이 완전히 동작한다.

**GPU 서버(정밀 전사)는 선택이다.** 구성 방법과 그 과정에서 겪은 실패들은
[docs/INFRASTRUCTURE.md](docs/INFRASTRUCTURE.md)에 정리했다.

### 검증

```bash
bash scripts/verify-deployed.sh          # 보안 경계 검사
python3 scripts/verify-template.py       # 합성된 템플릿 검사
COGNITO_ID_TOKEN=<admin token> MEETING_ID=<id> \
  bash scripts/verify-team-isolation.sh  # 팀 격리 (임시 계정 생성·삭제)
.venv/bin/python scripts/verify-mcp-isolation.py   # MCP 격리 32항목 (임시 계정·팀·합성 회의)
.venv/bin/python scripts/verify-recording-dedupe.py # 녹음 1건 = 회의 1건 (임시 계정, 오디오 업로드 없음)
.venv/bin/python scripts/verify-invite-and-preferences.py # 팀 생성·초대 범위·색상 저장 (임시 계정·팀)
.venv/bin/python scripts/verify-graph-isolation.py  # 관계 그래프 격리 (임시 계정·팀, 합성 그래프)
.venv/bin/python scripts/verify-search-isolation.py # 회의 검색 격리 23항목 (임시 계정·팀, 합성 회의)
.venv/bin/python scripts/verify-task-isolation.py   # 할 일 격리·수정·회의 연동 27항목 (임시 계정·팀, 실제 추출 1회)
npx esbuild api/test/tasks.manual.ts --bundle --platform=node --format=cjs \
  --outfile=api/test/.tasks-test.cjs && node api/test/.tasks-test.cjs  # 할 일 파싱·날짜·재추출 규칙
npx esbuild api/test/search.manual.ts --bundle --platform=node --format=cjs \
  --outfile=api/test/.search-test.cjs && node api/test/.search-test.cjs  # 문단 자르기·결과 합치기
npx esbuild api/test/graph.manual.ts --bundle --platform=node --format=cjs \
  --outfile=api/test/.graph-test.cjs && node api/test/.graph-test.cjs  # 추출 검증 단계 단위 검사
```

`verify-graph-isolation.py`는 모든 합성 회의에 같은 이름의 대상을 하나씩 넣는다. 그래프에서는 한
점이 되므로, 그 점에 붙어 오는 근거가 읽을 수 있는 회의 것뿐인지가 핵심이다. 웹 API와 MCP 도구
양쪽에서 남의 팀·위조한 "나만 보기" 그룹·추출 표시가 없는 회의의 사실이 오지 않는지, 공유를 걸고
풀거나 팀에서 빠지면 다음 호출에 바로 반영되는지, 회의를 지우면 그래프도 지워지는지 본다.

`verify-search-isolation.py`는 웹 API와 MCP 양쪽에서 남의 팀·위조한 "나만 보기" 그룹의 회의가 검색되지
않는지, 공유·팀 제외가 다음 검색에 바로 반영되는지, 노트·제목을 고치면 새 단어로 찾히는지, 회의를 지우면
그 글이 색인에서 실제로 지워지는지(지운 뒤 레코드를 되살려도 안 찾히는지) 본다.

`verify-task-isolation.py`는 남의 팀·위조한 "나만 보기" 그룹의 할 일이 안 보이고 고치거나 지울 수도
없는지(있는지조차 알 수 없게 404), 공유를 걸고 풀거나 팀에서 빠지면 바로 반영되는지, 회의를 지우면 할 일도
지워지는지 본다. 합성 회의 하나로 실제 추출도 돌려 「이번 주 금요일」(월요일 회의)이 그 금요일 날짜가 되는지,
사람이 고친 할 일을 재추출이 덮지 않는지 확인한다.

기존 회의의 할 일을 뽑을 때: `.venv/bin/python scripts/backfill-tasks.py [--dry-run]`

기존 회의를 검색 색인에 넣을 때(또는 색인이 빠진 회의를 다시 할 때):

```bash
.venv/bin/python scripts/backfill-search.py --dry-run
.venv/bin/python scripts/backfill-search.py [--all]
```

기존 회의를 그래프에 넣을 때(또는 추출이 실패한 회의를 다시 할 때):

```bash
.venv/bin/python scripts/backfill-graph.py --dry-run   # 대상만 보기
.venv/bin/python scripts/backfill-graph.py             # 오래된 회의부터 3개씩
```

`verify-mcp-isolation.py`는 키 발급부터 에이전트 호출까지 실제 경로로 확인한다: 남의 회의·위조한
"나만 보기" 그룹으로는 아무것도 안 보이고, 팀 제외·키 폐기·만료·계정 비활성화·비밀번호 변경·같은
이메일 재가입 어느 경우든 다음 호출이 바로 거부된다. 로그에 키가 남지 않는지도 본다.

---

## 저장 위치

| 데이터 | 위치 |
|---|---|
| 오디오 원본 | S3 `uploads/<meetingId>/` |
| Transcribe 원시 출력 | S3 `raw-transcripts/` (30일 후 자동 삭제) |
| 화자별 대화문 | S3 `transcripts/<meetingId>/dialogue.{json,md}` |
| GPU(NVIDIA) 화자별 전사문 | S3 `qwen-transcripts/<meetingId>.turns.json` (교체 전 Qwen 전사문은 `.txt`) |
| 보정 전사문 | S3 `transcripts/<meetingId>/reconciled.{json,md}` |
| 노트 | S3 `notes/<meetingId>/note.md` |
| 메타데이터·상태 | DynamoDB (본문 없음, 키와 500자 프리뷰만) |
| AI 에이전트 연결 키 | DynamoDB — SHA-256 해시만. 평문은 발급 응답에 한 번만 |
| 관계 그래프 | Neptune — 회의마다 named graph `urn:mn:graph:meeting:<meetingId>`. 회의를 지우면 함께 지운다 |
| 할 일 | DynamoDB — 회의에서 나온 일은 `MEETING#<id>` / `TASK#<id>`, 직접 추가한 일은 `SCOPE#<팀>` / `TASK#<id>` |
| 검색 색인 | OpenSearch Serverless `passages-v2` — 제목·노트·전사문의 문단 사본과 임베딩. 회의를 지우면 함께 지운다 |
| 업로드 전 녹음 | 브라우저 IndexedDB (업로드 확인 후 삭제) |

버킷은 퍼블릭 차단이고 presigned GET도 쓰지 않는다. 모든 읽기가 API Lambda를 거치며 거기서 팀
권한을 확인한다.

**노트에 버전 관리가 없다.** 저장하면 이전 내용을 덮어쓰고 버킷 버저닝도 꺼져 있어 되돌릴 수
없다. 필요하면 버저닝을 켜두는 편이 좋다(노트는 KB 단위라 비용은 거의 없다).

---

## 알려진 제약

- **아이폰 녹음은 화면을 켜둬야 한다.** iOS는 브라우저 탭이 백그라운드로 가면 녹음을 중단시킨다.
  긴 회의는 데스크톱이 안전하다.
- **브라우저·프로필마다 로컬 녹음이 따로다.** Chrome에서 녹음한 것은 Safari에서 보이지 않는다.
  "브라우저 데이터 삭제"는 업로드 전 녹음을 지운다.
- **화자 구분은 Transcribe가 한다.** 한국어 합성 대화에서 DER 3.8%였지만
  ([측정 결과](#화자-분리--nvidia-nemotron-3-diarization과-비교)), 한 마이크로 녹음한 실제 회의는 더
  어렵다. Opus가 문맥을 보고 줄을 다시 나누지만, Transcribe가 한 사람을 둘로 쪼갰거나 두 사람을 하나로
  묶은 것은 되돌리지 못한다. 최대 10명.
- **고객/AWS 판정은 대화 내용만 보고 한다.** 자기소개나 회사 이야기가 없으면 「모름」이 되고 왼쪽에
  놓인다. 「화자 이름 지정」에서 고치면 그 값이 계속 쓰인다.
- **엔진을 바꾸기 전 회의는 그대로다.** 2026-12 이전 회의의 전사문은 Nemotron(더 오래된 것은 Qwen3-ASR) 기준이다. 「노트 재생성」을
  하면 소속 판정은 새로 붙지만 단어는 바뀌지 않는다. Cohere로 다시 받아 적으려면 GPU 전사부터 다시 돌려야 한다.
- **Transcribe 원본은 30일 뒤 지워진다.** 그 뒤 노트를 다시 만들면 화자 경계를 Transcribe의 대화문(발언
  단위)에서 가져온다. 단어 단위보다 거칠다.
- **긴 녹음은 한 번에 올린다.** 87분 녹음이 약 86MB였다. 올리는 도중 연결이 끊기면 통째로 실패하고,
  서버에는 흔적이 남지 않는다. 녹음은 업로드가 확인된 뒤에야 기기에서 지우므로, 녹음한 그 브라우저의
  「업로드 전 녹음」에서 다시 올리면 된다.
- **GPU 서버가 끊겨도 바로 알아채지 못한다.** `RefineFn`은 서버가 켜져 있는지만 보고 작업을 보낸다.
  2026-12-22에 계정의 보안 설정이 바뀌어 서버가 SSM과 끊겼을 때, 회의들이 70분을 기다린 뒤에야
  Transcribe만으로 넘어갔다(지금은 VPC 엔드포인트로 고침 — [docs/INFRASTRUCTURE.md](docs/INFRASTRUCTURE.md) 4절).
- **「나만 보기」로 바꾼 회의는 중간에 멈추면 리퍼가 넘기지 못한다.** 리퍼는 등록된 팀만 훑는데, 공유
  범위를 바꿀 때는 등록하지 않는다. 그런 회의는 손으로 다시 보내야 한다(아래 인프라 문서 「실패한 미팅」).
- **8시간이 넘는 녹음은 전사되지 않는다.** Transcribe 배치의 최대 길이가 28,800초다. 정지를
  잊은 17.5시간짜리 녹음이 `Internal Failure`로 실패한 적이 있다(한도 초과로 추정).
- **Bedrock 과부하 시 노트 생성이 실패할 수 있다.** `ServiceUnavailableException`은 재시도하지만
  모델이 장시간 불안정하면 미팅이 `FAILED`가 된다. UI의 「노트 재생성」으로 다시 시도한다.
- **에이전트로 보낸 회의 내용은 그 에이전트의 모델로 간다.** 연결 키를 쓰는 순간 노트와 전사문이
  사용자의 에이전트(와 그 모델 제공자)에게 전달된다. 회사 정책상 외부 모델에 보내면 안 되는
  회의라면 키를 발급하지 않는다. 문제가 생기면 엔드포인트의 `RateLimit`을 0으로 바꿔 전체를
  즉시 막을 수 있다.
- **한동안 아무도 검색하지 않았다면 첫 검색이 느리다.** 검색 서버가 10분 쉬면 0으로 내려가고 다시 뜨는
  시간이다. 검색창을 누르는 순간 서버를 깨우기 시작하므로, 11분 쉰 뒤 검색창을 누르고 5초 뒤 검색어를
  넣었을 때 결과는 입력 후 16.4초에 왔다(깨우기 전에는 26.0초). 그동안 검색창은 불러온 목록에서 제목으로
  먼저 거른 결과와 「검색 서버를 깨우는 중」을 보여 주고, 첫 시도가 시간 안에 못 끝나면 한 번 더 묻는다.
  깨어 있을 때는 중앙값 1.15초(16회, 이 Mac에서 CloudFront 경유). 항상 빠르게 하려면 최소 OCU를 두면
  되지만 그만큼 고정비가 생긴다.
- **할 일은 AI가 뽑으므로 빠지거나 넘칠 수 있다.** 기존 회의 75건에서 408건을 뽑았다. 근거 문장은 407건이
  전사문에서 확인됐지만 기한이 있는 것은 55건, 담당이 있는 것은 133건뿐이다(회의에서 말하지 않았기 때문).
  프로젝트 이름은 음성 인식에 따라 갈릴 수 있다(예: 오딘/우딘). 고객사·프로젝트는 고쳐서 맞춘다.
- **노트를 손으로 고쳐도 할 일은 다시 뽑지 않는다.** 「노트 재생성」 때만 다시 뽑는다. 목록은 최근 1년 회의의
  할 일을 보여 준다.
- **「뜻이 비슷한 곳」은 관련이 약할 수 있다.** 의미 검색은 기준값을 넘은 문단만 보여 주지만, 비슷한
  말투의 다른 이야기가 걸리기도 한다. 그래서 단어가 실제로 있는 결과와 따로 표시한다.
- **관계 그래프는 노트를 만들 때 한 번 뽑는다.** 노트를 손으로 고치거나 화자 이름을 바꿔도 그래프는
  그대로다. 「노트 재생성」을 하면 다시 뽑는다. 추출은 모델이 하므로 빠뜨리거나 잘못 이을 수 있다 —
  그래서 연결마다 원문을 달고, 원문이 확인되지 않거나 추론한 연결은 점선으로 구분한다. 기존 회의 75건에서
  관계 1,201개를 뽑았고 그중 598개(50%)가 실선이었다. 나머지는 거의 모두 추론이고, 원문을 못 찾은 것은 2개였다.
- **한 사람이 볼 수 있는 그래프는 응답 하나에 담긴다.** 회의 75건이 1.2MB였다. Lambda 응답 한도가
  6MB이므로 이 밀도라면 기간 안의 회의가 약 370건(6MB ÷ 1.2MB × 75)을 넘을 때 「모든 공유 범위」 조회가 실패한다(추정).
  그 전에 기간을 줄이거나 서버에서 잘라 보내도록 바꿔야 한다. 75건 전체를 읽는 데는 3초가 걸렸다.
- **이름이 다르면 다른 대상이다.** 「오딘」과 「Odin」은 모델이 별칭으로 묶어 줄 때만 한 점이 된다.
  대소문자(M8I/m8i)만 자동으로 접는다.
- **관리자는 팀 배정을 바꿀 수 있으므로 사실상 모든 팀 노트를 볼 수 있다.** 다만 "나만 보기"
  노트는 관리자도 볼 수 없다(검증 완료).

---

## 라이선스

MIT
