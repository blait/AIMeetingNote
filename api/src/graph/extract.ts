/**
 * Turns one meeting into its knowledge graph.
 *
 * The model reads the transcript and the note and names the things and relations
 * it finds, each relation with a line copied from the transcript. Three gates sit
 * between that and the graph:
 *
 *  1. The ontology: a relation pointed the wrong way, or between kinds of thing it
 *     does not join, is dropped (`checkAgainstOntology`).
 *  2. The quote: it must actually occur in the transcript. One that does not is
 *     kept but marked unverified, and the UI draws it dashed — a paraphrase may be
 *     right, but it is not evidence.
 *  3. The basis: what the model connected itself ("inferred") stays unconfirmed
 *     too, however good its quote, until a person confirms it.
 *
 * Only stated, verified relations are written as plain triples; everything else
 * exists only as an assertion awaiting review.
 */
import * as z from 'zod';
import { formatOffset } from '../lib/diarize';
import type { DialogueTurn } from '../lib/diarize';
import {
  BASES,
  CLASSES,
  CLASS_NAMES,
  checkAgainstOntology,
  COMMITMENT_STATUSES,
  RELATION_NAMES,
  RELATIONS,
  RESPONSE_KINDS,
} from './ontology';
import type { ClassName, ExtractedAssertion, ExtractedEntity, Rejection } from './ontology';
import { entityIri, iri, ko, meetingIri, P, str, triple, typed } from './rdf';

export interface MeetingContext {
  meetingId: string;
  title?: string;
  startUtc: string;
  speakerMap?: Record<string, string>;
}

/** An entity some other meeting of the same teams already named, offered for reuse. */
export interface KnownEntity {
  type: ClassName;
  name: string;
}

export function transcriptLines(turns: DialogueTurn[], speakerMap: Record<string, string> = {}): string {
  return turns.map((t) => `[${formatOffset(t.startSec)}] ${speakerMap[t.speaker] ?? t.speaker}: ${t.text}`).join('\n');
}

export function buildExtractionPrompt(
  ctx: MeetingContext,
  note: string,
  transcript: string,
  known: KnownEntity[],
): string {
  const classes = CLASS_NAMES.map((c) => `- ${c} (${CLASSES[c].label}): ${CLASSES[c].definition}`).join('\n');
  const relations = RELATION_NAMES.map((r) => {
    const rel = RELATIONS[r];
    return `- ${r} (${rel.label}): ${rel.domain.join('|')} → ${rel.range.join('|')}. ${rel.note}`;
  }).join('\n');
  const knownList = known.length
    ? known.map((k) => `- ${k.type}: ${k.name}`).join('\n')
    : '(없음)';
  return `AWS 어카운트팀의 고객 회의 기록에서 지식 그래프를 뽑습니다. 이 그래프는 여러 회의를 엮어 리스크, 일정, 대응, 약속을 추적하고 연간 전략을 세우는 데 쓰입니다. 틀린 연결은 그럴듯하게 보여서 빠진 연결보다 해롭습니다. 확실한 것만 넣으세요.

## 노드 종류 (이 7가지만)
${classes}

## 관계 종류 (이 10가지만, 화살표 방향대로)
${relations}

## 규칙
- 전사문에 나온 것만 넣습니다. 노트는 맥락을 잡는 데만 쓰고, 근거는 전사문에서 찾습니다.
- 모든 관계에 근거 문장(quote)을 붙입니다. 전사문의 한 발화에서 그대로 복사한 연속된 구절이어야 하며, 120자 이내로 자릅니다. 고쳐 쓰거나 요약하지 마세요. 그 발화의 시각(at)도 붙입니다.
- basis: 전사문이 그 관계를 직접 말하면 "stated", 여러 발언을 이어 당신이 연결했으면 "inferred".
- 이름: AWS 인스턴스 타입은 대문자 계열명으로 적습니다(예: M8I, R8I, M7I). 크기(4XL 등)는 detail에 적습니다. 게임·프로젝트는 회의에서 부른 이름 그대로 적습니다.
- aliases: 이 회의에서 같은 대상을 다르게 부른 말만 넣습니다(영문/한글 표기, 음성 인식이 잘못 적은 표기 포함). 다른 회의에서 쓰는 이름을 지어내지 마세요.
- 같은 대상인지 확실하지 않으면 합치지 말고 따로 둡니다.
- Person은 이름이 나온 사람만 넣습니다. spk_0 같은 화자 번호만 있으면 넣지 않습니다.
- Response에는 kind를 붙입니다: program(지원 프로그램·점검), decision(합의한 결정), commitment(누군가 하기로 한 일). commitment에는 status(open/done/unknown)를, 기한이 나오면 when을 붙입니다.
- Milestone에는 나온 날짜를 when에 적습니다(예: "2026-12-30", "1월 말").
- 아래 '이미 있는 이름'과 같은 대상이면 그 이름을 그대로 씁니다. 같은 대상이 아니면 쓰지 않습니다.

## 이미 있는 이름 (같은 팀의 다른 회의에서 나온 것)
${knownList}

## 회의
- 제목: ${ctx.title ?? '(없음)'}
- 일시(UTC): ${ctx.startUtc}

### 노트
${note || '(없음)'}

### 전사문
${transcript}

## 출력
JSON 하나만 출력합니다. 코드 블록이나 설명은 붙이지 않습니다.
{"entities":[{"key":"e1","type":"Issue","name":"...","aliases":["..."],"detail":"...","kind":"decision","status":"open","when":"..."}],
 "assertions":[{"subject":"e1","relation":"blocks","object":"e2","quote":"...","at":"0:12:34","basis":"stated"}]}
key는 이 출력 안에서만 쓰는 식별자입니다. 해당 없는 필드는 빼세요.`;
}

