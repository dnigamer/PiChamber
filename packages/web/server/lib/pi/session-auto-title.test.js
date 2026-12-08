import { describe, expect, it, vi } from 'vitest';

import { createSessionAutoTitler, sanitizeGeneratedTitle } from './session-auto-title.js';
import { createPiDaemonPool } from './session-daemon/daemon-pool.js';

// Exactly what `subscribeSessionDaemon` delivers to a server-side consumer:
// the event name is `event` and the identifiers live inside `payload`.
const raw = (name, sequence, payload, sessionId = 's1', directory = '/repo') => ({
  protocolVersion: 1,
  kind: 'event',
  event: name,
  sequence,
  streamEpoch: 'e1',
  payload: { sessionId, directory, ...payload },
});

const userPrompt = (sequence, sessionId = 's1', directory = '/repo') => (
  raw('assistant.message.start', sequence, { role: 'user' }, sessionId, directory)
);
const settle = (sequence, sessionId = 's1', directory = '/repo') => (
  raw('session.lifecycle', sequence, { state: 'idle' }, sessionId, directory)
);

const flush = async () => {
  for (let index = 0; index < 8; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

const defaultRespond = (command) => {
  if (command === 'sessions.titleSource') return { eligible: true, prompt: 'p', reply: 'r' };
  if (command === 'sessions.rename') return { renamed: true };
  return {};
};

const createHarness = ({
  respond = defaultRespond,
  uiSettings = {},
  piSettings = { smallModel: { providerId: 'provider', modelId: 'small' } },
  generate,
  maxQueue,
  isLive,
} = {}) => {
  const requests = [];
  const generated = [];
  let onEvent = null;
  const runtime = {
    request: async (command, payload) => {
      requests.push({ command, payload });
      return respond(command, payload);
    },
    subscribe: async (options) => {
      onEvent = options.onEvent;
      return () => {};
    },
    ...(isLive ? { isLive } : {}),
  };
  const daemonPool = createPiDaemonPool({ getMainRuntime: () => runtime });
  const titler = createSessionAutoTitler({
    daemonPool,
    uiSettingsStore: { read: async () => uiSettings },
    settingsStore: { read: async () => piSettings },
    generate: async (args) => {
      generated.push(args);
      return generate ? generate(args) : { text: 'Login crash fix' };
    },
    ...(maxQueue === undefined ? {} : { maxQueue }),
  });
  return {
    titler,
    pool: daemonPool,
    requests,
    generated,
    emit: (frame) => onEvent?.(frame),
    calls: (command) => requests.filter((entry) => entry.command === command),
  };
};

const captureWarns = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

describe('sanitizeGeneratedTitle', () => {
  it('strips quotes, code fences, markdown emphasis and a trailing period', () => {
    expect(sanitizeGeneratedTitle('"**Login crash fix.**"')).toBe('Login crash fix');
    expect(sanitizeGeneratedTitle('```\n**Login crash fix**\n```')).toBe('Login crash fix');
    expect(sanitizeGeneratedTitle('- Login crash fix.')).toBe('Login crash fix');
    expect(sanitizeGeneratedTitle('Title: Login crash fix;')).toBe('Login crash fix');
    expect(sanitizeGeneratedTitle('"Title: **Login crash fix**"')).toBe('Login crash fix');
    expect(sanitizeGeneratedTitle('  Login   crash   fix:  ')).toBe('Login crash fix');
  });

  it('rejects an explanation or a refusal', () => {
    expect(sanitizeGeneratedTitle('Here is a title: Login crash fix')).toBe('');
    expect(sanitizeGeneratedTitle("Here's a short title: Login crash fix")).toBe('');
    expect(sanitizeGeneratedTitle('I cannot help with that request')).toBe('');
    expect(sanitizeGeneratedTitle("Sure, the title is Login crash fix")).toBe('');
    expect(sanitizeGeneratedTitle('The title of this chat is Login crash fix')).toBe('');
    // Only the first non-empty line is considered, so a preamble is rejected
    // rather than skipped.
    expect(sanitizeGeneratedTitle('Here is the plan.\nLogin crash fix')).toBe('');
    expect(sanitizeGeneratedTitle(
      'The user is asking about a login crash that happens after a password reset and the reply proposes a fix in the billing retry queue which needs care',
    )).toBe('');
    expect(sanitizeGeneratedTitle('')).toBe('');
    expect(sanitizeGeneratedTitle('   ')).toBe('');
  });

  it('caps the title at 60 characters on a word boundary', () => {
    const title = sanitizeGeneratedTitle(
      'Refactor the billing retry queue to use exponential backoff and jitter',
    );

    expect(title).toBe('Refactor the billing retry queue to use exponential backoff');
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title).not.toMatch(/\s$/);
    // A single token with no word boundary to cut at cannot be capped.
    expect(sanitizeGeneratedTitle('x'.repeat(80))).toBe('');
  });
});

describe('createSessionAutoTitler', () => {
  it('titles a session once its first turn settles', async () => {
    const harness = createHarness();
    await harness.titler.start();

    harness.emit(userPrompt(1));
    harness.emit(settle(2));
    await flush();

    expect(harness.calls('sessions.titleSource').map((entry) => entry.payload)).toEqual([
      { sessionId: 's1', directory: '/repo' },
    ]);
    expect(harness.generated).toHaveLength(1);
    expect(harness.generated[0].directory).toBe('/repo');
    expect(harness.generated[0].model).toEqual({ providerId: 'provider', modelId: 'small' });
    expect(harness.generated[0].prompt).toContain('PROMPT:\np\n\nREPLY:\nr');
    expect(harness.calls('sessions.rename').map((entry) => entry.payload)).toEqual([
      { sessionId: 's1', title: 'Login crash fix', directory: '/repo', onlyIfUnnamed: true },
    ]);

    await harness.titler.stop();
  });

  it('ignores draft frames', async () => {
    const harness = createHarness();
    await harness.titler.start();

    harness.emit({ ...userPrompt(1), draft: true });
    harness.emit({ ...settle(2), draft: true });
    await flush();

    expect(harness.requests).toEqual([]);
    expect(harness.generated).toEqual([]);

    await harness.titler.stop();
  });

  it('reads a busy snapshot as a prompt already seen, and never triggers on a snapshot', async () => {
    const harness = createHarness();
    await harness.titler.start();

    // A reconnect baseline: in flight means a prompt was sent before this
    // process subscribed, but the snapshot itself is not a fresh settle.
    harness.emit(raw('session.snapshot', 1, { lifecycle: 'busy' }));
    await flush();
    expect(harness.requests).toEqual([]);

    harness.emit(settle(2));
    await flush();
    expect(harness.calls('sessions.titleSource')).toHaveLength(1);
    expect(harness.generated).toHaveLength(1);

    // An idle snapshot is a settled baseline, not a prompt.
    harness.emit(raw('session.snapshot', 3, { lifecycle: 'idle' }, 's2'));
    harness.emit(settle(4, 's2'));
    await flush();
    expect(harness.calls('sessions.titleSource')).toHaveLength(1);

    await harness.titler.stop();
  });

  it('makes no second attempt for the same session, and re-arms on a later user prompt', async () => {
    const harness = createHarness();
    await harness.titler.start();

    harness.emit(userPrompt(1));
    harness.emit(settle(2));
    await flush();
    harness.emit(settle(3));
    harness.emit(settle(4));
    await flush();

    expect(harness.calls('sessions.titleSource')).toHaveLength(1);
    expect(harness.generated).toHaveLength(1);

    harness.emit(userPrompt(5));
    harness.emit(settle(6));
    await flush();

    expect(harness.calls('sessions.titleSource')).toHaveLength(2);
    expect(harness.generated).toHaveLength(2);
    expect(harness.calls('sessions.rename')).toHaveLength(2);

    await harness.titler.stop();
  });

  it('leaves a pending attempt alone when a user prompt arrives mid-flight', async () => {
    const pending = [];
    const harness = createHarness({
      generate: () => new Promise((resolve) => { pending.push(resolve); }),
    });
    await harness.titler.start();

    harness.emit(userPrompt(1));
    harness.emit(settle(2));
    await flush();
    expect(pending).toHaveLength(1);

    // The next prompt lands while the first model call is still unresolved,
    // then the chat settles again. Both frames belong to the same attempt.
    harness.emit(userPrompt(3));
    await flush();
    harness.emit(settle(4));
    await flush();

    expect(harness.calls('sessions.titleSource')).toHaveLength(1);
    expect(harness.generated).toHaveLength(1);
    expect(pending).toHaveLength(1);

    pending[0]({ text: 'Login crash fix' });
    await flush();

    // One chat, one model call, one rename — the prompt re-armed nothing. The
    // settle after the attempt finished must not start a second call either.
    harness.emit(settle(5));
    await flush();

    expect(harness.generated).toHaveLength(1);
    expect(harness.calls('sessions.rename')).toHaveLength(1);

    await harness.titler.stop();
  });

  it('probes nothing once the daemon the frame arrived on is no longer live', async () => {
    const warn = captureWarns();
    let live = true;
    const harness = createHarness({ isLive: () => live });
    try {
      await harness.titler.start();
      harness.emit(userPrompt(1));

      // The daemon idles out (or is replaced) between the prompt and its
      // settle, and the settle frame still reaches this connection. A probe
      // would start the stopped project daemon again, which a title tracker
      // must never cause, so this attempt is skipped instead of spent.
      live = false;
      harness.emit(settle(2));
      await flush();

      expect(harness.calls('sessions.titleSource')).toEqual([]);
      expect(harness.generated).toEqual([]);
      expect(warn).not.toHaveBeenCalled();

      // Skipping released the pending marker and spent nothing, so the same
      // chat is still titled once its daemon is live again.
      live = true;
      harness.emit(settle(3));
      await flush();
      expect(harness.calls('sessions.titleSource')).toHaveLength(1);
      expect(harness.generated).toHaveLength(1);
    } finally {
      warn.mockRestore();
      await harness.titler.stop();
    }
  });

  it('does not rename when the daemon the job came from is no longer live', async () => {
    const warn = captureWarns();
    let live = true;
    const pending = [];
    const harness = createHarness({
      isLive: () => live,
      generate: () => new Promise((resolve) => { pending.push(resolve); }),
    });
    try {
      await harness.titler.start();
      harness.emit(userPrompt(1));
      harness.emit(settle(2));
      await flush();
      expect(pending).toHaveLength(1);

      // The daemon stops while its model call is in flight. A rename asked of
      // it now would start the stopped project daemon again, which a title
      // tracker must never cause, so the finished job is dropped instead.
      live = false;
      pending[0]({ text: 'Login crash fix' });
      await flush();

      expect(harness.calls('sessions.rename')).toEqual([]);
      expect(warn.mock.calls.map(([entry]) => entry)).toEqual(['[session-titles] RUNTIME_GONE']);

      await harness.titler.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('starts only one eligibility probe for a chat', async () => {
    const probes = [];
    const harness = createHarness({
      respond: (command) => {
        if (command === 'sessions.titleSource') return new Promise((resolve) => { probes.push(resolve); });
        return defaultRespond(command);
      },
    });
    await harness.titler.start();

    harness.emit(userPrompt(1));
    harness.emit(settle(2));
    await flush();
    expect(probes).toHaveLength(1);

    // A settle while the probe is still open belongs to the same attempt, so
    // it must not open a second one.
    harness.emit(settle(3));
    await flush();
    expect(probes).toHaveLength(1);

    probes[0]({ eligible: false });
    await flush();
    expect(harness.generated).toEqual([]);
    expect(harness.calls('sessions.rename')).toEqual([]);

    await harness.titler.stop();
  });

  it('forgets a deleted session instead of keeping its bookkeeping forever', async () => {
    const harness = createHarness();
    await harness.titler.start();

    harness.emit(userPrompt(1));
    harness.emit(settle(2));
    await flush();
    expect(harness.calls('sessions.titleSource')).toHaveLength(1);
    expect(harness.generated).toHaveLength(1);

    harness.emit(raw('session.deleted', 3, {}));
    await flush();

    // The prompt mark is gone, so a settle alone no longer looks like a chat
    // that needs a title.
    harness.emit(settle(4));
    await flush();
    expect(harness.calls('sessions.titleSource')).toHaveLength(1);

    // Nor does the spent attempt survive: a chat that reuses the id starts
    // clean, so its own in-flight turn settles into one fresh attempt.
    harness.emit(raw('session.snapshot', 5, { lifecycle: 'busy' }));
    harness.emit(settle(6));
    await flush();
    expect(harness.calls('sessions.titleSource')).toHaveLength(2);
    expect(harness.generated).toHaveLength(2);

    await harness.titler.stop();
  });

  it('warns instead of rejecting when a pool sync fails', async () => {
    const harness = createHarness();
    await harness.titler.start();
    const warn = captureWarns();
    try {
      // A daemon that appears after start() is synced from the pool's change
      // listener, which nobody awaits: a throw there must not escape as an
      // unhandled rejection.
      harness.pool.register('proj', {
        runtime: {
          request: async () => ({}),
          subscribe: async () => () => {},
          isLive: () => { throw new Error('pool exploded'); },
        },
        directories: ['/proj'],
      });
      await flush();

      expect(warn.mock.calls.map(([entry]) => entry)).toEqual(['[session-titles] SYNC_FAILED']);
    } finally {
      warn.mockRestore();
      await harness.titler.stop();
    }
  });

  it('skips everything when the preference is off', async () => {
    const harness = createHarness({ uiSettings: { autoSessionTitles: false } });
    await harness.titler.start();

    harness.emit(userPrompt(1));
    harness.emit(settle(2));
    await flush();

    expect(harness.requests).toEqual([]);
    expect(harness.generated).toEqual([]);

    await harness.titler.stop();
  });

  it('skips generation when no utility model is configured', async () => {
    const warn = captureWarns();
    const harness = createHarness({ piSettings: { version: 1 } });
    try {
      await harness.titler.start();
      harness.emit(userPrompt(1));
      harness.emit(settle(2));
      await flush();

      expect(harness.calls('sessions.titleSource')).toHaveLength(1);
      expect(harness.generated).toEqual([]);
      expect(harness.calls('sessions.rename')).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[session-titles\] \S+$/));

      await harness.titler.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('drops the title when the rename is refused', async () => {
    const warn = captureWarns();
    const harness = createHarness({
      respond: (command) => (command === 'sessions.rename' ? { renamed: false } : defaultRespond(command)),
    });
    try {
      await harness.titler.start();
      harness.emit(userPrompt(1));
      harness.emit(settle(2));
      await flush();

      expect(harness.calls('sessions.rename')).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);

      // A refusal is a normal outcome: no retry and no second attempt.
      harness.emit(settle(3));
      await flush();
      expect(harness.calls('sessions.rename')).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);

      await harness.titler.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('survives a generator throw and a generator timeout without renaming', async () => {
    const warn = captureWarns();
    const harness = createHarness({
      // s2's chat text is the one that makes the provider time out, so the
      // two failures the test names are actually exercised.
      respond: (command, payload) => {
        if (command !== 'sessions.titleSource') return defaultRespond(command);
        if (payload.sessionId === 's2') return { eligible: true, prompt: 'wait for the timeout', reply: 'r' };
        return { eligible: true, prompt: 'p', reply: 'r' };
      },
      generate: async ({ prompt }) => {
        if (prompt.includes('timeout')) {
          const error = new Error('Small-model generation timed out');
          error.code = 'SMALL_MODEL_TIMEOUT';
          throw error;
        }
        throw new Error('provider exploded');
      },
    });
    try {
      await harness.titler.start();
      harness.emit(userPrompt(1, 's1'));
      harness.emit(settle(2, 's1'));
      harness.emit(userPrompt(3, 's2'));
      harness.emit(settle(4, 's2'));
      await flush();

      expect(harness.calls('sessions.rename')).toEqual([]);
      expect(warn.mock.calls.map(([entry]) => entry)).toEqual([
        '[session-titles] GENERATE_FAILED',
        '[session-titles] GENERATE_TIMEOUT',
      ]);

      await harness.titler.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('never logs the prompt or the reply', async () => {
    const warn = captureWarns();
    const harness = createHarness({
      respond: (command) => {
        if (command === 'sessions.titleSource') {
          return { eligible: true, prompt: 'PROMPT-SECRET-4f2a', reply: 'REPLY-SECRET-9c1b' };
        }
        return { renamed: false };
      },
    });
    try {
      await harness.titler.start();
      harness.emit(userPrompt(1));
      harness.emit(settle(2));
      await flush();

      expect(warn).toHaveBeenCalledTimes(1);
      const logged = warn.mock.calls.flat().map((entry) => String(entry)).join('\n');
      expect(logged).not.toContain('PROMPT-SECRET');
      expect(logged).not.toContain('REPLY-SECRET');

      await harness.titler.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('bounds the queue and leaves an overflowed session unattempted', async () => {
    const warn = captureWarns();
    const pending = [];
    const harness = createHarness({
      generate: () => new Promise((resolve) => { pending.push(resolve); }),
      maxQueue: 1,
    });
    try {
      await harness.titler.start();

      // s1 occupies the single worker.
      harness.emit(userPrompt(1, 's1'));
      harness.emit(settle(2, 's1'));
      await flush();
      expect(pending).toHaveLength(1);

      // s2 is queued behind it.
      harness.emit(userPrompt(3, 's2'));
      harness.emit(settle(4, 's2'));
      await flush();
      expect(harness.calls('sessions.titleSource')).toHaveLength(2);
      expect(pending).toHaveLength(1);

      // s3 overflows: its model call is dropped.
      harness.emit(userPrompt(5, 's3'));
      harness.emit(settle(6, 's3'));
      await flush();
      expect(harness.calls('sessions.titleSource')).toHaveLength(3);
      expect(pending).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);

      pending[0]({ text: 'Login crash fix' });
      await flush();
      expect(pending).toHaveLength(2);
      expect(harness.calls('sessions.rename')).toHaveLength(1);

      pending[1]({ text: 'Login crash fix' });
      await flush();
      expect(harness.calls('sessions.rename')).toHaveLength(2);

      // The dropped session was never attempted, so it can still be titled.
      harness.emit(settle(7, 's3'));
      await flush();
      expect(harness.calls('sessions.titleSource')).toHaveLength(4);
      expect(pending).toHaveLength(3);
      pending[2]({ text: 'Login crash fix' });
      await flush();
      expect(harness.calls('sessions.rename')).toHaveLength(3);

      await harness.titler.stop();
    } finally {
      warn.mockRestore();
    }
  });

  it('stop() resolves while a generation is still in flight', async () => {
    const pending = [];
    const harness = createHarness({
      generate: () => new Promise((resolve) => { pending.push(resolve); }),
    });
    await harness.titler.start();
    harness.emit(userPrompt(1));
    harness.emit(settle(2));
    await flush();
    expect(pending).toHaveLength(1);

    await harness.titler.stop();

    // The abandoned job still finishes on its own and tries its rename.
    pending[0]({ text: 'Login crash fix' });
    await flush();
    expect(harness.calls('sessions.rename')).toHaveLength(1);
  });
});
