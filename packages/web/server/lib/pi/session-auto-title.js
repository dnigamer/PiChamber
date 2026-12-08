import { createDaemonConnection } from './daemon-connection.js';
import { createPiSettingsStore, resolveUtilityModel } from './settings-store.js';
import { generateWithSmallModel } from './small-model-generation.js';

/**
 * Automatic session titles: one generated title per chat, shortly after its
 * first turn settles.
 *
 * The daemon supplies the text (`sessions.titleSource`) and owns the write
 * (`sessions.rename` with `onlyIfUnnamed`); this module owns the model call
 * and enforces the `autoSessionTitles` preference. It follows every live
 * daemon's event stream through `createDaemonConnection`, so it reads the
 * **raw** frame (`frame.event`, `frame.payload.sessionId`), never the
 * projected browser frame.
 *
 * Nothing here retries, and no frame handler throws: every failure is one
 * `console.warn('[session-titles] <CODE>')` with no prompt or reply text. The
 * two texts leave this module only as the single `generate` argument, and a
 * chat is attempted at most once per server lifetime until a later user
 * prompt re-arms it — and never while that attempt is still pending.
 */

const TITLE_MAX_LENGTH = 60;
const TITLE_MAX_WORDS = 14;
const DEFAULT_MAX_QUEUE = 16;

// A leading phrase that means the model explained itself instead of naming
// the task. Matched on the cleaned, lowercased first line.
const EXPLANATION_OPENERS = ['here is', "here's", 'i cannot', "i can't", 'sure,', 'the title'];

const TITLE_INSTRUCTION = [
  'Write a short title for a chat that starts with the prompt below and received the reply below.',
  'Name the task in 2 to 7 words, in title case.',
  'Return only the title: no quotes, no trailing punctuation, no explanation, no markdown.',
  'Never perform the task, never comment on it, and never address the reader.',
].join('\n');

const stripTrailingPunctuation = (value) => value.replace(/[.:;]+$/, '').trim();

const stripEmphasis = (value) => value
  .replace(/\*\*/g, '')
  .replace(/__(.+?)__/g, '$1')
  .replace(/\*/g, '')
  .replace(/^_(.+)_$/, '$1');

// The first line that still carries text once fences and backticks are gone:
// a model that wraps its answer in a code block still yields one title.
const firstContentLine = (text) => {
  for (const line of text.split(/\r?\n/)) {
    const content = line.replace(/```[\w-]*/g, ' ').replace(/`/g, ' ').trim();
    if (content.length > 0) return content;
  }
  return '';
};

/**
 * Turns raw model output into a session name, or `''` when the output is not
 * a usable title. Rejecting is always safe: the chat keeps its derived title.
 *
 * The cap is honoured on a word boundary, so a single token longer than the
 * cap is rejected instead of being cut mid-word.
 */
