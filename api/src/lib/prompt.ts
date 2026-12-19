/**
 * Builds the meeting-note prompt.
 *
 * The note carries its own title on the first line. That title becomes the
 * calendar block's label, so it has to be short enough to read in a grid cell —
 * hence the explicit length limit and the strict first-line contract.
 */

export interface NoteContext {
  /** Only set when the user named the meeting; otherwise the model titles it. */
  title?: string;
  attendees?: string[];
  startUtc?: string;
  durationSec?: number;
  speakers?: string[];
}

/** Marks the title line so it can be parsed back out unambiguously. */
export const TITLE_PREFIX = '# ';

/**
 * Builds the prompt that reconciles two transcripts of the same audio.
 *
 * Two engines run over every recording because each is good at something the
 * other is not, measured on our own meetings:
 *
 *  - **Transcribe** knows who spoke when. It is the only source of speaker turns
 *    and timestamps here, and its diarization is what the app already renders.
 *  - **Qwen3-ASR** writes the words more accurately. On a public labelled set it
 *    scored 3.64% CER against Transcribe's 4.34%, and on the 59-minute meeting it
 *    spelled Bedrock the same way all 11 times where Transcribe alternated
 *    between 배드락 (9x) and 베드락 (2x).
 *
 * So the wording comes from Qwen and the attribution from Transcribe. The model is
 * asked to align them by content rather than by timestamp: Qwen's text is one flat
 * run with no turn boundaries, and the two engines segment audio differently, so
 * matching on time alone would cut sentences in the wrong places.
 *
 * The output is parsed back into `DialogueTurn[]`, which is why the line format is
 * a hard contract rather than a suggestion.
 *
 * This call produces *only* the corrected transcript. Asking for the note in the
 * same response overran the output ceiling: reproducing a 59-minute transcript is
 * ~25k tokens before the note is even started, and the whole reply came back empty
 * with `stopReason=max_tokens`. The note is a second call over the corrected text,
 * which also means it reads clean input rather than two conflicting sources.
 */
export interface ReconcileContext extends NoteContext {
  /** Speaker labels of the transcript that supplies speakers, so the model knows the cast. */
  speakerLabels: string[];
}

