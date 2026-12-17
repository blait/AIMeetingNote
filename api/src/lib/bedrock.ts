/** Bedrock invocation via the Converse API. */
import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';

const client = new BedrockRuntimeClient({});
const MODEL_ID = process.env.BEDROCK_MODEL_ID ?? 'global.anthropic.claude-opus-5-5';

/**
 * Rough token estimate used only to decide whether to map-reduce. Korean text
 * is denser per character than English, so this deliberately errs high rather
 * than risk overflowing the context.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 2);
}

/** Above this, summarize in windows instead of one pass. */
export const CHUNK_THRESHOLD_TOKENS = 150_000;

/**
 * A full hour-long meeting note runs well past 4k tokens. Truncation here is
 * invisible in the happy path — the note simply stops mid-sentence — so the
 * ceiling is generous and `max_tokens` is treated as an error below.
 */
const DEFAULT_MAX_TOKENS = 16_384;

export interface ConverseResult {
  text: string;
  truncated: boolean;
}

/**
 * Errors worth retrying: Bedrock returns these under transient load, and failing
 * a meeting note because the service was briefly busy loses real work.
 */
const RETRYABLE = new Set([
  'ServiceUnavailableException',
  'ThrottlingException',
  'ModelTimeoutException',
  'InternalServerException',
  'ModelNotReadyException',
]);

const MAX_ATTEMPTS = 4;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * How hard the model thinks before answering: `output_config.effort`.
 *
 * Thinking cannot be switched off on Claude Opus 5.5 — `thinking: disabled` is a
 * 400 — so effort is the only control, and it is sent on every call. Its default on
 * Opus 5.5 is `medium`, not `high`, so leaving it out would silently change depth.
 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * For the note, the title and anything analytical. `high` keeps the depth Sonnet 5
 * gave by default before the switch.
 */
export const DEFAULT_EFFORT: Effort = 'high';

export interface ConverseOptions {
  /**
   * Thinking depth; see `Effort`. Mechanical work wants `low`: reasoning is billed
   * against `maxTokens`, and on Sonnet 5 correcting 151 short NVIDIA segments sent the
   * model into reasoning that used a 48k budget over eight minutes without writing
   * the answer. With reasoning off the same window took 84 s and 8.4k tokens; on
   * Opus 5.5, where it cannot be off, `low` is the equivalent.
   */
  effort?: Effort;
}

export async function converseDetailed(
  prompt: string,
  maxTokens = DEFAULT_MAX_TOKENS,
  options: ConverseOptions = {},
): Promise<ConverseResult> {
  const command = new ConverseCommand({
    modelId: MODEL_ID,
    messages: [{ role: 'user', content: [{ text: prompt }] }],
    // No `temperature`: current Claude models reject it ("`temperature` is
    // deprecated for this model") and the whole call fails.
    inferenceConfig: { maxTokens },
    // Adaptive thinking with an explicit effort. Accepted by Opus 5.5 and by Sonnet 5,
    // so BEDROCK_MODEL_ID can point at either without a code change.
    additionalModelRequestFields: {
      thinking: { type: 'adaptive' },
      output_config: { effort: options.effort ?? DEFAULT_EFFORT },
    },
  });

  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await client.send(command);
      break;
    } catch (err) {
      const name = (err as Error).name;
      if (!RETRYABLE.has(name) || attempt >= MAX_ATTEMPTS) throw err;
      // Exponential backoff with jitter, so concurrent retries do not align.
      const delay = 2 ** attempt * 1000 + Math.floor(Math.random() * 1000);
      console.warn(`Bedrock ${name} on attempt ${attempt}; retrying in ${delay}ms`);
      await sleep(delay);
    }
  }

  // One line per call, so the cost of a note or a graph can be read off the logs.
  // Output tokens include thinking, which is billed as output.
  const u = res.usage;
  console.log(
    `Bedrock usage: model=${MODEL_ID} effort=${options.effort ?? DEFAULT_EFFORT} in=${u?.inputTokens ?? '?'} ` +
      `out=${u?.outputTokens ?? '?'} ms=${res.metrics?.latencyMs ?? '?'} stop=${res.stopReason ?? '?'}`,
  );

  const text = res.output?.message?.content?.map((c) => c.text ?? '').join('') ?? '';
  if (!text.trim()) {
    throw new Error(`Bedrock returned no text (stopReason=${res.stopReason ?? 'unknown'})`);
  }
  return { text, truncated: res.stopReason === 'max_tokens' };
}

export async function converse(prompt: string, maxTokens?: number): Promise<string> {
  const { text, truncated } = await converseDetailed(prompt, maxTokens);
  if (truncated) {
    // Silently returning a half-written note would be worse than failing: the
    // user cannot tell a truncated note from a complete one.
    throw new Error('Bedrock hit the output token limit; the note would be truncated');
  }
  return text;
}

/**
 * Splits a dialogue transcript into windows with overlap, breaking on turn
 * boundaries so a speaker's turn is never cut mid-sentence.
 */
export function chunkDialogue(dialogue: string, windowChars = 120_000, overlapChars = 4_000): string[] {
  if (dialogue.length <= windowChars) return [dialogue];

  const turns = dialogue.split('\n\n');
  const chunks: string[] = [];
  let current = '';

  for (const turn of turns) {
    if (current.length + turn.length + 2 > windowChars && current.length > 0) {
      chunks.push(current);
      current = current.slice(Math.max(0, current.length - overlapChars));
    }
    current += (current ? '\n\n' : '') + turn;
  }
  if (current.trim()) chunks.push(current);

  return chunks;
}
