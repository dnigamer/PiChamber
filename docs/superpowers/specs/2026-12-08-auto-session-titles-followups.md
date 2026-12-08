# Session titles — follow-ups after review

Date: 2026-12-08
Branch: `feat/auto-session-titles`
Spec: `docs/superpowers/specs/2026-12-08-auto-session-titles-design.md`

Everything below was found during the eight task reviews or the whole-branch
final review, judged Minor, and deliberately deferred. The final review triaged
the list and recommended landing only what it flagged; those items are already
fixed. This file is the record of what remains, so nothing is silently dropped.

Ordered roughly by how likely a user is to notice.

## Worth doing next

- **`runJob` writes through the runtime captured at probe time with no
  `isLive()` re-check.** The probe has a liveness guard; the rename does not, so
  a project daemon that stops in the window between them is started by the
  rename. Window is seconds against a 10-minute idle stop. Same guard, three
  lines, in `session-auto-title.js`.
- **`eligible: false` is undebuggable.** "already named", "no reply" and "not
  resident" collapse into one silent outcome, so "why did this chat not get a
  title?" cannot be answered from the log. A `console.debug` of the collapsed
  reason keeps the silence contract.
- **"Awaiting first prompt" vs. a titled chat is untested end to end.** The plan's
  manual check (generated title visible in every client *and* the Pi CLI, a
  second device, the toggle surviving a restart) has not been run. It is the only
  evidence for the full daemon → model → `session_info` → client chain.
- **`pt-0` spacing on the new settings row is unverified visually.** One
  screenshot pass of the Sessions section.

## Small, safe, unowned

- `stop()` clears `queue` without releasing `pending` for queued jobs. Inert at
  shutdown (`stopped` is permanent); becomes a permanent leak if restart is ever
  added.
- `pending.delete(id)` can clear a newer attempt's mark after a session is
  deleted and its id reappears inside a job window.
- `sawPrompt`/`attempted` grow one entry per chat that is never deleted
  (~40 bytes per chat; `session.deleted` covers the delete path).
- `retryMs` is a flat 1s with no backoff, unlike `merged-event-stream.js`'s
  500 ms → 30 s. Inherited from the pre-existing loop by the pure-move refactor,
  so changing it would change the notification watcher too.
- `project-sandbox-manager.js:501` reports a draining runtime as live, so
  `isLive()` means "has a supervisor", not "is running".
- `sandbox/DOCUMENTATION.md` and `routes-sandbox.test.js` over-generalize that a
  passive read of a stopped runtime always starts it; `MAIN_DAEMON_READS` is the
  exception.
- `start()`'s failure reset leaves earlier connections populated while
  `started === false`; a retry reuses them rather than rebuilding.
- `daemon-connection.js`'s header does not mention that it also reads
  `sequence`/`streamEpoch` from the frame.
- `session-daemon/DOCUMENTATION.md:82` says the idle guard is "above"; the guard
  is documented below it.
- The rename guard fails open when the name is unavailable (no
  `sessionManager`/`getSessionName`). Unreachable with real Pi runtimes.
- `onlyIfUnnamed: 1` / `"true"` behave as absent — the unsafe direction. Only our
  own server sets it, always as a boolean.
- `runtimeRegistry` lookup is an O(runtimes) scan per probe.
- `isNewInstall` counts portable keys, so a file carrying `autoSessionTitles`
  alone would change the retention heuristic. Unreachable today because `write()`
  reads under the lock first.
- No endpoint test for the neither-model 409 `SMALL_MODEL_UNCONFIGURED` branch
  (also untested before this change).
- `resolveUtilityModel`'s doc says "stored model object as-is" while `read()`
  normalizes (trims ids).
- `QUEUE_FULL` re-probes the daemon on every settle because the bound is checked
  after the RPC.
- The `payload.snapshot?.lifecycle` fallback is unreachable for a raw consumer.
- Test hygiene: `flush()` uses a fixed tick budget; `start()` twice and `stop()`
  before `start()` are untested; the final settle assertion does not re-check the
  `sessions.titleSource` count; the autosave persistence test relies on a
  subscription leaked by the preceding test; the draft-helper test writes model
  selection into a real global store for a fake session id.
- Cosmetic: `derivedTitle` in `session-ui-draft-helpers.ts` now holds only a
  typed title; `selection.initialPrompt`/`initialInputKind` are unread there; a
  double blank line in `useUIStore.ts`; `runtimes.shift()` in a daemon test
  yields `undefined` on a third runtime.

## Decided against, with reasons

- **Engine-owned sessions never get AI titles.** `sessions.titleSource` is absent
  from `ENGINE_SESSION_COMMANDS`; they answer ineligible and keep their derived
  title. Supporting engines would put a model call behind an engine seam that
  owns neither the transcript nor the config.
- **No JSONL fallback for a non-resident session.** `sessions.titleSource`
  answers ineligible rather than opening a transcript from disk, so it can never
  acquire a runtime. A sleeping daemon means no title until the next prompt.
- **A reply that is only a redacted `[attachment]` placeholder is no longer
  eligible** — fixed in the final wave by widening the placeholder pattern. The
  accepted cost: a first prompt like "Fix the [file] menu" loses the `[file]` in
  its derived preview and generated title.
