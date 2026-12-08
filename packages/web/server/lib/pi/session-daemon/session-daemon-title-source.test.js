import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { createSessionDaemon } from './session-daemon.js';

// `sessions.titleSource` reports the material an AI-generated session title
// is built from — the first user prompt and the first assistant reply after
// it — and says `{ eligible: false }` for a session that already has a name
// or has nothing to summarize yet. It never writes, never throws for those
// cases, and never carries an attachment path outward.

const credential = 'a-private-daemon-credential';

class FakeSession {
  constructor(sessionId = 'pi-session-1') {
    this.sessionId = sessionId;
    this.isStreaming = false;
    this.listeners = new Set();
    this.entries = [];
    this.messages = [];
    this.names = [];
    this.model = { provider: 'test', id: 'model' };
    this.thinkingLevel = 'low';
    this.sessionManager = {
      getSessionFile: () => undefined,
      getHeader: () => ({ timestamp: '2026-01-01T00:00:00.000Z' }),
      getEntries: () => this.entries,
      getEntry: (id) => this.entries.find((entry) => entry.id === id),
      getLeafId: () => 'fake-entry',
      getTree: () => [],
      appendSessionInfo: (name) => this.names.push(name),
      getSessionName: () => this.names[this.names.length - 1],
    };
  }

  setSessionName(name) {
    this.sessionManager.appendSessionInfo(name);
    this.emit({ type: 'session_info_changed', name: this.sessionManager.getSessionName() });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    for (const listener of this.listeners) listener(event);
  }

  async prompt() {}

  async sendUserMessage() {}

  async abort() {}

  async compact() {}

  getSteeringMessages() { return []; }

  getFollowUpMessages() { return []; }
}

