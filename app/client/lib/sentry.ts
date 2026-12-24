/**
 * Sentry error-monitoring setup for the Grist frontend (browser).
 *
 * Sentry is enabled only when the server passes a frontend DSN through
 * window.gristConfig.sentryClientDsn (which is fed from the
 * GRIST_SENTRY_CLIENT_DSN environment variable). We deliberately enable error
 * monitoring only (no performance tracing, no session replay) by keeping the
 * trace sample rate at 0.
 */
import * as version from "app/common/version";

import * as Sentry from "@sentry/browser";

export function setupSentry(dsn: string | undefined): void {
  if (!dsn) {
    return;
  }
  Sentry.init({
    dsn,
    // Flag events with the running version so they can be grouped/filtered by release.
    // Cast gitcommit since, depending on how Grist is compiled, tsc may infer a string
    // literal type (see VersionFooter.ts for the same pattern).
    release: `${version.version}${(version.gitcommit as string) !== "unknown" ? `-${version.gitcommit}` : ""}`,
    // Error monitoring only: no performance traces and no session replay.
    tracesSampleRate: 0,
  });
}
