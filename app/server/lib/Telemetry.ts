import { ApiError } from "app/common/ApiError";
import { GristDeploymentTypes, TelemetryConfig } from "app/common/gristUrls";
import { assertIsDefined } from "app/common/gutil";
import { TelemetryPrefsWithSources } from "app/common/InstallAPI";
import {
  buildTelemetryEventChecker,
  ClientTelemetryEvents,
  Level,
  TelemetryContracts,
  TelemetryEvent,
  TelemetryEventChecker,
  TelemetryEvents,
  TelemetryLevel,
  TelemetryLevels,
  TelemetryMetadata,
  TelemetryMetadataByLevel,
  TelemetryRetentionPeriod,
} from "app/common/Telemetry";
import { Activation } from "app/gen-server/entity/Activation";
import { ActivationsManager } from "app/gen-server/lib/ActivationsManager";
import { HomeDBManager } from "app/gen-server/lib/homedb/HomeDBManager";
import { appSettings } from "app/server/lib/AppSettings";
import { RequestWithLogin } from "app/server/lib/Authorizer";
import { expressWrap } from "app/server/lib/expressWrap";
import { GristServer } from "app/server/lib/GristServer";
import { hashId } from "app/server/lib/hashingUtils";
import { LogMethods } from "app/server/lib/LogMethods";
import { getProxyLogMeta } from "app/server/lib/proxyLogMeta";
import { stringParam } from "app/server/lib/requestUtils";
import { getAuthSession, getLogMeta, isRequest, RequestOrSession } from "app/server/lib/sessionUtils";

import * as cookie from "cookie";
import * as express from "express";
import omit from "lodash/omit";
import pick from "lodash/pick";
import pickBy from "lodash/pickBy";
import fetch from "node-fetch";

interface RequestWithMatomoVisitorId extends RequestWithLogin {
  /**
   * Extracted from a cookie set by Matomo.
   *
   * Used by an AWS Lambda (LogsToMatomo_grist) to associate Grist telemetry
   * events with Matomo visits.
   */
  matomoVisitorId?: string | null;
}

export interface ITelemetry {
  start(): Promise<void>;
  logEvent(
    requestOrSession: RequestOrSession,
    name: TelemetryEvent,
    metadata?: TelemetryMetadataByLevel
  ): void;
  logEventAsync(
    requestOrSession: RequestOrSession,
    name: TelemetryEvent,
    metadata?: TelemetryMetadataByLevel
  ): Promise<void>;
  shouldLogEvent(name: TelemetryEvent): boolean;
  addEndpoints(app: express.Express): void;
  getTelemetryConfig(requestOrSession?: RequestOrSession): TelemetryConfig | undefined;
  fetchTelemetryPrefs(): Promise<void>;
}

const MAX_PENDING_FORWARD_EVENT_REQUESTS = 25;

// What a forwarded event may have as its `eventSource`. Hosted Grist forwards none of its events,
// so none may claim to be from it.
const FORWARDED_EVENT_SOURCES = GristDeploymentTypes.values
  .filter(deploymentType => deploymentType !== "saas")
  .map(deploymentType => `grist-${deploymentType}`);

// What a forwarding server adds to the metadata of an event.
const FORWARDING_KEYS = ["eventName", "eventCategory", "eventSource", "installationId"];

/**
 * Manages telemetry for Grist.
 */
export class Telemetry implements ITelemetry {
  private _activation: Activation | undefined;
  private _telemetryPrefs: TelemetryPrefsWithSources | undefined;
  private readonly _deploymentType = this._gristServer.getDeploymentType();
  private readonly _shouldForwardTelemetryEvents = this._deploymentType !== "saas";
  private readonly _forwardTelemetryEventsUrl = process.env.GRIST_TELEMETRY_URL ||
    "https://telemetry.getgrist.com/api/telemetry";

  private _numPendingForwardEventRequests = 0;
  private readonly _logger = new LogMethods<RequestOrSession | undefined>("Telemetry ", requestOrSession =>
    getLogMeta(requestOrSession));

  private readonly _telemetryLogger = new LogMethods<string>("Telemetry ", eventType => ({
    eventType,
  }));

  private _checkTelemetryEvent: TelemetryEventChecker | undefined;

  constructor(private _dbManager: HomeDBManager, private _gristServer: GristServer) {

  }

  public async start() {
    await this.fetchTelemetryPrefs();
  }