export function buildReconcilePrompt(
  transcribeDialogue: string,
  qwenText: string,
  ctx: ReconcileContext,
): string {
  const lines: string[] = [
    '같은 회의 녹음을 두 개의 음성인식 엔진으로 전사했습니다.',
    '두 전사문을 대조해 하나의 정확한 전사문을 만들고, 이어서 미팅노트를 작성하세요.',
    '',
    '## 두 전사문의 성격',
    '',
    '**A. Transcribe 전사문** — 화자 구분과 발언 시각이 있습니다. 단어 정확도는 B보다 낮습니다.',
    '  띄어쓰기가 뭉개지거나(예: "해드려야되는부분이지만") 같은 영어 단어를 매번 다르게',
    '  음차하는 경향이 있습니다(예: Bedrock을 "배드락"과 "베드락"으로 혼용).',
    '',
    '**B. Qwen 전사문** — 단어가 더 정확하지만 화자 구분과 시각이 전혀 없습니다.',
    '',
  ];

  const meta: string[] = [];
  if (ctx.title) meta.push(`- 사용자가 지정한 회의명: ${ctx.title}`);
  const kst = toKst(ctx.startUtc);
  if (kst) meta.push(`- 일시(KST): ${kst}`);
  if (ctx.durationSec) meta.push(`- 길이: 약 ${Math.round(ctx.durationSec / 60)}분`);
  if (ctx.attendees?.length) meta.push(`- 참석자: ${ctx.attendees.join(', ')}`);
  meta.push(`- Transcribe가 찾은 화자: ${ctx.speakerLabels.join(', ')}`);
  lines.push('## 회의 정보', ...meta, '');

  lines.push(
    '## 작업 1 — 전사문 재작성',
    '',
    '- **말의 내용은 B(Qwen)를 기준으로** 쓰세요. B가 더 정확합니다.',
    '- **화자와 시각은 A(Transcribe)에서** 가져오세요. B에는 그 정보가 없습니다.',
    '- 시각이 아니라 **말의 내용을 맞춰서** 대응시키세요. 두 엔진의 구간 나눔이 다릅니다.',
    `- 화자는 A에 나온 라벨(${ctx.speakerLabels.join(', ')})만 쓰세요. 새 화자를 만들지 마세요.`,
    '- 양쪽이 다르게 적은 단어는 **문맥상 맞는 쪽**을 고르세요. 한쪽이 뜻이 통하지 않으면',
    '  그쪽이 오인식입니다.',
    '- 영어 기술 용어는 **원문 표기로 복원**하세요 (예: "배드락"·"베드락" → `Bedrock`,',
    '  "람다" → `Lambda`, "셰어드 리스폰서빌리티" → `Shared Responsibility`,',
    '  "에이전트 코어" → `AgentCore`). 같은 단어는 전체에서 한 가지로 통일하세요.',
    '- 같은 단어가 3번 이상 연속 반복되면(예: "네 네 네 네 네…") 음성인식 오류이므로',
    '  한 번으로 줄이세요.',
    '- 읽기 힘든 간투사("어", "음", "그", "뭐")는 **뜻이 바뀌지 않는 범위에서만** 정리하세요.',
    '- **없는 말을 만들지 마세요.** 한쪽에만 있고 다른 쪽에 없는 내용은 남기되,',
    '  양쪽 모두에 근거가 없는 문장은 쓰지 마세요.',
    '',
    '### 전사문 출력 형식 — 정확히 이 형식이어야 합니다',
    '',
    '```',
    '<<<TRANSCRIPT>>>',
    '[H:MM:SS] spk_0: 발언 내용',
    '[H:MM:SS] spk_1: 발언 내용',
    '<<<END>>>',
    '```',
    '',
    '- 한 줄에 한 발언. 줄 앞에 시각을 대괄호로, 그다음 화자 라벨과 콜론.',
    '- 시각은 A에 있는 값을 쓰세요. 발언이 길면 줄 안에서 이어 쓰고 줄을 나누지 마세요.',
    '- 같은 화자가 이어 말하면 하나의 줄로 합치세요.',
    '',
    '전사문만 출력하세요. 요약이나 노트는 쓰지 마세요 — 그것은 별도로 요청합니다.',
    '',
    '---',
    '',
    '## A. Transcribe 전사문 (화자·시각 있음)',
    '',
    transcribeDialogue,
    '',
    '## B. Qwen 전사문 (단어 정확, 화자 없음)',
    '',
    qwenText,
  );

  return lines.join('\n');
}

/**
 * Builds the prompt that corrects the GPU engine's transcript against Transcribe's.
 *
 * Since the switch to NVIDIA Nemotron, the GPU engine produces speaker-attributed
 * turns, so it is the base: its speakers and times are kept as they are, and its
 * words are corrected where Transcribe's reading of the same stretch makes more
 * sense. On our Korean benchmark Transcribe's words were the more accurate of the two
 * (CER 4.34% against 5.02%), which is why the model is told to pick whichever reading
 * fits the context rather than always deferring to the base.
 *
 * Transcribe's lines arrive with times but without speakers. Both engines number
 * their speakers `spk_N`, independently, and showing both numberings would invite
 * the model to mix them.
 *
 * Lines only Transcribe has are kept: the GPU engine's text came to 94–101% of
 * Transcribe's on three of our meetings, so it does drop some speech, and a note
 * missing what was said is worse than a line attributed by context.
 */
