/**
 * The only function that talks to Neptune. It runs inside the graph VPC, which has
 * no route to the internet, and is invoked by the other functions.
 *
 * It does not decide who may see what. Callers pass the meetings to read, having
 * already applied the same team rule as every other read (`canRead`), and this
 * reads exactly those meetings' named graphs: a fact from a meeting outside the
 * list cannot appear in the answer, because it lives in a graph the query never
 * names. Aggregates are taken over the same graphs, so a count cannot reveal what
 * a list would not.
 */
import { NS, ONTOLOGY_VERSION, ontologyTurtle, shapesTurtle } from '../graph/ontology';
import { assertMeetingId, meetingGraphIri, ontologyGraphIri } from '../graph/rdf';
import { ask, select, update } from '../graph/neptune';
import type { SparqlBinding } from '../graph/neptune';

const SHAPES_GRAPH = `${NS.graph}shapes`;
/** Generous for one meeting; refusing beats silently writing a runaway extraction. */
const MAX_TRIPLES = 20_000;

/**
 * Exactly one N-Triples statement on one line, in the forms rdf.ts writes: IRIs
 * without the characters `iri()` refuses, literals whose only escapes are the ones
 * `str()` makes. Anything else is refused before it reaches the update, so a line
 * cannot close the INSERT and start a statement of its own whoever sends it.
 */
const IRI_RE = String.raw`<[^\s<>"{}|^\x60\\]+>`;
const LITERAL_RE = String.raw`"(?:[^"\\\n\r]|\\[\\"nrt])*"(?:@[a-z]+(?:-[a-z0-9]+)*|\^\^` + IRI_RE + ')?';
export const N_TRIPLE = new RegExp(`^${IRI_RE} ${IRI_RE} (?:${IRI_RE}|${LITERAL_RE}) \\.$`);
const MAX_GRAPHS_PER_READ = 2_000;

export type GraphEvent =
  | { op: 'put'; meetingId: string; triples: string[] }
  | { op: 'drop'; meetingId: string }
  | { op: 'subgraph'; meetingIds: string[] }
  | { op: 'entities'; meetingIds: string[] };

export interface GraphNode {
  id: string;
  type: string;
  name: string;
  aliases: string[];
  details: string[];
  kind?: string;
  status?: string;
  when?: string;
  meetings: string[];
}

export interface Evidence {
  meetingId: string;
  quote?: string;
  atSec?: number;
  basis: string;
  verified: boolean;
}

export interface GraphEdge {
  source: string;
  target: string;
  relation: string;
  /** A stated relation whose quote was found in the transcript. */
  confirmed: boolean;
  evidence: Evidence[];
}

const PREFIXES = [
  `PREFIX rdf: <${NS.rdf}>`,
  `PREFIX rdfs: <${NS.rdfs}>`,
  `PREFIX skos: <${NS.skos}>`,
  `PREFIX prov: <${NS.prov}>`,
  `PREFIX sh: <${NS.sh}>`,
  `PREFIX xsd: <${NS.xsd}>`,
  `PREFIX schema: <${NS.schema}>`,
  `PREFIX mn: <${NS.ont}>`,
].join('\n');

/** Turtle's `@prefix` lines become SPARQL `PREFIX`es; the triple syntax is shared. */
const turtleBody = (ttl: string) => ttl.replace(/^@prefix[^\n]*\n/gm, '');

let ontologyChecked = false;
/**
 * Loads the vocabulary and shapes into their own graphs when this version is not
 * there yet — after the first deploy, or one that changed the ontology.
 */
async function ensureOntology(): Promise<void> {
  if (ontologyChecked) return;
  const present = await ask(
    `${PREFIXES}\nASK { GRAPH <${ontologyGraphIri}> { <${NS.ont}> mn:version "${ONTOLOGY_VERSION}" } }`,
  );
  if (!present) {
    await update(
      `${PREFIXES}\nDROP SILENT GRAPH <${ontologyGraphIri}> ;\nDROP SILENT GRAPH <${SHAPES_GRAPH}> ;\n` +
        `INSERT DATA { GRAPH <${ontologyGraphIri}> {\n${turtleBody(ontologyTurtle())}\n} } ;\n` +
        `INSERT DATA { GRAPH <${SHAPES_GRAPH}> {\n${turtleBody(shapesTurtle())}\n} }`,
    );
    console.log(`Loaded ontology version ${ONTOLOGY_VERSION}`);
  }
  ontologyChecked = true;
}

const values = (ids: string[]) => {
  if (ids.length > MAX_GRAPHS_PER_READ) throw new Error(`At most ${MAX_GRAPHS_PER_READ} meetings per read`);
  return `VALUES ?g { ${ids.map((id) => `<${meetingGraphIri(id)}>`).join(' ')} }`;
};
const graphToMeeting = (g: string) => g.slice(`${NS.graph}meeting:`.length);
const v = (b: SparqlBinding, k: string) => b[k]?.value;
const local = (iri: string) => iri.slice(NS.ont.length);

