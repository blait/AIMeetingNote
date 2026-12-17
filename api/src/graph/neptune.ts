/**
 * SPARQL over HTTPS to Neptune, signed with the function's IAM role.
 *
 * Neptune has IAM authentication on, so every request carries a SigV4 signature
 * for the `neptune-db` service; there is no password to store or rotate. The
 * caller runs inside the VPC and reaches nothing but this endpoint.
 */
import { createHash, createHmac } from 'node:crypto';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { SignatureV4 } from '@smithy/signature-v4';

const ENDPOINT = process.env.NEPTUNE_ENDPOINT!;
const PORT = process.env.NEPTUNE_PORT ?? '8182';
const REGION = process.env.AWS_REGION ?? 'us-east-1';

type Data = string | ArrayBuffer | ArrayBufferView;
const toBuffer = (d: Data) =>
  typeof d === 'string' ? Buffer.from(d, 'utf8') : ArrayBuffer.isView(d) ? Buffer.from(d.buffer, d.byteOffset, d.byteLength) : Buffer.from(d);

/** SHA-256 / HMAC-SHA-256 from node:crypto, in the shape the signer expects. */
class Sha256 {
  private hash;
  constructor(secret?: Data) {
    this.hash = secret ? createHmac('sha256', toBuffer(secret)) : createHash('sha256');
  }
  update(data: Data) {
    this.hash.update(toBuffer(data));
  }
  async digest() {
    return new Uint8Array(this.hash.digest());
  }
}

const signer = new SignatureV4({
  service: 'neptune-db',
  region: REGION,
  credentials: defaultProvider(),
  sha256: Sha256,
});

export interface SparqlBinding {
  [variable: string]: { type: string; value: string; datatype?: string; 'xml:lang'?: string } | undefined;
}

async function post(kind: 'query' | 'update', sparql: string): Promise<string> {
  const body = `${kind}=${encodeURIComponent(sparql)}`;
  const request = await signer.sign({
    method: 'POST',
    protocol: 'https:',
    hostname: ENDPOINT,
    port: Number(PORT),
    path: '/sparql',
    headers: {
      host: `${ENDPOINT}:${PORT}`,
      'content-type': 'application/x-www-form-urlencoded',
      accept: kind === 'query' ? 'application/sparql-results+json' : 'application/json',
    },
    body,
  });
  const res = await fetch(`https://${ENDPOINT}:${PORT}/sparql`, {
    method: 'POST',
    headers: request.headers as Record<string, string>,
    body,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Neptune ${kind} failed (${res.status}): ${text.slice(0, 400)}`);
  return text;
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