export function buildGpuReconcilePrompt(
  gpuDialogue: string,
  transcribeText: string,
  ctx: ReconcileContext,
): string {
  const labels = ctx.speakerLabels.join(', ');
  const lines: string[] = [
    '같은 회의 녹음을 두 개의 음성인식 엔진으로 전사했습니다.',
    '두 전사문을 대조해 하나의 정확한 전사문을 만드세요.',
    '',
    '## 두 전사문의 성격',
    '',
    '**A. NVIDIA 전사문 (기준)** — Nemotron 3.5 ASR과 Nemotron 3 Diarization의 출력입니다.',
    '  화자 구분과 발언 시각이 있습니다. 단어에는 오인식이 섞여 있습니다',
    '  (예: "화면 공유"를 "파면 공유"로).',
    '',
    '**B. Transcribe 전사문 (참고)** — 같은 구간을 다른 엔진으로 전사한 것입니다. 화자 정보는',
    '  일부러 뺐습니다. 띄어쓰기가 뭉개지거나 같은 영어 단어를 매번 다르게 음차하는 경향이',
    '  있습니다(예: Bedrock을 "배드락"과 "베드락"으로 혼용).',
    '',
  ];

  const meta: string[] = [];
  if (ctx.title) meta.push(`- 사용자가 지정한 회의명: ${ctx.title}`);
  const kst = toKst(ctx.startUtc);
  if (kst) meta.push(`- 일시(KST): ${kst}`);
  if (ctx.durationSec) meta.push(`- 길이: 약 ${Math.round(ctx.durationSec / 60)}분`);
  if (ctx.attendees?.length) meta.push(`- 참석자: ${ctx.attendees.join(', ')}`);
  meta.push(`- NVIDIA가 찾은 화자: ${labels}`);
  lines.push('## 회의 정보', ...meta, '');

  lines.push(
    '## 작업 — 전사문 재작성',
    '',
    '- **화자와 시각은 A를 그대로** 쓰세요. 화자를 바꾸거나 합치거나 새로 만들지 마세요.',
    `- 화자 라벨은 A에 나온 것(${labels})만 쓰세요.`,
    '- **말의 내용은 A를 기준으로** 하되, A의 단어가 뜻이 통하지 않거나 B와 다르면',
    '  **문맥상 맞는 쪽**을 고르세요. 한쪽이 뜻이 통하지 않으면 그쪽이 오인식입니다.',
    '- 시각이 아니라 **말의 내용을 맞춰서** 대응시키세요. 두 엔진의 구간 나눔이 다릅니다.',
    '- **B에만 있는 발언은 버리지 마세요.** A가 놓친 말입니다. B의 시각으로 끼워 넣고,',
    '  화자는 바로 앞뒤 A 발언의 화자 중 문맥에 맞는 쪽으로 하세요.',
    '- 영어 기술 용어는 **원문 표기로 복원**하세요 (예: "배드락"·"베드락" → `Bedrock`,',
    '  "람다" → `Lambda`, "셰어드 리스폰서빌리티" → `Shared Responsibility`,',
    '  "에이전트 코어" → `AgentCore`). 같은 단어는 전체에서 한 가지로 통일하세요.',
    '- 같은 단어가 3번 이상 연속 반복되면(예: "네 네 네 네 네…") 음성인식 오류이므로',
    '  한 번으로 줄이세요.',
    '- 읽기 힘든 간투사("어", "음", "그", "뭐")는 **뜻이 바뀌지 않는 범위에서만** 정리하세요.',
    '- **없는 말을 만들지 마세요.** 양쪽 모두에 근거가 없는 문장은 쓰지 마세요.',
    '',
    '### 전사문 출력 형식 — 정확히 이 형식이어야 합니다',
    '',
    '```',
    TRANSCRIPT_OPEN,
    '[H:MM:SS] spk_0: 발언 내용',
    '[H:MM:SS] spk_1: 발언 내용',
    TRANSCRIPT_CLOSE,
    '```',
    '',
    '- 한 줄에 한 발언. 줄 앞에 시각을 대괄호로, 그다음 화자 라벨과 콜론.',
    '- 시각은 A에 있는 값을 쓰세요(B에서 끼워 넣은 발언은 B의 시각). 발언이 길면 줄 안에서',
    '  이어 쓰고 줄을 나누지 마세요.',
    '- 같은 화자가 이어 말하면 하나의 줄로 합치세요.',
    '',
    '전사문만 출력하세요. 요약이나 노트는 쓰지 마세요 — 그것은 별도로 요청합니다.',
    '',
    '---',
    '',
    '## A. NVIDIA 전사문 (화자·시각 기준)',
    '',
    gpuDialogue,
    '',
    '## B. Transcribe 전사문 (참고, 화자 없음)',
    '',
    transcribeText,
  );

  return lines.join('\n');
}

