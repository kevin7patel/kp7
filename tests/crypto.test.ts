import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  b64urlToBytes,
  bytesToB64url,
  DecryptError,
  decryptJson,
  encryptJson,
  generateKey,
} from '../src/shared/crypto';
import type { DashboardPayload, EncryptedEnvelope, NutritionEntry, Project, Task } from '../src/shared/types';
import { demoPayload } from '../src/metrics/demo';

async function encryptLegacyV1(value: unknown, keyB64: string, generatedAt: string): Promise<EncryptedEnvelope> {
  const key = await globalThis.crypto.subtle.importKey(
    'raw',
    b64urlToBytes(keyB64),
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  );
  const iv = new Uint8Array(new ArrayBuffer(12));
  globalThis.crypto.getRandomValues(iv);
  const plain = new TextEncoder().encode(JSON.stringify(value));
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  return { v: 1, alg: 'AES-256-GCM', iv: bytesToB64url(iv), ct: bytesToB64url(ct), generatedAt };
}

function buildSyntheticProdPayload(): DashboardPayload {
  const base = demoPayload(new Date('2026-10-02T17:00:00Z'), 'America/Chicago');
  const baseTasks = base.entities.tasks;
  const tasks: Task[] = Array.from({ length: 212 }, (_, i) => {
    const template = baseTasks[i % baseTasks.length]!;
    return {
      ...template,
      id: `synthetic-task-${i + 1}`,
      title: `${template.title} #${i + 1}`,
    };
  });

  const baseProjects = base.entities.projects;
  const projects: Project[] = Array.from({ length: 9 }, (_, i) => {
    const template = baseProjects[i % baseProjects.length]!;
    return {
      ...template,
      id: `synthetic-project-${i + 1}`,
      title: `${template.title} (${i + 1})`,
    };
  });

  const baseNutrition = base.entities.nutrition;
  const nutrition: NutritionEntry[] = Array.from({ length: 7 }, (_, i) => {
    const template = baseNutrition[i % baseNutrition.length]!;
    return {
      ...template,
      id: `synthetic-nutrition-${i + 1}`,
    };
  });

  return {
    ...base,
    entities: {
      ...base.entities,
      tasks,
      projects,
      nutrition,
    },
  };
}

describe('crypto v2 gzip envelope', () => {
  it('round-trips v: 2 encrypted payloads', async () => {
    const key = generateKey();
    const input = { hello: 'world', counts: [1, 2, 3], nested: { ok: true } };
    const env = await encryptJson(input, key, '2026-10-02T00:00:00Z');
    expect(env.v).toBe(2);
    expect(env.alg).toBe('AES-256-GCM');
    expect(await decryptJson(env, key)).toEqual(input);
  });

  it('decrypts legacy v: 1 uncompressed envelopes cleanly', async () => {
    const key = generateKey();
    const input = { legacy: true, items: ['a', 'b', 'c'] };
    const env = await encryptLegacyV1(input, key, '2026-10-02T00:00:00Z');
    expect(env.v).toBe(1);
    expect(await decryptJson(env, key)).toEqual(input);
  });

  it('says why a payload cannot be opened, and blames the key only when it is wrong', async () => {
    const key = generateKey();
    const env = await encryptJson({ ok: true }, key, '2026-10-02T00:00:00Z');

    // Wrong key
    await expect(decryptJson(env, generateKey())).rejects.toBeInstanceOf(DecryptError);
    await expect(decryptJson(env, generateKey())).rejects.toMatchObject({ reason: 'badkey' });
    // Malformed keys: wrong length, not base64url
    await expect(decryptJson(env, 'AAAA')).rejects.toMatchObject({ reason: 'badkey' });
    await expect(decryptJson(env, '%%%')).rejects.toMatchObject({ reason: 'badkey' });

    // Unsupported version (v: 3)
    const v3 = { ...env, v: 3 } as unknown as EncryptedEnvelope;
    await expect(decryptJson(v3, key)).rejects.toMatchObject({ reason: 'oldapp' });

    // Malformed envelope: never reaches the key check
    await expect(decryptJson({ ...env, ct: '%%%' }, key)).rejects.toMatchObject({ reason: 'baddata' });
    await expect(decryptJson({ ...env, iv: 'AAAA' }, key)).rejects.toMatchObject({ reason: 'baddata' });

    // Corrupt compressed stream encrypted under the valid key with v: 2
    const rawKey = await globalThis.crypto.subtle.importKey(
      'raw',
      b64urlToBytes(key),
      { name: 'AES-GCM' },
      false,
      ['encrypt'],
    );
    const iv = new Uint8Array(new ArrayBuffer(12));
    globalThis.crypto.getRandomValues(iv);
    const notGzip = new TextEncoder().encode('not-a-valid-gzip-stream');
    const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, rawKey, notGzip));
    const corruptV2: EncryptedEnvelope = {
      v: 2,
      alg: 'AES-256-GCM',
      iv: bytesToB64url(iv),
      ct: bytesToB64url(ct),
      generatedAt: '2026-10-02T00:00:00Z',
    };
    await expect(decryptJson(corruptV2, key)).rejects.toMatchObject({ reason: 'baddata' });
  });

  describe('without DecompressionStream', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('reports an old browser for a good key, and still a wrong key for a wrong one', async () => {
      const key = generateKey();
      const env = await encryptJson({ ok: true }, key, '2026-10-02T00:00:00Z');
      const legacy = await encryptLegacyV1({ legacy: true }, key, '2026-10-02T00:00:00Z');
      vi.stubGlobal('DecompressionStream', undefined);

      await expect(decryptJson(env, key)).rejects.toMatchObject({ reason: 'oldbrowser' });
      await expect(decryptJson(env, generateKey())).rejects.toMatchObject({ reason: 'badkey' });
      expect(await decryptJson(legacy, key)).toEqual({ legacy: true });
    });
  });

  it('compresses a realistic 212-task payload to < 35% of v: 1 size', async () => {
    const key = generateKey();
    const payload = buildSyntheticProdPayload();
    const v1 = await encryptLegacyV1(payload, key, payload.generatedAt);
    const v2 = await encryptJson(payload, key, payload.generatedAt);

    const v1Bytes = new TextEncoder().encode(JSON.stringify(v1)).byteLength;
    const v2Bytes = new TextEncoder().encode(JSON.stringify(v2)).byteLength;

    expect(v2Bytes / v1Bytes).toBeLessThan(0.35);
    expect(await decryptJson<DashboardPayload>(v2, key)).toEqual(payload);
  });
});
