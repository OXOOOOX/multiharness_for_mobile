import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// A roaming Spoke may encounter an unrelated service at the same private IP.
// Bind both proofs to fresh challenges before sharing sessions or accepting RPCs.
export const challenge = () => randomBytes(24).toString('hex');

export function proof(token: string, role: 'hub' | 'spoke', client: string, server: string): string {
  return createHmac('sha256', token)
    .update(['multiharness-v1', role, client, server].join('/')).digest('hex');
}

export function matchesProof(value: unknown, expected: string): boolean {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) &&
    timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}