/** Delimits the transcript in the reconcile output. */
export const TRANSCRIPT_OPEN = '<<<TRANSCRIPT>>>';
export const TRANSCRIPT_CLOSE = '<<<END>>>';

/**
 * Parses the corrected transcript back into turns.
 *
 * Returns `undefined` when nothing parseable came back, so the caller falls back to
 * the Transcribe dialogue rather than showing an empty transcript — a malformed
 * response must not lose the meeting.
 *
 * The markers are optional on purpose: models sometimes emit the lines without them,
 * and the line format alone is unambiguous enough to scan for.
 */
export function parseReconciled(
  raw: string,
): Array<{ speaker: string; startSec: number; text: string }> | undefined {
  const open = raw.indexOf(TRANSCRIPT_OPEN);
  const body =
    open >= 0
      ? raw.slice(open + TRANSCRIPT_OPEN.length, indexOrEnd(raw, TRANSCRIPT_CLOSE, open))
      : raw;

  const turns: Array<{ speaker: string; startSec: number; text: string }> = [];
  // `[0:01:23] spk_0: text` — the hour may be omitted.
  const line = /^\[(\d+):(\d{1,2}):(\d{2})\]\s*([^:]+?):\s*(.+)$/;
  for (const candidate of body.split('\n')) {
    const m = line.exec(candidate.trim());
    if (!m) continue;
    const [, h, min, s, speaker, text] = m;
    turns.push({
      speaker: speaker!.trim(),
      startSec: Number(h) * 3600 + Number(min) * 60 + Number(s),
      text: text!.trim(),
    });
  }

  return turns.length ? turns : undefined;
}

function indexOrEnd(haystack: string, needle: string, from: number): number | undefined {
  const i = haystack.indexOf(needle, from);
  return i < 0 ? undefined : i;
}

/** Renders a UTC instant in Asia/Seoul, which has no DST (fixed +09:00). */
function toKst(utc?: string): string | undefined {
  if (!utc) return undefined;
  const ms = Date.parse(utc);
  if (!Number.isFinite(ms)) return undefined;
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul',
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(new Date(ms));
}