function testDaemonEndpoint(root) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\pichamber-pi-daemon-title-source-test-${Math.random().toString(36).slice(2)}`
    : join(root, 'daemon.sock');
}

function connectClient(endpoint) {
  const socket = createConnection({ path: endpoint });
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const messages = [];
  const waiters = [];

  const publish = (message) => {
    messages.push(message);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter.predicate(message)) {
        waiters.splice(index, 1);
        waiter.resolve(message);
      }
    }
  };

  socket.on('data', (chunk) => {
    buffer += decoder.write(chunk);
    while (true) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line) publish(JSON.parse(line));
    }
  });
  socket.on('close', () => {
    for (const waiter of waiters.splice(0)) waiter.reject(new Error('Daemon connection closed'));
  });

  const next = (predicate) => {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.resolve === resolve);
        if (index !== -1) waiters.splice(index, 1);
        reject(new Error('Timed out waiting for daemon message'));
      }, 1_000);
      waiters.push({
        predicate,
        reject,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      });
    });
  };

  return {
    socket,
    async authenticate() {
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      });
      socket.write(`${JSON.stringify({ kind: 'authenticate', credential })}\n`);
      await next((message) => message.kind === 'authenticated');
      return next((message) => message.kind === 'event' && message.event === 'session.snapshot');
    },
    request(command, payload = {}) {
      const requestId = `request-${Math.random()}`;
      socket.write(`${JSON.stringify({ protocolVersion: 1, kind: 'request', requestId, command, payload })}\n`);
      return next((message) => message.kind === 'response' && message.requestId === requestId);
    },
    async close() {
      if (socket.destroyed) return;
      await new Promise((resolve) => {
        socket.once('close', resolve);
        socket.end();
      });
    },
  };
}

describe('sessions.titleSource', () => {
  const daemons = [];
  const clients = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => {});
    for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => {});
  });

  const start = async (messages, {
    register = true,
    created = [],
    sessionId = 'pi-session-1',
    persistedSessionId,
  } = {}) => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-pi-daemon-title-source-'));
    await mkdir(join(root, 'agent'), { recursive: true });
    const endpoint = testDaemonEndpoint(root);
    const session = new FakeSession(sessionId);
    session.messages = messages;
    // A persisted session the store lists but no runtime owns: activating it
    // would build a runtime from its session file.
    let sessionFile;
    if (persistedSessionId) {
      sessionFile = join(root, `${persistedSessionId}.jsonl`);
      await writeFile(sessionFile, `${JSON.stringify({ type: 'session', id: persistedSessionId, cwd: root })}\n`);
    }
    const daemon = createSessionDaemon({
      endpoint,
      credential,
      cwd: root,
      agentDir: join(root, 'agent'),
      createRuntime: async (options) => {
        created.push(options);
        return { cwd: root, session, async dispose() {} };
      },
      ...(sessionFile ? {
        listSessions: async () => ([{
          path: sessionFile,
          id: persistedSessionId,
          cwd: root,
          created: new Date('2026-01-01T00:00:00.000Z'),
          modified: new Date('2026-01-01T00:00:01.000Z'),
          messageCount: messages.length,
        }]),
      } : {}),
    });
    await daemon.start();
    daemons.push(daemon);
    const client = connectClient(endpoint);
    clients.push(client);
    await client.authenticate();
    // Registers the injected runtime, so the command activates it instead of
    // reading a session file.
    if (register) await client.request('sessions.create', { cwd: root });
    return { client, session, root, created };
  };

  it('reports ineligible for a named session, for a session with no user message, and for a session with no assistant text', async () => {
    const { client, session, root } = await start([]);
    const ask = async () => (await client.request('sessions.titleSource', { sessionId: session.sessionId, directory: root })).result;

    await expect(ask()).resolves.toEqual({ eligible: false });

    session.messages = [{ role: 'user', content: [{ type: 'text', text: 'Do it' }] }];
    await expect(ask()).resolves.toEqual({ eligible: false });

    session.messages = [
      { role: 'user', content: [{ type: 'text', text: 'Do it' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ];
    session.setSessionName('Already named');
    await expect(ask()).resolves.toEqual({ eligible: false });
  });

  it('reports ineligible, not a protocol error, for a session no runtime owns', async () => {
    const { client, root } = await start([]);

    const response = await client.request('sessions.titleSource', { sessionId: 'missing-session', directory: root });

    expect(response.result).toEqual({ eligible: false });
  });

  it('reads a resident session without activating it or moving the active folder and runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pichamber-pi-daemon-title-source-active-'));
    const otherRoot = await mkdtemp(join(tmpdir(), 'pichamber-pi-daemon-title-source-active-other-'));
    await mkdir(join(root, 'agent'), { recursive: true });
    const endpoint = testDaemonEndpoint(root);
    const resident = { cwd: root, session: new FakeSession('pi-session-main'), async dispose() {} };
    resident.session.messages = [
      { role: 'user', content: [{ type: 'text', text: 'Fix the login form' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'I trimmed the email.' }] },
    ];
    const other = { cwd: otherRoot, session: new FakeSession('pi-session-other'), async dispose() {} };
    const runtimes = [resident, other];
    const created = [];
    const daemon = createSessionDaemon({
      endpoint,
      credential,
      cwd: root,
      agentDir: join(root, 'agent'),
      createRuntime: async (options) => {
        created.push(options);
        return runtimes.shift();
      },
    });
    await daemon.start();
    daemons.push(daemon);
    const client = connectClient(endpoint);
    clients.push(client);
    await client.authenticate();
    await client.request('sessions.create', { cwd: root });
    await client.request('sessions.create', { cwd: otherRoot });
    const selected = async () => (await client.request('projects.list')).result.projects
      .filter((project) => project.selected)
      .map((project) => project.directory);
    // The second chat's folder is the daemon's active one.
    expect(await selected()).toEqual([otherRoot]);

    const response = await client.request('sessions.titleSource', {
      sessionId: 'pi-session-main', directory: root,
    });

    // A probe answers from the resident runtime the idle guard is protecting
    // for the request's lifetime. It activates nothing, so it cannot retarget
    // the daemon's active folder or active runtime on a background chat's
    // behalf.
    expect(response.result).toEqual({
      eligible: true,
      prompt: 'Fix the login form',
      reply: 'I trimmed the email.',
    });
    expect(created).toHaveLength(2);
    expect(await selected()).toEqual([otherRoot]);
  });

  it('reports ineligible for a persisted session no runtime owns, and creates no runtime to answer', async () => {
    const created = [];
    const { client, session, root } = await start([
      { role: 'user', content: [{ type: 'text', text: 'Do it' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ], {
      register: false,
      created,
      sessionId: 'pi-session-persisted',
      persistedSessionId: 'pi-session-persisted',
    });

    const response = await client.request('sessions.titleSource', { sessionId: session.sessionId, directory: root });

    expect(response.result).toEqual({ eligible: false });
    // A title probe is passive: no model runtime, extension bindings, or
    // resident lease may be built just to answer one.
    expect(created).toEqual([]);
  });

  it('stops at the next user message, so a prompt is never paired with a later reply', async () => {
    // The first turn was aborted before it produced any text: its assistant
    // message carries none. The reply that follows the *second* prompt
    // describes different work, so pairing it with the first prompt would
    // persist a title for a turn that never happened.
    const { client, session, root } = await start([
      { role: 'user', content: [{ type: 'text', text: 'Start the release checks' }] },
      { role: 'assistant', content: [] },
      { role: 'user', content: [{ type: 'text', text: 'Actually, fix the login form' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'I trimmed the email.' }] },
    ]);

    const response = await client.request('sessions.titleSource', { sessionId: session.sessionId, directory: root });

    // Ineligible: the chat keeps the title derived from its first prompt
    // instead of a generated name built from the wrong reply.
    expect(response.result).toEqual({ eligible: false });
  });

  it('treats a bare attachment placeholder as no text', async () => {
    const { client, session, root } = await start([
      { role: 'user', content: [{ type: 'text', text: 'Summarize the invoice [attachment]' }] },
      { role: 'assistant', content: [{ type: 'text', text: '[attachment] [file] [image] [audio] [video]' }] },
    ]);
    const ask = async () => (await client.request('sessions.titleSource', { sessionId: session.sessionId, directory: root })).result;

    // `redactAttachmentPaths` rewrites a path to a bare `[attachment]`, and a
    // placeholder with no colon payload carries nothing a model could use.
    await expect(ask()).resolves.toEqual({ eligible: false });

    session.messages[1] = { role: 'assistant', content: [{ type: 'text', text: 'The invoice totals 42 EUR.' }] };
    await expect(ask()).resolves.toEqual({
      eligible: true,
      prompt: 'Summarize the invoice',
      reply: 'The invoice totals 42 EUR.',
    });
  });

  it('skips an assistant message that is only an attachment reference', async () => {
    const { client, session, root } = await start([
      { role: 'user', content: [{ type: 'text', text: 'Summarize the invoice' }] },
      { role: 'assistant', content: [{ type: 'text', text: '[attachment:/home/x/invoice.png]' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'The invoice totals 42 EUR.' }] },
    ]);

    const response = await client.request('sessions.titleSource', { sessionId: session.sessionId, directory: root });

    expect(response.result).toEqual({
      eligible: true,
      prompt: 'Summarize the invoice',
      reply: 'The invoice totals 42 EUR.',
    });
  });

  it('reports ineligible when no assistant message has text once attachment references are stripped', async () => {
    const { client, session, root } = await start([
      { role: 'user', content: [{ type: 'text', text: 'Summarize the invoice' }] },
      { role: 'assistant', content: [{ type: 'text', text: '[image:/home/x/invoice.png]' }] },
      { role: 'assistant', content: [{ type: 'attachment', path: '/home/x/invoice.png' }] },
    ]);

    const response = await client.request('sessions.titleSource', { sessionId: session.sessionId, directory: root });

    expect(response.result).toEqual({ eligible: false });
  });

  it('returns the first user prompt and the first assistant text afterwards, capped and redacted', async () => {
    const { client, session, root } = await start([
      { role: 'user', content: [{ type: 'text', text: 'Fix the login form [attachment:/home/x/secret.png]' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'I trimmed the email.' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'later text' }] },
    ]);

    const response = await client.request('sessions.titleSource', { sessionId: session.sessionId, directory: root });

    expect(response.result).toEqual({
      eligible: true,
      prompt: 'Fix the login form',
      reply: 'I trimmed the email.',
    });
  });

  it('caps each field at 2000 characters on a word boundary', async () => {
    const prompt = 'word '.repeat(1_000);
    const reply = 'answer '.repeat(1_000);
    const { client, session, root } = await start([
      { role: 'user', content: [{ type: 'text', text: prompt }] },
      { role: 'assistant', content: [{ type: 'text', text: reply }] },
    ]);

    const response = await client.request('sessions.titleSource', { sessionId: session.sessionId, directory: root });
    const { prompt: cappedPrompt, reply: cappedReply } = response.result;

    expect(response.result.eligible).toBe(true);
    expect(cappedPrompt.length).toBeLessThanOrEqual(2_000);
    expect(cappedReply.length).toBeLessThanOrEqual(2_000);
    // Cut at a space: every retained token is a whole word, so no field ends
    // in the middle of one.
    expect(cappedPrompt.split(' ').every((word) => word === 'word')).toBe(true);
    expect(cappedReply.split(' ').every((word) => word === 'answer')).toBe(true);
    expect(prompt.startsWith(cappedPrompt)).toBe(true);
    expect(reply.startsWith(cappedReply)).toBe(true);
  });

  it('marks the cut when a single token longer than the cap has no word boundary', async () => {
    const { client, session, root } = await start([
      { role: 'user', content: [{ type: 'text', text: `${'x'.repeat(2_500)} tail` }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
    ]);

    const response = await client.request('sessions.titleSource', { sessionId: session.sessionId, directory: root });

    // A token with no space to cut at is still capped, and the cap is marked
    // with an ellipsis instead of silently ending mid-token.
    expect(response.result.eligible).toBe(true);
    expect(response.result.prompt).toBe(`${'x'.repeat(1_999)}\u2026`);
    expect(response.result.prompt.length).toBe(2_000);
  });
});
