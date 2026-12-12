import { randomBytes } from 'node:crypto';

/** Same shape the API accepts for an explicit orgId: 2-40 chars, [a-z0-9-], starts alphanumeric. */
export const ORG_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,39}$/;

/** Longest slug taken from the name, leaving room for a `-xxxxxx` suffix within 40 chars. */
const MAX_BASE_LENGTH = 32;

/**
 * Readable slug from a client's display name: "Frávega S.A." → "fravega-s-a".
 * Falls back to "client" when the name has no usable characters.
 */
export function slugifyOrgName(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_BASE_LENGTH)
    .replace(/-+$/g, '');
  return ORG_ID_PATTERN.test(slug) ? slug : 'client';
}

/**
 * Candidate ids for a client created without an explicit orgId, best first:
 * the bare slug, then the slug with a random suffix. Ids are never reused
 * (archived clients keep theirs), so the caller tries each until one is free.
 */
export function orgIdCandidates(name: string, attempts = 6): string[] {
  const base = slugifyOrgName(name);
  const out = [base];
  for (let i = 1; i < attempts; i++) {
    out.push(`${base}-${randomBytes(3).toString('hex')}`);
  }
  return out;
}
