/**
 * One server-owned subscription to a Pi session daemon.
 *
 * Shared by the server features that must follow daemons with no browser
 * attached (the desktop notification watcher, and the session-title tracker).
 *
 * `onEvent` receives the **raw** daemon frame, not the shape the public
 * `/api/pi/*` routes project for browsers:
 *
 *   { kind: 'event', event: '<name>', payload: { sessionId, directory, … } }
 *
 * Read `frame.event` and `frame.payload.sessionId` here; `frame.name` and
 * `frame.sessionId` exist only in the projected route payloads.
 */

// One daemon's subscription: its own replay cursor (sequence and stream
// epoch are per daemon), retry timer, and close. A subscription that
// resolves after `close()` is closed at once.
export const createDaemonConnection = ({ runtime, retryMs, onEvent }) => {
  let closed = false;
  let closeSubscription = null;
  let retryTimer = null;
  let fromSequence;
  let streamEpoch;

  const scheduleReconnect = () => {
    if (closed || retryTimer) return;
    closeSubscription?.();
    closeSubscription = null;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, retryMs);
  };

  const connect = async () => {
    if (closed) return;
    try {
      closeSubscription?.();
      closeSubscription = null;
      const close = await runtime.subscribe({
        ...(Number.isSafeInteger(fromSequence) && streamEpoch ? { fromSequence, streamEpoch } : {}),
        onEvent: (event) => {
          if (typeof event.streamEpoch === 'string') streamEpoch = event.streamEpoch;
          if (Number.isSafeInteger(event.sequence)) fromSequence = event.sequence;
          onEvent(event);
        },
        onError: scheduleReconnect,
      });
      if (closed) close?.();
      else closeSubscription = close;
    } catch {
      scheduleReconnect();
    }
  };

  return {
    runtime,
    connect,
    close: () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      closeSubscription?.();
      closeSubscription = null;
    },
  };
};
