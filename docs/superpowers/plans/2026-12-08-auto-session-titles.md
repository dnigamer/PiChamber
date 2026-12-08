# AI-Generated Session Titles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every chat a short AI-written title derived from its first prompt and first reply, replacing the truncated first prompt in the sidebar.

**Architecture:** The session daemon (which owns the transcript) exposes the first prompt and first reply through a new server-only command and accepts a guarded rename; the PiChamber server (which owns config and model invocation) watches each daemon's event stream, asks for that text when a first turn settles, calls the existing bounded small-model generator, and renames through the existing `sessions.rename` path, which already persists a Pi `session_info` name and publishes `session.updated` to every client.

**Tech Stack:** Node 22 + Bun monorepo, plain JS on the server and daemon, TypeScript/React in `packages/ui`, vitest.

**Spec:** `docs/superpowers/specs/2026-12-08-auto-session-titles-design.md`

## Global Constraints

- No new dependencies. No new public HTTP routes. No new public event names.
- No new or changed Pi session format: a title is only ever a normal `session_info` name written by `sessions.rename`.
- The daemon never acquires a model runtime and never reads PiChamber's settings sidecar.
- Prompt or reply text must never be logged, persisted, or exposed on a public route; it may only cross private IPC and the single small-model call described in the spec.
- Every failure path is silent: one `console.warn` with a code and no prompt/reply text, no throw, no retry, no UI.
- At most one generated title per chat, ever.
- Attachment paths are redacted with the existing `redactAttachmentPaths` in every payload that leaves the daemon.
- **Git (authorised 2026-12-08):** branch `feat/auto-session-titles` off the clean HEAD, and exactly one commit per task, using the message in that task's last step. Nothing is pushed, merged, or rebased. Any other git command stays unauthorised.
- Branch note for the user (not a task): their running build is `feat/keep-activity-expanded-and-token-totals`, while the checkout is `pr/session-token-totals`. Land this work on a new branch off the current HEAD and cherry-pick it onto the running build, as they already do.

## Review Focus

Each line names a condition a real user will hit that the spec's prose does not spell out, and the task whose tests pin it.

1. **First turn is a slash command** (`/status`, an extension command): the chat must stay unnamed, and its first real conversation prompt must still get a title. → Task 4.
2. **The user renames while the first turn is still running**: the generated title must be dropped, not written over theirs. → Tasks 2 and 4.
3. **Two or three chats settle within a few seconds**: no duplicate model calls, no unbounded queue, and no title attempt for a session the daemon has since disposed. → Tasks 1 and 4.
4. **The model answers with an explanation or a refusal instead of a title**: the derived title stands and nothing is renamed. → Task 4.
5. **A settings file from before this feature exists**: titles are on. → Task 5.

---

### Task 1: Daemon command `sessions.titleSource`

**Files:**
- Modify: `packages/web/server/lib/pi/session-daemon/session-daemon.js` (capability list ~5183; `sessionIdForIdleGuard` ~1697; command dispatch ~5640)
- Test: `packages/web/server/lib/pi/session-daemon/session-daemon-title-source.test.js` (create)

**Interfaces:**
- Consumes: `textFromContent` (module-private, `session-daemon.js:92`), `redactAttachmentPaths` (already imported), `activeRuntime.session.messages`, `activeRuntime.session.sessionManager.getSessionName()`, `activateSession(sessionId, directory)`.
- Produces: the daemon command `sessions.titleSource`, payload `{ sessionId: string, directory?: string }`, result `{ eligible: false } | { eligible: true, prompt: string, reply: string }`. Both strings are capped at 2000 characters on a word boundary, and a single token longer than the cap is cut and marked with an ellipsis. Later tasks call it as `runtime.request('sessions.titleSource', { sessionId })`.

- [ ] **Step 1: Write the failing test**

Create `session-daemon-title-source.test.js` using the socket harness and the fixture style of `session-daemon.test.js` (`connectClient`, `createSessionDaemon`, `FakeRuntime`/`FakeSession` — copy those two classes locally rather than importing, as that file does).