export function buildNotePrompt(dialogue: string, ctx: NoteContext): string {
  const lines: string[] = [];

  lines.push(
    '당신은 회의록 작성 전문가입니다. 아래 회의 전사문을 읽고 한국어 미팅노트를 작성하세요.',
    '',
  );

  const meta: string[] = [];
  if (ctx.title) meta.push(`- 사용자가 지정한 회의명: ${ctx.title}`);
  const kst = toKst(ctx.startUtc);
  if (kst) meta.push(`- 일시(KST): ${kst}`);
  if (ctx.durationSec) meta.push(`- 길이: 약 ${Math.round(ctx.durationSec / 60)}분`);
  if (ctx.attendees?.length) meta.push(`- 참석자: ${ctx.attendees.join(', ')}`);
  if (ctx.speakers?.length) meta.push(`- 전사문 화자 라벨: ${ctx.speakers.join(', ')}`);

  if (meta.length) {
    lines.push('## 회의 정보', ...meta, '');
  }

  lines.push(
    '## 작성 지침',
    '- 아래 형식의 마크다운으로만 출력하세요. 서두 인사말이나 마무리 코멘트는 넣지 마세요.',
    '',
    '```',
    `${TITLE_PREFIX}(회의 제목)`,
    '',
    '## 요약',
    '(3~5문장으로 회의 전체를 요약)',
    '',
    '## 논의사항',
    '- (주제별로 정리. 필요하면 하위 항목 사용)',
    '',
    '## 결정사항',
    '- (명확히 합의된 것만. 없으면 "명시적 결정사항 없음"이라고 쓰세요)',
    '',
    '## 액션아이템',
    '| 담당 | 내용 | 기한 |',
    '|---|---|---|',
    '| (미정이면 미정) | | (언급 없으면 미정) |',
    '',
    '## 후속 확인 필요',
    '- (전사 품질 문제로 불확실한 부분, 결론이 나지 않은 쟁점)',
    '```',
    '',
    // The title is a calendar label, so brevity is a hard requirement.
    `- 첫 줄은 반드시 "${TITLE_PREFIX}"로 시작하는 회의 제목 한 줄이어야 합니다.`,
    '- 제목은 캘린더 일정 이름으로 쓰입니다. 회의의 핵심을 담아 **30자 이내**로,',
    '  날짜·시간은 넣지 말고 명사형으로 쓰세요. (예: "카카오게임즈 SAGE 런칭 지원 킥오프")',
    '- 사용자가 지정한 회의명이 위에 있으면 그것을 그대로 제목으로 쓰세요.',
    '- 전사문에 없는 내용을 추측해 채우지 마세요. 불확실하면 "후속 확인 필요"에 적으세요.',
    '- 참석자 명단이 있으면 화자 라벨(spk_0 등)을 실제 이름으로 추정해 쓰되, 확신이 없으면',
    '  라벨을 그대로 두고 "후속 확인 필요"에 근거를 적으세요.',
    '- 영어 기술 용어는 원문 표기를 유지하세요 (예: Shared Responsibility Model).',
    '  음성 인식이 영어를 한글로 음차한 경우(예: "배드락", "람다") 원래 표기로 복원하세요.',
    '- 음성 인식 특성상 반복되는 간투사("어", "뭐" 등)는 정리해서 읽기 좋게 쓰세요.',
    '',
    '## 전사문',
    dialogue,
  );

  return lines.join('\n');
}

/**
 * Splits the generated note into its title and body.
 *
 * The title line is removed from the body so it is not rendered twice; if the
 * model ignored the contract, the whole output is kept as the body and the
 * caller falls back to the filename.
 */
export function splitTitle(note: string): { title?: string; body: string } {
  const lines = note.split('\n');
  const firstIndex = lines.findIndex((l) => l.trim() !== '');
  const first = firstIndex >= 0 ? lines[firstIndex]!.trim() : '';

  if (!first.startsWith(TITLE_PREFIX)) return { body: note.trim() };

  const title = first.slice(TITLE_PREFIX.length).trim();
  const body = lines.slice(firstIndex + 1).join('\n').trim();
  // A model that emitted only a title gives us nothing to show.
  if (!title || !body) return { body: note.trim() };

  return { title: title.slice(0, 120), body };
}

/**
 * Prompts for one window of a very long meeting. Only reachable for multi-hour
 * recordings; Transcribe caps a single job at 4 hours, which fits one pass.
 */
export function buildChunkPrompt(chunk: string, index: number, total: number): string {
  return [
    `아래는 긴 회의 전사문의 ${index + 1}/${total} 구간입니다.`,
    '이 구간에서 논의된 내용, 결정사항, 액션아이템을 한국어 불릿으로 정리하세요.',
    '최종 회의록이 아니라 중간 정리이므로, 형식보다 사실 보존을 우선하세요.',
    '전사문에 없는 내용을 추가하지 마세요.',
    '',
    chunk,
  ].join('\n');
}

