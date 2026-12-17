/**
 * The meeting-notes ontology: what the knowledge graph may contain.
 *
 * Defined once, here. The extraction prompt, the checks applied to what the model
 * returns, and the published RDF (Turtle for the vocabulary, SHACL for the
 * constraints) are all generated from these tables, so they cannot drift apart.
 *
 * Kept deliberately small: seven kinds of thing and ten relations, chosen from the
 * questions the graph has to answer (what blocks which launch, who answered which
 * issue, which commitments are still open). Grow it from real questions, not in
 * anticipation of them.
 */

export const ONTOLOGY_VERSION = '1';

export const NS = {
  ont: 'urn:mn:ont:',
  id: 'urn:mn:id:',
  graph: 'urn:mn:graph:',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  rdfs: 'http://www.w3.org/2000/01/rdf-schema#',
  skos: 'http://www.w3.org/2004/02/skos/core#',
  prov: 'http://www.w3.org/ns/prov#',
  sh: 'http://www.w3.org/ns/shacl#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  schema: 'https://schema.org/',
} as const;

export const CLASSES = {
  Account: { label: '고객사', definition: '회의에서 다루는 고객 회사나 조직.' },
  Workload: { label: '워크로드', definition: '고객사가 운영하거나 준비하는 게임·서비스·프로젝트.' },
  Milestone: { label: '마일스톤', definition: '날짜가 걸린 일정: 런칭, 마이그레이션, 계약 만료, 마감.' },
  Issue: {
    label: '이슈·리스크',
    definition: '마일스톤이나 워크로드의 진행을 막거나 늦출 수 있는 문제. 보안사고, 물량 부족, 장애 등.',
  },
  Resource: { label: 'AWS 리소스', definition: 'AWS 서비스, 인스턴스 타입, 기능, 프로그램 이름.' },
  Response: {
    label: '대응·결정·약속',
    definition:
      '이슈에 대한 대응(지원 프로그램, 점검), 회의에서 합의한 결정, 누군가 하기로 한 약속(액션아이템).',
  },
  Person: { label: '사람', definition: '회의에서 이름이 밝혀진 사람. 화자 번호(spk_0 등)만 있는 사람은 넣지 않는다.' },
} as const;

export type ClassName = keyof typeof CLASSES;
export const CLASS_NAMES = Object.keys(CLASSES) as ClassName[];

export const RELATIONS = {
  operates: { label: '운영', domain: ['Account'], range: ['Workload'], note: '고객사가 워크로드를 운영한다' },
  scheduledFor: { label: '일정', domain: ['Workload'], range: ['Milestone'], note: '워크로드에 걸린 일정' },
  requires: { label: '필요·사용', domain: ['Workload'], range: ['Resource'], note: '워크로드가 리소스를 쓰거나 필요로 한다' },
  blocks: { label: '막음', domain: ['Issue'], range: ['Milestone'], note: '이슈가 일정을 막거나 늦춘다' },
  affects: { label: '영향', domain: ['Issue'], range: ['Workload', 'Account'], note: '이슈가 워크로드나 고객사에 영향을 준다' },
  concerns: { label: '대상', domain: ['Issue'], range: ['Resource'], note: '이슈가 특정 리소스에 관한 것이다' },
  addresses: { label: '대응', domain: ['Response'], range: ['Issue'], note: '대응·결정·약속이 이슈를 다룬다' },
  decides: { label: '정함', domain: ['Response'], range: ['Milestone', 'Workload'], note: '결정이 일정이나 워크로드의 방향을 정한다' },
  owns: { label: '담당', domain: ['Person'], range: ['Response'], note: '사람이 약속·대응을 맡는다' },
  memberOf: { label: '소속', domain: ['Person'], range: ['Account'], note: '사람이 고객사 소속이다' },
} as const satisfies Record<string, { label: string; domain: readonly ClassName[]; range: readonly ClassName[]; note: string }>;

export type RelationName = keyof typeof RELATIONS;
export const RELATION_NAMES = Object.keys(RELATIONS) as RelationName[];

export const RESPONSE_KINDS = ['program', 'decision', 'commitment'] as const;
export const COMMITMENT_STATUSES = ['open', 'done', 'unknown'] as const;
export const BASES = ['stated', 'inferred'] as const;

/** One thing the model found in a meeting. `key` is local to the extraction. */
export interface ExtractedEntity {
  key: string;
  type: ClassName;
  name: string;
  aliases?: string[];
  detail?: string;
  /** Response only. */
  kind?: (typeof RESPONSE_KINDS)[number];
  /** Commitment only. */
  status?: (typeof COMMITMENT_STATUSES)[number];
  /** Milestone date or commitment due date, as said: "2026-12-30", "1월 말". */
  when?: string;
}

/** One relation the model found, with the transcript line it rests on. */
export interface ExtractedAssertion {
  subject: string;
  relation: RelationName;
  object: string;
  quote: string;
  /** "mm:ss" or "h:mm:ss" from the transcript; replaced by the verified offset. */
  at?: string;
  basis: (typeof BASES)[number];
}

export interface Rejection {
  item: unknown;
  reason: string;
}

/**
 * Applies the ontology's constraints — the same ones the SHACL shapes publish —
 * to what the model returned. Anything that fails is dropped and reported, never
 * repaired: a relation pointed the wrong way is a misunderstanding, not a typo.
 */