Tests, with a fake session whose `messages` array you set directly:

```js
it('reports ineligible for a named session, for a session with no user message, and for a session with no assistant text', ...)
// name via session.setSessionName('Already named') → { eligible: false }
// messages: [] → { eligible: false }
// messages: [{ role: 'user', content: [{ type: 'text', text: 'Do it' }] }] → { eligible: false }

it('returns the first user prompt and the first assistant text afterwards, capped and redacted', ...)
// messages: user 'Fix the login form [attachment:/home/x/secret.png]',
//           assistant 'I trimmed the email.', assistant 'later text'
// → { eligible: true, prompt: 'Fix the login form', reply: 'I trimmed the email.' }

it('caps each field at 2000 characters on a word boundary', ...)
// a 5000-character prompt → prompt.length <= 2000 and the last character is not a partial word
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun run --cwd packages/web test -- server/lib/pi/session-daemon/session-daemon-title-source.test.js`
Expected: FAIL — the request rejects with an unknown-command error.

- [ ] **Step 3: Implement `sessions.titleSource` in `session-daemon.js`**

Add a `case 'sessions.titleSource'` beside `case 'sessions.messages'` (~5640) that: calls `activateSession(payload.sessionId, payload.directory)`; returns `{ eligible: false }` when the active session's `getSessionName()` is non-empty, when there is no user message, or when no assistant message with text follows the first user message; otherwise returns the first user text and the first assistant text after it, each passed through `textFromContent` → `redactAttachmentPaths` → a cap helper. Write the cap helper next to `textFromContent`:

```js
const capTitleText = (text, max = 2000) => {
  // collapse whitespace, then cut at the last space before `max`
};
```

Return `{ eligible: false }` — do not throw — when `activateSession` reports no resident runtime.

- [ ] **Step 4: Register the command and the idle guard**

- Add `'sessions.titleSource'` to the capability array next to `'sessions.rename'` (~5183).
- Add `case 'sessions.titleSource':` to `sessionIdForIdleGuard`'s first group (the one holding `sessions.messages`) at ~1701, so the runtime cannot be disposed between dispatch and the read.

- [ ] **Step 5: Run the test to verify it passes**

Run: `bun run --cwd packages/web test -- server/lib/pi/session-daemon/session-daemon-title-source.test.js`
Expected: PASS.

- [ ] **Step 6: Confirm nothing else regressed in the daemon**

Run: `bun run --cwd packages/web test -- server/lib/pi/session-daemon`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add packages/web/server/lib/pi/session-daemon/session-daemon.js packages/web/server/lib/pi/session-daemon/session-daemon-title-source.test.js
git commit -m "feat(daemon): expose the first prompt and reply for session titles"
```

---

### Task 2: Guarded rename (`onlyIfUnnamed`)

**Files:**
- Modify: `packages/web/server/lib/pi/session-daemon/session-daemon.js` (`renameSession` ~1846-1876)
- Test: `packages/web/server/lib/pi/session-daemon/session-daemon.test.js` (extend the existing test at ~730, "renames active and persisted sessions without exposing their JSONL paths")

**Interfaces:**
- Consumes: the existing `renameSession(payload)`.
- Produces: `sessions.rename` accepts optional `onlyIfUnnamed?: boolean` and now resolves `{ renamed: boolean }`. `renamed: false` means a name already existed and nothing was written. Without the flag, behaviour and payload are unchanged.

- [ ] **Step 1: Write the failing test**

Add to the rename test in `session-daemon.test.js` (same fixture, after the existing assertions):

```js
// The active session already carries 'Active title' from the assertions above.
await expect(client.request('sessions.rename', {
  sessionId: 'pi-session-new', title: 'Generated', onlyIfUnnamed: true,
})).resolves.toMatchObject({ result: { renamed: false } });
expect(activeRuntime.session.names).toEqual(['Active title']);