export function buildReducePrompt(summaries: string[], ctx: NoteContext): string {
  return [
    '아래는 한 회의를 여러 구간으로 나눠 정리한 중간 요약들입니다.',
    '이것을 하나의 미팅노트로 통합하세요. 중복은 합치고, 시간 순서를 유지하세요.',
    '',
    buildNotePrompt(summaries.map((s, i) => `### 구간 ${i + 1}\n${s}`).join('\n\n'), ctx),
  ].join('\n');
}

/**
 * Builds the prompt that finishes a Cohere transcript: wording checked against
 * Transcribe, and speakers reviewed in context.
 *
 * A is Cohere's words grouped into turns, each word given the speaker Transcribe's
 * diarization heard at that moment (lib/words.ts). Cohere was the most accurate
 * engine on our own recordings, so its words are the base; but its speakers are
 * borrowed by time, and at a change of speaker the two engines' clocks disagree by a
 * word or two. So, unlike the Nemotron prompt, this one asks the model to review
 * who said what — a question and its answer run together, a sentence cut between
 * two people, a "네" on the wrong side — using only the labels already there.
 *
 * B is Transcribe's own turns, speakers included: the same diarization, grouped by
 * Transcribe's own word timings, which is a second opinion at exactly the
 * boundaries A may have wrong. Same numbering as A, so there is nothing to confuse.
 */
