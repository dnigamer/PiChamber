import { describe, expect, it } from 'vitest';

import { recordedPidLooksReused } from './process-start-time.js';

describe('recordedPidLooksReused', () => {
  // /proc is Linux-only; elsewhere the helper answers false and callers keep
  // their previous behaviour.
  describe.skipIf(process.platform !== 'linux')('with /proc available', () => {
    it('reports a live pid that started after the record was written', async () => {
      const writtenEarlier = new Date(Date.now() - 60 * 60_000).toISOString();
      await expect(recordedPidLooksReused(process.pid, writtenEarlier)).resolves.toBe(true);
    });

    it('keeps a live pid that was already running when the record was written', async () => {
      const writtenLater = new Date(Date.now() + 60 * 60_000).toISOString();
      await expect(recordedPidLooksReused(process.pid, writtenLater)).resolves.toBe(false);
    });
  });

  it('answers false for a pid that is gone', async () => {
    await expect(recordedPidLooksReused(987_654_321, new Date(Date.now() - 60_000).toISOString())).resolves.toBe(false);
  });

  it('answers false when the record has no usable timestamp', async () => {
    await expect(recordedPidLooksReused(process.pid, undefined)).resolves.toBe(false);
    await expect(recordedPidLooksReused(process.pid, 'not a date')).resolves.toBe(false);
    await expect(recordedPidLooksReused(process.pid, '')).resolves.toBe(false);
  });

  it('answers false when the platform cannot be inspected', async () => {
    await expect(recordedPidLooksReused(process.pid, new Date(Date.now() - 60_000).toISOString(), { platform: 'darwin' }))
      .resolves.toBe(false);
  });
});