export function checkAgainstOntology(
  entities: ExtractedEntity[],
  assertions: ExtractedAssertion[],
): { entities: ExtractedEntity[]; assertions: ExtractedAssertion[]; rejected: Rejection[] } {
  const rejected: Rejection[] = [];
  const kept = new Map<string, ExtractedEntity>();
  for (const e of entities) {
    if (!CLASS_NAMES.includes(e.type)) rejected.push({ item: e, reason: `unknown class ${e.type}` });
    else if (!e.name?.trim()) rejected.push({ item: e, reason: 'no name' });
    else if (e.type === 'Person' && /^spk_\d+$/i.test(e.name.trim())) rejected.push({ item: e, reason: 'speaker label is not a person' });
    else if (kept.has(e.key)) rejected.push({ item: e, reason: `duplicate key ${e.key}` });
    else kept.set(e.key, e);
  }
  const ok: ExtractedAssertion[] = [];
  for (const a of assertions) {
    const rel = RELATIONS[a.relation as RelationName];
    const s = kept.get(a.subject);
    const o = kept.get(a.object);
    if (!rel) rejected.push({ item: a, reason: `unknown relation ${a.relation}` });
    else if (!s || !o) rejected.push({ item: a, reason: 'refers to an entity that was not kept' });
    else if (!(rel.domain as readonly string[]).includes(s.type)) rejected.push({ item: a, reason: `${a.relation} cannot start at ${s.type}` });
    else if (!(rel.range as readonly string[]).includes(o.type)) rejected.push({ item: a, reason: `${a.relation} cannot end at ${o.type}` });
    else if (!a.quote?.trim()) rejected.push({ item: a, reason: 'no quote' });
    else if (!BASES.includes(a.basis)) rejected.push({ item: a, reason: `basis must be stated or inferred` });
    else ok.push(a);
  }
  return { entities: [...kept.values()], assertions: ok, rejected };
}

// ------------------------------------------------------------------ RDF output

const ont = (local: string) => `<${NS.ont}${local}>`;
const lit = (v: string, lang = 'ko') => `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"@${lang}`;
const list = (items: string[]) => `( ${items.join(' ')} )`;

/** The vocabulary, as Turtle: classes, properties, labels and definitions. */
export function ontologyTurtle(): string {
  const out = [
    `@prefix rdf: <${NS.rdf}> .`,
    `@prefix rdfs: <${NS.rdfs}> .`,
    `@prefix schema: <${NS.schema}> .`,
    '',
    `<${NS.ont}> ${ont('version')} "${ONTOLOGY_VERSION}" .`,
  ];
  for (const [name, c] of Object.entries(CLASSES)) {
    out.push(`${ont(name)} a rdfs:Class ; rdfs:label ${lit(c.label)} ; rdfs:comment ${lit(c.definition)} .`);
  }
  for (const [name, r] of Object.entries(RELATIONS)) {
    // domainIncludes/rangeIncludes, not rdfs:domain/range: several ranges are a
    // union here, and rdfs:range would read them as an intersection.
    out.push(
      `${ont(name)} a rdf:Property ; rdfs:label ${lit(r.label)} ; rdfs:comment ${lit(r.note)} ;\n` +
        `  schema:domainIncludes ${r.domain.map(ont).join(', ')} ;\n` +
        `  schema:rangeIncludes ${r.range.map(ont).join(', ')} .`,
    );
  }
  return out.join('\n') + '\n';
}

/** The constraints, as SHACL — what `checkAgainstOntology` enforces in code. */
export function shapesTurtle(): string {
  const out = [
    `@prefix sh: <${NS.sh}> .`,
    `@prefix skos: <${NS.skos}> .`,
    `@prefix prov: <${NS.prov}> .`,
    `@prefix xsd: <${NS.xsd}> .`,
    '',
  ];
  for (const name of CLASS_NAMES) {
    out.push(
      `${ont(`${name}Shape`)} a sh:NodeShape ; sh:targetClass ${ont(name)} ;\n` +
        `  sh:property [ sh:path skos:prefLabel ; sh:minCount 1 ] .`,
    );
  }
  for (const [name, r] of Object.entries(RELATIONS)) {
    out.push(
      `${ont(`${name}Shape`)} a sh:NodeShape ; sh:targetSubjectsOf ${ont(name)} ;\n` +
        `  sh:or ${list(r.domain.map((c) => `[ sh:class ${ont(c)} ]`))} ;\n` +
        `  sh:property [ sh:path ${ont(name)} ; sh:or ${list(r.range.map((c) => `[ sh:class ${ont(c)} ]`))} ] .`,
    );
  }
  out.push(
    `${ont('AssertionShape')} a sh:NodeShape ; sh:targetClass ${ont('Assertion')} ;\n` +
      `  sh:property [ sh:path ${ont('subject')} ; sh:minCount 1 ; sh:maxCount 1 ; sh:nodeKind sh:IRI ] ;\n` +
      `  sh:property [ sh:path ${ont('object')} ; sh:minCount 1 ; sh:maxCount 1 ; sh:nodeKind sh:IRI ] ;\n` +
      `  sh:property [ sh:path ${ont('predicate')} ; sh:minCount 1 ; sh:maxCount 1 ; sh:in ${list(RELATION_NAMES.map(ont))} ] ;\n` +
      `  sh:property [ sh:path ${ont('quote')} ; sh:minCount 1 ; sh:datatype rdf:langString ] ;\n` +
      `  sh:property [ sh:path ${ont('basis')} ; sh:minCount 1 ; sh:in ( "stated" "inferred" ) ] ;\n` +
      `  sh:property [ sh:path ${ont('verified')} ; sh:minCount 1 ; sh:datatype xsd:boolean ] ;\n` +
      `  sh:property [ sh:path prov:wasDerivedFrom ; sh:minCount 1 ; sh:nodeKind sh:IRI ] .`,
  );
  return out.join('\n').replace('@prefix xsd:', `@prefix rdf: <${NS.rdf}> .\n@prefix xsd:`) + '\n';
}
