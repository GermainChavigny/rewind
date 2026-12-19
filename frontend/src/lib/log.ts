/**
 * TV-side log: what goes wrong in the page (YouTube player, uncaught errors) is
 * sent to the backend, which writes it to its log (journalctl --user -u rewind).
 * The kiosk has no console to look at, and its own log is wiped at each boot.
 */

type Level = 'info' | 'warning' | 'error';

export function tvLog(level: Level, message: string): void {
  if (level !== 'info') console.warn(`[tv] ${message}`);
  void fetch('/api/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ level, message: message.slice(0, 2000) }),
  }).catch(() => {});
}

/** Uncaught errors and rejections of the page (and none of YouTube's iframe: cross-origin). */
export function catchPageErrors(): void {
  window.addEventListener('error', (e) =>
    tvLog('error', `uncaught: ${e.message} at ${e.filename}:${e.lineno}:${e.colno}`),
  );
  window.addEventListener('unhandledrejection', (e) => {
    const reason = e.reason instanceof Error ? (e.reason.stack ?? e.reason.message) : String(e.reason);
    tvLog('error', `unhandled rejection: ${reason}`);
  });
}
