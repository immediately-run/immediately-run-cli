/*
 * The companion's half of the authenticated wire (LOCAL_COMPANION_SPEC §4.1): JWE
 * compact `dir`/`A256GCM`, `kid` = the public launch ID, and separate request and
 * reply keys derived from the launch secret with HKDF-SHA-256. The host holds the
 * mirror image (site-main `companionWire.ts`); the mediator between them only
 * forwards ciphertext.
 */
import { randomBytes, type webcrypto } from 'node:crypto';
import { CompactEncrypt, compactDecrypt } from 'jose';
import { parseBoundedJSON } from './json.js';

export type WireDirection = 'request' | 'reply';

export interface CompanionWire {
  seal(direction: WireDirection, value: unknown, limit: number): Promise<string>;
  open(direction: WireDirection, body: string, limit: number): Promise<unknown>;
}

const encoder = new TextEncoder();
const COMPACT_JWE = /^[\w-]+\.\.[\w-]+\.[\w-]+\.[\w-]+$/;
const ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;

/** A random 128-bit identifier, unpadded base64url (launch, offer, connection, request IDs). */
export const companionId = (): string => randomBytes(16).toString('base64url');
export const isCompanionId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
/** A random 256-bit launch secret, unpadded base64url. */
export const companionSecret = (): string => randomBytes(32).toString('base64url');

// jose uses the global WebCrypto, which Node.js exposes without a flag from version 20.
const subtle = (): webcrypto.SubtleCrypto => {
  const global = (globalThis as { crypto?: webcrypto.Crypto }).crypto;
  if (!global?.subtle) throw new Error('Local companions need Node.js 20 or later (global WebCrypto).');
  return global.subtle;
};

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

export const makeCompanionWire = async (launchId: string, secret: string): Promise<CompanionWire> => {
  const crypto = subtle();
  const root = await crypto.importKey('raw', Buffer.from(secret, 'base64url'), 'HKDF', false, ['deriveKey']);
  const derive = (direction: WireDirection) =>
    crypto.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: Buffer.from(launchId, 'base64url'),
        info: encoder.encode(`immediately.run/companion/v1/${direction}`),
      },
      root,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  const [request, reply] = await Promise.all([derive('request'), derive('reply')]);
  const keys = { request, reply };
  const header = { alg: 'dir', enc: 'A256GCM', kid: launchId };
  return {
    async seal(direction, value, limit) {
      const bytes = encoder.encode(JSON.stringify(value));
      if (bytes.length > limit) throw new Error('Wire message too large');
      return new CompactEncrypt(bytes).setProtectedHeader(header).encrypt(keys[direction]);
    },
    async open(direction, body, limit) {
      if (body.length > Math.ceil((4 * limit) / 3) + 1024 || !COMPACT_JWE.test(body))
        throw new Error('Invalid wire envelope');
      const { plaintext, protectedHeader } = await compactDecrypt(body, keys[direction], {
        keyManagementAlgorithms: ['dir'],
        contentEncryptionAlgorithms: ['A256GCM'],
      });
      if (
        plaintext.length > limit ||
        protectedHeader.kid !== launchId ||
        !exactKeys(protectedHeader as Record<string, unknown>, ['alg', 'enc', 'kid'])
      )
        throw new Error('Invalid wire envelope');
      // Duplicate keys in the exact header bytes JOSE authenticated as associated data.
      parseBoundedJSON(Buffer.from(body.split('.', 1)[0], 'base64url'));
      return parseBoundedJSON(plaintext);
    },
  };
};