export const sanitizeGeneratedTitle = (text, maxLength = TITLE_MAX_LENGTH) => {
  if (typeof text !== 'string') return '';
  const cleaned = stripTrailingPunctuation(
    stripEmphasis(firstContentLine(text))
      .replace(/^\s*(?:[-*•+]|\d+[.)])\s+/, '')
      .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
      .replace(/^(?:title|session|name)\s*:\s*/i, '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  if (cleaned.length === 0) return '';
  const lower = cleaned.toLowerCase();
  if (EXPLANATION_OPENERS.some((opener) => lower.startsWith(opener))) return '';
  if (cleaned.split(' ').length > TITLE_MAX_WORDS) return '';
  if (cleaned.length <= maxLength) return cleaned;
  const cut = cleaned.lastIndexOf(' ', maxLength);
  if (cut <= 0) return '';
  return stripTrailingPunctuation(cleaned.slice(0, cut));
};

const warn = (code) => console.warn(`[session-titles] ${code}`);

// A code this module wrote, or one the daemon sent (`DAEMON_UNAVAILABLE`,
// `INVALID_SESSION`). Never a message: a model or daemon message can carry
// transcript text. Anything else collapses to the caller's fallback.
const codeOf = (error, fallback) => (
  typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : fallback
);

const readSettings = async (store) => {
  const settings = await store.read();
  return settings && typeof settings === 'object' ? settings : {};
};

/**
 * Watches every live session daemon and asks a small model for a title after
 * a chat's first turn settles. `daemonPool` is the same pool the notification
 * watcher follows; this tracker runs on every runtime, not only Electron.
 */
export const createSessionAutoTitler = ({
  daemonPool,
  uiSettingsStore,
  settingsStore = createPiSettingsStore(),
  generate = generateWithSmallModel,
  maxQueue = DEFAULT_MAX_QUEUE,
  retryMs = 1_000,
}) => {
  // One model call at a time, deliberately: the worker drips its queue rather
  // than fanning out, so this module has no concurrency knob.
  let stopped = false;
  let started = false;
  let unsubscribePool = null;
  const connections = new Map();
  // `sawPrompt` — a user prompt was seen, so a settle may want a title.
  // `attempted` — an eligibility answer or a generation was already spent.
  // `pending` — an attempt is live: a probe in flight, or a model call queued
  //   or running. It is the only marker that says an attempt has not finished,
  //   so a job sitting in `queue` is still pending here.
  // A trigger needs `sawPrompt` and neither of the others. A later user prompt
  // re-arms a *finished* attempt (it clears `attempted`); a pending one is left
  // alone, because its own settle would otherwise become a second model call.
  const sawPrompt = new Set();
  const attempted = new Set();
  const pending = new Set();
  const queue = [];
  let draining = false;

  const runJob = async ({ sessionId, directory, prompt, reply, runtime }) => {
    try {
      const uiSettings = await readSettings(uiSettingsStore);
      if (uiSettings.autoSessionTitles === false) return;
      const model = resolveUtilityModel(await readSettings(settingsStore));
      if (!model) {
        warn('NO_UTILITY_MODEL');
        return;
      }
      let result;
      try {
        result = await generate({
          directory,
          model,
          prompt: `${TITLE_INSTRUCTION}\n\nPROMPT:\n${prompt}\n\nREPLY:\n${reply}`,
        });
      } catch (error) {
        warn(error?.code === 'SMALL_MODEL_TIMEOUT' ? 'GENERATE_TIMEOUT' : 'GENERATE_FAILED');
        return;
      }
      const title = sanitizeGeneratedTitle(typeof result?.text === 'string' ? result.text : '');
      if (!title) {
        warn('TITLE_REJECTED');
        return;
      }
      // `runtime.request` reaches `ensureStarted`, so a rename asked of a
      // daemon that stopped while this job was queued or generating would
      // start it again. The title is dropped instead: the chat keeps its
      // derived title, and a later prompt can re-arm the attempt.
      if (runtime.isLive?.() === false) {
        warn('RUNTIME_GONE');
        return;
      }
      const rename = await runtime.request('sessions.rename', {
        sessionId,
        title,
        directory,
        onlyIfUnnamed: true,
      });
      // `renamed: false` means the chat already had a name. Normal, not an
      // error the user should ever see.
      if (rename?.renamed !== true) warn('RENAME_REFUSED');
    } catch (error) {
      warn(codeOf(error, 'JOB_FAILED'));
    } finally {
      pending.delete(sessionId);
    }
  };

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (!stopped && queue.length > 0) {
        const job = queue.shift();
        await runJob(job);
      }
    } finally {
      draining = false;
    }
  };

  // Eligibility is asked while the runtime is certainly resident, so only the
  // model call is ever queued. `eligible: false` spends the attempt and no
  // queue slot; an overflowed job spends neither, so a later prompt retries.
  const beginAttempt = async ({ sessionId, directory, runtime }) => {
    let enqueued = false;
    try {
      const uiSettings = await readSettings(uiSettingsStore);
      if (stopped || uiSettings.autoSessionTitles === false) return;
      // The daemon this frame arrived on can idle out (or be replaced) between
      // the settle and this probe, and asking a stopped sandbox daemon for a
      // title would start it again. Skipping spends nothing: the `finally`
      // releases the pending mark, so a later settle still gets its probe.
      if (runtime.isLive?.() === false) return;
      const source = await runtime.request('sessions.titleSource', { sessionId, directory });
      if (stopped) return;
      if (source?.eligible !== true || typeof source.prompt !== 'string' || typeof source.reply !== 'string') {
        attempted.add(sessionId);
        return;
      }
      if (queue.length >= maxQueue) {
        warn('QUEUE_FULL');
        return;
      }
      attempted.add(sessionId);
      queue.push({ sessionId, directory, runtime, prompt: source.prompt, reply: source.reply });
      enqueued = true;
      void drain();
    } catch (error) {
      warn(codeOf(error, 'ELIGIBILITY_FAILED'));
    } finally {
      // A queued job stays pending until its rename settles; an attempt that
      // ends here has no job to release the mark, so it releases it now.
      if (!enqueued) pending.delete(sessionId);
    }
  };

  const trigger = (sessionId, directory, runtime) => {
    if (stopped) return;
    if (!sawPrompt.has(sessionId) || pending.has(sessionId) || attempted.has(sessionId)) return;
    if (typeof directory !== 'string' || directory.length === 0) return;
    pending.add(sessionId);
    void beginAttempt({ sessionId, directory, runtime });
  };

  // One raw daemon frame. Draft sessions never carry a real conversation, and
  // a snapshot is a reconnect baseline rather than a fresh settle: it only
  // says a prompt was already sent, so a turn that started before this
  // process existed can still be titled when it settles.
  const accept = (frame, runtime) => {
    if (stopped || !frame || frame.kind !== 'event' || frame.draft === true) return;
    const name = frame.event;
    const payload = frame.payload ?? {};
    const sessionId = payload.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return;
    const directory = typeof payload.directory === 'string' ? payload.directory : '';
    if (name === 'assistant.message.start') {
      if (payload.role !== 'user') return;
      sawPrompt.add(sessionId);
      // The chat moved on, so the next settle may spend one more attempt — but
      // only once the attempt that is live now is over. Clearing `attempted`
      // under a pending attempt would let that attempt's own settle start a
      // second model call for the same chat.
      if (!pending.has(sessionId)) attempted.delete(sessionId);
      return;
    }
    // Nothing outlives the chat it describes: without this, a long-lived
    // server keeps a few strings per chat it ever saw a prompt for.
    if (name === 'session.deleted') {
      sawPrompt.delete(sessionId);
      attempted.delete(sessionId);
      pending.delete(sessionId);
      return;
    }
    if (name === 'session.snapshot') {
      // Raw frames carry `payload.lifecycle`; the projected browser shape
      // nests it under `payload.snapshot`.
      const lifecycle = payload.lifecycle ?? payload.snapshot?.lifecycle;
      if (lifecycle === 'busy' || lifecycle === 'retry') sawPrompt.add(sessionId);
      return;
    }
    if (name === 'session.lifecycle' && payload.state === 'idle') trigger(sessionId, directory, runtime);
  };

  // Bring subscriptions in line with the pool: connect new daemons, close
  // removed ones, and start over (fresh cursor) for a replaced runtime.
  const sync = async () => {
    if (stopped) return;
    const live = new Map(daemonPool.live().map(({ key, runtime }) => [key, runtime]));
    for (const [key, connection] of connections) {
      if (live.get(key) === connection.runtime) continue;
      connection.close();
      connections.delete(key);
    }
    const opening = [];
    for (const [key, runtime] of live) {
      if (connections.has(key)) continue;
      const connection = createDaemonConnection({
        runtime,
        retryMs,
        onEvent: (frame) => accept(frame, runtime),
      });
      connections.set(key, connection);
      opening.push(connection.connect());
    }
    await Promise.all(opening);
  };

  return {
    start: async () => {
      if (stopped || started) return;
      started = true;
      unsubscribePool = daemonPool.onChange(() => {
        // Nobody awaits this, so a throwing `live()` or `connect()` would
        // surface as an unhandled rejection instead of a warn.
        void sync().catch((error) => warn(codeOf(error, 'SYNC_FAILED')));
      });
      try {
        await sync();
      } catch (error) {
        // Not started until the first sync succeeds: leaving the flag set here
        // would make a retry a no-op on a tracker that never subscribed.
        started = false;
        unsubscribePool?.();
        unsubscribePool = null;
        throw error;
      }
    },
    // Server shutdown is never held open by title generation: the in-flight
    // model call finishes or hits its own cap on its own, and a rename that
    // still lands is fine.
    stop: async () => {
      stopped = true;
      unsubscribePool?.();
      unsubscribePool = null;
      for (const connection of connections.values()) connection.close();
      connections.clear();
      queue.length = 0;
    },
  };
};