  /**
   * Logs a telemetry `event` and its `metadata`.
   *
   * Depending on the deployment type, this will either forward the
   * data to an endpoint (set via GRIST_TELEMETRY_URL) or log it
   * directly. In hosted Grist, telemetry is logged directly, and
   * subsequently sent to an OpenSearch instance via CloudWatch. In
   * other deployment types, telemetry is forwarded to an endpoint
   * of hosted Grist, which then handles logging to OpenSearch.
   *
   * Note that `metadata` is grouped by telemetry level, with only the
   * groups meeting the current telemetry level being included in
   * what's logged. If the current telemetry level is `off`, nothing
   * will be logged. Otherwise, `metadata` will be filtered according
   * to the current telemetry level, keeping only the groups that are
   * less than or equal to the current level.
   *
   * Additionally, runtime checks are also performed to verify that the
   * event and metadata being passed in are being logged appropriately
   * for the configured telemetry level. If any checks fail, an error
   * is thrown.
   *
   * Example:
   *
   * The following will only log the `rowCount` if the telemetry level is set
   * to `limited`, and will log both the `method` and `userId` if the telemetry
   * level is set to `full`:
   *
   * ```
   * logEvent('documentUsage', {
   *   limited: {
   *     rowCount: 123,
   *   },
   *   full: {
   *     userId: 1586,
   *   },
   * });
   * ```
   */
  public async logEventAsync(
    requestOrSession: RequestOrSession,
    event: TelemetryEvent,
    metadata?: TelemetryMetadataByLevel,
  ) {
    await this._checkAndLogEvent(requestOrSession, event, metadata);
  }

  /**
   * Non-async variant of `logEventAsync`.
   *
   * Convenient for fire-and-forget usage.
   */
  public logEvent(
    requestOrSession: RequestOrSession,
    event: TelemetryEvent,
    metadata?: TelemetryMetadataByLevel,
  ) {
    this.logEventAsync(requestOrSession, event, metadata).catch((e) => {
      this._logger.error(requestOrSession, `failed to log telemetry event ${event}`, e);
    });
  }

  public addEndpoints(app: express.Application) {
    /**
     * Logs telemetry events and their metadata, after checking them.
     *
     * An event comes either from a browser, or from another Grist server that forwards its
     * telemetry here, which sets an `eventSource` key in the metadata. Anyone can post either
     * kind, so what we log as our own is limited to what a browser may report about the caller,
     * and a forwarded event cannot pass for one of our own.
     */
    app.post("/api/telemetry", expressWrap(async (req, resp) => {
      const mreq = req as RequestWithLogin;
      const metadata = req.body.metadata ?? {};
      const isForwarded = "eventSource" in metadata;
      const allowedEvents = isForwarded ? TelemetryEvents : ClientTelemetryEvents;
      const event = stringParam(req.body.event, "event", { allowed: allowedEvents.values }) as TelemetryEvent;
      try {
        this._assertTelemetryIsReady();
        if (isForwarded) {
          this._checkAndLogForwardedEvent(mreq, event, metadata);
        } else {
          await this._checkAndLogEvent(mreq, event, {
            ...metadata,
            // The user and the session are those of the request, whatever its metadata says.
            full: { ...metadata.full, userId: mreq.userId, altSessionId: mreq.altSessionId },
          });
        }
      } catch (e) {
        this._logger.error(mreq, `failed to log telemetry event ${event}`, e);
        throw new ApiError(`Telemetry failed to log telemetry event ${event}`, 500);
      }
      return resp.status(200).send();
    }));
  }

  public getTelemetryConfig(requestOrSession?: RequestOrSession): TelemetryConfig | undefined {
    const prefs = this._telemetryPrefs;
    if (!prefs) {
      this._logger.error(requestOrSession, "getTelemetryConfig called but telemetry preferences are undefined");
      return undefined;
    }

    return {
      telemetryLevel: prefs.telemetryLevel.value,
    };
  }

  public async fetchTelemetryPrefs() {
    this._activation = await this._gristServer.getActivations().current();
    await this._fetchTelemetryPrefs();
  }

  // Checks if the event should be logged.
  public shouldLogEvent(event: TelemetryEvent): boolean {
    return Boolean(this._prepareToLogEvent(event));
  }

  private async _fetchTelemetryPrefs() {
    this._telemetryPrefs = await getTelemetryPrefs(this._dbManager, this._activation);
    this._checkTelemetryEvent = buildTelemetryEventChecker(this._telemetryPrefs.telemetryLevel.value);
  }