// A fresh unnamed session accepts the guarded rename.
await expect(client.request('sessions.rename', {
  sessionId: 'pi-session-fresh', title: 'Generated', onlyIfUnnamed: true,
})).resolves.toMatchObject({ result: { renamed: true } });
```

Add the fresh session to the fixture's `createRuntime` result as needed, and keep an assertion that an unguarded rename still returns `{ renamed: true }` and still publishes `session.updated`.

- [ ] **Step 2: Run the test to verify it fails**

Run: `bun run --cwd packages/web test -- server/lib/pi/session-daemon/session-daemon.test.js`
Expected: FAIL — `renamed` is `undefined`.

- [ ] **Step 3: Implement the guard**

In `renameSession`, before mutating: resolve the current name (the resident runtime's `getSessionName()` when there is an active runtime, otherwise the persisted session's name from the existing lookup). If `payload.onlyIfUnnamed === true` and that name is non-empty, `return { renamed: false }`. Otherwise perform today's work unchanged and return `{ renamed: true }`.

- [ ] **Step 4: Run the tests**

Run: `bun run --cwd packages/web test -- server/lib/pi/session-daemon`
Expected: PASS, including the pre-existing rename assertions (an unguarded rename is byte-for-byte unchanged).

- [ ] **Step 5: Commit**

```bash
git add packages/web/server/lib/pi/session-daemon/session-daemon.js packages/web/server/lib/pi/session-daemon/session-daemon.test.js
git commit -m "feat(daemon): allow a rename that only applies to an unnamed session"
```

---

### Task 3: Extract the shared daemon event subscription

**Files:**
- Create: `packages/web/server/lib/pi/daemon-connection.js`
- Modify: `packages/web/server/lib/notifications/pi-notification-watcher.js` (remove the local `createDaemonConnection` ~line 68-128, import it instead)
- Test: `packages/web/server/lib/notifications/pi-notification-watcher.test.js` (must pass unchanged)

**Interfaces:**
- Produces: `createDaemonConnection({ runtime, retryMs, onEvent }) -> { runtime, connect(), close() }`, exported from `packages/web/server/lib/pi/daemon-connection.js`. `runtime.subscribe` is called with `{ fromSequence, streamEpoch, onEvent, onError }` and the cursor/epoch is tracked exactly as today. `onEvent` receives the **raw** daemon frame (`{ kind: 'event', event, payload: { sessionId, directory, … } }`).

- [ ] **Step 1: Move, don't rewrite**

Cut `createDaemonConnection` verbatim from `pi-notification-watcher.js` into the new file with an `export` keyword and a header comment: raw frames, shared by the notification watcher and the session-title tracker. Import it in `pi-notification-watcher.js`. Change nothing else in that file.

- [ ] **Step 2: Run the notification tests unchanged**

Run: `bun run --cwd packages/web test -- server/lib/notifications`
Expected: PASS with no edits to the test file. This is the proof the move is behaviour-preserving.

- [ ] **Step 3: Commit**

```bash
git add packages/web/server/lib/pi/daemon-connection.js packages/web/server/lib/notifications/pi-notification-watcher.js
git commit -m "refactor(server): share the daemon event subscription loop"
```

---

### Task 4: The `createSessionAutoTitler` module

**Files:**
- Create: `packages/web/server/lib/pi/session-auto-title.js`
- Test: `packages/web/server/lib/pi/session-auto-title.test.js` (create)

**Interfaces:**
- Consumes: `createDaemonConnection` (Task 3), `sessions.titleSource` (Task 1), `sessions.rename` with `onlyIfUnnamed` (Task 2), `generateWithSmallModel({ directory, model, prompt }) -> { text }` from `./small-model-generation.js`, `resolveUtilityModel(settings)` (Task 5), `uiSettingsStore.read()` returning `{ autoSessionTitles?: boolean }`.
- Produces:
  - `sanitizeGeneratedTitle(text: string, maxLength = 60): string` — `''` when the text is not a usable title.
  - `createSessionAutoTitler({ daemonPool, uiSettingsStore, settingsStore, generate = generateWithSmallModel, maxQueue = 16, retryMs = 1000 }) -> { start(): Promise<void>, stop(): Promise<void> }`.

- [ ] **Step 1: Write the failing tests**

Create `session-auto-title.test.js` with a fake pool (`live()`, `onChange()`) whose runtime has `subscribe`, `request` (recording calls), and a captured `onEvent`, plus a fake `generate` and fake stores. Emit **raw** frames, exactly as `subscribeSessionDaemon` delivers them:

```js
const raw = (name, sequence, payload, sessionId = 's1', directory = '/repo') => ({
  protocolVersion: 1, kind: 'event', event: name, sequence, streamEpoch: 'e1',
  payload: { sessionId, directory, ...payload },
});
```

Tests:

```js
it('titles a session once its first turn settles', ...)
// user prompt frame, then session.lifecycle { state: 'idle' }
// titleSource → { eligible: true, prompt: 'p', reply: 'r' }
// → one generate, one rename with { sessionId: 's1', title: 'Login crash fix', directory: '/repo', onlyIfUnnamed: true }