const entitySchema = z.object({
  key: z.string().min(1).max(40),
  type: z.enum(CLASS_NAMES as [ClassName, ...ClassName[]]),
  name: z.string().min(1).max(120),
  aliases: z.array(z.string().min(1).max(120)).max(10).optional(),
  detail: z.string().max(400).optional(),
  kind: z.enum(RESPONSE_KINDS).optional(),
  status: z.enum(COMMITMENT_STATUSES).optional(),
  when: z.string().max(60).optional(),
});
const assertionSchema = z.object({
  subject: z.string().min(1).max(40),
  relation: z.enum(RELATION_NAMES as [string, ...string[]]),
  object: z.string().min(1).max(40),
  quote: z.string().min(1).max(400),
  at: z.string().max(12).optional(),
  basis: z.enum(BASES),
});
const outputSchema = z.object({
  entities: z.array(z.unknown()).max(300),
  assertions: z.array(z.unknown()).max(600),
});

/**
 * Reads the model's reply. Items that do not fit the schema are reported, not
 * guessed at; a reply that is not the expected JSON at all returns undefined.
 */
export function parseExtraction(text: string):
  | { entities: ExtractedEntity[]; assertions: ExtractedAssertion[]; rejected: Rejection[] }
  | undefined {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
  const top = outputSchema.safeParse(raw);
  if (!top.success) return undefined;
  const rejected: Rejection[] = [];
  const entities: ExtractedEntity[] = [];
  for (const e of top.data.entities) {
    const r = entitySchema.safeParse(e);
    if (r.success) entities.push(r.data as ExtractedEntity);
    else rejected.push({ item: e, reason: `entity schema: ${r.error.issues[0]?.message ?? 'invalid'}` });
  }
  const assertions: ExtractedAssertion[] = [];
  for (const a of top.data.assertions) {
    const r = assertionSchema.safeParse(a);
    if (r.success) assertions.push(r.data as ExtractedAssertion);
    else rejected.push({ item: a, reason: `assertion schema: ${r.error.issues[0]?.message ?? 'invalid'}` });
  }
  return { entities, assertions, rejected };
}

/** Letters and digits only, lower-cased: quotes survive spacing and punctuation changes, not rewording. */
const squash = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{Letter}\p{Number}]+/gu, '');

/**
 * Finds a quote in the transcript. Returns the offset of the turn it starts in, or
 * undefined when the transcript does not contain it.
 *
 * Too short a quote proves nothing ("네", "그렇죠" occur everywhere), so fewer than
 * six letters never counts as found.
 */
export function locateQuote(quote: string, turns: DialogueTurn[]): number | undefined {
  const needle = squash(quote);
  if (needle.length < 6) return undefined;
  let haystack = '';
  const starts: Array<{ at: number; sec: number }> = [];
  for (const t of turns) {
    starts.push({ at: haystack.length, sec: t.startSec });
    haystack += squash(t.text);
  }
  const hit = haystack.indexOf(needle);
  if (hit < 0) return undefined;
  let sec = turns[0]?.startSec ?? 0;
  for (const s of starts) {
    if (s.at > hit) break;
    sec = s.sec;
  }
  return sec;
}

export interface MeetingGraph {
  triples: string[];
  counts: { entities: number; assertions: number; confirmed: number; unverified: number; inferred: number; rejected: number };
  rejected: Rejection[];
}

/**
 * Keeps only entities this meeting itself supports: named in the transcript (or
 * by an alias), or at the end of a relation whose quote the transcript contains.
 *
 * The prompt offers names from other meetings of the same teams so one thing gets
 * one name. Without this gate a name could ride from those meetings into this
 * one's graph — and from there to someone who may read this meeting but not the
 * meeting the name came from.
 */
