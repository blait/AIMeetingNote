/**
 * Checks the gates between the model's reply and the knowledge graph.
 *
 *   npx esbuild api/test/graph.manual.ts --bundle --platform=node --format=cjs \
 *     --outfile=api/test/.graph-test.cjs && node api/test/.graph-test.cjs
 */
import { checkAgainstOntology, ontologyTurtle, shapesTurtle } from '../src/graph/ontology';
import type { ExtractedAssertion, ExtractedEntity } from '../src/graph/ontology';
import { buildMeetingGraph, locateQuote, parseExtraction } from '../src/graph/extract';
import { entityIri, meetingGraphIri } from '../src/graph/rdf';

let failed = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  console.log(ok ? `PASS  ${name}` : `FAIL  ${name}`, ok ? '' : JSON.stringify(detail));
  if (!ok) failed++;
};

const turns = [
  { speaker: 'spk_0', startSec: 0, text: '오딘 마이그레이션이 9월 28일이었는데 용량 때문에 못 합니다.' },
  { speaker: 'spk_1', startSec: 65, text: 'M8I 394대가 필요한데 40대만 승인됐어요. 그래서 FCR로 다시 걸어야 해요.' },
  { speaker: 'spk_0', startSec: 130, text: '네.' },
];
const E = (key: string, type: ExtractedEntity['type'], name: string, extra: Partial<ExtractedEntity> = {}): ExtractedEntity => ({ key, type, name, ...extra });
const A = (subject: string, relation: string, object: string, quote: string, basis: 'stated' | 'inferred' = 'stated') =>
  ({ subject, relation, object, quote, basis }) as ExtractedAssertion;

// --- ontology
const onto = checkAgainstOntology(
  [E('i', 'Issue', '용량 부족'), E('m', 'Milestone', '오딘 마이그레이션'), E('p', 'Person', 'spk_1'), E('w', 'Workload', '오딘')],
  [A('i', 'blocks', 'm', 'q'), A('m', 'blocks', 'i', 'q'), A('w', 'blocks', 'm', 'q'), A('i', 'nonsense', 'm', 'q'), A('i', 'blocks', 'm', '  ')],
);
check('a relation in its declared direction is kept', onto.assertions.length === 1 && onto.assertions[0]!.subject === 'i');
check('the reverse direction is rejected', onto.rejected.some((r) => r.reason === 'blocks cannot start at Milestone'));
check('the wrong kind of subject is rejected', onto.rejected.some((r) => r.reason === 'blocks cannot start at Workload'));
check('an unknown relation is rejected', onto.rejected.some((r) => r.reason.startsWith('unknown relation')));
check('a relation without a quote is rejected', onto.rejected.some((r) => r.reason === 'no quote'));
check('a speaker label is not a person', onto.rejected.some((r) => r.reason === 'speaker label is not a person'));

// --- quotes
check('a quote found across spacing and punctuation changes', locateQuote('M8I 394대가 필요한데, 40대만 승인됐어요', turns) === 65);
check('a reworded quote is not found', locateQuote('M8I 400대가 필요하다', turns) === undefined);
check('a too-short quote proves nothing', locateQuote('네', turns) === undefined);

// --- the whole gate chain
const parsed = parseExtraction('```json\n' + JSON.stringify({
  entities: [
    { key: 'i', type: 'Issue', name: 'M8I 용량 부족' },
    { key: 'm', type: 'Milestone', name: '오딘 마이그레이션', when: '9월 28일' },
    { key: 'r', type: 'Resource', name: 'M8I' },
    { key: 'x', type: 'Account', name: '다른팀고객사' },   // never said in this meeting
    { key: 'f', type: 'Response', name: 'FCR 재신청', kind: 'commitment', status: 'open' },
    { key: 'bad', type: 'Planet', name: '?' },
  ],
  assertions: [
    { subject: 'i', relation: 'blocks', object: 'm', quote: '용량 때문에 못 합니다', at: '0:00:00', basis: 'stated' },
    { subject: 'i', relation: 'concerns', object: 'r', quote: 'M8I 394대가 필요한데 40대만 승인됐어요', basis: 'stated' },
    { subject: 'f', relation: 'addresses', object: 'i', quote: 'FCR로 다시 걸어야 해요', basis: 'inferred' },
    { subject: 'i', relation: 'affects', object: 'x', quote: '고객사가 화를 냈다', basis: 'stated' },
  ],
}) + '\n```')!;
check('the reply parses through a code fence', !!parsed && parsed.entities.length === 5);
check('an unknown class is reported, not guessed', parsed.rejected.some((r) => r.reason.startsWith('entity schema')));
const g = buildMeetingGraph({ meetingId: '01KTESTMEET1NG0000000000AA', title: 't', startUtc: '2026-09-15T00:00:00Z' }, parsed, turns);
check('an entity never said in this meeting is dropped', g.rejected.some((r) => r.reason === 'not grounded in this transcript'));
check('…with the relation that relied on it', g.rejected.some((r) => r.reason === 'refers to an entity not grounded in this transcript'));
check('stated + quote found → confirmed; inferred stays unconfirmed', g.counts.confirmed === 2 && g.counts.inferred === 1, g.counts);
const plain = g.triples.filter((t) => t.includes('<urn:mn:ont:blocks>') && !t.includes(':assertion:'));
check('only confirmed relations become plain triples', plain.length === 1 && !g.triples.some((t) => t.includes('<urn:mn:ont:addresses>') && !t.includes('predicate')), plain);
check('every line is an N-Triples statement', g.triples.every((t) => t.startsWith('<') && t.endsWith(' .')));
check('the commitment keeps its status', g.triples.some((t) => t.includes('<urn:mn:ont:status>') && t.includes('"open"')));

// --- identity
check('Latin case folds: M8I = m8i', entityIri('Resource', 'M8I') === entityIri('Resource', 'm8i'));
check('Hangul is kept, spaces collapse', entityIri('Workload', '오딘  큐') === entityIri('Workload', '오딘 큐') && entityIri('Workload', '오딘') !== entityIri('Workload', '오딘큐'));
check('the kind is part of identity', entityIri('Workload', 'Odin') !== entityIri('Account', 'Odin'));
let threw = false;
try { meetingGraphIri('x> } DROP ALL #'); } catch { threw = true; }
check('a malformed meeting id cannot reach a graph IRI', threw);
check('vocabulary and shapes are emitted', ontologyTurtle().includes('<urn:mn:ont:blocks> a rdf:Property') && shapesTurtle().includes('sh:targetSubjectsOf <urn:mn:ont:blocks>'));

console.log(failed === 0 ? '\nAll graph checks passed.' : `\n${failed} check(s) failed.`);
process.exitCode = failed === 0 ? 0 : 1;
