/**
 * Sentry error-monitoring setup for the Grist backend (Node.js).
 *
 * Sentry is enabled only when the backend DSN is provided through the
 * GRIST_SENTRY_DSN environment variable. We deliberately enable error
 * monitoring only (no performance tracing, no session replay) by keeping the
 * trace sample rate at 0.
 */
import * as Sentry from "@sentry/node";

export function isSentryEnabled(): boolean {
  return Boolean(process.env.GRIST_SENTRY_DSN);
}

export function setupSentry(): void {
  const dsn = process.env.GRIST_SENTRY_DSN;
  if (!dsn) {
    return;
  }
  Sentry.init({
    dsn,
    // Error monitoring only: no performance traces and no profiling.
    tracesSampleRate: 0,
  });
}
