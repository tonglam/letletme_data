import { createHash } from 'node:crypto';
import { describe, expect, test } from 'bun:test';

import { postgresJsonbCanonicalJson, postgresJsonbContentHash } from '../../src/utils/content-hash';

describe('PostgreSQL JSONB content hash', () => {
  test('hashes a snapshot in the existing canonical byte order', () => {
    const snapshot = {
      seasonId: 2627,
      eventId: 14,
      kind: 'FINAL',
      snapshotDate: '2026-12-10',
      entries: [
        { entry_id: 11, payload: { review: [[null, 1]], entry: { name: 'México 🏆' } } },
        { payload: { gameweek: { eventId: 14, complete: true } }, entry_id: 15 },
      ],
      tournaments: [],
      aggregates: [{ tournament_id: 3, payload: { summary: { count: 2 } } }],
    };

    for (const value of [snapshot, snapshot.entries, [], {}, new Date(0), null]) {
      const expected = createHash('sha256').update(postgresJsonbCanonicalJson(value)).digest('hex');
      expect(postgresJsonbContentHash(value)).toBe(expected);
    }
  });
});