async function readSubgraph(meetingIds: string[]): Promise<{ nodes: GraphNode[]; edges: GraphEdge[] }> {
  if (meetingIds.length === 0) return { nodes: [], edges: [] };
  const [entityRows, assertionRows] = await Promise.all([
    select(`${PREFIXES}
SELECT ?g ?e ?type ?label ?alt ?detail ?kind ?status ?when WHERE {
  ${values(meetingIds)}
  GRAPH ?g {
    ?e a ?type ; skos:prefLabel ?label .
    FILTER(STRSTARTS(STR(?type), "${NS.ont}") && ?type NOT IN (mn:Assertion, mn:Meeting))
    OPTIONAL { ?e skos:altLabel ?alt }
    OPTIONAL { ?e mn:detail ?detail }
    OPTIONAL { ?e mn:responseKind ?kind }
    OPTIONAL { ?e mn:status ?status }
    OPTIONAL { ?e mn:when ?when }
  }
}`),
    select(`${PREFIXES}
SELECT ?g ?s ?p ?o ?quote ?at ?basis ?verified WHERE {
  ${values(meetingIds)}
  GRAPH ?g {
    ?a a mn:Assertion ; mn:subject ?s ; mn:predicate ?p ; mn:object ?o ; mn:basis ?basis ; mn:verified ?verified .
    OPTIONAL { ?a mn:quote ?quote }
    OPTIONAL { ?a mn:atSec ?at }
  }
}`),
  ]);

  const nodes = new Map<string, GraphNode & { labels: Map<string, number> }>();
  for (const r of entityRows) {
    const id = v(r, 'e')!;
    const meeting = graphToMeeting(v(r, 'g')!);
    const label = v(r, 'label')!;
    let n = nodes.get(id);
    if (!n) {
      n = { id, type: local(v(r, 'type')!), name: label, aliases: [], details: [], meetings: [], labels: new Map() };
      nodes.set(id, n);
    }
    n.labels.set(label, (n.labels.get(label) ?? 0) + 1);
    const alt = v(r, 'alt');
    if (alt && !n.aliases.includes(alt)) n.aliases.push(alt);
    const detail = v(r, 'detail');
    if (detail && !n.details.includes(detail)) n.details.push(detail);
    if (!n.meetings.includes(meeting)) n.meetings.push(meeting);
    n.kind ??= v(r, 'kind');
    n.status = v(r, 'status') ?? n.status;
    n.when ??= v(r, 'when');
  }

  const edges = new Map<string, GraphEdge>();
  for (const r of assertionRows) {
    const source = v(r, 's')!;
    const target = v(r, 'o')!;
    if (!nodes.has(source) || !nodes.has(target)) continue;
    const relation = local(v(r, 'p')!);
    const key = `${source}|${relation}|${target}`;
    const evidence: Evidence = {
      meetingId: graphToMeeting(v(r, 'g')!),
      quote: v(r, 'quote'),
      atSec: v(r, 'at') ? Number(v(r, 'at')) : undefined,
      basis: v(r, 'basis')!,
      verified: v(r, 'verified') === 'true',
    };
    const e = edges.get(key) ?? { source, target, relation, confirmed: false, evidence: [] };
    e.evidence.push(evidence);
    e.confirmed ||= evidence.basis === 'stated' && evidence.verified;
    edges.set(key, e);
  }

  return {
    // The label used most often wins; aliases keep the rest.
    nodes: [...nodes.values()].map(({ labels, ...n }) => {
      const name = [...labels.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      const aliases = [...new Set([...labels.keys(), ...n.aliases])].filter((a) => a !== name);
      return { ...n, name, aliases };
    }),
    edges: [...edges.values()],
  };
}

export const handler = async (event: GraphEvent): Promise<unknown> => {
  await ensureOntology();
  switch (event.op) {
    case 'put': {
      const g = meetingGraphIri(event.meetingId);
      if (event.triples.length > MAX_TRIPLES) throw new Error(`Too many triples: ${event.triples.length}`);
      for (const t of event.triples) {
        if (!N_TRIPLE.test(t)) throw new Error(`Not an N-Triples line: ${t.slice(0, 80)}`);
      }
      // Replace, not merge: a re-extraction must not leave the previous run's facts.
      await update(`DROP SILENT GRAPH <${g}> ;\nINSERT DATA { GRAPH <${g}> {\n${event.triples.join('\n')}\n} }`);
      return { ok: true, triples: event.triples.length };
    }
    case 'drop': {
      await update(`DROP SILENT GRAPH <${meetingGraphIri(assertMeetingId(event.meetingId))}>`);
      return { ok: true };
    }
    case 'subgraph':
      return readSubgraph(event.meetingIds.map(assertMeetingId));
    case 'entities': {
      const { nodes } = await readSubgraph(event.meetingIds.map(assertMeetingId));
      return { entities: nodes.map((n) => ({ type: n.type, name: n.name })) };
    }
    default:
      throw new Error(`Unknown op ${(event as { op: string }).op}`);
  }
};
