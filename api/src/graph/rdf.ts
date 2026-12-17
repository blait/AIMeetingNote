/**
 * RDF terms and the shape of a meeting's graph.
 *
 * Every fact lives in the named graph of the meeting it came from, so a meeting's
 * graph can be replaced or dropped on its own, and access is a list of graphs:
 * whoever may read a meeting may read its graph, and nothing else.
 *
 * Relations carry evidence, so each is an `Assertion` node (subject, predicate,
 * object, quote, offset, basis, verified, source meeting) rather than a bare
 * triple; RDF-star would do the same, but not every store reads it. The bare
 * triple is written beside a confirmed assertion so plain SPARQL can follow it.
 */
import { NS } from './ontology';
import type { ClassName } from './ontology';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export function assertMeetingId(id: string): string {
  if (!ULID.test(id)) throw new Error(`Not a meeting id: ${id.slice(0, 40)}`);
  return id;
}

export const meetingGraphIri = (meetingId: string) => `${NS.graph}meeting:${assertMeetingId(meetingId)}`;
export const meetingIri = (meetingId: string) => `${NS.id}meeting:${assertMeetingId(meetingId)}`;
export const ontologyGraphIri = `${NS.graph}ontology`;

/**
 * The same name always gives the same IRI, which is what joins one meeting's
 * "오딘" to the next one's. Case is folded for Latin letters only ("M8I" = "m8i");
 * everything else, Hangul included, is kept and percent-encoded.
 */
export function entityIri(type: ClassName, name: string): string {
  const slug = name.normalize('NFKC').trim().replace(/\s+/g, '-').replace(/[A-Z]/g, (c) => c.toLowerCase());
  return `${NS.id}${type.toLowerCase()}:${encodeURIComponent(slug)}`;
}

export const iri = (value: string): string => {
  if (/[\s<>"{}|^`\\]/.test(value)) throw new Error(`Not a valid IRI: ${value.slice(0, 60)}`);
  return `<${value}>`;
};

const escape = (v: string) =>
  v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');

export const str = (v: string) => `"${escape(v)}"`;
export const ko = (v: string) => `"${escape(v)}"@ko`;
export const typed = (v: string | number | boolean, datatype: string) => `"${escape(String(v))}"^^<${NS.xsd}${datatype}>`;

export const P = {
  type: iri(`${NS.rdf}type`),
  label: iri(`${NS.rdfs}label`),
  prefLabel: iri(`${NS.skos}prefLabel`),
  altLabel: iri(`${NS.skos}altLabel`),
  derivedFrom: iri(`${NS.prov}wasDerivedFrom`),
  ont: (local: string) => iri(`${NS.ont}${local}`),
};

export const triple = (s: string, p: string, o: string) => `${s} ${p} ${o} .`;
