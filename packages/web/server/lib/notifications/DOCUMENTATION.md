# Notifications

## Ownership

This module owns local session completion/error notifications. It does not
model OpenCode questions, permissions, subagents, or tool completion, and it
sends nothing off the machine: there is no push delivery, no registered
routes, and no hosted relay.

The subscription loop is no longer this module's alone: `../pi/daemon-connection.js`
owns it — one server-owned subscription per live Pi session daemon in the
daemon pool (`../pi/session-daemon/daemon-pool.js`), subscribing to daemons
registered later, closing the subscription of a daemon that is removed, and
starting over with a fresh cursor when a key's runtime is replaced. It hands
each tracker the **raw** daemon frame. Two server-side trackers share it:
`pi-notification-watcher.js`, which owns the notification semantics below,
and `../pi/session-auto-title.js`, the session-title tracker (see
`../pi/session-daemon/DOCUMENTATION.md`); the watcher is created only where
Electron supplies a delivery callback, while the title tracker runs on every
runtime. Each tracker sees every daemon's events; session ids are
unique across daemons because a session is leased to one daemon at a time. A live `busy` or `retry` lifecycle, or an assistant start,
opens a turn. The first terminal `idle` emits a completion notification and
the first `session.error` or terminal `error` emits an error notification.
Duplicate terminal boundaries do nothing. Bootstrap snapshots seed activity but
never notify for old settled work. User interruption settles without
notifying.

The watcher reads `/api/pi/ui-settings` storage before delivery.
Notifications require `nativeNotificationsEnabled`; `notifyOnCompletion` and
`notifyOnError` gate their respective events.

## Local delivery

The watcher takes a plain `notify(payload)` callback instead of a delivery
runtime. `startWebUiServer` only creates and starts the watcher when
`options.onDesktopNotification` is a function — in practice supplied by
Electron, which shows the OS notification (`maybeShowNativeNotification`).
Web and CLI servers pass no callback, so the watcher never runs there.

Payloads contain a fixed completion/error title, the session title when known,
an opaque session ID for navigation, a stable event tag, and the desktop
hints (`kind`, `sessionId`, `directory`, `requireHidden`) the callback
received before. They never contain prompts, assistant output, tool
input/output, provider credentials, or error details. Callback failures and
timeouts are caught and logged; they never break the watcher.

## Retired push surface

The push-only routes (`GET /api/push/vapid-public-key`, `POST`/`DELETE
/api/push/subscribe`, `POST`/`DELETE /api/push/apns-token`, `POST
/api/push/visibility`) and the push delivery runtime (VAPID keys, browser
subscriptions, native tokens, relay signing, `PICHAMBER_PUSH_RELAY_URL`,
`PICHAMBER_PUSH_RELAY_DISABLED`) were removed. Existing
`<dataDir>/notifications.json` files are simply no longer read; they are left
in place and no migration runs.

## Failure behavior

The watcher reconnects each daemon with that daemon's own sequence and
stream epoch, so replayed terminal events remain deduplicated by the
active-turn state. A daemon that fails retries alone; the others keep
delivering.