export function buildCohereReconcilePrompt(
  cohereDialogue: string,
  transcribeDialogue: string,
  ctx: ReconcileContext,
): string {
  const labels = ctx.speakerLabels.join(', ');
  const lines: string[] = [
    '같은 회의 녹음을 두 개의 음성인식 엔진으로 전사했습니다.',
    '두 전사문을 대조해, 단어와 화자가 모두 맞는 하나의 전사문을 만드세요.',
    '',
    '## 두 전사문의 성격',
    '',
    '**A. Cohere 전사문 (기준)** — 단어는 우리 회의 녹음에서 가장 정확했던 엔진의 것입니다.',
    '  다만 Cohere는 화자를 나누지 못해서, 각 단어의 화자는 Transcribe의 화자 분리 결과를 **시각으로 맞춰** 붙였습니다.',
    '  그래서 화자가 바뀌는 경계에서 한두 단어가 앞뒤 사람에게 잘못 붙을 수 있습니다.',
    '',
    '**B. Transcribe 전사문 (참고)** — 같은 구간을 다른 엔진으로 전사한 것입니다. 화자 라벨은 A와 같은 체계입니다.',
    '  띄어쓰기가 뭉개지거나 영어 단어를 소리 나는 대로 적는 경향이 있습니다(예: Bedrock → "배드락").',
    '',
  ];
  const meta: string[] = [];
  if (ctx.title) meta.push(`- 사용자가 지정한 회의명: ${ctx.title}`);
  const kst = toKst(ctx.startUtc);
  if (kst) meta.push(`- 일시(KST): ${kst}`);
  if (ctx.durationSec) meta.push(`- 길이: 약 ${Math.round(ctx.durationSec / 60)}분`);
  if (ctx.attendees?.length) meta.push(`- 참석자: ${ctx.attendees.join(', ')}`);
  meta.push(`- 화자 라벨: ${labels}`);
  lines.push('## 회의 정보', ...meta, '');

  lines.push(
    '## 작업 1 — 단어',
    '',
    '- **말의 내용은 A를 기준으로** 하되, A의 단어가 뜻이 통하지 않거나 B와 다르면 **문맥상 맞는 쪽**을 고르세요.',
    '- **B에만 있는 발언은 버리지 마세요.** A가 놓친 말입니다. B의 시각과 화자로 끼워 넣으세요.',
    '- 영어 기술 용어는 **원문 표기로 복원**하세요 (예: "배드락" → `Bedrock`, "람다" → `Lambda`,',
    '  "엠팔아이" → `M8i`). 같은 단어는 전체에서 한 가지로 통일하세요.',
    '- 같은 단어가 3번 넘게 연속 반복되면(예: "예. 예. 예. 예. 예.…") 음성인식 오류이므로 한두 번으로 줄이세요.',
    '- 읽기 힘든 간투사("어", "음", "그", "뭐")는 **뜻이 바뀌지 않는 범위에서만** 정리하세요.',
    '- **없는 말을 만들지 마세요.** 양쪽 모두에 근거가 없는 문장은 쓰지 마세요.',
    '',
    '## 작업 2 — 화자',
    '',
    '화자 배정을 **문맥으로 한 번 더 검토**하세요. 고칠 것은 이런 경우입니다:',
    '- 질문과 그 대답이 한 사람의 발언으로 붙어 있다 → 대답을 다른 화자로 나누세요.',
    '- 한 문장이 중간에서 두 사람으로 갈라져 있다 → 그 문장을 말한 사람 하나로 합치세요.',
    '- 짧은 맞장구("네", "맞아요", "아 그렇죠")가 남의 긴 발언 한가운데 붙어 있다 → 맞장구를 친 사람으로 떼어 내세요.',
    '- 자기 질문에 자기가 답하거나, 자기 말에 자기가 동의하는 식으로 읽힌다 → 화자가 잘못 붙은 것입니다.',
    `규칙: 화자 라벨은 **${labels}만** 쓰세요. 새 화자를 만들지 마세요. 확신이 없으면 A의 화자를 그대로 두세요.`,
    'B의 화자는 경계 판단의 참고입니다 — A와 B가 경계에서 다르면 문맥에 맞는 쪽을 고르세요.',
    '',
    'B는 A와 같은 구간을 시각으로 잘라 붙인 것이라, B의 마지막 줄이 A의 마지막 줄보다 조금 뒤까지 이어질 수 있습니다.',
    'A의 마지막 줄 뒤에 해당하는 B의 내용은 다음 구간에서 다루니 **넣지 마세요.**',
    '',
    '### 전사문 출력 형식 — 정확히 이 형식이어야 합니다',
    '',
    '```',
    TRANSCRIPT_OPEN,
    '[H:MM:SS] spk_0: 발언 내용',
    '[H:MM:SS] spk_1: 발언 내용',
    TRANSCRIPT_CLOSE,
    '```',
    '',
    '- 한 줄에 한 발언. 줄 앞에 시각을 대괄호로, 그다음 화자 라벨과 콜론.',
    '- **A의 줄과 시각을 그대로 유지하세요.** 같은 화자의 줄이 이어져도 합치지 마세요 — 화면이 알아서',
    '  묶습니다. 줄을 합치면 뒤 줄의 시각이 사라져, 몇 분 뒤에 한 말이 앞 시각으로 표시됩니다.',
    '- 새 줄은 화자를 나눌 때와 B에서 발언을 끼워 넣을 때만 만드세요. 나눈 줄의 시각은 원래 줄의 시각,',
    '  끼워 넣은 줄은 B의 시각입니다.',
    '',
    '전사문만 출력하세요. 요약이나 노트는 쓰지 마세요 — 그것은 별도로 요청합니다.',
    '',
    '---',
    '',
    '## A. Cohere 전사문 (단어 기준, 화자는 시각으로 맞춤)',
    '',
    cohereDialogue,
    '',
    '## B. Transcribe 전사문 (참고)',
    '',
    transcribeDialogue,
  );
  return lines.join('\n');
}

/** Which side of the table a speaker sat on. */
export type Side = 'aws' | 'customer' | 'unknown';
export const SIDES: readonly Side[] = ['aws', 'customer', 'unknown'];

export interface SideContext extends NoteContext {
  /** Teams the meeting is shared with — usually named after the customer. */
  teams?: string[];
}

