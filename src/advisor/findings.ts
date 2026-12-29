import { z } from 'zod';
const reason = z.string().trim().min(1).max(8000);
const key = z.string().trim().min(1).max(160);
export const findings = z.array(z.strictObject({ findingId: key, blocking: z.boolean(), reason })).max(100);
export function unique(items: { findingId: string }[], expected?: string[]) {
  const keys = new Set(items.map((x) => x.findingId));
  if (
    keys.size !== items.length ||
    (expected && (keys.size !== expected.length || expected.some((k) => !keys.has(k))))
  )
    throw Error('Duplicate, missing or unknown finding ID');
}
