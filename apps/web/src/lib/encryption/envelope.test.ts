import crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  decryptRecord,
  encryptRecord,
  getCurrentKeyId,
  resetEncryption,
  rewrapBatch,
  rewrapRecord,
  rotateMasterKey,
  setMasterKey,
} from './envelope';

const key = () => crypto.randomBytes(32);

beforeEach(() => {
  resetEncryption();
  setMasterKey('default', key());
});
afterEach(() => resetEncryption());

describe('envelope key rotation', () => {
  it('tags each record with the key version that wrapped it', () => {
    expect(encryptRecord('r1', 'secret', 'hello').key_id).toBe('default');
  });

  it('records written before rotation still decrypt after rotation', () => {
    const old = encryptRecord('r1', 'secret', 'before');
    rotateMasterKey('k2', key());
    expect(getCurrentKeyId()).toBe('k2');
    expect(decryptRecord('r1', 'secret', old)).toBe('before');
  });

  it('rewrapRecord moves an old record onto the current key without changing plaintext', () => {
    const old = encryptRecord('r1', 'secret', 'payload');
    rotateMasterKey('k2', key());

    const { record, rewrapped } = rewrapRecord('r1', 'secret', old);
    expect(rewrapped).toBe(true);
    expect(record.key_id).toBe('k2');
    expect(record.ciphertext).not.toBe(old.ciphertext);
    expect(decryptRecord('r1', 'secret', record)).toBe('payload');
  });

  it('rewrapRecord leaves records already on the current key untouched', () => {
    const current = encryptRecord('r1', 'secret', 'payload');
    const { record, rewrapped } = rewrapRecord('r1', 'secret', current);
    expect(rewrapped).toBe(false);
    expect(record).toBe(current);
  });

  it('rewrapBatch rewraps only stale records and reports the count', () => {
    const stale = { id: 'a', purpose: 'secret', record: encryptRecord('a', 'secret', 'one') };
    rotateMasterKey('k2', key());
    const fresh = { id: 'b', purpose: 'secret', record: encryptRecord('b', 'secret', 'two') };

    const { items, rewrapped } = rewrapBatch([stale, fresh]);
    expect(rewrapped).toBe(1);
    expect(items[0]!.record.key_id).toBe('k2');
    expect(items[1]).toBe(fresh);
    expect(decryptRecord('a', 'secret', items[0]!.record)).toBe('one');
  });

  it('decrypts legacy records that carry no key tag', () => {
    const legacy = encryptRecord('r1', 'secret', 'legacy');
    const { key_id: _ignored, ...untagged } = legacy;
    expect(decryptRecord('r1', 'secret', untagged)).toBe('legacy');
  });

  it('fails when the associated data does not match', () => {
    const record = encryptRecord('r1', 'secret', 'payload');
    expect(() => decryptRecord('r2', 'secret', record)).toThrow(/Failed to decrypt/);
  });
});