  private _prepareToLogEvent(
    event: TelemetryEvent,
  ): { checkTelemetryEvent: TelemetryEventChecker, telemetryLevel: TelemetryLevel } | undefined {
    if (!this._checkTelemetryEvent) {
      this._logger.error(null, "telemetry event checker is undefined");
      return;
    }

    const prefs = this._telemetryPrefs;
    if (!prefs) {
      this._logger.error(null, "telemetry preferences are undefined");
      return;
    }

    const telemetryLevel = prefs.telemetryLevel.value;
    if (TelemetryContracts[event] && TelemetryContracts[event].minimumTelemetryLevel > Level[telemetryLevel]) {
      return;
    }
    return { checkTelemetryEvent: this._checkTelemetryEvent, telemetryLevel };
  }

  private async _checkAndLogEvent(
    requestOrSession: RequestOrSession,
    event: TelemetryEvent,
    metadata?: TelemetryMetadataByLevel,
  ) {
    const result = this._prepareToLogEvent(event);
    if (!result) {
      return;
    }

    metadata = filterMetadata(metadata, result.telemetryLevel);
    result.checkTelemetryEvent(event, metadata);

    if (this._shouldForwardTelemetryEvents) {
      await this._forwardEvent(requestOrSession, event, metadata);
    } else {
      this._logEvent(requestOrSession, event, metadata);
    }
  }

  /**
   * Logs an event that another Grist server forwarded to this one, after the same checks of the
   * event and its metadata as for one of our own.
   */
  private _checkAndLogForwardedEvent(req: RequestWithLogin, event: TelemetryEvent, metadata: TelemetryMetadata) {
    const result = this._prepareToLogEvent(event);
    if (!result) {
      return;
    }

    const eventMetadata = omit(removeNullishKeys(metadata), FORWARDING_KEYS);
    result.checkTelemetryEvent(event, eventMetadata);

    this._writeEvent(event, {
      ...eventMetadata,
      eventSource: stringParam(metadata.eventSource, "eventSource", { allowed: FORWARDED_EVENT_SOURCES }),
      installationId: stringParam(metadata.installationId, "installationId"),
      // Nothing else here tells who sent the event. This leads to the log line of the request,
      // which has the sender's address. We leave that out here because telemetry is kept for longer.
      ...pick(getProxyLogMeta(req), "requestId"),
    });
  }

  private _logEvent(
    requestOrSession: RequestOrSession,
    event: TelemetryEvent,
    metadata: TelemetryMetadata = {},
  ) {
    const isAnonymousUser = metadata.userId === this._dbManager.getAnonymousUserId();
    let isInternalUser: boolean | undefined;
    let isTeamSite: boolean | undefined;
    let visitorId: string | null | undefined;
    if (requestOrSession) {
      const authSession = getAuthSession(requestOrSession);
      if (isRequest(requestOrSession) && isAnonymousUser) {
        visitorId = this._getAndSetMatomoVisitorId(requestOrSession);
      }
      const email = authSession.normalizedEmail;
      if (email) {
        isInternalUser = email !== "anon@getgrist.com" && email.endsWith("@getgrist.com");
      }
      const org = authSession.org;
      if (org && !process.env.GRIST_SINGLE_ORG) {
        isTeamSite = !this._dbManager.isMergedOrg(org);
      }
    }
    this._writeEvent(event, {
      ...metadata,
      eventSource: `grist-${this._deploymentType}`,
      installationId: this._gristServer.getInstallationId(),
      ...(isInternalUser !== undefined ? { isInternalUser } : undefined),
      ...(isTeamSite !== undefined ? { isTeamSite } : undefined),
      ...(visitorId ? { visitorId } : undefined),
      ...(isAnonymousUser ? { userId: undefined } : undefined),
    });
  }

  private _writeEvent(event: TelemetryEvent, metadata: TelemetryMetadata) {
    const { category: eventCategory } = TelemetryContracts[event];
    this._telemetryLogger.rawLog("info", getEventType(event), event, {
      ...metadata,
      eventName: event,
      ...(eventCategory !== undefined ? { eventCategory } : undefined),
    });
  }

  private _getAndSetMatomoVisitorId(req: RequestWithMatomoVisitorId) {
    if (req.matomoVisitorId === undefined) {
      const cookies = cookie.parse(req.headers.cookie || "");
      const matomoVisitorCookie = Object.entries(cookies)
        .find(([key]) => key.startsWith("_pk_id"));
      if (matomoVisitorCookie) {
        req.matomoVisitorId = (matomoVisitorCookie[1] as string).split(".")[0];
      } else {
        req.matomoVisitorId = null;
      }
    }
    return req.matomoVisitorId;
  }

