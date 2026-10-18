/**
 * Connection keys: what a user pastes into an AI agent so it can read their notes.
 *
 * A key stands in for its owner, so it is treated like a password the server must
 * never be able to reveal: only its SHA-256 is stored, as the item's partition key,
 * and the plaintext exists once — in the response that creates it. A plain hash is
 * enough because the key is 256 random bits; there is nothing to guess and no
 * plaintext ever compared, so neither a slow hash nor a constant-time compare buys
 * anything here.
 *
 * Holding a key never settles what it may read. Every use re-checks the owner's
 * account and teams live (see `liveIdentity`), so removing someone from a team, or
 * disabling them, takes effect on the agent's very next call.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  ConditionalCheckFailedException,
} from '@aws-sdk/client-dynamodb';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { doc, TABLE } from './ddb';

/** Recognisable in a config file or a leaked log line, so it can be found and revoked. */
export const KEY_PREFIX = 'mtn_';
/** `mtn_` + 32 random bytes in base64url. Checked before any lookup. */
const KEY_PATTERN = /^mtn_[A-Za-z0-9_-]{43}$/;

export const KEY_LIFETIMES_DAYS = [30, 90, 365] as const;
export type KeyLifetimeDays = (typeof KEY_LIFETIMES_DAYS)[number];
export const MAX_KEYS_PER_USER = 10;

/** `lastUsedAt` is a hint for the owner, not an audit trail; once an hour is plenty. */
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

/** What the owner sees about a key. Never includes the key or its hash. */
export interface McpKey {
  keyId: string;
  name: string;
  /** The first characters, so the owner can tell keys apart in their configs. */
  prefix: string;
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
}

/** The stored item. Exported for the MCP server, which needs the owner fields. */
export interface McpKeyItem extends McpKey {
  pk: string;
  sk: 'META';
  ownerSub: string;
  ownerEmail?: string;
  gsi1pk: string;
  gsi1sk: string;
  /** Epoch seconds — DynamoDB TTL ignores anything else. Cleanup only; expiry is checked on use. */
  ttl: number;
}

export class KeyError extends Error {}

const hashOf = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');
const keyPk = (hash: string) => `MCPKEY#${hash}`;
const ownerPk = (sub: string) => `MCPKEYS#${sub}`;

function publicView(item: McpKeyItem): McpKey {
  const { keyId, name, prefix, createdAt, expiresAt, lastUsedAt } = item;
  return { keyId, name, prefix, createdAt, expiresAt, ...(lastUsedAt ? { lastUsedAt } : {}) };
}

async function ownedItems(sub: string): Promise<McpKeyItem[]> {
  const res = await doc.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: 'gsi1',
      KeyConditionExpression: 'gsi1pk = :p',
      ExpressionAttributeValues: { ':p': ownerPk(sub) },
      ScanIndexForward: false,
    }),
  );
  return (res.Items ?? []) as McpKeyItem[];
}

export async function listKeys(sub: string): Promise<McpKey[]> {
  return (await ownedItems(sub)).map(publicView);
}

