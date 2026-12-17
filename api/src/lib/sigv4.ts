/**
 * SigV4-signed HTTPS for the services reached without an AWS SDK client: Neptune
 * (`neptune-db`) and OpenSearch Serverless (`aoss`). The signature carries the
 * function's IAM role; there is no password anywhere.
 */
import { createHash, createHmac } from 'node:crypto';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { SignatureV4 } from '@smithy/signature-v4';

const REGION = process.env.AWS_REGION ?? 'us-east-1';

type Data = string | ArrayBuffer | ArrayBufferView;
const toBuffer = (d: Data) =>
  typeof d === 'string' ? Buffer.from(d, 'utf8') : ArrayBuffer.isView(d) ? Buffer.from(d.buffer, d.byteOffset, d.byteLength) : Buffer.from(d);

/** SHA-256 / HMAC-SHA-256 from node:crypto, in the shape the signer expects. */
export class Sha256 {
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

const credentials = defaultProvider();
const signers = new Map<string, SignatureV4>();
const signerFor = (service: string) => {
  let s = signers.get(service);
  if (!s) {
    s = new SignatureV4({ service, region: REGION, credentials, sha256: Sha256 });
    signers.set(service, s);
  }
  return s;
};

export interface SignedResponse {
  status: number;
  text: string;
}

/**
 * Sends one signed request. The body hash goes in `x-amz-content-sha256` as well
 * as into the signature: OpenSearch Serverless refuses requests without it.
 */
export async function signedFetch(
  service: string,
  url: string,
  init: { method: string; body?: string; headers?: Record<string, string>; timeoutMs?: number },
): Promise<SignedResponse> {
  const u = new URL(url);
  const body = init.body ?? '';
  const request = await signerFor(service).sign({
    method: init.method,
    protocol: u.protocol,
    hostname: u.hostname,
    port: u.port ? Number(u.port) : undefined,
    path: u.pathname,
    query: Object.fromEntries(u.searchParams),
    headers: {
      host: u.host,
      'x-amz-content-sha256': createHash('sha256').update(body, 'utf8').digest('hex'),
      ...(init.headers ?? {}),
    },
    body: init.body,
  });
  const res = await fetch(url, {
    method: init.method,
    headers: request.headers as Record<string, string>,
    body: init.body,
    ...(init.timeoutMs ? { signal: AbortSignal.timeout(init.timeoutMs) } : {}),
  });
  return { status: res.status, text: await res.text() };
}