it('ignores draft frames', ...) // raw(..., {}) with draft: true on the frame → no request at all

it('makes no second attempt for the same session, and re-arms on a later user prompt', ...)
// two settles → one generate; a new assistant.message.start frame with payload.role 'user',
// then another settle → a second eligibility check and at most one more generate

it('skips everything when the preference is off', ...) // autoSessionTitles: false → no titleSource call

it('skips generation when no utility model is configured', ...) // resolveUtilityModel → null

it('drops the title when the rename is refused', ...) // rename → { renamed: false } → one warn, no throw, no retry

it('survives a generator throw and a generator timeout without renaming', ...)

it('never logs the prompt or the reply', ...) // capture console.warn, assert neither 'p' nor 'r' appears

it('bounds the queue and leaves an overflowed session unattempted', ...)
// maxQueue: 1, two settles while the first generate is pending → one in-flight, one queued,
// the third settle is dropped; assert request counts

it('stop() resolves while a generation is still in flight', ...) // pending generate promise, await titler.stop() without deadlock
```

Plus a pure-function describe block:

```js
it('strips quotes, code fences, markdown emphasis and a trailing period', ...)
it('rejects an explanation or a refusal', ...) // 'Here is a title: ...' / 'I cannot ...' / a 40-word paragraph → ''
it('caps the title at 60 characters on a word boundary', ...)
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `bun run --cwd packages/web test -- server/lib/pi/session-auto-title.test.js`
Expected: FAIL — the module does not exist.

- [ ] **Step 3: Implement `sanitizeGeneratedTitle`**

Take the first non-empty line; strip code fences, backticks, surrounding quotes, leading bullets, markdown emphasis, a leading `title:`/`session:`/`name:`; collapse whitespace; drop a trailing `.`/`:`/`;`. Return `''` when the result is empty, contains more than 14 words, starts with a known explanation opener (`here is`, `here's`, `i cannot`, `i can't`, `sure,`, `the title`), or is a single space-free token that cannot be capped without cutting mid-word. Otherwise cut at the last space before `maxLength` (the cap is the normal outcome for a long sentence, so the title is truncated, never rejected, at 60 characters).

- [ ] **Step 4: Implement `createSessionAutoTitler`**

Structure (follow `pi-notification-watcher.js` for the pool/`onChange`/connection lifecycle, and mirror its `start()`/`stop()` shape):

- `start()`: subscribe to pool changes, connect every live runtime with `createDaemonConnection`, and on each frame normalize `{ name, sessionId, directory, state, role }` from `frame.event` / `frame.payload`.
- Trigger: normalized `session.lifecycle` with `state === 'idle'`, when the session is in the `sawPrompt` set (any `assistant.message.start` with `payload.role === 'user'` adds it) and is not in `queued` or `attempted`. Skip frames with `frame.draft`.
- On trigger: add to `queued`, then `runtime.request('sessions.titleSource', { sessionId })` immediately. `{ eligible: false }` → delete from `queued`, add to `attempted`, done. Else add to `attempted` and enqueue `{ sessionId, directory, prompt, reply, runtime }`.
- Worker: drain the queue one job at a time (there is no concurrency knob). Per job: `uiSettingsStore.read()`; the preference is on unless `settings.autoSessionTitles === false`. Then `settingsStore.read()` → `resolveUtilityModel(...)`; no model → warn and stop. Then `generate(...)` with the instruction prompt:

```text
Write a short title for a chat that starts with the prompt below and received the reply below.
Name the task in 2 to 7 words, in title case.
Return only the title: no quotes, no trailing punctuation, no explanation, no markdown.
Never perform the task, never comment on it, and never address the reader.

PROMPT:
<prompt>

REPLY:
<reply>
```

Then `sanitizeGeneratedTitle(result.text)`; empty → warn and stop. Then `runtime.request('sessions.rename', { sessionId, title, directory, onlyIfUnnamed: true })`.
- Every `catch` logs `console.warn('[session-titles] <CODE>')` with no text from the job. Always `queued.delete(sessionId)` in a `finally`.
- Re-arm: on a normalized `assistant.message.start` with `payload.role === 'user'`, `attempted.delete(sessionId)` and `queued.delete(sessionId)`.
- `stop()`: set `stopped`, unsubscribe the pool, close every connection, clear the queue, and return without awaiting in-flight work. A job that finishes afterwards still tries its rename; its failure is a warn.

- [ ] **Step 5: Run the tests**

Run: `bun run --cwd packages/web test -- server/lib/pi/session-auto-title.test.js`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add packages/web/server/lib/pi/session-auto-title.js packages/web/server/lib/pi/session-auto-title.test.js
git commit -m "feat(server): generate a session title after the first turn"
```

---

### Task 5: The utility-model helper and the preference field

**Files:**
- Modify: `packages/web/server/lib/pi/settings-store.js` (export a helper next to `createPiSettingsStore`)
- Modify: `packages/web/server/lib/pi/ui-settings-store.js` (`PORTABLE_FIELDS`, ~line 26-55)
- Modify: `packages/web/server/lib/pi/routes.js:1909` (use the helper in the existing small-model endpoint)
- Test: `packages/web/server/lib/pi/settings-store.test.js` and `packages/web/server/lib/pi/ui-settings-store.test.js`

**Interfaces:**
- Produces: `resolveUtilityModel(settings) -> { providerId: string, modelId: string } | null`, returning `settings.smallModel ?? settings.defaultModel ?? null`. Later tasks and `routes.js` both use it.
- Produces: the portable field `autoSessionTitles` (boolean). Its default lives in the readers: **absent means on**.

- [ ] **Step 1: Write the failing tests**

In `settings-store.test.js`:

```js
it('resolves the utility model from the small model, then the default model, then null', ...)
```

In `ui-settings-store.test.js`:

```js
it('round-trips autoSessionTitles and keeps it absent when never set', ...)
// write { autoSessionTitles: false } → read → false
// a settings file written before this field existed → the field is absent, not defaulted
```

- [ ] **Step 2: Run to verify they fail**

Run: `bun run --cwd packages/web test -- server/lib/pi/settings-store.test.js server/lib/pi/ui-settings-store.test.js`
Expected: FAIL — no such export.

- [ ] **Step 3: Implement both**

Add `export const resolveUtilityModel = (settings) => settings?.smallModel ?? settings?.defaultModel ?? null;` to `settings-store.js`. Add `'autoSessionTitles'` to `PORTABLE_FIELDS`. Replace `routes.js:1909`'s inline expression with `resolveUtilityModel(settings)`.

- [ ] **Step 4: Run the tests**

Run: `bun run --cwd packages/web test -- server/lib/pi`
Expected: PASS, including the existing small-model endpoint test.

- [ ] **Step 5: Commit**

```bash
git add packages/web/server/lib/pi/settings-store.js packages/web/server/lib/pi/ui-settings-store.js packages/web/server/lib/pi/routes.js packages/web/server/lib/pi/settings-store.test.js packages/web/server/lib/pi/ui-settings-store.test.js
git commit -m "feat(settings): resolve the utility model and add the auto-titles field"
```

---

### Task 6: Stop persisting the derived create title

**Files:**
- Modify: `packages/ui/src/sync/session-ui-draft-helpers.ts:299-303`
- Test: `packages/ui/src/sync/session-ui-draft-helpers.test.ts` (create)

**Interfaces:**
- Consumes: `deriveSessionTitle` (keep the import only if still used).
- Produces: `sessions.create` receives `title: draft.title` when the user typed one, and no `title` otherwise. The fork path (`pi-session-store.ts:2947-2959`) is untouched.

- [ ] **Step 1: Write the failing test**

```js
it('creates a session with the title the user typed', ...) // draft.title 'Payroll' → create called with title 'Payroll'
it('creates a session without a title when only the prompt is known', ...)
// draft without .title, initialPrompt 'ooh what is showing on this one'
// → create called with no title property (assert absence, not '')
it('still creates without a title for a slash-prefixed prompt', ...) // unchanged behaviour
```

Mock the session store's `createSession` and assert on its first argument.

- [ ] **Step 2: Run to verify it fails**

Run: `bun run --cwd packages/ui test -- src/sync/session-ui-draft-helpers.test.ts`
Expected: FAIL — the derived title is passed.

- [ ] **Step 3: Change the expression**

`const derivedTitle = draft.title || undefined;` — delete the `deriveSessionTitle(selection.initialPrompt)` branch and its comment, and replace the comment with one line explaining that a fresh chat is created unnamed so a generated title can replace the derived one. Remove the now-unused import.

- [ ] **Step 4: Run the tests**

Run: `bun run --cwd packages/ui test -- src/sync/session-ui-draft-helpers.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/ui/src/sync/session-ui-draft-helpers.ts packages/ui/src/sync/session-ui-draft-helpers.test.ts
git commit -m "feat(ui): create new chats unnamed so a title can be generated"
```

---

### Task 7: The Sessions settings toggle

**Files:**
- Modify: `packages/ui/src/stores/useUIStore.ts` (state field, default ~line 471, setter ~1234, interface ~326)
- Modify: `packages/ui/src/lib/persistence/settingsFieldSanitizers.ts` (~line 323)
- Modify: `packages/ui/src/lib/persistence/settingsSanitizers.ts` (~line 299)
- Modify: `packages/ui/src/lib/persistence/settingsStoreSync.ts` (~line 100)
- Modify: `packages/ui/src/lib/settings/search.ts` (after the `sessions.small-model` entry)
- Modify: `packages/ui/src/components/sections/pichamber/DefaultsSettings.tsx` (after the Small model row, ~line 242)
- Read first: `.agents/skills/settings-ui-patterns/SKILL.md`
- Test: `packages/ui/src/lib/persistence.test.ts` (existing file — it already imports `settingsSanitizers`), plus the file's existing tests

**Interfaces:**
- Produces: `useUIStore` state `autoSessionTitles: boolean`, default `true` (line ~471), setter `setAutoSessionTitles(value: boolean)`, and the search id `sessions.auto-titles`.

- [ ] **Step 1: Write the failing test**

In `packages/ui/src/lib/persistence.test.ts`:

```js
it('keeps a stored autoSessionTitles boolean and drops a non-boolean', ...)
```

- [ ] **Step 2: Run to verify it fails**

Run: `bun run --cwd packages/ui test -- src/lib/persistence.test.ts`
Expected: FAIL — the field is dropped.

- [ ] **Step 3: Implement the plumbing**

Follow the five files above in the existing order: default in `useUIStore` (~471, `autoSessionTitles: true`), field in the state interface and the setter beside `setShowDeletionDialog`, the default in `settingsFieldSanitizers.ts`, the boolean passthrough in `settingsSanitizers.ts`, the hydration comparison in `settingsStoreSync.ts`, a `search.ts` entry:

```js
{
  id: 'sessions.auto-titles',
  page: 'sessions',
  title: 'Generate chat titles',
  description: 'Names each chat from its first prompt and reply using the small model.',
  keywords: ['title', 'name', 'sidebar', 'session', 'auto', 'gpt', 'small model'],
},
```

and the row in `DefaultsSettings.tsx`, inside the same `SettingsInset`/`SettingsCheckboxRow` pattern the deletion-dialog row uses, placed directly after the Small model `SettingsFieldRow`:

- label `Generate chat titles`
- info: one line stating that it sends the first prompt and first reply to the small model, once per chat.

- [ ] **Step 4: Run the tests and the type-check**

Run: `bun run --cwd packages/ui test && bun run --cwd packages/ui type-check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/ui/src/stores/useUIStore.ts packages/ui/src/lib/persistence packages/ui/src/lib/settings/search.ts packages/ui/src/components/sections/pichamber/DefaultsSettings.tsx
git commit -m "feat(ui): add the generate chat titles setting"
```

---

### Task 8: Wire it up and document it

**Files:**
- Modify: `packages/web/server/index.js` (create beside `piDaemonPool`, start after the daemon runtime is available ~line 458, stop in the shutdown path ~line 484)
- Modify: `packages/web/server/lib/pi/session-daemon/DOCUMENTATION.md`
- Modify: `packages/web/server/lib/pi/session-daemon/project-sandbox-manager.js` (`PASSIVE_COMMANDS`, ~line 26)

**Interfaces:**
- Consumes: `createSessionAutoTitler` (Task 4), `createPiSettingsStore` and `resolveUtilityModel` (Task 5).
- Produces: nothing later tasks use; this is the composition root.

- [ ] **Step 1: Add the sandbox classification (with its test first)**

In the sandbox manager's tests, assert that `sessions.titleSource` is treated as passive: a request for it does not call `ensureStarted` and does not update `lastUsedAt`. Then add it to `PASSIVE_COMMANDS`.

Run: `bun run --cwd packages/web test -- server/lib/pi/sandbox`
Expected: FAIL before the change, PASS after.

- [ ] **Step 2: Wire the titler**

In `index.js`, after the daemon supervisor and pool exist:

```js
sessionAutoTitler = createSessionAutoTitler({
  daemonPool: piDaemonPool,
  uiSettingsStore,
  settingsStore: createPiSettingsStore(),
});
```

Start it next to the existing `notificationWatcher?.start()` call but **not** inside the Electron-only branch, and call `await sessionAutoTitler?.stop()` in the same shutdown path as the watcher.

- [ ] **Step 3: Run the server tests**

Run: `bun run --cwd packages/web test`
Expected: PASS.

- [ ] **Step 4: Update `session-daemon/DOCUMENTATION.md`**

Correct the auto-title invariant (the derived title stays live-only and unpersisted; a *generated* title is persisted through `sessions.rename`), document `sessions.titleSource` in the private command list and `onlyIfUnnamed`, add `sessions.titleSource` where `sessionIdForIdleGuard` and `PASSIVE_COMMANDS` are described, and add a bullet for `session-auto-title.js` (ownership, trigger, bounds, failure behaviour) plus the shared `daemon-connection.js`.

- [ ] **Step 5: Full package validation**

```bash
bun run --cwd packages/web test
bun run --cwd packages/web type-check
bun run --cwd packages/web lint
bun run --cwd packages/ui test
bun run --cwd packages/ui type-check
bun run --cwd packages/ui lint
bun run dead-code
bun run build:web
```

Expected: all pass. Report anything that did not run.

- [ ] **Step 6: Commit**

```bash
git add packages/web/server/index.js packages/web/server/lib/pi/session-daemon/DOCUMENTATION.md packages/web/server/lib/pi/sandbox
git commit -m "feat(server): start session title generation and document it"
```

---

## Manual check after the build

With the user's own instance (they run the systemd unit against this checkout):

1. Rebuild and restart (`bun run build:web`, `systemctl --user restart pichamber.service`).
2. Start a new chat with a short prompt about a small task; after the first reply, the sidebar title becomes a short task name in every open tab.
3. Rename that chat by hand while a second chat's first turn is running; confirm the manual name survives.
4. Turn the toggle off in Sessions settings, start a chat, restart the server, start another; neither gets an AI title.
5. Open the session in the Pi CLI; the generated title is the session name.