/** Creates a key. The returned plaintext is the only copy that will ever exist. */
export async function createKey(
  owner: { sub: string; email?: string },
  name: string,
  days: number,
): Promise<{ key: string; meta: McpKey }> {
  const cleanName = name.trim().slice(0, 40);
  if (!cleanName) throw new KeyError('키 이름을 입력해 주세요');
  if (!(KEY_LIFETIMES_DAYS as readonly number[]).includes(days)) {
    throw new KeyError(`유효기간은 ${KEY_LIFETIMES_DAYS.join('/')}일 중 하나여야 합니다`);
  }
  if ((await ownedItems(owner.sub)).length >= MAX_KEYS_PER_USER) {
    throw new KeyError(`키는 ${MAX_KEYS_PER_USER}개까지 만들 수 있습니다. 쓰지 않는 키를 폐기해 주세요`);
  }

  const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  const now = new Date();
  const expires = new Date(now.getTime() + days * 86_400_000);
  const item: McpKeyItem = {
    pk: keyPk(hashOf(key)),
    sk: 'META',
    keyId: ulid(),
    ownerSub: owner.sub,
    ...(owner.email ? { ownerEmail: owner.email } : {}),
    name: cleanName,
    prefix: `${key.slice(0, 10)}…`,
    createdAt: now.toISOString(),
    expiresAt: expires.toISOString(),
    gsi1pk: ownerPk(owner.sub),
    gsi1sk: `CREATED#${now.toISOString()}`,
    // A week past expiry, so an expired key still shows as such for a while.
    ttl: Math.floor(expires.getTime() / 1000) + 7 * 86_400,
  };
  await doc.send(
    new PutCommand({ TableName: TABLE, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }),
  );
  return { key, meta: publicView(item) };
}

/** Revokes one of the owner's keys. False when it is not theirs or does not exist. */
export async function revokeKey(sub: string, keyId: string): Promise<boolean> {
  const item = (await ownedItems(sub)).find((k) => k.keyId === keyId);
  if (!item) return false;
  try {
    await doc.send(
      new DeleteCommand({
        TableName: TABLE,
        Key: { pk: item.pk, sk: 'META' },
        ConditionExpression: 'ownerSub = :s',
        ExpressionAttributeValues: { ':s': sub },
      }),
    );
    return true;
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) return false;
    throw err;
  }
}

/** Revokes every key a user holds — on password change and on account deletion. */
export async function revokeAllKeys(sub: string): Promise<number> {
  const items = await ownedItems(sub);
  await Promise.all(
    items.map((k) => doc.send(new DeleteCommand({ TableName: TABLE, Key: { pk: k.pk, sk: 'META' } }))),
  );
  return items.length;
}

export type KeyCheck =
  | { ok: true; item: McpKeyItem }
  | { ok: false; reason: 'malformed' | 'unknown' | 'expired' };

/**
 * Resolves a presented key to its stored item.
 *
 * A strongly consistent read, so a key revoked a moment ago is already gone. An
 * item missing its owner or expiry is treated as unknown rather than trusted.
 */
export async function verifyKey(presented: string): Promise<KeyCheck> {
  if (!KEY_PATTERN.test(presented)) return { ok: false, reason: 'malformed' };
  const res = await doc.send(
    new GetCommand({
      TableName: TABLE,
      Key: { pk: keyPk(hashOf(presented)), sk: 'META' },
      ConsistentRead: true,
    }),
  );
  const item = res.Item as McpKeyItem | undefined;
  if (!item?.ownerSub || !item.expiresAt || !item.keyId) return { ok: false, reason: 'unknown' };
  if (!(Date.parse(item.expiresAt) > Date.now())) return { ok: false, reason: 'expired' };
  return { ok: true, item };
}

/**
 * Records that a key was used, at most once an hour.
 *
 * Conditional on the item still existing: without that, an update racing a revoke
 * would re-create a partial item under the revoked key's hash.
 */
export async function touchKey(item: McpKeyItem): Promise<void> {
  const cutoff = new Date(Date.now() - TOUCH_INTERVAL_MS).toISOString();
  if (item.lastUsedAt && item.lastUsedAt > cutoff) return;
  try {
    await doc.send(
      new UpdateCommand({
        TableName: TABLE,
        Key: { pk: item.pk, sk: 'META' },
        UpdateExpression: 'SET lastUsedAt = :now',
        ConditionExpression:
          'attribute_exists(pk) AND (attribute_not_exists(lastUsedAt) OR lastUsedAt < :cut)',
        ExpressionAttributeValues: { ':now': new Date().toISOString(), ':cut': cutoff },
      }),
    );
  } catch (err) {
    if (!(err instanceof ConditionalCheckFailedException)) throw err;
  }
}
