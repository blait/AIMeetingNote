/**
 * SPARQL over HTTPS to Neptune, signed with the function's IAM role.
 *
 * Neptune has IAM authentication on, so every request carries a SigV4 signature
 * for the `neptune-db` service; there is no password to store or rotate. The
 * caller runs inside the VPC and reaches nothing but this endpoint.
 */
import { signedFetch } from '../lib/sigv4';

const ENDPOINT = process.env.NEPTUNE_ENDPOINT!;
const PORT = process.env.NEPTUNE_PORT ?? '8182';

export interface SparqlBinding {
  [variable: string]: { type: string; value: string; datatype?: string; 'xml:lang'?: string } | undefined;
}

async function post(kind: 'query' | 'update', sparql: string): Promise<string> {
  const res = await signedFetch('neptune-db', `https://${ENDPOINT}:${PORT}/sparql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: kind === 'query' ? 'application/sparql-results+json' : 'application/json',
    },
    body: `${kind}=${encodeURIComponent(sparql)}`,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Neptune ${kind} failed (${res.status}): ${res.text.slice(0, 400)}`);
  }
  return res.text;
}

export async function select(sparql: string): Promise<SparqlBinding[]> {
  const parsed = JSON.parse(await post('query', sparql)) as { results?: { bindings?: SparqlBinding[] } };
  return parsed.results?.bindings ?? [];
}

export async function ask(sparql: string): Promise<boolean> {
  return (JSON.parse(await post('query', sparql)) as { boolean?: boolean }).boolean === true;
}

export async function update(sparql: string): Promise<void> {
  await post('update', sparql);
}