  private async _forwardEvent(
    requestOrSession: RequestOrSession,
    event: TelemetryEvent,
    metadata?: TelemetryMetadata,
  ) {
    if (this._numPendingForwardEventRequests === MAX_PENDING_FORWARD_EVENT_REQUESTS) {
      this._logger.warn(requestOrSession, "exceeded the maximum number of pending forwardEvent calls " +
      `(${MAX_PENDING_FORWARD_EVENT_REQUESTS}). Skipping forwarding of event ${event}.`);
      return;
    }

    try {
      this._numPendingForwardEventRequests += 1;
      const { category: eventCategory } = TelemetryContracts[event];

      if (metadata && FORWARDING_KEYS.some(key => key in metadata)) {
        throw new Error("metadata contains reserved keys");
      }

      await this._doForwardEvent(JSON.stringify({
        event,
        metadata: {
          ...metadata,
          eventName: event,
          ...(eventCategory !== undefined ? { eventCategory } : undefined),
          eventSource: `grist-${this._deploymentType}`,
          installationId: this._gristServer.getInstallationId(),
        },
      }));
    } catch (e) {
      this._logger.error(requestOrSession, `failed to forward telemetry event ${event}`, e);
    } finally {
      this._numPendingForwardEventRequests -= 1;
    }
  }

  private async _doForwardEvent(payload: string) {
    await fetch(this._forwardTelemetryEventsUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: payload,
    });
  }

  private _assertTelemetryIsReady() {
    try {
      assertIsDefined("activation", this._activation);
    } catch (e) {
      this._logger.error(null, "activation is undefined", e);
      throw new ApiError("Telemetry is not ready", 500);
    }
  }
}

export async function getTelemetryPrefs(
  db: HomeDBManager,
  activation?: Activation,
): Promise<TelemetryPrefsWithSources> {
  const GRIST_TELEMETRY_LEVEL = appSettings.section("telemetry").flag("level").readString({
    envVar: "GRIST_TELEMETRY_LEVEL",
  });
  if (GRIST_TELEMETRY_LEVEL !== undefined) {
    const value = TelemetryLevels.check(GRIST_TELEMETRY_LEVEL);
    return {
      telemetryLevel: {
        value,
        source: "environment-variable",
      },
    };
  }

  const { prefs } = activation ?? await new ActivationsManager(db).current();
  return {
    telemetryLevel: {
      value: prefs?.telemetry?.telemetryLevel ?? "off",
      source: "preferences",
    },
  };
}

/**
 * Returns a new, filtered metadata object, or undefined if `metadata` is undefined.
 *
 * Filtering currently:
 *  - removes keys in groups that exceed `telemetryLevel`
 *  - removes keys with values of null or undefined
 *  - hashes the values of keys suffixed with "Digest" (e.g. doc ids, fork ids)
 *  - flattens the entire metadata object (i.e. removes the nesting of keys under
 *    "limited" or "full")
 */
export function filterMetadata(
  metadata: TelemetryMetadataByLevel | undefined,
  telemetryLevel: TelemetryLevel,
): TelemetryMetadata | undefined {
  if (!metadata) { return; }

  let filteredMetadata: TelemetryMetadata = {};
  for (const level of ["limited", "full"] as const) {
    if (Level[telemetryLevel] < Level[level]) { break; }

    filteredMetadata = { ...filteredMetadata, ...metadata[level] };
  }

  filteredMetadata = removeNullishKeys(filteredMetadata);
  filteredMetadata = hashDigestKeys(filteredMetadata);

  return filteredMetadata;
}

/**
 * Returns a copy of `object` with all null and undefined keys removed.
 */
export function removeNullishKeys(object: Record<string, any>) {
  return pickBy(object, value => value !== null && value !== undefined);
}

/**
 * Returns a copy of `metadata`, replacing the values of all keys suffixed
 * with "Digest" with the result of hashing the value. The hash is prefixed with
 * the first 4 characters of the original value, to assist with troubleshooting.
 */
export function hashDigestKeys(metadata: TelemetryMetadata): TelemetryMetadata {
  const filteredMetadata: TelemetryMetadata = {};
  Object.entries(metadata).forEach(([key, value]) => {
    if (key.endsWith("Digest") && typeof value === "string") {
      filteredMetadata[key] = hashId(value);
    } else {
      filteredMetadata[key] = value;
    }
  });
  return filteredMetadata;
}

type TelemetryEventType = "telemetry" | "telemetry-short-retention";

const EventTypeByRetentionPeriod: Record<TelemetryRetentionPeriod, TelemetryEventType> = {
  indefinitely: "telemetry",
  short: "telemetry-short-retention",
};

function getEventType(event: TelemetryEvent) {
  const { retentionPeriod } = TelemetryContracts[event];
  return EventTypeByRetentionPeriod[retentionPeriod];
}
