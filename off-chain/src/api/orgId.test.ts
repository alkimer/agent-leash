import { describe, expect, it } from 'vitest';
import { ORG_ID_PATTERN, orgIdCandidates, slugifyOrgName } from './orgId.js';

describe('generated client ids', () => {
  it('slugifies the display name, dropping accents and punctuation', () => {
    expect(slugifyOrgName('Frávega S.A.')).toBe('fravega-s-a');
    expect(slugifyOrgName('  Musimundo  ')).toBe('musimundo');
    expect(slugifyOrgName('Ñandú & Co.')).toBe('nandu-co');
  });

  it('falls back to "client" when nothing usable is left', () => {
    expect(slugifyOrgName('!!!')).toBe('client');
    expect(slugifyOrgName('X')).toBe('client');
    expect(slugifyOrgName('日本')).toBe('client');
  });

  it('always yields valid, distinct candidates that fit in 40 chars', () => {
    const candidates = orgIdCandidates('A very long client name that goes on and on and on forever');
    expect(candidates[0]).toBe(slugifyOrgName('A very long client name that goes on and on and on forever'));
    expect(new Set(candidates).size).toBe(candidates.length);
    for (const c of candidates) {
      expect(c).toMatch(ORG_ID_PATTERN);
      expect(c.length).toBeLessThanOrEqual(40);
    }
  });
});
