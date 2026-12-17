/**
 * Text → vector with Amazon Titan Text Embeddings V2.
 *
 * Chosen over Cohere Embed (multilingual v3 and v4) on this app's own words: for
 * "오딘 마이그레이션 …" it ranked the transcript's speech-recognition slip 「오인
 * 마이그레이션」 and the English "Odin migration" above the different game 「오딘큐」;
 * both Cohere models put 오딘큐 first. (3 queries × 5 passages, 2026-12 — a direction,
 * not a benchmark.)
 */
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';

export const EMBED_MODEL = 'amazon.titan-embed-text-v2:0';
export const EMBED_DIMENSIONS = 1024;
/** Titan V2 takes up to 8k tokens; passages are far shorter, so this only guards odd input. */
const MAX_CHARS = 20_000;

const client = new BedrockRuntimeClient({});

export async function embed(text: string): Promise<number[]> {
  const res = await client.send(
    new InvokeModelCommand({
      modelId: EMBED_MODEL,
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify({ inputText: text.slice(0, MAX_CHARS), dimensions: EMBED_DIMENSIONS, normalize: true }),
    }),
  );
  const parsed = JSON.parse(Buffer.from(res.body).toString('utf8')) as { embedding: number[] };
  return parsed.embedding;
}

/** Embeds many texts, a few at a time so a long meeting does not hit the model's rate limit. */
export async function embedAll(texts: string[], concurrency = 6): Promise<number[][]> {
  const out = new Array<number[]>(texts.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, texts.length) }, async () => {
      while (next < texts.length) {
        const i = next++;
        out[i] = await embed(texts[i]!);
      }
    }),
  );
  return out;
}