function grounded(
  entities: ExtractedEntity[],
  assertions: ExtractedAssertion[],
  turns: DialogueTurn[],
): { entities: ExtractedEntity[]; assertions: ExtractedAssertion[]; rejected: Rejection[] } {
  const transcript = squash(turns.map((t) => t.text).join(' '));
  const anchored = new Set<string>();
  for (const a of assertions) {
    if (locateQuote(a.quote, turns) !== undefined) anchored.add(a.subject).add(a.object);
  }
  const rejected: Rejection[] = [];
  const kept = entities.filter((e) => {
    const said = [e.name, ...(e.aliases ?? [])].some((n) => squash(n).length >= 2 && transcript.includes(squash(n)));
    if (said || anchored.has(e.key)) return true;
    rejected.push({ item: e, reason: 'not grounded in this transcript' });
    return false;
  });
  const keys = new Set(kept.map((e) => e.key));
  const ok = assertions.filter((a) => {
    if (keys.has(a.subject) && keys.has(a.object)) return true;
    rejected.push({ item: a, reason: 'refers to an entity not grounded in this transcript' });
    return false;
  });
  return { entities: kept, assertions: ok, rejected };
}

/** Applies the gates and writes the meeting's graph as N-Triples lines. */
export function buildMeetingGraph(
  ctx: MeetingContext,
  parsed: { entities: ExtractedEntity[]; assertions: ExtractedAssertion[]; rejected: Rejection[] },
  turns: DialogueTurn[],
): MeetingGraph {
  const onOntology = checkAgainstOntology(parsed.entities, parsed.assertions);
  const checked = grounded(onOntology.entities, onOntology.assertions, turns);
  const rejected = [...parsed.rejected, ...onOntology.rejected, ...checked.rejected];
  const meeting = iri(meetingIri(ctx.meetingId));
  const out: string[] = [
    triple(meeting, P.type, P.ont('Meeting')),
    triple(meeting, P.label, ko(ctx.title ?? '')),
    triple(meeting, P.ont('heldOn'), typed(ctx.startUtc, 'dateTime')),
  ];

  // Entities that resolve to the same IRI within one meeting are one entity.
  const iriOfKey = new Map<string, string>();
  const seen = new Set<string>();
  for (const e of checked.entities) {
    const id = entityIri(e.type, e.name);
    iriOfKey.set(e.key, id);
    const s = iri(id);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(triple(s, P.type, P.ont(e.type)), triple(s, P.prefLabel, str(e.name.trim())), triple(s, P.derivedFrom, meeting));
    }
    for (const alias of e.aliases ?? []) {
      if (alias.trim() && alias.trim() !== e.name.trim()) out.push(triple(s, P.altLabel, str(alias.trim())));
    }
    if (e.detail) out.push(triple(s, P.ont('detail'), ko(e.detail)));
    if (e.type === 'Response' && e.kind) out.push(triple(s, P.ont('responseKind'), str(e.kind)));
    if (e.type === 'Response' && e.kind === 'commitment') out.push(triple(s, P.ont('status'), str(e.status ?? 'unknown')));
    if (e.when && (e.type === 'Milestone' || e.type === 'Response')) out.push(triple(s, P.ont('when'), str(e.when)));
  }

  let confirmed = 0;
  let unverified = 0;
  let inferred = 0;
  const written = new Set<string>();
  checked.assertions.forEach((a, n) => {
    const s = iri(iriOfKey.get(a.subject)!);
    const o = iri(iriOfKey.get(a.object)!);
    if (s === o) {
      rejected.push({ item: a, reason: 'relation from an entity to itself' });
      return;
    }
    const sec = locateQuote(a.quote, turns);
    const verified = sec !== undefined;
    const node = iri(`${meetingIri(ctx.meetingId).replace(':meeting:', ':assertion:')}:${n}`);
    out.push(
      triple(node, P.type, P.ont('Assertion')),
      triple(node, P.ont('subject'), s),
      triple(node, P.ont('predicate'), P.ont(a.relation)),
      triple(node, P.ont('object'), o),
      triple(node, P.ont('quote'), ko(a.quote.trim().slice(0, 400))),
      triple(node, P.ont('basis'), str(a.basis)),
      triple(node, P.ont('verified'), typed(verified, 'boolean')),
      triple(node, P.derivedFrom, meeting),
    );
    if (verified) out.push(triple(node, P.ont('atSec'), typed(Math.round(sec), 'integer')));
    if (!verified) unverified++;
    if (a.basis === 'inferred') inferred++;
    if (verified && a.basis === 'stated') {
      confirmed++;
      const plain = triple(s, P.ont(a.relation), o);
      if (!written.has(plain)) {
        written.add(plain);
        out.push(plain);
      }
    }
  });

  return {
    // A store keeps each triple once; so does the count.
    triples: [...new Set(out)],
    counts: {
      entities: seen.size,
      assertions: checked.assertions.length,
      confirmed,
      unverified,
      inferred,
      rejected: rejected.length,
    },
    rejected,
  };
}