/**
 * Builds the prompt that decides, per speaker, AWS side or customer side — which
 * puts customers on the left of the transcript and AWS on the right.
 *
 * The model reads the whole transcript: a side shows in who asks and who answers and
 * in what "저희" refers to ("저희 쪽에서 승인을…" against "저희 게임 서버가…"), and that
 * needs the conversation, not a sample — a dozen lines per speaker decided the same
 * speaker differently from one run to the next.
 */
export function buildSidesPrompt(
  speakers: Array<{ label: string; name?: string; share: number }>,
  transcript: string,
  ctx: SideContext,
): string {
  const meta: string[] = [];
  if (ctx.title) meta.push(`- 회의명: ${ctx.title}`);
  if (ctx.attendees?.length) meta.push(`- 참석자: ${ctx.attendees.join(', ')}`);
  if (ctx.teams?.length) meta.push(`- 이 회의를 공유한 팀: ${ctx.teams.join(', ')} (보통 고객사 이름입니다)`);
  const cast = speakers.map((s) => `- ${s.label}${s.name ? ` (${s.name})` : ''}: 발언 비중 ${Math.round(s.share * 100)}%`);
  return [
    '회의 전사문의 화자마다, AWS 쪽 사람인지 고객 쪽 사람인지 판정하세요.',
    '',
    '이 앱은 AWS 어카운트 팀(SA, AM, TAM 등)이 고객 회의를 녹음하는 데 씁니다. 그래서 대부분 AWS와 고객사가',
    '함께한 회의지만, AWS 내부 회의(모두 AWS)나 고객사 내부 회의일 수도 있습니다.',
    '',
    '## 판정 근거',
    '- **AWS 쪽**: AWS 서비스·정책·로드맵을 설명하거나 제안한다, AWS를 "저희"라고 부른다, 내부 승인·에스컬레이션·',
    '  크레딧·용량 확보를 맡는다, 서비스팀이나 본사에 확인해 주겠다고 한다, 고객사를 "고객"·"그쪽"·"니네"라고 부른다.',
    '- **고객 쪽**: 자기 회사의 서비스·게임·인프라를 "저희"라고 부른다, AWS에 요청하거나 묻는다, 자기 일정·비용·',
    '  장애를 이야기한다.',
    '- AWS 사람끼리 고객 계정을 두고 이야기하는 회의(인수인계, 준비 회의)라면 모두 AWS 쪽입니다 — 고객 이야기를',
    '  한다고 고객 쪽이 아닙니다.',
    '- MSP·파트너사 사람은 **고객 쪽**으로 보세요.',
    '- 화자 분리가 틀려 한 라벨에 두 사람이 섞였을 수 있습니다. 그럴 때는 그 라벨이 대부분 누구인지로 판정하세요.',
    '- 근거가 약하면 **unknown**으로 두세요. 추측으로 채우지 마세요.',
    '',
    '## 회의 정보',
    ...meta,
    '',
    '## 화자',
    ...cast,
    '',
    '## 답',
    'JSON 하나만 답하세요. 화자마다 side는 "aws", "customer", "unknown" 중 하나:',
    '{"spk_0": {"side": "aws", "why": "한 줄 근거"}, "spk_1": {"side": "customer", "why": "..."}}',
    '',
    '---',
    '',
    '## 전사문',
    '',
    transcript,
  ].join('\n');
}

/** The sides out of the model's reply; speakers it did not answer for, or answered oddly, are unknown. */
export function parseSides(raw: string, labels: string[]): Record<string, Side> {
  let parsed: Record<string, { side?: string } | string> = {};
  try {
    parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    parsed = {};
  }
  const out: Record<string, Side> = {};
  for (const label of labels) {
    const v = parsed[label];
    const side = typeof v === 'string' ? v : v?.side;
    out[label] = SIDES.includes(side as Side) ? (side as Side) : 'unknown';
  }
  return out;
}
