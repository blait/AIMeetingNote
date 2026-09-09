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
