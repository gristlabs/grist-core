/**
 * Module to manage "active" Grist documents, i.e. those loaded in-memory, with
 * clients connected to them. It handles the incoming user actions, and outgoing
 * change events.
 */

import { ACLRuleCollection, getAclFacts } from "app/common/ACLRuleCollection";
import {
  getEnvContent,
  LocalActionBundle,
  SandboxActionBundle,
  SandboxRequest,
  UserActionBundle,
} from "app/common/ActionBundle";
import { ActionGroup, MinimalActionGroup } from "app/common/ActionGroup";
import { rebaseSummary } from "app/common/ActionSummarizer";
import { ActionSummary } from "app/common/ActionSummary";
import {
  AclResources,
  AclTableDescription,
  ApplyProposalResult,
  ApplyUAExtendedOptions,
  ApplyUAOptions,
  ApplyUAResult,
  AssistantState,
  DataSourceTransformed,
  ForkResult,
  FormulaTimingInfo,
  GetActionSummariesResult,
  ImportOptions,
  ImportResult,
  ISuggestionWithValue,
  MergeOptions,
  PatchLog,
  PermissionDataWithExtraUsers,
  QueryResult,
  ServerQuery, SyncRecord,
  TableFetchResult,
  TransformRule,
  VisibleUserProfile,
} from "app/common/ActiveDocAPI";
import { ApiError } from "app/common/ApiError";
import {
  AssistanceContextV1,
  AssistanceRequest,
  AssistanceResponse,
  AssistanceTraceEvent,
  isAssistanceRequestV2,
} from "app/common/Assistance";
import { mapGetOrSet, MapWithTTL } from "app/common/AsyncCreate";
import { AttachmentColumns, gatherAttachmentIds, getAttachmentColumns } from "app/common/AttachmentColumns";
import { WebhookMessageType } from "app/common/CommTypes";
import {
  BulkAddRecord,
  BulkRemoveRecord,
  BulkUpdateRecord,
  CellValue,
  DocAction,
  fromTableDataAction,
  getTableId,
  isSchemaAction,
  TableColValues,
  TableDataAction,
  toTableDataAction,
  UserAction,
} from "app/common/DocActions";
import { DocData } from "app/common/DocData";
import {
  DataLimitTransitions,
  getDataLimitInfo,
  getDataLimitRatio,
  getSeverity,
} from "app/common/DocLimits";
import { DocSnapshots } from "app/common/DocSnapshot";
import {
  DocState,
  DocStateComparison,
  removeMetadataChangesFromDetails,
} from "app/common/DocState";
import { DocumentSettings } from "app/common/DocumentSettings";
import {
  DataLimitInfo,
  DocumentUsage,
  DocUsageSummary,
  FilteredDocUsageSummary,
  RowCounts,
} from "app/common/DocUsage";
import { normalizeEmail } from "app/common/emails";
import { ErrorWithCode, readOnlyError } from "app/common/ErrorWithCode";
import { Features, Product } from "app/common/Features";
import { isHiddenCol } from "app/common/gristTypes";
import { commonUrls, parseUrlId } from "app/common/gristUrls";
import { byteString, countIf, retryOnce, safeJsonParse, timeoutReached } from "app/common/gutil";
import { InactivityTimer } from "app/common/InactivityTimer";
import { Interval } from "app/common/Interval";
import { KeyedOps } from "app/common/KeyedOps";
import { APPROACHING_LIMIT_RATIO, getUsageRatio, LimitExceededError } from "app/common/Limits";
import { normalizedDateTimeString } from "app/common/normalizedDateTimeString";
import {
  compilePredicateFormula,
  getPredicateFormulaProperties,
  PredicateFormulaProperties,
} from "app/common/PredicateFormula";
import * as roles from "app/common/roles";
import { schema, SCHEMA_VERSION } from "app/common/schema";
import { MetaRowRecord, SingleCell } from "app/common/TableData";
import { parseTableOptions } from "app/common/TableOptions";
import { LimitStatus, TelemetryEvent, TelemetryMetadataByLevel } from "app/common/Telemetry";
import { FetchUrlOptions, UploadResult } from "app/common/uploads";
import {
  ANONYMOUS_USER_EMAIL,
  ArchiveUploadResult,
  AttachmentTransferStatus,
  CreatableArchiveFormats,
  DocReplacementOptions,
  Document as APIDocument,
  ExpandTableOption,
  NEW_DOCUMENT_CODE,
  UserAPIImpl,
} from "app/common/UserAPI";
import { convertFromColumn } from "app/common/ValueConverter";
import { guessColInfo } from "app/common/ValueGuesser";
import { parseUserAction } from "app/common/ValueParser";
import { Document } from "app/gen-server/entity/Document";
import { Share } from "app/gen-server/entity/Share";
import { Sync } from "app/gen-server/entity/Sync";
import { Scope } from "app/gen-server/lib/homedb/HomeDBManager";
import { ColumnMetadata, TableMetadata } from "app/plugin/DocApiTypes";
import { ParseFileResult, ParseOptions } from "app/plugin/FileParserAPI";
import { AccessTokenOptions, AccessTokenResult, GristDocAPI, UIRowId } from "app/plugin/GristAPI";
import { ActionHistory } from "app/server/lib/ActionHistory";
import { ActionHistoryImpl } from "app/server/lib/ActionHistoryImpl";
import { ActiveDocImport, FileImportOptions } from "app/server/lib/ActiveDocImport";
import { appSettings } from "app/server/lib/AppSettings";
import {
  Archive,
  ArchiveEntry,
  create_tar_archive,
  create_zip_archive, unpackTarArchive,
} from "app/server/lib/Archive";
import { AssistanceTracker } from "app/server/lib/AssistanceTracker";
import { AssistantDisabledError, getAssistantOrgConfig } from "app/server/lib/Assistant";
import { getAndRemoveAssistantStatePermit } from "app/server/lib/AssistantStatePermit";
import { AttachmentFileManager, MismatchedFileHashError } from "app/server/lib/AttachmentFileManager";
import { isValidAttachmentIdent } from "app/server/lib/AttachmentStore";
import { IAttachmentStoreProvider } from "app/server/lib/AttachmentStoreProvider";
import { AuditEventAction } from "app/server/lib/AuditEvent";
import { RequestWithLogin } from "app/server/lib/Authorizer";
import { Client } from "app/server/lib/Client";
import { getChanges } from "app/server/lib/DocApi";
import { getMetaTables } from "app/server/lib/DocApiUtils";
import { DocClients } from "app/server/lib/DocClients";
import { DEFAULT_CACHE_TTL, DocManager } from "app/server/lib/DocManager";
import { DocPluginManager } from "app/server/lib/DocPluginManager";
import { DocSession, DocSessionPrecursor, makeExceptionalDocSession, OptDocSession } from "app/server/lib/DocSession";
import { createAttachmentsIndex, DocStorage, REMOVE_UNUSED_ATTACHMENTS_DELAY } from "app/server/lib/DocStorage";
import { expandQuery, getFormulaErrorForExpandQuery } from "app/server/lib/ExpandedQuery";
import { GranularAccess, GranularAccessForBundle } from "app/server/lib/GranularAccess";
import { GristServer } from "app/server/lib/GristServer";
import { getAnonPlaygroundEnabled } from "app/server/lib/gristSettings";
import {
  AssistanceFormulaEvaluationResult,
  AssistanceSchemaPromptV1Context,
  isAssistantV2,
} from "app/server/lib/IAssistant";
import { AuditEventProperties } from "app/server/lib/IAuditLogger";
import { makeForkIds } from "app/server/lib/idUtils";
import { GRIST_DOC_SQL, GRIST_DOC_WITH_TABLE1_SQL } from "app/server/lib/initialDocSql";
import { insightLogDecorate, insightLogEntry, insightLogWrap } from "app/server/lib/InsightLog";
import { ISandbox } from "app/server/lib/ISandbox";
import log from "app/server/lib/log";
import { LogMethods } from "app/server/lib/LogMethods";
import { ISandboxOptions } from "app/server/lib/NSandbox";
import { NullSandbox, UnavailableSandboxMethodError } from "app/server/lib/NullSandbox";
import { OnDemandActions } from "app/server/lib/OnDemandActions";
import { Patch } from "app/server/lib/Patch";
import { isUntrustedRequestBehaviorSet } from "app/server/lib/ProxyAgent";
import { DocRequests } from "app/server/lib/Requests";
import { SandboxError } from "app/server/lib/sandboxUtil";
import { getDefaultLocale } from "app/server/lib/ServerLocale";
import {
  getDocSessionAccess,
  getDocSessionAccessOrNull,
  getDocSessionReadOnlyReason,
  getDocSessionShare,
  getDocSessionUsage,
  getDocSessionUserId,
  getLogMeta,
  RequestOrSession,
} from "app/server/lib/sessionUtils";
import { findOrAddAllEnvelope, Sharing } from "app/server/lib/Sharing";
import { shortDesc } from "app/server/lib/shortDesc";
import { TableMetadataLoader } from "app/server/lib/TableMetadataLoader";
import { DocTriggers } from "app/server/lib/Triggers";
import { fetchURL, FileUploadInfo, globalUploadSet, UploadInfo } from "app/server/lib/uploads";
import { UserPresence } from "app/server/lib/UserPresence";
import { ComposedActionQueue, WebhookQueue } from "app/server/lib/WebhookQueue";

import assert from "assert";
import { EventEmitter } from "events";
import stream from "node:stream";
import path from "path";

import { Mutex } from "async-mutex";
import * as bluebird from "bluebird";
import { readFile } from "fs-extra";
import { IMessage, MsgType } from "grain-rpc";
import imageSize from "image-size";
import { Cancelable } from "lodash";
import cloneDeep from "lodash/cloneDeep";
import flatten from "lodash/flatten";
import isEqual from "lodash/isEqual";
import merge from "lodash/merge";
import pick from "lodash/pick";
import sum from "lodash/sum";
import throttle from "lodash/throttle";
import without from "lodash/without";
import * as moment from "moment-timezone";
import fetch from "node-fetch";

const MAX_RECENT_ACTIONS = 100;

const DEFAULT_TIMEZONE = (process.versions as any).electron ? moment.tz.guess() : "UTC";
const DEFAULT_LOCALE = getDefaultLocale();

// Number of seconds an ActiveDoc is retained without any clients.
// In dev environment, it is convenient to keep this low for quick tests.
// In production, it is reasonable to stretch it out a bit.
const ACTIVEDOC_TIMEOUT = appSettings.section("externalStorage").flag("activeDocTimeout").requireInt({
  envVar: "GRIST_ACTIVEDOC_TIMEOUT_SECONDS",
  defaultValue: process.env.NODE_ENV === "production" ? 30 : 5,
});

// We'll wait this long between re-measuring sandbox memory.
const MEMORY_MEASUREMENT_THROTTLE_WAIT_MS = 60 * 1000;

// Apply the UpdateCurrentTime user action every hour
const UPDATE_CURRENT_TIME_DELAY = { delayMs: 60 * 60 * 1000, varianceMs: 30 * 1000 };

// Measure and broadcast data size every 5 minutes
const UPDATE_DATA_SIZE_DELAY = { delayMs: 5 * 60 * 1000, varianceMs: 30 * 1000 };

// Log document metrics every hour
const LOG_DOCUMENT_METRICS_DELAY = { delayMs: 60 * 60 * 1000, varianceMs: 30 * 1000 };

// For items of work that need to happen at shutdown, timeout before aborting the wait for them.
const SHUTDOWN_ITEM_TIMEOUT_MS = 5000;

const MAX_INTERNAL_ATTACHMENTS_BYTES =
  appSettings.section("externalStorage").flag("maxInternalBytes").readInt({
    envVar: "GRIST_MAX_INTERNAL_ATTACHMENTS_BYTES",
  });

// We keep a doc open while a user action is pending, but not longer than this. If it's pending
// this long, the ACTIVEDOC_TIMEOUT will still kick in afterwards, and in the absence of other
// activity, the doc would still get shut down, with the action's effect lost. This is to prevent
// indefinitely running processes in case of an infinite loop in a formula.
const KEEP_DOC_OPEN_TIMEOUT_MS = 5 * 60 * 1000;

// A hook for dependency injection.
export const Deps = {
  ACTIVEDOC_TIMEOUT,
  ACTIVEDOC_TIMEOUT_ACTION: "shutdown" as "shutdown" | "ignore",

  UPDATE_CURRENT_TIME_DELAY,
  SHUTDOWN_ITEM_TIMEOUT_MS,
  KEEP_DOC_OPEN_TIMEOUT_MS,
  MAX_INTERNAL_ATTACHMENTS_BYTES,

  // The delay between a change happening and syncs being triggered, after initial load or THROTTLE_MS has passed.
  SYNC_TRIGGER_FIRST_DELAY_MS: appSettings.section("sync").flag("triggerFirstDelayMs")
    .requireInt({ envVar: "GRIST_SYNC_TRIGGER_FIRST_DELAY_MS", defaultValue: 5_000 }),
  // Delay between sync requests sent to downstream documents. Lower values increase responsiveness and workload.
  SYNC_TRIGGER_THROTTLE_MS: appSettings.section("sync").flag("triggerThrottleMs")
    .requireInt({ envVar: "GRIST_SYNC_TRIGGER_THROTTLE_MS", defaultValue: 30_000 }),
  // Maximum time to wait for a downstream document to accept a sync trigger. Kept under
  // SHUTDOWN_ITEM_TIMEOUT_MS so a trigger flushed at shutdown cannot outlast its budget.
  SYNC_TRIGGER_TIMEOUT_MS: appSettings.section("sync").flag("triggerTimeoutMs")
    .requireInt({ envVar: "GRIST_SYNC_TRIGGER_TIMEOUT_MS", defaultValue: 3_000 }),
};

interface ActiveDocOptions {
  safeMode?: boolean;
  docUrl?: string;
  docApiUrl?: string;
  doc?: Document;
}

interface UpdateUsageOptions {
  // Whether usage should be synced to the home database. Defaults to true.
  syncUsageToDatabase?: boolean;
  // Whether usage should be broadcast to all doc clients. Defaults to true.
  broadcastUsageToClients?: boolean;
}

// Why the doc metrics are being read. The source uses this to decide what to report per trigger.
export type DocMetricsTrigger = "docOpen" | "interval" | "docClose";

/**
 * Represents an active document with the given name. The document isn't actually open until
 * either .loadDoc() or .createEmptyDoc() is called.
 * @param {String} docName - The document's filename, without the '.grist' extension.
 */
export class ActiveDoc extends EventEmitter {
  /**
   * Decorator for ActiveDoc methods that prevents shutdown while the method is running, i.e.
   * until the returned promise is resolved, or KEEP_DOC_OPEN_TIMEOUT_MS passes.
   */
  public static keepDocOpen(target: ActiveDoc, propertyKey: string, descriptor: PropertyDescriptor) {
    const origFunc = descriptor.value;
    descriptor.value = function(this: ActiveDoc) {
      return this.keepDocOpenWhileRunning(() => origFunc.apply(this, arguments));
    };
  }

  public readonly doc: Document | undefined = this._options?.doc;
  public readonly docStorage: DocStorage;
  public readonly docPluginManager: DocPluginManager | null;
  public readonly docClients: DocClients;               // Only exposed for Sharing.ts
  public docData: DocData | null = null;
  // Used by DocApi to only allow one webhook-related endpoint to run at a time.
  public readonly triggersLock: Mutex = new Mutex();
  public isTimingOn = false;

  public isFork: boolean;

  protected _actionHistory: ActionHistory;
  protected _sharing: Sharing;
  // This lock is used to avoid reading sandbox state while it is being modified but before
  // the result has been confirmed to pass granular access rules (which may depend on the
  // result).
  protected _modificationLock: Mutex = new Mutex();

  private readonly _server: GristServer = this._docManager.gristServer;
  private _log = new LogMethods("ActiveDoc ", (s: OptDocSession | null) => this.getLogMeta(s));
  private _triggers: DocTriggers;
  private _webhookQueue: WebhookQueue;
  private _notifMgr = this._server.getDocNotificationManager();
  private _requests: DocRequests;
  private _dataEngine: Promise<ISandbox> | null = null;
  private _activeDocImport: ActiveDocImport;
  private _onDemandActions: OnDemandActions;
  private _granularAccess: GranularAccess;
  private _tableMetadataLoader: TableMetadataLoader;
  private _userPresence: UserPresence;
  /**
   * If set, changes to this document should not propagate to outside world
   */
  private _muted: boolean = false;
  /**
   * If positive, a migration is in progress
   */
  private _migrating: number = 0;
  /**
   * If set, wait on this to be sure the ActiveDoc is fully
   * initialized.  True on success.
   */
  private _initializationPromise: Promise<void> | null = null;
  /**
   * Becomes true once all columns are loaded/computed.
   */
  private _fullyLoaded: boolean = false;
  private _memoryUsedMB: number = 0;
  private _fetchCache = new MapWithTTL<string, Promise<TableDataAction>>(DEFAULT_CACHE_TTL);
  private _assistanceTracker = new AssistanceTracker();
  private _docUsage: DocumentUsage | null = null;
  private _mcpToolCalls = 0;
  private _mcpUsers = new Set<number>();
  private _product?: Product;
  private _features?: Features;
  private _gracePeriodStart: Date | null = null;
  // Logs data-limit transitions. The first check is the "Calculate" action every open applies,
  // and only sets the baseline.
  private _dataLimitTransitions = new DataLimitTransitions();
  private _isSnapshot: boolean;
  private _isForkOrSnapshot: boolean;
  private _onlyAllowMetaDataActionsOnDb: boolean = false;
  // Cache of which columns are attachment columns.
  private _attachmentColumns?: AttachmentColumns;
  private _attachmentFileManager: AttachmentFileManager;

  // Client watching for 'product changed' event published by Billing to update usage
  private _pubSubUnsubscribe?: () => void;

  // Timer for shutting down the ActiveDoc a bit after all clients are gone.
  private _inactivityTimer = new InactivityTimer(() => {
    this._log.info(null, "inactivity timeout");
    return this._onInactive();
  }, Deps.ACTIVEDOC_TIMEOUT * 1000);

  // Debounces sync calls: they run after an initial delay, and no more than the throttle rate.
  // Prevents frequent changes triggering near-continuous syncing on downstream docs.
  private _syncOps: KeyedOps;
  private _recoveryMode: boolean = false;
  private _shuttingDown: boolean = false;
  private _afterShutdownCallback?: () => Promise<void>;
  private _doShutdown?: Promise<void>;
  private _intervals: Interval[] = [];
  private _isUntrustedRequestBehaviorSet?: boolean;

  // Size of the last _rawPyCall() response in bytes.
  private _lastPyCallResponseSize: number | undefined;

  private _reportDataEngineMemoryThrottled:
    | ((() => Promise<void>) & Cancelable) |
    null = throttle(
      this._reportDataEngineMemory.bind(this),
      MEMORY_MEASUREMENT_THROTTLE_WAIT_MS,
      {
        leading: true,
        trailing: true,
      },
    );

  constructor(
    private readonly _docManager: DocManager,
    private _docName: string,
    private _attachmentStoreProvider?: IAttachmentStoreProvider,
    private _options?: ActiveDocOptions,
  ) {
    super();
    const { trunkId, forkId, snapshotId } = parseUrlId(_docName);
    this.isFork = Boolean(forkId);
    this._isSnapshot = Boolean(snapshotId);

    if (!this._isSnapshot) {
      /**
       * In cases where large numbers of documents are restarted simultaneously
       * (like during deployments), there's a tendency for scheduled intervals to
       * execute at roughly the same moment in time, which causes spikes in load.
       *
       * To mitigate this, we use randomized intervals that re-compute their delay
       * in-between calls, with a variance of 30 seconds.
       */
      this._intervals.push(
        // Cleanup expired attachments every hour (also happens when shutting down).
        new Interval(
          () => this.removeUnusedAttachments(true),
          REMOVE_UNUSED_ATTACHMENTS_DELAY,
          { onError: e => this._log.error(null, "failed to remove expired attachments", e) },
        ),
        // Update the time in formulas every hour.
        new Interval(
          () => this._updateCurrentTime(),
          Deps.UPDATE_CURRENT_TIME_DELAY,
          { onError: e => this._log.error(null, "failed to update current time", e) },
        ),
        // Measure and broadcast data size every 5 minutes.
        new Interval(
          () => this._checkDataSizeLimitRatio(makeExceptionalDocSession("system")),
          UPDATE_DATA_SIZE_DELAY,
          { onError: e => this._log.error(null, "failed to update data size", e) },
        ),
        // Log document metrics every hour.
        new Interval(
          async () => { await this._logDocMetrics(makeExceptionalDocSession("system"), "interval"); },
          LOG_DOCUMENT_METRICS_DELAY,
          { onError: e => this._log.error(null, "failed to log document metrics", e) },
        ),
      );
    }
    if (_options?.safeMode) { this._recoveryMode = true; }
    if (_options?.doc) {
      const { gracePeriodStart, workspace, usage } = _options.doc;
      const billingAccount = workspace.org.billingAccount;
      this._product = billingAccount?.product;
      this._features = billingAccount?.getEffectiveFeatures();
      this._gracePeriodStart = gracePeriodStart;

      if (billingAccount) {
        this._pubSubUnsubscribe = this._server.getPubSubManager()
          .subscribe(`billingAccount-${billingAccount.id}-product-changed`, async () => {
            // A product change has just happened in Billing.
            // Reload the doc (causing connected clients to reload) to ensure everyone sees the effect of the change.
            this._log.info(null, "reload after product change");
            await this.reloadDoc();
          })
          .unsubscribeCB;
      }

      if (!(this.isFork || this._isSnapshot)) {
        /* Note: We don't currently persist usage for forks or snapshots anywhere, so
         * we need to hold off on setting _docUsage here. Normally, usage is set shortly
         * after initialization finishes, after data/attachments size has finished
         * calculating. However, this leaves a narrow window where forks can circumvent
         * delete-only restrictions and replace the trunk document (even when the trunk
         * is delete-only). This isn't very concerning today as the window is typically
         * too narrow to easily exploit, and there are other ways to work around limits,
         * like resetting gracePeriodStart by momentarily lowering usage. Regardless, it
         * would be good to fix this eventually (perhaps around the same time we close
         * up the gracePeriodStart loophole).
         *
         * TODO: Revisit this later and patch up the loophole. */
        this._docUsage = usage;
      }
    }
    this.docStorage = new DocStorage(_docManager.storageManager, _docName);
    this.docClients = new DocClients(this);
    this._userPresence = new UserPresence(this.docClients);
    this._webhookQueue = new WebhookQueue(this, this._notifMgr);
    // We will create a wrapper around the action queue, and reroute actions to different queues/handlers.
    // Webhooks are delivered through the webhook queue, tightly coupled with particular doc worker, and it will
    // - stop the processing of further actions if queue is too long
    // - send any request from within the doc worker server
    // Emails are delivered through the DocNotificationManager, which is a service running on the home server
    // and has its own batching-job queue mechanism.
    // NOTICE: this is just a 'plugin' mechanism for other flavors of Grist to implement. Emails are currently
    // only supported in Grist Cloud or in Enterprise installations.
    const actionRoute = new ComposedActionQueue();
    actionRoute.use("webhook", this._webhookQueue);
    actionRoute.use("email", async (events) => {
      await (this._notifMgr?.rowNotification(this._docName, events) ?? Promise.resolve());
    });

    this._triggers = new DocTriggers(this, actionRoute);
    this._requests = new DocRequests(this);
    this._actionHistory = new ActionHistoryImpl(this.docStorage);
    this.docPluginManager = _docManager.pluginManager ?
      new DocPluginManager(
        _docManager.pluginManager.getPlugins(),
        _docManager.pluginManager.appRoot!,
        this,
        this._server,
      ) :
      null;
    this._tableMetadataLoader = new TableMetadataLoader({
      decodeBuffer: this.docStorage.decodeMarshalledData.bind(this.docStorage),
      fetchTable: this.docStorage.fetchTable.bind(this.docStorage),
      loadMetaTables: this._rawPyCall.bind(this, "load_meta_tables"),
      loadTable: this._rawPyCall.bind(this, "load_table"),
    });

    // This will throw errors if _options?.doc or _attachmentStoreProvider aren't provided,
    // and ActiveDoc tries to use an external attachment store.
    this._attachmentFileManager = new AttachmentFileManager(
      this.docStorage,
      _attachmentStoreProvider,
      forkId ? { id: forkId, trunkId } : { id: trunkId, trunkId: undefined },
      (extraBytes: number) => this._assertAttachmentSizeBelowLimit(extraBytes, {
        checkInternal: true,
        checkProduct: false,
      }),
    );

    // Every time manager starts the transfer we need to notify clients about it.
    const notifier = this.sendAttachmentTransferStatusNotification.bind(this);

    // Manager emits to events, at the start and at the end, but we don't care here, we
    // just want to notify about the current status. We also don't need to unregister
    // as the manager will be shutdown with us.
    this._attachmentFileManager
      .on(AttachmentFileManager.events.TRANSFER_STARTED, notifier)
      .on(AttachmentFileManager.events.TRANSFER_COMPLETED, notifier);

    this._syncOps = new KeyedOps(
      async () => {
        try {
          await this._triggerSyncsFromSource();
        } catch (err) {
          this._log.warn(makeExceptionalDocSession("system"), "failed to trigger syncs from source", err);
        }
      }, {
        // Ensures future changes don't keep delaying the initial request.
        scheduleFromFirstAdd: true,
        delayBeforeOperationMs: Deps.SYNC_TRIGGER_FIRST_DELAY_MS,
        minDelayBetweenOperationsMs: Deps.SYNC_TRIGGER_THROTTLE_MS,
      },
    );

    // Our DataEngine is a separate sandboxed process (one sandbox per open document,
    // corresponding to many processes for gvisor).
    // The data engine runs user-defined python code including formula calculations.
    // It maintains all document data and metadata, and applies translates higher-level UserActions
    // into lower-level DocActions.

    // Creation of the data engine needs to be deferred since we need to look at the document to
    // see what kind of engine it needs. This doesn't delay loading the document, but could delay
    // first calculation and modification.
    // TODO: consider caching engine requirement for doc in home db
    // (but would still need to look at doc to know what process to start in sandbox)

    this._activeDocImport = new ActiveDocImport(this);

    // Schedule shutdown immediately. If a client connects soon (normal case), it will get
    // unscheduled. If not (e.g. abandoned import, network problems after creating a doc), then
    // the ActiveDoc will get cleaned up.
    this._inactivityTimer.enable();
  }

  public get docName(): string { return this._docName; }

  public get features(): Features | undefined { return this._features; }

  public get recoveryMode(): boolean { return this._recoveryMode; }

  public get isShuttingDown(): boolean { return this._shuttingDown; }

  public get triggers(): DocTriggers { return this._triggers; }

  public get webhookQueue(): WebhookQueue { return this._webhookQueue; }

  public get notifMgr() { return this._notifMgr; }

  public get rowLimitRatio(): number {
    return getUsageRatio(
      this._docUsage?.rowCount?.total,
      this._features?.baseMaxRowsPerDocument,
    );
  }

  public get dataSizeLimitRatio(): number {
    return getUsageRatio(
      this._docUsage?.dataSizeBytes,
      this._features?.baseMaxDataSizePerDocument,
    );
  }

  public get dataLimitRatio(): number {
    return getDataLimitRatio(this._docUsage, this._features);
  }

  public get dataLimitInfo(): DataLimitInfo {
    return getDataLimitInfo({
      docUsage: this._docUsage,
      productFeatures: this._features,
      gracePeriodStart: this._gracePeriodStart,
    });
  }

  public keepDocOpenWhileRunning<R>(task: () => Promise<R>): Promise<R> {
    const result = task();
    this._inactivityTimer.disableUntilFinish(timeoutReached(Deps.KEEP_DOC_OPEN_TIMEOUT_MS, result))
      .catch(() => {});

    return result;
  }

  public getDocUsageSummary(): DocUsageSummary {
    return {
      dataLimitInfo: this.dataLimitInfo,
      rowCount: this._docUsage?.rowCount ?? "pending",
      dataSizeBytes: this._docUsage?.dataSizeBytes ?? "pending",
      attachmentsSizeBytes: this._docUsage?.attachmentsSizeBytes ?? "pending",
    };
  }

  public async getFilteredDocUsageSummary(
    docSession: OptDocSession,
  ): Promise<FilteredDocUsageSummary> {
    return this._granularAccess.filterDocUsageSummary(docSession, this.getDocUsageSummary());
  }

  public getUser(docSession: OptDocSession) {
    return this._granularAccess.getUser(docSession);
  }

  public async getUserOverride(docSession: OptDocSession) {
    return this._granularAccess.getUserOverride(docSession);
  }

  // Constructs metadata for logging, given a Client or an OptDocSession.
  public getLogMeta(docSession: OptDocSession | null, docMethod?: string): log.ILogMeta {
    return {
      ...getLogMeta(docSession),
      docId: this._docName,
      ...(docMethod ? { docMethod } : {}),
    };
  }

  public setMuted() {
    this._muted = true;
  }

  public get muted() {
    return this._muted;
  }

  public isMigrating() {
    return this._migrating;
  }

  // Note that this method is only used in tests, and should be avoided in production (see note
  // in ActionHistory about getRecentActions).
  public getRecentActionsDirect(maxActions?: number): Promise<LocalActionBundle[]> {
    return this._actionHistory.getRecentActions(maxActions);
  }

  public async getRecentStates(docSession: OptDocSession, maxStates?: number): Promise<DocState[]> {
    // Doc states currently don't include user content, so it seems ok to let all
    // viewers have access to them.
    return this._actionHistory.getRecentStates(maxStates);
  }

  /**
   * Access specific actions identified by actionNum.
   * TODO: for memory reasons on large docs, would be best not to hold many actions
   * in memory at a time, so should e.g. fetch them one at a time.
   */
  public getActions(actionNums: number[]): Promise<(LocalActionBundle | undefined)[]> {
    return this._actionHistory.getActions(actionNums);
  }

  /**
   * Get the most recent actions from the history.  Results are ordered by
   * earliest actions first, later actions later.  If `summarize` is set,
   * action summaries are computed and included.
   */
  public async getRecentActions(
    docSession: OptDocSession, summarize: boolean,
  ): Promise<GetActionSummariesResult> {
    const groups = await this._actionHistory.getRecentActionGroups(MAX_RECENT_ACTIONS,
      { clientId: docSession.client?.clientId, summarize });
    const permittedGroups: ActionGroup[] = [];
    let censored: boolean = false;
    // Process groups serially since the work is synchronous except for some
    // possible db accesses that will be serialized in any case.
    for (const group of groups) {
      if (await this._granularAccess.allowActionGroup(docSession, group)) {
        permittedGroups.push(group);
      } else {
        censored = true;
      }
    }
    return { actions: permittedGroups, censored };
  }

  public async getRecentMinimalActions(docSession: OptDocSession): Promise<MinimalActionGroup[]> {
    return this._actionHistory.getRecentMinimalActionGroups(
      MAX_RECENT_ACTIONS, docSession.client?.clientId);
  }

  /** expose action history for tests */
  public getActionHistory(): ActionHistory {
    return this._actionHistory;
  }

  public handleTriggers(localActionBundle: LocalActionBundle): Promise<ActionSummary> {
    return this._triggers.handle(localActionBundle);
  }

  /**
   * Adds a client of this doc to the list of connected clients.
   * @param client: The client object maintaining the websocket connection.
   * @param docSessionPrecursor: The incomplete docSession, to be filled in and turned into real
   *   DocSession.
   * @returns docSession
   */
  public addClient(client: Client, docSessionPrecursor: DocSessionPrecursor): DocSession {
    const docSession: DocSession = this.docClients.addClient(client, docSessionPrecursor);

    // If we had a shutdown scheduled, unschedule it.
    if (this._inactivityTimer.isEnabled()) {
      this._log.debug(docSession, "will stay open");
      this._inactivityTimer.disable();
    }
    return docSession;
  }

  public async listActiveUserProfiles(docSession: DocSession): Promise<VisibleUserProfile[]> {
    return this._userPresence.listVisibleUserProfiles(docSession);
  }

  public async getAssistance(docSession: OptDocSession,
    params: AssistanceRequest): Promise<AssistanceResponse> {
    if (docSession.identifiedUser?.anonymous) {
      throw new ApiError("Sign in to use the assistant", 401);
    }
    const dbManager = this._getHomeDbManagerOrFail();
    const userId = docSession.userId || dbManager.getAnonymousUserId();
    const scope: Scope = {
      urlId: this.docName,
      userId,
      org: docSession.org,
    };
    // Version 1 of the assistant is only for users who can read everything.
    if (!isAssistanceRequestV2(params) && !await this._granularAccess.canScanData(docSession)) {
      throw new ApiError("Assistant requires full read access", 403);
    }
    // An unsaved fork's document record names no site that governs it, so fall back to the site
    // of the request - which for any other document is not guaranteed to be its own.
    const isUnsavedFork = parseUrlId(this.docName).trunkId === NEW_DOCUMENT_CODE;
    const docOrgId = isUnsavedFork ? docSession.org : this.doc?.workspace.org.id;
    const assistantOrgConfig = await getAssistantOrgConfig(
      dbManager, docOrgId, docSession.userId,
    );
    if (assistantOrgConfig?.disabled) {
      throw new AssistantDisabledError();
    }
    const getResponse = async (delta: number): Promise<AssistanceResponse> => {
      await dbManager.increaseUsage(scope, "assistant", { delta, dryRun: true });

      const assistant = this._server.getAssistant();
      if (!assistant) {
        throw new Error("Please set ASSISTANT_CHAT_COMPLETION_ENDPOINT OPENAI_API_KEY");
      }

      let result: AssistanceResponse;
      if (isAssistantV2(assistant) && isAssistanceRequestV2(params)) {
        result = await assistant.getAssistance(docSession, this, params);
      } else if (!isAssistantV2(assistant) && !isAssistanceRequestV2(params)) {
        // Same code, different types.
        result = await assistant.getAssistance(docSession, this, params);
      } else {
        throw new ApiError("Wrong type of assistance request", 400);
      }
      const limit = await dbManager.increaseUsage(scope, "assistant", { delta });
      if (limit && delta > 0) { this._logAssistantLimit(docSession, limit); }
      return {
        ...result,
        limit: !limit ? undefined : {
          usage: limit.usage,
          limit: limit.limit,
        },
      };
    };
    return isAssistanceRequestV2(params) ?
      await this._assistanceTracker.track(userId, params, continuesTurn => getResponse(continuesTurn ? 0 : 1)) :
      await getResponse(1);
  }

  /**
   * Shut down the ActiveDoc, and remove it from the DocManager. An optional
   * afterShutdown operation can be provided, which will be run once the ActiveDoc
   * is completely shut down but before it is removed from the DocManager, ensuring
   * that the operation will not overlap with a new ActiveDoc starting up for the
   * same document.
   *
   * @param [options] Options to customize the shutdown process.
   * @param [options.beforeShutdown] A function to call before shutdown.
   * NOTE: If a shutdown is already in progress, this callback will be ignored (it would be too
   *   late, obviously). In other words, the first call to this function determines the
   *   `beforeShutdown` callback to use
   * (or none if not provided).
   *
   * @param [options.compact] Whether to consider compacting the document as part of the
   * shutdown. Like `beforeShutdown`, only the first call to this function has any say.
   *
   * @param [options.afterShutdown] A function to call after shutdown.
   * NOTE: Unlike `beforeShutdown`, providing an `afterShutdown` callback will set or overwrite
   * the callback to be called after the shutdown, **even if** it is already in progress.
   * In other words, the last call to this function determines the `afterShutdown` callback to use
   *   when provided.
   */
  public async shutdown(options: {
    beforeShutdown?: () => Promise<void>,
    compact?: boolean,
    afterShutdown?: () => Promise<void>
  } = {}): Promise<void> {
    if (options.afterShutdown) {
      this._afterShutdownCallback = options.afterShutdown;
    }
    this._doShutdown ||= this._doShutdownImpl({
      beforeShutdown: options.beforeShutdown,
      compact: options.compact,
    });
    await this._doShutdown;
  }

  /**
   * Create a new blank document (no "Table1") using the data engine. This is used only
   * to generate the SQL saved to initialDocSql.ts
   *
   * It does not set documentSettings.engine.  When a document is created during normal
   * operation, documentSettings.engine gets set after the SQL is used to seed it, in
   * _createDocFile()
   *
   */
  @ActiveDoc.keepDocOpen
  public async createEmptyDocWithDataEngine(docSession: OptDocSession): Promise<ActiveDoc> {
    this._log.info(docSession, "createEmptyDocWithDataEngine");
    await this._docManager.storageManager.prepareToCreateDoc(this.docName);
    await this.docStorage.createFile();
    this._registerSQLiteDB();
    await this._rawPyCall("load_empty");
    // This init action is special. It creates schema tables, and is used to init the DB, but does
    // not go through other steps of a regular action (no ActionHistory or broadcasting).
    const initBundle = await this._rawPyCall("apply_user_actions", [["InitNewDoc"]]);
    await this.docStorage.execTransaction(() =>
      this.docStorage.applyStoredActions(getEnvContent(initBundle.stored)));
    // DocStorage can't create this index in the initial schema
    // because the table _grist_Attachments doesn't exist at that point - it's created by InitNewDoc.
    await createAttachmentsIndex(this.docStorage);

    // A DocData object is needed, but for this purpose, it's OK that it has no data loaded.
    const docData = new DocData(tableId => this.fetchTable(makeExceptionalDocSession("system"), tableId), {});
    await this._initDoc(docSession, docData);
    await this._tableMetadataLoader.clean();
    // Makes sure docPluginManager is ready in case new doc is used to import new data
    await this.docPluginManager?.ready;
    this._fullyLoaded = true;
    return this;
  }

  /**
   * Create a new blank document (no "Table1"), used as a stub when importing.
   */
  @ActiveDoc.keepDocOpen
  public async createEmptyDoc(docSession: OptDocSession,
    options?: { useExisting?: boolean }): Promise<ActiveDoc> {
    await this.loadDoc(docSession, { forceNew: true,
      skipInitialTable: true,
      ...options });
    // Makes sure docPluginManager is ready in case new doc is used to import new data
    await this.docPluginManager?.ready;
    this._fullyLoaded = true;
    return this;
  }

  /**
   * Loads an existing document from storage, fetching all data from the database via DocStorage and
   * loading it into the DataEngine.  User tables are not immediately loaded (see use of
   * this.waitForInitialization throughout this class to wait for that).
   * @returns {Promise} Promise for this ActiveDoc itself.
   */
  @ActiveDoc.keepDocOpen
  public async loadDoc(docSession: OptDocSession, options?: {
    forceNew?: boolean,          // If set, document will be created.
    skipInitialTable?: boolean,  // If set, and document is new, "Table1" will not be added.
    useExisting?: boolean,       // If set, document can be created as an overlay on
    // an existing sqlite file.
  }): Promise<ActiveDoc> {
    const startTime = Date.now();
    this._log.info(docSession, "loadDoc");
    try {
      const isNew: boolean = options?.forceNew || await this._docManager.storageManager.prepareLocalDoc(this.docName);
      if (isNew) {
        await this._createDocFile(docSession, {
          skipInitialTable: options?.skipInitialTable,
          useExisting: options?.useExisting,
        });
      } else {
        await this.docStorage.openFile({
          beforeMigration: async (currentVersion, newVersion) => {
            return this._beforeMigration(docSession, "storage", currentVersion, newVersion);
          },
          afterMigration: async (newVersion, success) => {
            return this._afterMigration(docSession, "storage",  newVersion, success);
          },
        });
      }
      this._registerSQLiteDB();

      await this._loadOpenDoc(docSession);
      const metaTableData = await this._tableMetadataLoader.fetchTablesAsActions();
      const docData = new DocData(tableId => this.fetchTable(makeExceptionalDocSession("system"), tableId),
        metaTableData);

      await this._initDoc(docSession, docData);

      this._initializationPromise = insightLogWrap(
        "ActiveDoc finishInitialization",
        () => this._finishInitialization(docSession, docData, startTime).catch(async (err) => {
          this._log.error(docSession, "ActiveDoc background initialization failed", err);
          await this.docClients.broadcastDocMessage(null, "docError", {
            when: "initialization",
            message: String(err),
          });
        }),
      );
    } catch (err) {
      const level = err.status === 404 ? "warn" : "error";
      this._log.log(level, docSession, "Failed to load document", err);
      await this.shutdown();
      throw err;
    }
    return this;
  }

  /**
   * Replace this document with another, in-place so its id and other metadata does not change.
   * This operation will leave the ActiveDoc it is called for unusable.  It will mute it,
   * shut it down, and unlist it via the DocManager.  A fresh ActiveDoc can be acquired via the
   * DocManager.
   */
  public async replace(docSession: OptDocSession, source: DocReplacementOptions) {
    if (parseUrlId(this._docName).snapshotId) {
      throw new ApiError("Snapshots cannot be replaced.", 400);
    }
    if (!await this._granularAccess.isOwner(docSession)) {
      throw new ApiError("Only owners can replace a document.", 403);
    }
    this._assertNotHeldReadOnly(docSession);
    this._log.info(docSession, "ActiveDoc.replace starting shutdown");

    // During replacement, it is important for all hands to be off the document. So we
    // ask the shutdown method to do the replacement when the ActiveDoc is shutdown but
    // before a new one could be opened.
    return this.shutdown({
      afterShutdown: () => this._docManager.storageManager.replace(this.docName, source),
    });
  }

  /**
   * Finish initializing ActiveDoc, by initializing ActionHistory, Sharing, and docData.
   */
  public async _initDoc(docSession: OptDocSession, docData: DocData): Promise<void> {
    this.docData = docData;
    this._onDemandActions = new OnDemandActions(this.docStorage, this.docData,
      this._recoveryMode);

    await this._actionHistory.initialize();
    this._granularAccess = new GranularAccess(this.docData, this.docStorage, this.docClients, (query) => {
      return this._fetchQueryFromDB(query, false);
    }, this.recoveryMode, this.getHomeDbManager(), this.docName, () => this._updateAclFacts());
    await this._granularAccess.update();
    this._sharing = new Sharing(this, this._actionHistory, this._modificationLock);
    // Make sure there is at least one item in action history. The document will be perfectly
    // functional without it, but comparing documents would need updating if history can
    // be empty. For example, comparing an empty document immediately forked with the
    // original would fail. So far, we have treated documents without a common history
    // as incomparible, and we'd need to weaken that to allow comparisons with a document
    // with nothing in action history.
    if (this._actionHistory.getNextLocalActionNum() === 1) {
      await this._actionHistory.recordNextShared({
        userActions: [],
        undo: [],
        info: [0, this._makeInfo(makeExceptionalDocSession("system"))],
        actionNum: 1,
        actionHash: null,       // set by ActionHistory
        parentActionHash: null,
        stored: [],
        calc: [],
        envelopes: [],
      });
    }
  }

  public getHomeDbManager() {
    return this._docManager.getHomeDbManager();
  }

  /**
   * Adds a small table to start off a newly-created blank document.
   */
  public addInitialTable(docSession: OptDocSession) {
    // Use a non-client-specific session, so that this action is not part of anyone's undo history.
    const newDocSession = makeExceptionalDocSession("nascent");
    return this.applyUserActions(newDocSession, [["AddEmptyTable", null]]);
  }

  /**
   * Imports files, removes previously created temporary hidden tables and creates the new ones.
   * Param `prevTableIds` is an array of hiddenTableIds as received from previous `importFiles`
   * call, or empty if there was no previous call.
   */
  public importFiles(docSession: DocSession, dataSource: DataSourceTransformed,
    parseOptions: ParseOptions, prevTableIds: string[]): Promise<ImportResult> {
    return this._activeDocImport.importFiles(docSession, dataSource, parseOptions, prevTableIds);
  }

  /**
   * Finishes import files, creates the new tables, and cleans up temporary hidden tables and
   * uploads. Param `prevTableIds` is an array of hiddenTableIds as received from previous
   * `importFiles` call, or empty if there was no previous call.
   */
  public finishImportFiles(docSession: DocSession, dataSource: DataSourceTransformed,
    prevTableIds: string[], importOptions: ImportOptions): Promise<ImportResult> {
    return this._activeDocImport.finishImportFiles(docSession, dataSource, prevTableIds, importOptions);
  }

  /**
   * Cancels import files, cleans up temporary hidden tables and uploads.
   * Param `prevTableIds` is an array of hiddenTableIds as received from previous `importFiles`
   * call, or empty if there was no previous call.
   */
  public cancelImportFiles(docSession: DocSession, uploadId: number,
    prevTableIds: string[]): Promise<void> {
    return this._activeDocImport.cancelImportFiles(docSession, uploadId, prevTableIds);
  }

  /**
   * Returns a diff of changes that will be applied to the destination table from `transformRule`
   * if the data from `hiddenTableId` is imported with the specified `mergeOptions`.
   *
   * The diff is returned as a `DocStateComparison` of the same doc, with the `rightChanges`
   * containing the updated cell values. Old values are pulled from the destination record (if
   * a match was found), and new values are the result of merging in the new cell values with
   * the merge strategy from `mergeOptions`.
   *
   * No distinction is currently made for added records vs. updated existing records; instead,
   * we treat added records as an updated record in `hiddenTableId` where all the column
   * values changed from blank to the original column values from `hiddenTableId`.
   */
  public generateImportDiff(docSession: DocSession, hiddenTableId: string, transformRule: TransformRule,
    mergeOptions: MergeOptions): Promise<DocStateComparison> {
    return this._activeDocImport.generateImportDiff(docSession, hiddenTableId, transformRule, mergeOptions);
  }

  /**
   * Apply a proposal to the document. The proposal lands as a single action bundle, so it
   * either applies in full or leaves the document untouched, and undoing it is one step.
   *
   * Note that the engine write and the proposal's status change are two separate writes with
   * no transaction spanning them: a crash in between leaves the document patched and the
   * proposal still open, and accepting it again would duplicate any rows it added.
   */
  public async applyProposal(docSession: OptDocSession, proposalId: number, options?: {
    dismiss?: boolean,
  }): Promise<ApplyProposalResult> {
    if (!await this.isOwner(docSession)) {
      // For now, only owners can use this method.
      throw new ApiError("Only owners can apply proposals", 400);
    }
    const urlId = this.docName;
    const proposal = await this._getHomeDbManagerOrFail().getProposal(urlId, proposalId);
    if (!proposal) {
      throw new ApiError("Proposal not found", 404);
    }
    // Proposal diffs are computed and stored some time in the past.
    const origDetails = proposal.comparison.comparison?.details;
    if (!origDetails) {
      // This shouldn't happen.
      throw new ApiError("Proposal details not found", 500);
    }

    // The current document may have advanced since then. We should
    // recompute the changes since the branch point and now.
    const states = await this.getRecentStates(docSession);
    const hash = proposal.comparison.comparison?.parent?.h;
    if (!hash) {
      // Details are only computed when there is a branch point.
      throw new ApiError("Proposal branch point not found", 500);
    }
    // Throws if the branch point has dropped out of recent history.
    // Uncapped, like the proposal's own changes, since Patch reads cells
    // from these too.
    const changes = await getChanges(docSession, this, {
      states,
      rightHash: states[0].h,
      leftHash: hash,
      maxRows: null,
    });
    const trunkChanges = changes.details!.rightChanges;
    rebaseSummary(trunkChanges, origDetails.leftChanges);

    let result: PatchLog = { changes: [], applied: false };
    if (options?.dismiss === undefined) {
      const patch = new Patch(this, docSession);
      const { details } = removeMetadataChangesFromDetails(origDetails);
      result = await patch.applyChanges(details, trunkChanges);
      if (result.applied) {
        await this._getHomeDbManagerOrFail().updateProposalStatus(urlId, proposalId, {
          status: "applied",
        });
      }
    } else {
      await this._getHomeDbManagerOrFail().updateProposalStatus(urlId, proposalId, {
        status: options?.dismiss ? "dismissed" : undefined,
      });
    }
    const proposalUpdated = await this._getHomeDbManagerOrFail().getProposal(urlId, proposalId);
    return {
      proposal: proposalUpdated,
      log: result,
    };
  }

  /**
   * Close the current document.
   */
  public async closeDoc(docSession: DocSession): Promise<void> {
    // Note that it's async only to satisfy the Rpc interface that expects a promise.
    this.docClients.removeClient(docSession);

    // If no more clients, schedule a shutdown.
    if (this.docClients.clientCount() === 0) {
      this._log.info(docSession, "will self-close in %d ms", this._inactivityTimer.getDelay());
      this._inactivityTimer.enable();
    }
  }

  /**
   * Import the given upload as new tables in one step.
   */
  @ActiveDoc.keepDocOpen
  public async oneStepImport(docSession: OptDocSession, uploadInfo: UploadInfo): Promise<void> {
    await this._activeDocImport.oneStepImport(docSession, uploadInfo);
  }

  /**
   * Import data resulting from parsing a file into a new table.
   * In normal circumstances this is only used internally.
   * It's exposed publicly for use by grist-static which doesn't use the plugin system.
   */
  public async importParsedFileAsNewTable(
    docSession: OptDocSession, optionsAndData: ParseFileResult, importOptions: FileImportOptions,
  ): Promise<ImportResult> {
    return this._activeDocImport.importParsedFileAsNewTable(docSession, optionsAndData, importOptions);
  }

  /**
   * This function saves attachments from a given upload and creates an entry for them in the
   * database. It returns the list of rowIds for the rows created in the _grist_Attachments table.
   */
  public async addAttachments(docSession: OptDocSession, uploadId: number): Promise<number[]> {
    const userId = docSession.userId;
    const upload: UploadInfo = globalUploadSet.getUploadInfo(uploadId, this.makeAccessId(userId));
    try {
      // We'll assert that the upload won't cause limits to be exceeded, retrying once after
      // soft-deleting any unused attachments.
      await retryOnce(
        () => this._assertUploadInfoSizeBelowLimit(upload),
        async (e) => {
          if (!(e instanceof LimitExceededError)) { throw e; }

          // Check if any attachments are unused and can be soft-deleted to reduce the existing
          // total size. We could do this from the beginning, but updateUsedAttachmentsIfNeeded
          // is potentially expensive, so this optimises for the common case of not exceeding the limit.
          const hadChanges = await this.updateUsedAttachmentsIfNeeded();
          if (hadChanges) {
            await this._updateAttachmentsSize({ syncUsageToDatabase: false });
          } else {
            // No point in retrying if nothing changed.
            throw e;
          }
        },
      );
      const userActions: UserAction[] = [];
      // Process uploads sequentially to reduce risk of race conditions.
      // Minimal performance impact due to the main async operation being serialized SQL queries.
      for (const file of upload.files) {
        userActions.push(await this._prepAttachment(docSession, file));
      }
      const result = await this._applyUserActionsWithExtendedOptions(docSession, userActions, {
        attachment: true,
      });
      this._updateAttachmentsSize().catch((e) => {
        this._log.warn(docSession, "failed to update attachments size", e);
      });
      await this._granularAccess.noteUploads(docSession, result.retValues);
      return result.retValues;
    } finally {
      await globalUploadSet.cleanup(uploadId);
    }
  }

  /**
   * Returns the record from _grist_Attachments table for the given attachment ID,
   * or throws an error if not found.
   */
  public getAttachmentMetadataWithoutAccessControl(attId: number): MetaRowRecord<"_grist_Attachments"> {
    // docData should always be available after loadDoc() or createDoc().
    if (!this.docData) {
      throw new Error("No doc data");
    }
    const attRecord = this.docData.getMetaTable("_grist_Attachments").getRecord(attId);
    if (!attRecord) {
      throw new ApiError(`Attachment not found: ${attId}`, 404);
    }
    return attRecord;
  }

  public async getAttachmentMetadata(docSession: OptDocSession, attId: number, options?: {
    cell?: SingleCell,
    maybeNew?: boolean,
  }): Promise<MetaRowRecord<"_grist_Attachments">> {
    await this._assertCanGetAttachment(docSession, attId, options);
    return this.getAttachmentMetadataWithoutAccessControl(attId);
  }

  /**
   * Given a _gristAttachments record, returns a promise for the attachment data.
   * Can optionally take a cell in which the attachment is expected to be
   * referenced, and/or a `maybeNew` flag which, when set, specifies that the
   * attachment may be a recent upload that is not yet referenced in the document.
   * @returns {Promise<Buffer>} Promise for the data of this attachment; rejected on error.
   */
  public async getAttachmentData(docSession: OptDocSession, attRecord: MetaRowRecord<"_grist_Attachments">,
    options?: {
      cell?: SingleCell,
      maybeNew?: boolean,
    }): Promise<Buffer> {
    const attId = attRecord.id;
    const fileIdent = attRecord.fileIdent;
    await this._assertCanGetAttachment(docSession, attId, options);
    const data = await this._attachmentFileManager.getFileData(fileIdent);
    if (!data) { throw new ApiError("Invalid attachment identifier", 404); }
    this._log.debug(docSession, "getAttachment: %s -> %s bytes", fileIdent, data.length);
    return data;
  }

  public async getAttachmentsArchive(docSession: OptDocSession,
    format: CreatableArchiveFormats = "zip"): Promise<Archive> {
    if (
      !await this._granularAccess.canReadEverything(docSession) &&
      !await this.canDownload(docSession)
    ) {
      throw new ApiError("Insufficient access to download attachments", 403);
    }
    if (!this.docData) {
      throw new Error("No doc data");
    }
    const usageChanges = await this.docStorage.scanAttachmentsForUsageChanges();
    const usedNow = new Map(usageChanges.map(c => [c.id, c.used]));
    const attachments = this.docData.getMetaTable("_grist_Attachments").getRecords()
      .filter(attachment => usedNow.get(attachment.id) ?? !attachment.timeDeleted);
    const attachmentFileManager = this._attachmentFileManager;
    const doc = this;

    async function* fileGenerator(): AsyncGenerator<ArchiveEntry> {
      const filesAdded = new Set<string>();
      for (const attachment of attachments) {
        if (doc._shuttingDown) {
          throw new ApiError("Document is shutting down, archiving aborted", 500);
        }
        if (!isValidAttachmentIdent(attachment.fileIdent)) {
          doc._log.warn(docSession, "Skipping attachment with invalid identifier in archive: %s", attachment.fileIdent);
          continue;
        }
        const file = await attachmentFileManager.getFile(attachment.fileIdent);
        const name = attachmentToArchiveFilePath(attachment);
        // This should only happen if a file has identical name *and* identifier.
        if (filesAdded.has(name)) {
          continue;
        }
        filesAdded.add(name);
        yield ({
          name,
          size: file.metadata.size,
          data: file.contentStream,
        });
      }
    }

    if (format == "tar") {
      return create_tar_archive(fileGenerator());
    }
    if (format == "zip") {
      return create_zip_archive({ store: true }, fileGenerator());
    }
    // Generally this won't happen, as long as the above is exhaustive over the type of `format`
    throw new ApiError(`Unsupported archive format ${format}`, 400);
  }

  @ActiveDoc.keepDocOpen
  public async addMissingFilesFromArchive(docSession: OptDocSession,
    tarFile: stream.Readable): Promise<ArchiveUploadResult> {
    if (!await this.isOwner(docSession)) {
      throw new ApiError("Insufficient access to upload an attachment archive", 403);
    }
    this._assertNotHeldReadOnly(docSession);

    const fallbackStoreId = this._getDocumentSettings().attachmentStoreId;
    const results: ArchiveUploadResult = {
      added: 0,
      errored: 0,
      unused: 0,
    };

    const sizesToUpdate = new Map<string, number>();

    await unpackTarArchive(tarFile, async (file) => {
      try {
        const fileIdent = archiveFilePathToAttachmentIdent(file.path);
        const isAdded = await this._attachmentFileManager.addMissingFileData(
          fileIdent,
          file.data,
          fallbackStoreId,
        );
        if (isAdded) {
          sizesToUpdate.set(fileIdent, file.size);
          results.added += 1;
        } else {
          results.unused += 1;
        }
      } catch (err) {
        results.errored += 1;
        if (err instanceof MismatchedFileHashError) {
          this._log.warn(docSession, `Failed to upload attachment: ${err.message}`);
        }
        this._log.error(docSession, `Failed to upload attachment: ${err}`);
      }
    });

    // This updates _grist_Attachments.fileSize with the size of the uploaded files.
    // This prevents a loophole where a user has altered `fileSize`, imported the altered document,
    // then restored the originals.
    await this._updateAttachmentFileSizesUsingFileIdent(docSession, sizesToUpdate);

    return results;
  }

  @ActiveDoc.keepDocOpen
  public async startTransferringAllAttachmentsToDefaultStore() {
    const attachmentStoreId = this._getDocumentSettings().attachmentStoreId;
    // If no attachment store is set on the doc, it should transfer everything to internal storage
    await this._attachmentFileManager.startTransferringAllFilesToOtherStore(attachmentStoreId);
  }

  /**
   * Returns a summary of pending attachment transfers between attachment stores.
   */
  public async attachmentTransferStatus() {
    return {
      status: this._attachmentFileManager.transferStatus(),
      locationSummary: await this._attachmentFileManager.locationSummary(),
    };
  }

  /**
   * Returns a summary of where attachments on this doc are stored.
   */
  public async attachmentLocationSummary() {
    return await this._attachmentFileManager.locationSummary();
  }

  /*
   * Wait for all attachment transfers to be finished, keeping the doc open
   * for as long as possible.
   */
  @ActiveDoc.keepDocOpen
  public async allAttachmentTransfersCompleted() {
    await this._attachmentFileManager.allTransfersCompleted();
  }

  public async setAttachmentStore(docSession: OptDocSession, id: string | undefined): Promise<void> {
    const docSettings = this._getDocumentSettings();
    docSettings.attachmentStoreId = id;
    await this._updateDocumentSettings(docSession, docSettings);
    await this.sendAttachmentTransferStatusNotification(await this.attachmentTransferStatus());
  }

  /**
   * Sets the document attachment store using the store's label.
   * This avoids needing to know the exact store ID, which can be challenging to calculate in all
   * the places we might want to set the store.
   */
  public async setAttachmentStoreFromLabel(docSession: OptDocSession, label: string | undefined): Promise<void> {
    const id = label === undefined ? undefined : this._attachmentStoreProvider?.getStoreIdFromLabel(label);
    await this.setAttachmentStore(docSession, id);
  }

  public async getAttachmentStore(): Promise<string | undefined> {
    return this._getDocumentSettings().attachmentStoreId;
  }

  /**
   * Fetches the meta tables to return to the client when first opening a document.
   */
  public async fetchMetaTables(docSession: OptDocSession) {
    if (!this.docData) { throw new Error("No doc data"); }
    // Get metadata from local cache rather than data engine, so that we can
    // still get it even if data engine is busy calculating.
    const tables: { [key: string]: TableDataAction } = {};
    for (const [tableId, tableData] of this.docData.getTables().entries()) {
      if (!tableId.startsWith("_grist_")) { continue; }
      tables[tableId] = tableData.getTableDataAction();
    }
    return this._granularAccess.filterMetaTables(docSession, tables);
  }

  /**
   * Makes sure document is completely initialized.  May throw if doc is broken.
   */
  public async waitForInitialization() {
    await this._initializationPromise;
    insightLogEntry()?.mark("waitForInit");
  }

  // Check if user has rights to download this doc.
  public async canDownload(docSession: OptDocSession) {
    return this._granularAccess.canCopyEverything(docSession);
  }

  // Check if user has rights to read everything in this doc.
  public async canCopyEverything(docSession: OptDocSession) {
    return this._granularAccess.canCopyEverything(docSession);
  }

  public async hasAccessRulesPermission(docSession: OptDocSession) {
    return this._granularAccess.hasAccessRulesPermission(docSession);
  }

  // True if nothing in this doc would be censored for this user.
  public async canReadEverything(docSession: OptDocSession) {
    return this._granularAccess.canReadEverything(docSession);
  }

  // True if nothing in these tables would be censored for this user.
  public async canReadEverythingInTables(docSession: OptDocSession, tableIds: string[]) {
    const access = await Promise.all(
      tableIds.map(tableId => this._granularAccess.getTableAccess(docSession, tableId)),
    );

    return access.every(value => value.perms.read === "allow");
  }

  // Check if it is appropriate for the user to be treated as an owner of
  // the document for granular access purposes when in "prefork" mode
  // (meaning a document has been opened with the intent to fork it, but
  // an initial modification has not yet been made).
  // Currently, we decide it is appropriate if the user has access to all
  // the data in the document, either directly or via the special
  // "FullCopies" permission.
  public async canForkAsOwner(docSession: OptDocSession) {
    return this._granularAccess.canCopyEverything(docSession);
  }

  // Remove cached access information for a given session.
  public flushAccess(docSession: OptDocSession) {
    return this._granularAccess.flushAccess(docSession);
  }

  /**
   * Fetches a particular table from the data engine to return to the client.
   * @param {String} tableId: The string identifier of the table.
   * @param {Boolean} waitForFormulas: If true, wait for all data to be loaded/calculated.
   * @returns {Promise} Promise for the TableData object, which is a BulkAddRecord-like array of the
   *      form of the form ["TableData", table_id, row_ids, column_values].
   */
  public async fetchTable(docSession: OptDocSession, tableId: string,
    waitForFormulas: boolean = false): Promise<TableFetchResult> {
    return this.fetchQuery(docSession, { tableId, filters: {} }, waitForFormulas);
  }

  /**
   * Fetches data according to the given query, which includes tableId and filters (see Query in
   * app/common/ActiveDocAPI.ts). The data is fetched from the data engine for regular tables, or
   * from the DocStorage directly for onDemand tables.
   * @param {Boolean} waitForFormulas: If true, wait for all data to be loaded/calculated.  If
   *   false, special "pending" values may be returned.
   */
  public async fetchQuery(docSession: OptDocSession, query: ServerQuery,
    waitForFormulas: boolean = false): Promise<TableFetchResult> {
    // Sanitize the query to ensure it only has parts we are OK accepting from the user.
    // (In particular, it is not safe to accept an untrusted "where" part.)
    query = pick(query, ["tableId", "filters", "limit"]);

    this._inactivityTimer.ping();     // The doc is in active use; ping it to stay open longer.

    // If user does not have rights to access what this query is asking for, fail.
    const tableAccess = await this._granularAccess.getTableAccess(docSession, query.tableId);

    this._granularAccess.assertCanRead(tableAccess);

    if (query.tableId.startsWith("_gristsys_")) {
      throw new Error("Cannot fetch _gristsys tables");
    }

    if (query.tableId.startsWith("_grist_") && !await this._granularAccess.canReadEverything(docSession)) {
      // Metadata tables may need filtering, and this can't be done by looking at a single
      // table.  So we pick out the table we want from fetchMetaTables (which has applied
      // filtering).
      const tables = await this.fetchMetaTables(docSession);
      const tableData = tables[query.tableId];
      if (tableData) { return { tableData }; }
      // If table not found, continue, to give a consistent error for a table not found.
    }

    // Some tests read _grist_ tables via the api.  The _fetchQueryFromDB method
    // currently cannot read those tables, so we load them from the data engine
    // when ready.
    // Also, if row-level access is being controlled, we wait for formula columns
    // to be populated.
    const wantFull = waitForFormulas || query.tableId.startsWith("_grist_") ||
      this._granularAccess.getReadPermission(tableAccess) === "mixed";
    const onDemand = this._onDemandActions.isOnDemand(query.tableId);
    this._log.debug(docSession, "fetchQuery %s %s", JSON.stringify(query),
      onDemand ? "(onDemand)" : "(regular)");
    let data: TableDataAction;
    if (onDemand || this._isSnapshot) {
      data = await this._fetchQueryFromDB(query, onDemand);
    } else if (wantFull) {
      await this.waitForInitialization();
      data = await this._fetchQueryFromDataEngine(query);
    } else {
      if (!this._fullyLoaded) {
        data = await this._fetchQueryFromDB(query, false);
      }
      if (this._fullyLoaded) {  // Already loaded or finished loading while fetching from DB
        const key = JSON.stringify(query);
        // TODO: cache longer if the underlying fetch takes longer to do.
        data = await mapGetOrSet(this._fetchCache, key, () => this._fetchQueryFromDataEngine(query));
      }
    }
    // If row-level access is being controlled, filter the data appropriately.
    // Likewise if column-level access is being controlled.
    if (this._granularAccess.getReadPermission(tableAccess) !== "allow") {
      data = cloneDeep(data!);  // Clone since underlying fetch may be cached and shared.
      await this._granularAccess.filterData(docSession, data);
    }

    // Consider whether we need to add attachment metadata.
    // TODO: it might be desirable to always send attachment data, or allow
    // this to be an option in api calls related to fetching.
    let attachments: BulkAddRecord | undefined;
    const attachmentColumns = this._getCachedAttachmentColumns();
    if (attachmentColumns?.size && await this._granularAccess.needAttachmentControl(docSession)) {
      const attIds = gatherAttachmentIds(attachmentColumns, data!);
      if (attIds.size > 0) {
        attachments = this.docData!.getMetaTable("_grist_Attachments")
          .getBulkAddRecord([...attIds]);
      }
    }

    this._log.debug(docSession, "fetchQuery -> %d rows, cols: %s",
      data![2].length, Object.keys(data![3]).join(", "));
    return { tableData: data!, ...(attachments && { attachments }) };
  }

  /**
   * Fetches the generated Python code.
   * @returns {Promise} Promise for a string representing the generated Python code.
   */
  public async fetchPythonCode(docSession: OptDocSession): Promise<string> {
    // Permit code view if user can read everything, or can download/copy (perhaps
    // via an exceptional permission for sample documents)
    if (!(await this._granularAccess.canReadEverything(docSession) ||
      await this.canDownload(docSession))) {
      throw new ApiError("Cannot view code, it may contain private material", 403);
    }
    await this.waitForInitialization();
    return this._pyCall("fetch_table_schema");
  }

  /**
   * Makes a query (documented elsewhere) and subscribes to it, so that the client receives
   * docActions that affect this query's results.
   */
  public async useQuerySet(docSession: OptDocSession, query: ServerQuery): Promise<QueryResult> {
    // TODO implement subscribing to the query.
    // - Convert tableId+colIds to TableData/ColData references
    // - Return a unique identifier for unsubscribing
    // - Each call can create its own object, return own identifier.
    // - Subscription should not be affected by renames (so don't hold on to query/tableId/colIds)
    // - Table/column deletion should make subscription inactive, and unsubscribing an inactive
    //   subscription should not produce an error.
    const tableFetchResult = await this.fetchQuery(docSession, query);
    return { querySubId: 0, ...tableFetchResult };
  }

  /**
   * Removes all subscriptions to the given query from this client, so that it stops receiving
   * docActions relevant only to this query.
   */
  public async disposeQuerySet(docSession: DocSession, querySubId: number): Promise<void> {
    // TODO To-be-implemented
  }

  /**
   * Returns the most likely target column in the document for the given column.
   * @param {Array} values: An array of values to search for in columns in the document.
   * @param {Number} n: Number of results to return.
   * @param {String} optTableId: If a valid tableId, search only that table.
   * @returns {Promise} Promise for an array of colRefs describing matching columns ordered from
   *  best to worst. Match quality is determined by searching only a sample of column data.
   *  See engine.py find_col_from_values for implementation.
   */
  public async findColFromValues(docSession: DocSession, values: any[], n: number,
    optTableId?: string): Promise<number[]> {
    // This could leak information about private tables, so check for permission.
    if (!await this._granularAccess.canScanData(docSession)) { return []; }
    this._log.debug(docSession, "findColFromValues(%s, %s)", values, n);
    await this.waitForInitialization();
    return this._pyCall("find_col_from_values", values, n, optTableId);
  }

  /**
   * Returns table metadata for all tables in the document.
   *
   * @returns {Promise<TableMetadata[]>} Records containing metadata for all tables.
   */
  public async getTables(
    docSession: OptDocSession,
    expand: ExpandTableOption[] = [],
    includeHidden = false): Promise<TableMetadata[]> {
    const metaTables = await this.fetchMetaTables(docSession);
    const [, , tableRefs, tableData] = metaTables._grist_Tables;

    const includeColumns = expand.includes("column");
    const rowCounts = expand.includes("rowCount") ? this.getDocUsageSummary().rowCount : undefined;

    // tableId is pulled out of fields and used as the root id
    const fieldNames = without(Object.keys(tableData), "tableId");

    const tables: TableMetadata[] = [];
    (tableData.tableId as string[]).forEach((id, index) => {
      if (!id) {
        return;
      }
      const tableRef = tableRefs[index];
      const table: TableMetadata = { id, fields: { tableRef } };
      for (const key of fieldNames) {
        table.fields[key] = tableData[key][index];
      }
      if (includeColumns) {
        table.columns = this._colMetadataRecords(metaTables, tableRef, includeHidden);
      }
      tables.push(table);
    });
    if (typeof rowCounts === "object") {
      // A count covers the whole table, so it would leak rows hidden by access rules.
      const readsEverything = await this._granularAccess.canReadEverything(docSession);
      for (const table of tables) {
        if (readsEverything ||
          (await this._granularAccess.getTableAccess(docSession, table.id)).perms.read === "allow") {
          table.rowCount = rowCounts[table.fields.tableRef] ?? 0;
        }
      }
    }
    return tables;
  }

  /**
   * Returns column metadata for all visible columns from `tableId`.
   *
   * @param {string} tableId Table to retrieve column metadata for.
   * @returns {Promise<ColumnMetadata[]>} Records containing metadata about the visible columns
   * from `tableId`.
   */
  public async getTableCols(
    docSession: OptDocSession,
    tableId: string,
    includeHidden = false): Promise<ColumnMetadata[]> {
    const metaTables = await this.fetchMetaTables(docSession);
    if (tableId.startsWith("_grist_")) {
      throw new Error("getTableCols not available for meta tables");
    }
    const tableRef = tableIdToRef(metaTables, tableId);
    return this._colMetadataRecords(metaTables, tableRef, includeHidden);
  }

  /**
   * Returns error message (traceback) for one invalid formula cell.
   * @param {String} tableId - Table name
   * @param {String} colId - Column name
   * @param {Integer} rowId - Row number
   * @returns {Promise} Promise for a error message
   */
  public async getFormulaError(docSession: OptDocSession, tableId: string, colId: string,
    rowId: number): Promise<CellValue> {
    // Throw an error if the user doesn't have access to read this cell.
    await this._granularAccess.getCellValue(docSession, { tableId, colId, rowId });

    this._log.debug(docSession, "getFormulaError(%s, %s, %s)", tableId, colId, rowId);
    await this.waitForInitialization();
    const onDemand = this._onDemandActions.isOnDemand(tableId);
    if (onDemand) {
      // It's safe to use this.docData after waitForInitialization().
      return getFormulaErrorForExpandQuery(this.docData!, tableId, colId);
    }
    return this._pyCall("get_formula_error", tableId, colId, rowId);
  }

  /**
   * Evaluates ad-hoc formulas for existing rows. Formulas can read across the document, so this
   * is restricted to owners or editors without access-rule restrictions.
   */
  public async evaluateFormulas(
    docSession: OptDocSession,
    tableId: string,
    rowIds: number[],
    formulas: { [name: string]: string },
  ): Promise<TableColValues> {
    const access = await this._granularAccess.getNominalAccess(docSession);
    if (!roles.canEdit(access) || await this._granularAccess.hasNuancedAccess(docSession)) {
      throw new ErrorWithCode(
        "ACL_DENY", "Only owners or editors with unrestricted access can evaluate formulas");
    }
    await this.waitForInitialization();
    const tableData = await this._pyCall("evaluate_formulas", tableId, rowIds, formulas);
    return fromTableDataAction(tableData);
  }

  /**
   * Applies an array of user actions received from a browser client.
   *
   * @param {Object} docSession: The client session originating this action.
   * @param {Array} action: The user action to apply, e.g. ["UpdateRecord", tableId, rowId, etc].
   * @param {Object} options: See _applyUserActions for documentation
   * @returns {Promise:Array[Object]} Promise that's resolved when action is applied successfully.
   *                                          The array includes the retValue objects for each
   *                                          actionGroup.
   */
  @insightLogDecorate("ActiveDoc")
  public async applyUserActions(docSession: OptDocSession, actions: UserAction[],
    unsanitizedOptions?: ApplyUAOptions): Promise<ApplyUAResult> {
    const options = sanitizeApplyUAOptions(unsanitizedOptions);
    return this._applyUserActionsWithExtendedOptions(docSession, actions, options);
  }

  /**
   * Apply webhook-management actions (writes to _grist_Triggers). The `webhook` option waives the
   * schema-edit check for these writes (see GranularAccess), so webhooks can be managed with the
   * doc:webhooks scope rather than doc.schema:write.
   *
   * This does not authorize the request; the caller must do that at the route: owner access, or a
   * valid unsubscribe key on the deprecated unsubscribe route. OAuth callers also need the
   * doc:webhooks scope.
   */
  public async applyWebhookActions(docSession: OptDocSession, actions: UserAction[]): Promise<ApplyUAResult> {
    // The `webhook` option only relaxes access for _grist_Triggers, so refuse anything else here
    // rather than trusting callers to pass only trigger actions.
    if (!actions.every(action => action[1] === "_grist_Triggers")) {
      throw new Error("applyWebhookActions only accepts actions on _grist_Triggers");
    }
    return this._applyUserActionsWithExtendedOptions(docSession, actions, { webhook: true });
  }

  /**
   * A variant of applyUserActions where actions are passed in by ids (actionNum, actionHash)
   * rather than by value.
   *
   * @param docSession: The client session originating this action.
   * @param actionNums: The user actions to do/undo, by actionNum.
   * @param actionHashes: actionHash checksums for each listed actionNum.
   * @param undo: Whether the actions are to be undone.
   * @param options: As for applyUserActions.
   * @returns Promise of retValues, see applyUserActions.
   */
  @insightLogDecorate("ActiveDoc")
  public async applyUserActionsById(docSession: OptDocSession,
    actionNums: number[],
    actionHashes: string[],
    undo: boolean,
    unsanitizedOptions?: ApplyUAOptions): Promise<ApplyUAResult> {
    const options = sanitizeApplyUAOptions(unsanitizedOptions);
    const actionBundles = await this._actionHistory.getActions(actionNums);
    let fromOwnHistory: boolean = true;
    let oldestSource: number = Date.now();
    for (const [index, bundle] of actionBundles.entries()) {
      const actionNum = actionNums[index];
      const actionHash = actionHashes[index];
      if (!bundle) { throw new Error(`Could not find actionNum ${actionNum}`); }
      const info = bundle.info[1];
      const bundleEmail = info.user || "";
      const sessionEmail = docSession.normalizedEmail || "";
      if (sessionEmail !== normalizeEmail(bundleEmail)) {
        fromOwnHistory = false;
      }
      if (info.time && info.time < oldestSource) {
        oldestSource = info.time;
      }
      if (actionHash !== bundle.actionHash) {
        throw new Error(`Hash mismatch for actionNum ${actionNum}: ` +
          `expected ${actionHash} but got ${bundle.actionHash}`);
      }
    }
    let actions: UserAction[];
    if (undo) {
      actions = [["ApplyUndoActions", flatten(actionBundles.map(a => a!.undo))]];
    } else {
      actions = flatten(actionBundles.map(a => a!.userActions));
    }
    // Granular access control implemented ultimately in _applyUserActions.
    // It could be that error cases and timing etc leak some info prior to this
    // point.
    // Undos are best effort now by default.
    return this._applyUserActionsWithExtendedOptions(
      docSession, actions, { bestEffort: undo,
        oldestSource,
        fromOwnHistory, ...(options || {}) });
  }

  /**
   * Called by Sharing class for every LocalActionBundle (of our own actions) that gets applied.
   */
  public async processActionBundle(localActionBundle: LocalActionBundle): Promise<void> {
    const docData = this.docData;
    if (!docData) { return; }  // Happens on doc creation while processing InitNewDoc action.
    localActionBundle.stored.forEach(da => docData.receiveAction(da[1]));
    localActionBundle.calc.forEach(da => docData.receiveAction(da[1]));
    const docActions = getEnvContent(localActionBundle.stored);
    if (docActions.some(docAction => this._onDemandActions.isSchemaAction(docAction))) {
      const indexes = this._onDemandActions.getDesiredIndexes();
      await this.docStorage.updateIndexes(indexes);
      // TODO: should probably add indexes for user attribute tables.
    }
    if (docActions.some(docAction => isSchemaAction(docAction))) {
      this._attachmentColumns = undefined;
    }
  }

  /**
   * Used by tests to force an update indexes.  We don't otherwise update indexes until
   * there is a schema change.
   */
  public async testUpdateIndexes() {
    const indexes = this._onDemandActions.getDesiredIndexes();
    await this.docStorage.updateIndexes(indexes);
  }

  public async renameDocTo(docSession: OptDocSession, newName: string): Promise<void> {
    this._log.debug(docSession, "renameDoc", newName);
    await this.docStorage.renameDocTo(newName);
    this._docName = newName;
  }

  /**
   *  Initiates user actions bandling for undo.
   */
  public startBundleUserActions(docSession: OptDocSession) {
    if (!docSession.shouldBundleActions) {
      docSession.shouldBundleActions = true;
      docSession.linkId = 0;
    }
  }

  /**
   *  Stops user actions bandling for undo.
   */
  public stopBundleUserActions(docSession: OptDocSession) {
    docSession.shouldBundleActions = false;
    docSession.linkId = 0;
  }

  public async autocomplete(
    docSession: DocSession,
    txt: string,
    tableId: string,
    columnId: string,
    rowId: UIRowId | null,
  ): Promise<ISuggestionWithValue[]> {
    // Autocompletion can leak names of tables and columns.
    if (!await this._granularAccess.canScanData(docSession)) { return []; }
    await this.waitForInitialization();
    const user = await this._granularAccess.getCachedUser(docSession);
    return this._pyCall("autocomplete", txt, tableId, columnId, rowId, user.toJSON());
  }

  /**
   * Callback to generate a prompt containing schema info for assistance.
   */
  public async assistanceSchemaPromptV1(
    docSession: OptDocSession,
    context: AssistanceSchemaPromptV1Context,
  ): Promise<string> {
    // Making a prompt leaks names of tables and columns etc.
    if (!await this._granularAccess.canScanData(docSession)) {
      throw new Error("Permission denied");
    }

    return await this._pyCall(
      "get_formula_prompt",
      context.tableId,
      context.colId,
      context.includeAllTables ?? true,
      context.includeLookups ?? true,
    );
  }

  /**
   * Callback to make a data-engine formula tweak for assistance.
   *
   * Only used by version 1 of the AI assistant.
   */
  public assistanceFormulaTweak(txt: string): Promise<string> {
    return this._pyCall("convert_formula_completion", txt);
  }

  /**
   * Callback to compute an existing formula and return the result along with recorded values
   * of (possibly nested) attributes of `rec`.
   * Used by AI assistance to fix an incorrect formula.
   *
   * Only used by version 1 of the AI assistant.
   */
  public async assistanceEvaluateFormula(
    docSession: OptDocSession,
    options: AssistanceContextV1,
  ): Promise<AssistanceFormulaEvaluationResult> {
    if (!options.evaluateCurrentFormula) {
      throw new Error("evaluateCurrentFormula must be true");
    }
    // The result includes values of the cells the formula reads.
    if (!await this._granularAccess.canScanData(docSession)) {
      throw new ApiError("Cannot evaluate formula without full read access", 403);
    }
    return this._pyCall("evaluate_formula", options.tableId, options.colId, options.rowId);
  }

  public fetchURL(docSession: DocSession, url: string, options?: FetchUrlOptions): Promise<UploadResult> {
    if (docSession.identifiedUser?.anonymous) {
      throw new ApiError("Sign in to import from a URL", 401);
    }
    if (this._isUntrustedRequestBehaviorSet === undefined) {
      this._isUntrustedRequestBehaviorSet = isUntrustedRequestBehaviorSet();
    }
    if (!this._isUntrustedRequestBehaviorSet) {
      throw new Error("Cannot use fetchURL without explicit proxy configuration");
    }
    return fetchURL(url, this.makeAccessId(docSession.userId), options);
  }

  public async forwardPluginRpc(docSession: DocSession, pluginId: string, msg: IMessage): Promise<any> {
    if (await this._granularAccess.hasNuancedAccess(docSession)) {
      throw new Error("cannot confirm access to plugin");
    }
    if (!this.docPluginManager) { throw new Error("no plugin manager available"); }
    const pluginRpc = this.docPluginManager.plugins[pluginId].rpc;
    switch (msg.mtype) {
      case MsgType.RpcCall: return pluginRpc.forwardCall(msg);
      case MsgType.Custom: return pluginRpc.forwardMessage(msg);
    }
    throw new Error(`Invalid message type for forwardPluginRpc: ${msg.mtype}`);
  }

  /**
   * Reload documents plugins.
   */
  public async reloadPlugins(docSession: DocSession) {
    // refresh the list plugins found on the system
    if (!this._docManager.pluginManager || !this.docPluginManager) { return; }
    await this._docManager.pluginManager.reloadPlugins();
    const plugins = this._docManager.pluginManager.getPlugins();
    // reload found plugins
    await this.docPluginManager.reload(plugins);
  }

  /**
   * Immediately close the document and data engine, to be reloaded from scratch, and cause all
   * browser clients to reopen it.
   */
  public async reloadDoc(docSession?: DocSession) {
    this._log.info(docSession || null, "ActiveDoc.reloadDoc starting shutdown");
    this._docManager.restoreTimingOn(this.docName, this.isTimingOn);
    return this.shutdown();
  }

  public isOwner(docSession: OptDocSession): Promise<boolean> {
    return this._granularAccess.isOwner(docSession);
  }

  /**
   * Fork the current document.
   *
   * TODO: reconcile the two ways there are now of preparing a fork.
   */
  public async fork(docSession: OptDocSession): Promise<ForkResult> {
    const dbManager = this._getHomeDbManagerOrFail();
    const user = docSession.fullUser;
    if (user?.anonymous && !getAnonPlaygroundEnabled()) {
      throw new ApiError("Anonymous document creation is disabled", 401);
    }
    // For now, fork only if user can read everything (or is owner).
    // TODO: allow forks with partial content.
    if (!user || !await this.canDownload(docSession)) {
      throw new ApiError("Insufficient access to document to copy it entirely", 403);
    }
    // Forking creates a document, and is refused while this one is held read-only. The check
    // is here because the internal create-fork request carries a permit, which is not refused.
    this._assertNotHeldReadOnly(docSession);
    const userId = user.id;
    const isAnonymous = this._docManager.isAnonymous(userId);

    // Get fresh document metadata (the cached metadata doesn't include the urlId).
    const reqOrScope = docSession.authorizer?.getAuthKey() || docSession.req;
    if (!reqOrScope) { throw new Error("Document not found"); }
    const doc = await dbManager.getDoc(reqOrScope);

    // Don't allow creating forks of forks (for now).
    if (doc.trunkId) { throw new ApiError("Cannot fork a document that's already a fork", 400); }

    const trunkDocId = doc.id;
    const trunkUrlId = doc.urlId || doc.id;
    await this.flushDoc();  // Make sure fork won't be too out of date.
    const forkIds = makeForkIds({ userId, isAnonymous, trunkDocId, trunkUrlId });

    // To actually create the fork, we call an endpoint.  This is so the fork
    // can be associated with an arbitrary doc worker, rather than tied to the
    // same worker as the trunk.  We use a Permit for authorization.
    const permitStore = this._server.getPermitStore();
    const permitKey = await permitStore.setPermit({ docId: forkIds.docId,
      otherDocId: this.docName });
    try {
      const url = await this._server.getHomeUrlByDocId(
        forkIds.docId,
        `/api/docs/${forkIds.docId}/create-fork`,
      );
      const resp = await fetch(url, {
        method: "POST",
        body: JSON.stringify({ srcDocId: this.docName }),
        headers: {
          "Permit": permitKey,
          "Content-Type": "application/json",
        },
      });
      if (resp.status !== 200) {
        throw new ApiError(resp.statusText, resp.status);
      }

      await dbManager.forkDoc(userId, doc, forkIds.forkId);
      this._logForkDocumentEvents(docSession, { document: doc, fork: forkIds });
    } finally {
      await permitStore.removePermit(permitKey);
    }

    return forkIds;
  }

  public async getAccessToken(docSession: OptDocSession, options: AccessTokenOptions): Promise<AccessTokenResult> {
    const tokens = this._server.getAccessTokens();
    const userId = docSession.userId;
    const docId = this.docName;
    const access = getDocSessionAccess(docSession);
    // If we happen to be using a "readOnly" connection, max out at "readOnly"
    // even if user could do more.
    if (roles.getStrongestRole("viewers", access) === "viewers") {
      options.readOnly = true;
    }
    // Return a token that can be used to authorize as the given user.
    if (!userId) { throw new Error("creating access token requires a user"); }
    const token = await tokens.sign({
      readOnly: options.readOnly,
      route: options.route,
      userId,  // definitely do not want userId overridable by options.
      docId,   // likewise for docId.
    });
    const ttlMsecs = tokens.getNominalTTLInMsec();
    const baseUrl = this._options?.docApiUrl;
    if (!baseUrl) { throw new Error("cannot create token without URLs"); }
    return {
      token,
      baseUrl,
      ttlMsecs,
    };
  }

  /**
   * Check if an ACL formula is valid. If not, will throw an error with an explanation.
   */
  public async checkAclFormula(docSession: OptDocSession, text: string): Promise<PredicateFormulaProperties> {
    // Checks can leak names of tables and columns.
    if (await this._granularAccess.hasNuancedAccess(docSession)) { return {}; }
    await this.waitForInitialization();
    try {
      const parsedAclFormula = await this._pyCall("parse_predicate_formula", text);
      compilePredicateFormula(parsedAclFormula);
      // Note that the validity of attributes, and of tables and columns mentioned in resources
      // and userAttribute rules are checked at a different point, in findRuleProblems() called
      // from getAclResources().
      return getPredicateFormulaProperties(parsedAclFormula);
    } catch (e) {
      e.message = e.message?.replace("[Sandbox] ", "");
      throw e;
    }
  }

  /**
   * Returns the full set of tableIds, with basic metadata for each table. This is intended
   * for editing ACLs. It is only available to users who can edit ACLs, and lists all resources
   * regardless of rules that may block access to them.
   *
   * Also returns information about resources mentioned in rules that no longer
   * exist.
   */
  public async getAclResources(docSession: DocSession): Promise<AclResources> {
    if (!this.docData || !await this._granularAccess.hasAccessRulesPermission(docSession)) {
      throw new Error("Cannot list ACL resources");
    }
    const result: { [tableId: string]: AclTableDescription } = {};
    const tables = this.docData.getMetaTable("_grist_Tables");
    const sections = this.docData.getMetaTable("_grist_Views_section");
    const columns = this.docData.getMetaTable("_grist_Tables_column");
    for (const table of tables.getRecords()) {
      const sourceTable = table.summarySourceTable ? tables.getRecord(table.summarySourceTable)! : table;
      const rawSection = sections.getRecord(sourceTable.rawViewSectionRef)!;
      result[table.tableId] = {
        title: rawSection.title || sourceTable.tableId,
        colIds: ["id"],
        groupByColLabels: table.summarySourceTable ? [] : null,
      };
    }
    for (const col of columns.getRecords()) {
      const tableId = tables.getValue(col.parentId, "tableId")!;
      result[tableId].colIds.push(col.colId);
      if (col.summarySourceCol) {
        const sourceCol = columns.getRecord(col.summarySourceCol)!;
        result[tableId].groupByColLabels!.push(sourceCol.label);
      }
    }
    const ruleCollection = new ACLRuleCollection();
    await ruleCollection.update(this.docData, { log });
    const problems = ruleCollection.findRuleProblems(this.docData);
    return { tables: result, problems };
  }

  /**
   * Get users that are worth proposing to "View As" for access control purposes.
   * User are drawn from the following sources:
   *   - Users document is shared with.
   *   - Users mentioned in user attribute tables keyed by email address.
   *   - Some predefined example users.
   *
   * The users the document is shared with are only available if the
   * user is an owner of the document (or, in a fork, an owner of the
   * trunk document). For viewers or editors, only the user calling
   * the method will be included as users the document is shared with.
   *
   * Users mentioned in user attribute tables will be available to any user with
   * the right to view access rules.
   *
   * Example users are always included.
   */
  public async getUsersForViewAs(docSession: OptDocSession): Promise<PermissionDataWithExtraUsers> {
    // Make sure we have rights to view access rules.
    if (!await this._granularAccess.hasAccessRulesPermission(docSession)) {
      throw new Error("Cannot list ACL users");
    }

    // Prepare a stub for the collected results.
    const result: PermissionDataWithExtraUsers = {
      users: [],
      attributeTableUsers: [],
      exampleUsers: [],
    };
    const isShared = new Set<string>();

    const userId = getDocSessionUserId(docSession);
    if (!userId) { throw new Error("Cannot determine user"); }

    const parsed = parseUrlId(this.docName);
    const db = this.getHomeDbManager();

    // If this is not a temporary document (i.e. created by anonymous user).
    if (parsed.trunkId !== NEW_DOCUMENT_CODE) {
      // Collect users the document is shared with.
      if (db) {
        const access = db.unwrapQueryResult(
          await db.getDocAccess({ userId, urlId: this.docName }, {
            flatten: true, excludeUsersWithoutAccess: true,
          }));
        result.users = access.users;
        result.users.forEach(user => isShared.add(normalizeEmail(user.email)));
      }
    }

    // Collect users from user attribute tables. Omit duplicates with users the document is
    // shared with.
    const usersFromUserAttributes = await this._granularAccess.collectViewAsUsersFromUserAttributeTables();
    for (const user of usersFromUserAttributes) {
      if (!user.email) { continue; }
      const email = normalizeEmail(user.email);
      if (!isShared.has(email)) {
        result.attributeTableUsers.push({ email: user.email, name: user.name || "",
          id: 0, access: user.access === undefined ? "editors" : user.access });
      }
    }

    // Add some example users.
    result.exampleUsers = this._granularAccess.getExampleViewAsUsers();

    // If there are example users with no access, use the public access level.
    const publicUsers = result.exampleUsers.filter(u => !u.access);
    if (publicUsers.length && db) {
      const docAuth = await db.getDocAuthCached({
        urlId: this.docName,
        userId: db.getAnonymousUserId(),
      });
      publicUsers.forEach(u => u.access = docAuth.access);
    }

    return result;
  }

  public getGristDocAPI(): GristDocAPI {
    if (!this.docPluginManager) { throw new Error("no plugin manager available"); }
    return this.docPluginManager.gristDocAPI;
  }

  // Get recent actions in ActionGroup format with summaries included.
  public async getActionSummaries(docSession: OptDocSession): Promise<GetActionSummariesResult> {
    return this.getRecentActions(docSession, true);
  }

  /**
   * Applies normal actions to the data engine while processing onDemand actions separately.
   * Should only be called by a Sharing object, with this._modificationLock held, since the
   * actions may need to be rolled back if final access control checks fail.
   */
  public async applyActionsToDataEngine(
    docSession: OptDocSession | null,
    userActions: UserAction[],
  ): Promise<SandboxActionBundle> {
    const [normalActions, onDemandActions] = this._onDemandActions.splitByStorage(userActions);

    let sandboxActionBundle: SandboxActionBundle;
    if (normalActions.length > 0) {
      // For all but the special 'Calculate' action, we wait for full initialization.
      if (normalActions[0][0] !== "Calculate") {
        await this.waitForInitialization();
      }
      const user = docSession ? await this._granularAccess.getCachedUser(docSession) : undefined;
      sandboxActionBundle = await this._rawPyCall("apply_user_actions", normalActions, user?.toJSON());
      sandboxActionBundle.numBytes = this._lastPyCallResponseSize;
      const { requests } = sandboxActionBundle;
      if (requests) {
        this._requests.handleRequestsBatchFromUserActions(requests).catch(e => console.error(e));
      }
      await this._reportDataEngineMemoryThrottled?.();
    } else {
      // Create default SandboxActionBundle to use if the data engine is not called.
      sandboxActionBundle = createEmptySandboxActionBundle();
    }

    if (onDemandActions.length > 0) {
      const allIndex = findOrAddAllEnvelope(sandboxActionBundle.envelopes);
      await this.docStorage.execTransaction(async () => {
        for (const action of onDemandActions) {
          const { stored, undo, retValues } = await this._onDemandActions.processUserAction(action);
          // Note: onDemand stored/undo actions are arbitrarily processed/added after normal actions
          // and do not support access control.
          sandboxActionBundle.stored.push(...stored.map(a => [allIndex, a] as [number, DocAction]));
          sandboxActionBundle.direct.push(...stored.map(a => [allIndex, true] as [number, boolean]));
          sandboxActionBundle.undo.push(...undo.map(a => [allIndex, a] as [number, DocAction]));
          sandboxActionBundle.retValues.push(retValues);
        }
      });
      // The engine's undoOwner covers only the entries it produced, not the on-demand ones
      // appended above. Drop it, so the summarizer falls back to inferring the grouping.
      delete sandboxActionBundle.undoOwner;
    }

    return sandboxActionBundle;
  }

  /**
   * Check which attachments in the _grist_Attachments metadata are actually used,
   * i.e. referenced by some cell in an Attachments type column.
   * Set timeDeleted to the current time on newly unused attachments,
   * 'soft deleting' them so that they get cleaned up automatically from _gristsys_Files after
   * enough time has passed. Set timeDeleted to null on used attachments that were previously soft
   * deleted, so that undo can 'undelete' attachments. Returns true if any changes were made, i.e.
   * some row(s) of _grist_Attachments were updated.
   */
  public async updateUsedAttachmentsIfNeeded() {
    const changes = await this.docStorage.scanAttachmentsForUsageChanges();
    if (!changes.length) {
      return false;
    }
    const rowIds = changes.map(r => r.id);
    const now = Date.now() / 1000;
    const timeDeleted = changes.map(r => r.used ? null : now);
    const action: BulkUpdateRecord = ["BulkUpdateRecord", "_grist_Attachments", rowIds, { timeDeleted }];
    // Don't use applyUserActions which may block the update action in delete-only mode
    await this._applyUserActionsAsSystem([action]);
    return true;
  }

  /**
   * Delete unused attachments from _grist_Attachments and gristsys_Files.
   * @param expiredOnly: if true, only delete attachments that were soft-deleted sufficiently long
   *   ago.
   * @param options.syncUsageToDatabase: if true, schedule an update to the usage column of the
   *   docs table, if any unused attachments were soft-deleted. defaults to true.
   * @param options.broadcastUsageToClients: if true, broadcast updated doc usage to all clients,
   *   if
   * any unused attachments were soft-deleted. defaults to true.
   */
  public async removeUnusedAttachments(expiredOnly: boolean, options?: UpdateUsageOptions) {
    const hadChanges = await this.updateUsedAttachmentsIfNeeded();
    if (hadChanges) {
      await this._updateAttachmentsSize(options);
    }
    const rowIds = await this.docStorage.getSoftDeletedAttachmentIds(expiredOnly);
    if (rowIds.length) {
      const action: BulkRemoveRecord = ["BulkRemoveRecord", "_grist_Attachments", rowIds];
      await this.applyUserActions(makeExceptionalDocSession("system"), [action]);
    }
    try {
      await this.docStorage.removeUnusedAttachments();
    } catch (e) {
      // If document doesn't have _gristsys_Files, don't worry about it;
      // if this is an error it will have already been reported, and the
      // document can be in this state when updating initial SQL code after
      // a schema change.
      if (!String(e).match(/no such table: _gristsys_Files/)) {
        throw e;
      }
    }
  }

  // Needed for test/server/migrations.js tests
  public async testGetVersionFromDataEngine() {
    return this._pyCall("get_version");
  }

  // Needed for test/server/lib/HostedStorageManager.ts tests
  public async testKeepOpen() {
    this._inactivityTimer.ping();
  }

  public async getSnapshots(docSession: OptDocSession, skipMetadataCache?: boolean): Promise<DocSnapshots> {
    if (await this._granularAccess.hasNuancedAccess(docSession)) {
      throw new Error("cannot confirm access to snapshots because of access rules");
    }
    return this._docManager.storageManager.getSnapshots(this.docName, skipMetadataCache);
  }

  public async removeSnapshots(docSession: OptDocSession, snapshotIds: string[]): Promise<void> {
    if (!await this.isOwner(docSession)) {
      throw new Error("cannot remove snapshots, access denied");
    }
    this._assertNotHeldReadOnly(docSession);
    return this._docManager.storageManager.removeSnapshots(this.docName, snapshotIds);
  }

  public async deleteActions(docSession: OptDocSession, keepN: number): Promise<void> {
    if (!await this.isOwner(docSession)) {
      throw new Error("cannot delete actions, access denied");
    }
    this._assertNotHeldReadOnly(docSession);
    await this._actionHistory.deleteActions(keepN);
  }

  /**
   * Make sure the current version of the document has been pushed to persistent
   * storage.
   */
  public async flushDoc(): Promise<void> {
    return this._docManager.storageManager.flushDoc(this.docName);
  }

  public makeAccessId(userId: number | null): string | null {
    return this._docManager.makeAccessId(userId);
  }

  /**
   * Apply actions that have already occurred in the data engine to the
   * database also.
   */
  public async applyStoredActionsToDocStorage(docActions: DocAction[]): Promise<void> {
    // When "gristifying" an sqlite database, we may take create tables and
    // columns in the data engine that already exist in the sqlite database.
    // During that process, _onlyAllowMetaDataActionsOnDb will be turned on,
    // and we silently swallow any non-metadata actions.
    if (this._onlyAllowMetaDataActionsOnDb) {
      docActions = docActions.filter(a => getTableId(a).startsWith("_grist"));
    }
    await this.docStorage.applyStoredActions(docActions);
  }

  // Set a flag that controls whether user data can be changed in the database,
  // or only grist-managed tables (those whose names start with _grist)
  public onlyAllowMetaDataActionsOnDb(flag: boolean) {
    this._onlyAllowMetaDataActionsOnDb = flag;
  }

  /**
   * Called by Sharing manager when working on modifying the document.
   * Called when DocActions have been produced from UserActions, but
   * before those DocActions have been applied to the DB. GranularAccessBundle
   * methods can confirm that those DocActions are legal according to any
   * granular access rules.
   */
  public getGranularAccessForBundle(docSession: OptDocSession, docActions: DocAction[], undo: DocAction[],
    userActions: UserAction[], isDirect: boolean[],
    options: ApplyUAOptions | null): GranularAccessForBundle {
    this._granularAccess.getGranularAccessForBundle(docSession, docActions, undo, userActions, isDirect, options);
    return this._granularAccess;
  }

  public async updateRowCount(rowCount: RowCounts, docSession: OptDocSession | null) {
    // Up-to-date row counts are included in every DocUserAction, so we can skip broadcasting here.
    await this._updateDocUsage({ rowCount }, { broadcastUsageToClients: false });
    await this._checkDataLimitRatio(docSession);

    // Calculating data size is potentially expensive, so skip calculating it unless the
    // user is currently being warned specifically about approaching or exceeding the data
    // size limit, but not the row count limit; we don't need to warn about both limits at
    // the same time.
    if (
      this.dataSizeLimitRatio > APPROACHING_LIMIT_RATIO && this.rowLimitRatio <= APPROACHING_LIMIT_RATIO ||
      this.dataSizeLimitRatio > 1.0 && this.rowLimitRatio <= 1.0
    ) {
      await this._checkDataSizeLimitRatio(docSession);
    }
  }

  /**
   * Clears all outgoing webhook requests queued for this document.
   */
  public async clearWebhookQueue() {
    await this._webhookQueue.clearWebhookQueue();
  }

  public async clearSingleWebhookQueue(webhookId: string) {
    await this._webhookQueue.clearSingleWebhookQueue(webhookId);
  }

  /**
   * Returns the list of outgoing webhook for a table in this document.
   */
  public async webhooksSummary() {
    return this._webhookQueue.summary();
  }

  /**
   * Send a message to clients connected to the document that something
   * webhook-related has happened (a change in configuration, a delivery,
   * or an error). It passes information about the type of event (currently data being updated in
   * some way or an OverflowError, i.e., too many events waiting to be sent). More data may be
   * added when necessary.
   */
  public async sendWebhookNotification(type: WebhookMessageType = WebhookMessageType.Update) {
    await this.docClients.broadcastDocMessage(null, "docChatter", {
      webhooks: { type },
    });
  }

  /**
   * Sends a message to clients connected to the document that the attachments' transfer
   * job has started or finished. It is also sent when the attachment store is changed
   * through the API (as it also includes information about attachments' location).
   */
  public async sendAttachmentTransferStatusNotification(attachmentTransfer: AttachmentTransferStatus) {
    await this.docClients.broadcastDocMessage(null, "docChatter", {
      attachmentTransfer,
    });
  }

  public async sendTimingsNotification() {
    await this.docClients.broadcastDocMessage(null, "docChatter", {
      timing: {
        status: this.isTimingOn ? "active" : "disabled",
      },
    });
  }

  /**
   * Sends a step of an in-progress assistance request to the client that made the request. Does
   * nothing if the request didn't come from a client (e.g. if it was made via the REST API).
   */
  public async sendAssistanceTraceNotification(docSession: OptDocSession, event: AssistanceTraceEvent) {
    if (!(docSession instanceof DocSession)) { return; }

    // Deltas could overflow a disconnected client's queue of missed messages.
    if (event.type === "text-delta" && !docSession.client.isConnected()) { return; }

    await docSession.client.sendMessageOrInterrupt({
      type: "docChatter",
      docFD: docSession.fd,
      data: { assistant: event },
    });
  }

  public logAuditEvent<Action extends AuditEventAction>(
    requestOrSession: RequestOrSession,
    properties: AuditEventProperties<Action>,
  ) {
    this._server
      .getAuditLogger()
      .logEvent(
        requestOrSession,
        merge(this._getAuditEventProperties<Action>(), properties),
      );
  }

  public logTelemetryEvent(
    docSession: OptDocSession | null,
    event: TelemetryEvent,
    metadata?: TelemetryMetadataByLevel,
  ) {
    this._server.getTelemetry().logEvent(docSession, event, merge(
      this._getTelemetryMeta(docSession),
      metadata,
    ));
  }

  public getSyncs(): (SyncRecord & { id: number })[] {
    const docData = this.docData;
    if (!docData) {
      throw new Error("Cannot read syncs: document is not loaded");
    }
    const syncsTable = docData.getMetaTable("_grist_Syncs");
    // Defensive against this code running duration weird situations (earlier docs, migrations)
    if (!syncsTable) {
      this._log.warn(null, "Unable to fetch syncs from the document: table _grist_Syncs is not loaded");
      return [];
    }
    return docData.getMetaTable("_grist_Syncs").getRecords().map(row => ({
      id: row.id,
      syncId: row.syncId,
      // A user can edit these columns, so treat unparseable JSON as an empty object rather
      // than letting it throw out of a read.
      options: {
        sourceTableIds: [],
        ...safeJsonParse(row.options, {}),
      },
      status: {
        lastSyncSourceHash: null,
        lastSyncedAtMs: null,
        ...safeJsonParse(row.status, {}),
      },
    }));
  }

  /**
   * Make sure the shares listed for the doc in the home db and the
   * shares listed within the doc itself are in sync. If skipIfNoShares
   * is set, we skip checking the home db if there are no shares listed
   * within the doc, as a small optimization.
   */
  public async syncShares(docSession: OptDocSession, options: {
    skipIfNoShares?: boolean,
  } = {}) {
    const metaTables = await this.fetchMetaTables(docSession);
    const shares = metaTables._grist_Shares;
    const ids = shares[2];
    const vals = shares[3];
    const goodShares = ids.map((id, idx) => {
      return {
        id,
        linkId: String(vals.linkId[idx]),
        options: String(vals.options[idx]),
      };
    });
    if (goodShares.length > 0 || !options.skipIfNoShares) {
      await this._getHomeDbManagerOrFail().syncShares(this.docName, goodShares);
    }
    return goodShares;
  }

  /**
   * Sends the document's sync statuses to the home database for updates and pruning.
   * Does not throw on failure to update the home db: runs on a best-effort basis so
   * a failure to update the home db doesn't break a whole sync run.
   */
  public async syncSyncs(docSession: OptDocSession) {
    const syncs = this.getSyncs();
    const dbManager = this.getHomeDbManager();
    if (dbManager) {
      try {
        await dbManager.syncSyncs(this.docName, syncs);
      } catch (e) {
        this._log.warn(docSession, `syncSyncs failed: ${e}`);
      }
    }
    return syncs;
  }

  public async getShare(_docSession: OptDocSession, linkId: string): Promise<Share | null> {
    return await this._getHomeDbManagerOrFail().getShareByLinkId(this.docName, linkId);
  }

  public async startTiming(): Promise<void> {
    await this.waitForInitialization();

    // Set the flag to indicate that timing is on.
    this.isTimingOn = true;

    try {
      // Call the data engine to start timing.
      await this._doStartTiming();
    } catch (e) {
      this.isTimingOn = false;
      throw e;
    }

    // Mark self as in timing mode, in case we get reloaded.
    this._docManager.restoreTimingOn(this.docName, true);
    await this.sendTimingsNotification();
  }

  public async stopTiming(): Promise<FormulaTimingInfo[]> {
    await this.waitForInitialization();

    // First call the data engine to stop timing, and gather results.
    const timingResults = await this._pyCall("stop_timing");

    // Toggle the flag and clear the reminder.
    this.isTimingOn = false;
    this._docManager.restoreTimingOn(this.docName, false);

    await this.sendTimingsNotification();

    return timingResults;
  }

  public async getTimings(): Promise<FormulaTimingInfo[] | void>  {
    await this.waitForInitialization();

    if (this._modificationLock.isLocked()) {
      return;
    }
    return await this._pyCall("get_timings");
  }

  public async getAssistantState(_docSession: OptDocSession, id: string): Promise<AssistantState | null> {
    const store = this._server.getPermitStore();
    const permit = await getAndRemoveAssistantStatePermit(store, id);
    if (!permit || permit.docId !== this._docName) {
      return null;
    }

    return pick(permit, "prompt", "developerPromptVersion");
  }

  public getMemoryUsedMB(): number {
    return this._memoryUsedMB;
  }

  public async notifySubscribers(docSession: OptDocSession, accessControl: GranularAccessForBundle): Promise<void> {
    return this._server.getDocNotificationManager()?.notifySubscribers(docSession, this._docName, accessControl);
  }

  /**
   * After a delay, triggers all downstream documents to sync.
   * Subsequent calls when a sync is already scheduled are coalesced, making this only fire once.
   */
  public scheduleSyncsFromSource(): void {
    // Avoid trying to trigger a sync from docs that don't support it, or on closed docs.
    if (this.isFork || this._isSnapshot || this.muted) { return; }
    this._syncOps.addOperation("sync");
  }

  public recordMcpToolCall(userId?: number) {
    this._mcpToolCalls++;
    if (userId !== undefined) { this._mcpUsers.add(userId); }
  }

  /**
   * Loads an open document from DocStorage. Applies migrations if needed, and starts loading
   * metadata.
   */
  protected async _loadOpenDoc(docSession: OptDocSession): Promise<void> {
    // Check the schema version of document and sandbox, and migrate if the sandbox is newer.
    const schemaVersion = SCHEMA_VERSION;

    // Migrate the document if needed.
    const docInfo = await this._tableMetadataLoader.fetchBulkColValuesWithoutIds("_grist_DocInfo");
    const versionCol = docInfo.schemaVersion;
    const docSchemaVersion = (versionCol?.length === 1 ? versionCol[0] : 0) as number;
    if (docSchemaVersion < schemaVersion) {
      this._log.info(docSession, "Doc needs migration from v%s to v%s", docSchemaVersion, schemaVersion);
      await this._beforeMigration(docSession, "schema", docSchemaVersion, schemaVersion);
      let success: boolean = false;
      try {
        await this._withDataEngine(() => this._migrate(docSession), {
          shutdownAfter: this._isSnapshot,
        });
        success = true;
      } finally {
        await this._afterMigration(docSession, "schema", schemaVersion, success);
        await this._tableMetadataLoader.clean();  // _grist_DocInfo may have changed.
      }
    } else if (docSchemaVersion > schemaVersion) {
      // We do NOT attempt to down-migrate in this case. Migration code cannot down-migrate
      // directly (since it doesn't know anything about newer documents). We could revert the
      // migration action, but that requires merging and still may not be safe. For now, doing
      // nothing seems best, as long as we follow the recommendations in migrations.py (never
      // remove/modify/rename metadata tables or columns, or change their meaning).
      this._log.warn(docSession, "Doc is newer (v%s) than this version of Grist (v%s); " +
      "proceeding with fingers crossed", docSchemaVersion, schemaVersion);
    }

    if (!this._isSnapshot) {
      this._tableMetadataLoader.startStreamingToEngine();
    }

    // Start loading the meta tables.
    for (const tableId of Object.keys(schema)) {
      this._tableMetadataLoader.startFetchingTable(tableId);
    }
  }

  /**
   * Applies an array of user actions initiated by Grist itself, using a DocSession with "system"
   * access rights. These bypass access rules.
   *
   * They also do not count as "user activity" for the purpose of keeping the document open.
   */
  protected async _applyUserActionsAsSystem(actions: UserAction[]): Promise<ApplyUAResult> {
    return this._applyUserActions(makeExceptionalDocSession("system"), actions, {});
  }

  /**
   * Applies an array of user actions to the sandbox and broadcasts the results to doc's clients.
   *
   * @private
   * @param {Object} client - The client originating this action. May be null.
   * @param {Array} actions - The user actions to apply.
   * @param {String} options.desc - Description of the action which overrides the default client
   *  description if provided. Should be used to describe bundled actions.
   * @param {Int} options.otherId - Action number for the original useraction to which this
   *   undo/redo action applies.
   * @param {Boolean} options.linkId - ActionNumber of the previous action in an undo/redo bundle.
   * @returns {Promise} Promise that's resolved when all actions are applied successfully to {
   *    actionNum: number of the action that got recorded
   *    retValues: array of return values, one for each of the passed-in user actions.
   *    isModification: true if document was changed by one or more actions.
   * }
   */
  @insightLogDecorate("ActiveDoc")
  protected async _applyUserActions(docSession: OptDocSession, actions: UserAction[],
    options: ApplyUAExtendedOptions = {},
  ): Promise<ApplyUAResult> {
    const insightLog = insightLogEntry();
    insightLog?.addMeta({ actionDesc: shortDesc(actions) });

    if (options.parseStrings) {
      actions = actions.map(ua => parseUserAction(ua, this.docData!));
    }

    if (options?.bestEffort) {
      actions = await this._granularAccess.prefilterUserActions(docSession, actions, options);
    }
    await this._granularAccess.checkUserActions(docSession, actions);
    insightLog?.mark("accessRulesPreCheck");

    // Create the UserActionBundle.
    const action: UserActionBundle = {
      info: this._makeInfo(docSession, options),
      options,
      userActions: actions,
    };

    const result: ApplyUAResult = await this._sharing.addUserAction(docSession, action);
    insightLog?.addMeta({ resultDesc: shortDesc(result) });

    if (result.isModification) {
      this._fetchCache.clear();  // This could be more nuanced.
      this._docManager.markAsChanged(this, "edit");
      this.logAuditEvent(docSession, {
        action: "document.modify",
        details: {
          action: {
            num: result.actionNum,
            hash: result.actionHash,
          },
          document: {
            id: this.docName,
          },
        },
      });
    }
    return result;
  }

  /**
   * Refuse a whole-document operation while the document is held read-only. checkUserActions
   * covers edits to a document's contents; replacing, discarding snapshots or history, and
   * writing attachment files all reach past it.
   */
  private _assertNotHeldReadOnly(docSession: OptDocSession) {
    if (getDocSessionReadOnlyReason(docSession)) {
      throw readOnlyError();
    }
  }

  /**
   * Triggers a sync on every downstream document that uses this one as a sync source.
   * Logs and suppresses failed requests, as the next change will trigger another.
   */
  private async _triggerSyncsFromSource(): Promise<void> {
    if (this.docData && !this._hasSyncableTables(this.docData)) {
      return;
    }
    const docSession = makeExceptionalDocSession("system");
    // No manager is an installation without a home db, where no sync can be recorded at all.
    const allSyncs = await this.getHomeDbManager()
      ?.getSyncsBySourceDoc(this.docName);
    // Remove syncs with no owner or no authorized tables - they're broken, and not worth waking the doc for.
    const validSyncs = allSyncs?.filter(sync => sync.ownerId && sync.options?.authorizedTableIds?.length);
    if (!validSyncs?.length) {
      this._log.debug(docSession, "no syncs to trigger");
      return;
    }
    this._log.info(docSession, `triggering syncs for ${validSyncs.length} downstream documents due to changes`);
    await Promise.all(validSyncs.map(async (sync) => {
      try {
        await this._triggerSync(docSession, sync);
      } catch (err) {
        const { syncId, destDocId } = sync;
        // The destination queues the run independently of this request, so giving up on the wait
        // does not give up on the run.
        if (err.name === "TimeoutError") {
          this._log.debug(docSession, `timeout waiting to queue run of sync ${syncId} of doc ${destDocId}`);
          return;
        }
        if (err instanceof ApiError) {
          this._log.warn(docSession,
            `run of sync ${syncId} of doc ${destDocId} refused with ${err.status}: %s`, err.message);
          return;
        }
        this._log.warn(docSession, `failed to trigger sync ${sync.syncId} of doc ${sync.destDocId}`, err);
      }
    }));
    // Destinations will likely read from this doc after being notified,
    // keep it open to reduce risk of this document closing and needing to be reopened.
    this._inactivityTimer.ping();
  }

  private async _triggerSync(docSession: OptDocSession, sync: Sync): Promise<void> {
    const { destDocId, syncId } = sync;

    const permitStore = this._server.getPermitStore();
    const permitKey = await permitStore.setPermit({ docId: destDocId });
    try {
      // Use the HomeURL so the request is routed automatically to the correct worker.
      const api = new UserAPIImpl(this._server.getHomeInternalUrl(), {
        headers: { Permit: permitKey },
        // Avoid waiting long for downstream docs - this should be a fairly quick fire-and-forget request.
        fetch: (input, init) => globalThis.fetch(
          input, { ...init, signal: AbortSignal.timeout(Deps.SYNC_TRIGGER_TIMEOUT_MS) }),
      });
      await api.getDocAPI(destDocId).runSync(syncId);
    } finally {
      await permitStore.removePermit(permitKey);
    }
  }

  private _hasSyncableTables(docData: DocData): boolean {
    const tableRecords = docData.getMetaTable("_grist_Tables").getRecords();
    return tableRecords.some(table => parseTableOptions(table.options)?.allowSyncing === true);
  }

  private async _doShutdownImpl(
    options: { beforeShutdown?: () => Promise<void>, compact?: boolean },
  ): Promise<void> {
    const docSession = makeExceptionalDocSession("system");
    this._log.info(docSession, "shutdown starting");

    const safeCallAndWait = async (funcDesc: string, func: () => Promise<unknown>) => {
      try {
        if (await timeoutReached(Deps.SHUTDOWN_ITEM_TIMEOUT_MS, func())) {
          this._log.error(docSession, `${funcDesc} timed out`);
        }
      } catch (err) {
        this._log.error(docSession, `${funcDesc} failed`, err);
      }
    };

    try {
      this.setMuted();
      this._inactivityTimer.disable();

      // No timeout on this callback: if it hangs, it will make the document unusable.
      await options.beforeShutdown?.();

      if (this.docClients.clientCount() > 0) {
        this._log.warn(docSession, `Doc being closed with ${this.docClients.clientCount()} clients left`);
        await safeCallAndWait("broadcast docShutdown",
          () => this.docClients.broadcastDocMessage(null, "docShutdown", null));
        this.docClients.interruptAllClients();
        this.docClients.removeAllClients();
      }

      this._webhookQueue.shutdown();

      // Trigger any downstream documents waiting to be notified that they need to sync
      // Theoretically could enter a close -> flush -> reopen -> update formulas -> close -> flush loop.
      // Partly mitigated in normal operation by extending the idle timeout of this doc when we notify downstream
      // documents, but still possible in specific cases where a downstream doc always takes a long time to respond.
      await safeCallAndWait("flushing pending syncs", () => this._syncOps.wait(
        () => this._log.info(docSession, "waiting for pending syncs"),
        { expedite: true },
      ));

      // attachmentFileManager needs to shut down before DocStorage, to allow transfers to finish.
      await safeCallAndWait("attachmentFileManager",
        this._attachmentFileManager.shutdown.bind(this._attachmentFileManager));

      // Clear the pubsub subscription to billing account changes.
      this._pubSubUnsubscribe?.();

      // Clear the MapWithTTL to remove all timers from the event loop.
      this._fetchCache.clear();
      this._assistanceTracker.clear();

      await Promise.all(this._intervals.map(interval =>
        safeCallAndWait("interval.disableAndFinish", () => interval.disableAndFinish())));

      this._reportDataEngineMemoryThrottled?.cancel();
      this._reportDataEngineMemoryThrottled = null;

      // We'll defer syncing usage until everything is calculated.
      const usageOptions = { syncUsageToDatabase: false, broadcastUsageToClients: false };

      // This cleanup requires docStorage, which may have failed to start up.
      // We don't want to log pointless errors in that case.
      if (this.docStorage.isInitialized()) {
        // Remove expired attachments, i.e. attachments that were soft deleted a while ago. This
        // needs to happen periodically, and doing it here means we can guarantee that it happens
        // even if the doc is only ever opened briefly, without having to slow down startup.
        await safeCallAndWait("removeUnusedAttachments", () => this.removeUnusedAttachments(true, usageOptions));

        if (this._dataEngine && this._fullyLoaded) {
          // Note that this must happen before `this._shuttingDown = true` because of this line in Sharing.ts:
          //     if (this._activeDoc.isShuttingDown && isCalculate) {
          await safeCallAndWait("RemoveStaleObjects",
            () => this.applyUserActions(docSession, [["RemoveStaleObjects"]]),
          );
        }

        // Update data size; we'll be syncing both it and attachments size to the database soon.
        await safeCallAndWait("_updateDataSize", () => this._updateDataSize(usageOptions));

        // Runs after the cleanup above, which is what leaves reclaimable pages, and before
        // closeDocument flushes to external storage, so that the compacted file is what
        // gets pushed.
        if (options.compact) {
          await this._compactOnShutdown();
        }
      }

      this._syncDocUsageToDatabase(true);
      await safeCallAndWait("_logDocMetrics", () => this._logDocMetrics(docSession, "docClose"));

      await safeCallAndWait("storageManager.closeDocument",
        () => this._docManager.storageManager.closeDocument(this.docName));

      try {
        const dataEngine = this._dataEngine ? await this._getEngine() : null;
        this._shuttingDown = true;  // Block creation of engine if not yet in existence.
        if (dataEngine) {
          // Give a small grace period for finishing initialization if we are being shut
          // down while initialization is still in progress, and we don't have an easy
          // way yet to cancel it cleanly. This is mainly for the benefit of automated
          // tests.
          await timeoutReached(3000, this.waitForInitialization());
        }
        this._docManager.unregisterSQLiteDB(this.docName);
        await Promise.all([
          this.docStorage.shutdown(),
          this.docPluginManager?.shutdown(),
          this._isSnapshot ? undefined : dataEngine?.shutdown(),
        ]);
        // The this.waitForInitialization promise may not yet have resolved, but
        // should do so quickly now we've killed everything it depends on.
        await safeCallAndWait("waitForInitialization", () => this.waitForInitialization());
      } catch (err) {
        this._log.error(docSession, "failed to shutdown some resources", err);
      }
      // No timeout on this callback: if it hangs, it will make the document unusable.
      await this._afterShutdownCallback?.();
    } finally {
      this._docManager.removeActiveDoc(this);
    }
    await safeCallAndWait("_granularAccess.close", () => this._granularAccess.close());
    this._log.info(docSession, "shutdown complete");
  }

  @ActiveDoc.keepDocOpen
  private async _applyUserActionsWithExtendedOptions(docSession: OptDocSession, actions: UserAction[],
    options?: ApplyUAExtendedOptions): Promise<ApplyUAResult> {
    assert(Array.isArray(actions), "`actions` parameter should be an array.");
    // Be careful not to sneak into user action queue before Calculate action, otherwise
    // there'll be a deadlock.
    insightLogEntry()?.addMeta(this.getLogMeta(docSession));
    await this.waitForInitialization();

    if (
      this.dataLimitInfo.status === "deleteOnly" &&
      !actions.every(action => [
        "RemoveTable", "RemoveColumn", "RemoveRecord", "BulkRemoveRecord",
        "RemoveViewSection", "RemoveView", "ApplyUndoActions", "RespondToRequests",
      ].includes(action[0] as string))
    ) {
      throw new Error("Document is in delete-only mode");
    }

    // Granular access control implemented in _applyUserActions.
    return await this._applyUserActions(docSession, actions, options);
  }

  /**
   * Create a new document file without using or initializing the data engine.
   */
  @ActiveDoc.keepDocOpen
  private async _createDocFile(docSession: OptDocSession, options?: {
    skipInitialTable?: boolean,  // If set, "Table1" will not be added.
    useExisting?: boolean,       // If set, an existing sqlite db is permitted.
    // Useful for "gristifying" an existing db.
  }): Promise<void> {
    this._log.info(docSession, "createDoc");
    await this._docManager.storageManager.prepareToCreateDoc(this.docName);
    await this.docStorage.createFile(options);
    const sql = options?.skipInitialTable ? GRIST_DOC_SQL : GRIST_DOC_WITH_TABLE1_SQL;
    await this.docStorage.exec(sql);
    const timezone = docSession.browserSettings?.timezone ?? DEFAULT_TIMEZONE;
    const locale = docSession.browserSettings?.locale ?? DEFAULT_LOCALE;
    const documentSettings: DocumentSettings = { locale };
    documentSettings.engine = "python3";
    await this.docStorage.run("UPDATE _grist_DocInfo SET timezone = ?, documentSettings = ?",
      timezone, JSON.stringify(documentSettings));
  }

  private _makeInfo(docSession: OptDocSession, options: ApplyUAOptions = {}) {
    const user =
      docSession.mode === "system" ? "grist" :
      // Anonymize user info for form submissions.
      // Note: This is half-baked and doesn't account for other types of shares besides forms.
        getDocSessionShare(docSession) ? ANONYMOUS_USER_EMAIL :
          docSession.displayEmail || "";
    return {
      time: Date.now(),
      user,
      inst: this._sharing.instanceId || "unset-inst",
      desc: options.desc,
      otherId: options.otherId || 0,
      linkId: options.linkId || 0,
    };
  }

  /**
   * Update the time in formulas; this is called via Interval every hour.
   */
  private async _updateCurrentTime() {
    const dataEngine = await this._getEngine();
    if (dataEngine.isProcessDown()) {
      // Don't attempt to update time if data engine is down, as this can't help, and leads to
      // spurious errors. Instead, report as a warning, more clearly and concisely.
      this._log.warn(null, "failed to update current time: data engine is down");
      return;
    }
    return this._applyUserActionsAsSystem([["UpdateCurrentTime"]]);
  }

  /**
   * Applies all metrics from `usage` to the current document usage state.
   *
   * Allows specifying `options` for toggling whether usage is synced to
   * the home database and/or broadcast to clients.
   */
  private async _updateDocUsage(usage: Partial<DocumentUsage>, options: UpdateUsageOptions = {}) {
    const { syncUsageToDatabase = true, broadcastUsageToClients = true } = options;
    const oldStatus = this.dataLimitInfo.status;
    this._docUsage = { ...(this._docUsage || {}), ...usage };
    if (syncUsageToDatabase) {
      /* If status decreased, we'll update usage in the database with minimal delay, so site usage
       * banners show up-to-date statistics. If status increased or stayed the same, we'll schedule
       * a delayed update, since it's less critical for banners to update immediately. */
      const didStatusDecrease = getSeverity(this.dataLimitInfo.status) < getSeverity(oldStatus);
      this._syncDocUsageToDatabase(didStatusDecrease);
    }
    if (broadcastUsageToClients) {
      await this._broadcastDocUsageToClients();
    }
  }

  /**
   * Caches in usage some facts about this document's access rules, so that the sharing dialog
   * can tell if Editors can bypass them without opening the document. Called whenever the rules
   * are reloaded.
   */
  private async _updateAclFacts() {
    if (this.isFork || this._isSnapshot) { return; }
    const rules = new ACLRuleCollection();
    await rules.update(this.docData!, { log, pullOutSchemaEdit: true });
    const acl = getAclFacts(rules);
    if (isEqual(this._docUsage?.acl, acl)) { return; }
    this._docUsage = { ...this._docUsage, acl };
    // Sync soon: a stale value could hide the warning from an Owner choosing roles.
    this._syncDocUsageToDatabase(true);
  }

  private _syncDocUsageToDatabase(minimizeDelay = false) {
    this._docManager.storageManager.scheduleUsageUpdate(this._docName, this._docUsage, minimizeDelay);
  }

  private async _assertCanGetAttachment(docSession: OptDocSession, attId: number,
    options?: {
      cell?: SingleCell,
      maybeNew?: boolean,
    }): Promise<void> {
    const cell = options?.cell;
    const maybeNew = options?.maybeNew;
    if (
      await this._granularAccess.canReadEverything(docSession) ||
      await this.canDownload(docSession)
    ) {
      // Do not need to sweat over access to attachments if user can
      // read everything or download everything.
    } else {
      if (maybeNew && await this._granularAccess.isAttachmentUploadedByUser(docSession, attId)) {
        // Fine, this is an attachment the user uploaded (recently).
      } else if (cell) {
        // Only provide the download if the user has access to the cell
        // they specified, and that cell is in an attachment column,
        // and the cell contains the specified attachment.
        await this._granularAccess.assertAttachmentAccess(docSession, cell, attId);
      } else {
        if (!await this._granularAccess.findAttachmentCellForUser(docSession, attId)) {
          // We found no reason to allow this user to access the attachment.
          throw new ApiError("Cannot access attachment", 403);
        }
      }
    }
  }

  private async _broadcastDocUsageToClients() {
    if (this.muted || this.docClients.clientCount() === 0) { return; }

    await this.docClients.broadcastDocMessage(
      null,
      "docUsage",
      { docUsage: this.getDocUsageSummary(), product: this._product },
      async (session, data) => {
        return { ...data, docUsage: await this.getFilteredDocUsageSummary(session) };
      },
    );
  }

  private async _updateGracePeriodStart(gracePeriodStart: Date | null) {
    this._gracePeriodStart = gracePeriodStart;
    if (!this._isForkOrSnapshot) {
      await this.getHomeDbManager()?.setDocGracePeriodStart(this.docName, gracePeriodStart);
    }
  }

  private async _checkDataLimitRatio(docSession: OptDocSession | null) {
    const exceedingDataLimit = this.dataLimitRatio > 1;
    if (exceedingDataLimit && !this._gracePeriodStart) {
      await this._updateGracePeriodStart(new Date());
    } else if (!exceedingDataLimit && this._gracePeriodStart) {
      await this._updateGracePeriodStart(null);
    }
    this._logDataLimitTransition(docSession);
  }

  private _logDataLimitTransition(docSession: OptDocSession | null) {
    const transition = this._dataLimitTransitions.update({
      docUsage: this._docUsage, productFeatures: this._features, gracePeriodStart: this._gracePeriodStart,
    });
    if (!transition) { return; }
    this.logTelemetryEvent(docSession, "limitStatusChanged", {
      full: { ...transition, planName: this._product?.name },
    });
  }

  /**
   * Log the credit threshold this call crossed, if any. Stateless, assuming usage grows by one
   * per call: the call that consumes the last credit reports "exceeded" (the next call will be
   * refused), and the first call past APPROACHING_LIMIT_RATIO reports "approaching".
   */
  private _logAssistantLimit(docSession: OptDocSession, { usage, limit }: { usage: number, limit: number }) {
    if (limit < 0) { return; }
    let status: LimitStatus;
    if (usage >= limit) {
      status = "exceeded";
    } else if (usage / limit > APPROACHING_LIMIT_RATIO && (usage - 1) / limit <= APPROACHING_LIMIT_RATIO) {
      status = "approaching";
    } else {
      return;
    }
    this.logTelemetryEvent(docSession, "limitStatusChanged", {
      full: { feature: "assistant", status, planName: this._product?.name },
    });
  }

  private async _checkDataSizeLimitRatio(docSession: OptDocSession | null) {
    const start = Date.now();
    if (!this.docStorage.isInitialized()) {
      return;
    }
    const dataSizeBytes = await this._updateDataSize();
    const timeToMeasure = Date.now() - start;
    log.rawDebug("Data size from dbstat...", {
      ...this.getLogMeta(docSession),
      dataSizeBytes,
      timeToMeasure,
    });
    await this._checkDataLimitRatio(docSession);
  }

  /**
   * Calculates the total data size in bytes, sets it in _docUsage, and returns it.
   *
   * Allows specifying `options` for toggling whether usage is synced to
   * the home database and/or broadcast to clients.
   */
  private async _updateDataSize(options?: UpdateUsageOptions): Promise<number> {
    const dataSizeBytes = await this.docStorage.getDataSize();
    await this._updateDocUsage({ dataSizeBytes }, options);
    return dataSizeBytes;
  }

  /**
   * Prepares a single attachment by adding it DocStorage and returns a UserAction to apply.
   */
  private async _prepAttachment(docSession: OptDocSession, fileData: FileUploadInfo): Promise<UserAction> {
    // Check that upload size is within the configured limits.
    const limit = (Number(process.env.GRIST_MAX_UPLOAD_ATTACHMENT_MB) * 1024 * 1024) || Infinity;
    if (fileData.size > limit) {
      throw new ApiError(`Attachments must not exceed ${byteString(limit)}`, 413);
    }

    const fileContents = await readFile(fileData.absPath);
    let dimensions: { width?: number, height?: number } = {};
    // imageSize returns an object with a width, height and type property if the file is an image.
    // The width and height properties are integers representing width and height in pixels.
    try {
      dimensions = imageSize(fileContents);
    } catch (err) {
      // Non-images will fail in some way, and that's OK.
      dimensions.height = 0;
      dimensions.width = 0;
    }
    const attachmentStoreId = this._getDocumentSettings().attachmentStoreId;
    const addFileResult = await this._attachmentFileManager
      .addFile(attachmentStoreId, fileData.ext, fileContents);
    this._log.info(
      docSession, "addAttachment: store: '%s', file: '%s' (image %sx%s) %s",
      attachmentStoreId ?? "local document", addFileResult.fileIdent, dimensions.width, dimensions.height,
      addFileResult.isNewFile ? "attached" : "already exists",
    );
    return ["AddRecord", "_grist_Attachments", null, {
      fileIdent: addFileResult.fileIdent,
      fileName: fileData.origName,
      // We used to set fileType, but it's not easily available for native types. Since it's
      // also entirely unused, we just skip it until it becomes relevant.
      fileSize: fileData.size,
      fileExt: fileData.ext,
      imageHeight: dimensions.height,
      imageWidth: dimensions.width,
      timeUploaded: Date.now(),
    }];
  }

  private async _updateAttachmentFileSizesUsingFileIdent(docSession: OptDocSession,
    newFileSizesByFileIdent: Map<string, number>): Promise<void> {
    const rowIdsToUpdate: number[] = [];
    const newFileSizesForRows: CellValue[] = [];
    const attachments = this.docData?.getMetaTable("_grist_Attachments").getRecords();
    for (const attachmentRec of attachments ?? []) {
      const newSize = newFileSizesByFileIdent.get(attachmentRec.fileIdent);
      if (newSize && newSize !== attachmentRec.fileSize) {
        rowIdsToUpdate.push(attachmentRec.id);
        newFileSizesForRows.push(newSize);
      }
    }

    if (rowIdsToUpdate.length === 0) {
      return;
    }

    const action: BulkUpdateRecord = ["BulkUpdateRecord", "_grist_Attachments", rowIdsToUpdate, {
      fileSize: newFileSizesForRows,
    }];

    try {
      await this._applyUserActionsWithExtendedOptions(
        docSession,
        [action],
        { attachment: true },
      );
    } catch (e) {
      if (e instanceof SandboxError) {
        this._log.error(null, "Attachment sizes could not be updated due to a sandbox error: ", e);
        throw new Error("Attachment sizes could not be updated due to a sandbox error", { cause: e });
      }
      throw e;
    }

    // Updates doc's overall attachment usage to reflect any changes to file sizes.
    await this._updateAttachmentsSize();
  }

  /**
   * If the software is newer than the document, migrate the document by fetching all tables, and
   * giving them to the sandbox so that it can produce migration actions.
   * TODO: We haven't figured out how to do sharing between different Grist versions that
   * expect different schema versions. The returned actions at the moment aren't even shared with
   * collaborators.
   */
  private async _migrate(docSession: OptDocSession): Promise<void> {
    const tableNames = await this.docStorage.getAllTableNames();

    // Fetch only metadata tables first, and try to migrate with only those.
    const tableData: { [key: string]: Buffer | null } = {};
    for (const tableName of tableNames) {
      if (tableName.startsWith("_grist_")) {
        tableData[tableName] = await this.docStorage.fetchTable(tableName);
      }
    }

    let docActions: DocAction[];
    try {
      // The last argument tells create_migrations() that only metadata is included.
      docActions = await this._rawPyCall("create_migrations", tableData, true);
    } catch (e) {
      if (!/need all tables/.test(e.message)) {
        throw e;
      }
      // If the migration failed because it needs all tables (i.e. involves changes to data), then
      // fetch them all. TODO: This is used for some older migrations, and is relied on by tests.
      // If a new migration needs this flag, more work is needed. The current approach creates
      // more memory pressure than usual since full data is present in memory at once both in node
      // and in Python; and it doesn't skip onDemand tables. This is liable to cause crashes.
      this._log.warn(docSession, "_migrate: retrying with all tables");
      for (const tableName of tableNames) {
        if (!tableData[tableName] && !tableName.startsWith("_gristsys_")) {
          tableData[tableName] = await this.docStorage.fetchTable(tableName);
        }
      }
      docActions = await this._rawPyCall("create_migrations", tableData);
    }

    const processedTables = Object.keys(tableData);
    const numSchema = countIf(processedTables, t => t.startsWith("_grist_"));
    const numUser = countIf(processedTables, t => !t.startsWith("_grist_"));
    this._log.info(docSession, "_migrate: applying %d migration actions (processed %s schema, %s user tables)",
      docActions.length, numSchema, numUser);

    docActions.forEach((action, i) => this._log.debug(docSession, "_migrate: docAction %s: %s", i, shortDesc(action)));
    await this.docStorage.execTransaction(() => this.docStorage.applyStoredActions(docActions));
  }

  /**
   * Load the specified tables into the data engine.
   */
  private async _loadTables(docSession: OptDocSession, tableNames: string[]) {
    this._log.debug(docSession, "loading %s tables: %s", tableNames.length,
      tableNames.join(", "));
    // Pass the resulting array to `map`, which allows parallel processing of the tables. Database
    // and DataEngine may still do things serially, but it allows them to be busy simultaneously.
    await bluebird.map(tableNames, async (tableName: string) =>
      this._pyCall("load_table", tableName, await this._fetchTableIfPresent(tableName)),
    // How many tables to query for and push to the data engine in parallel.
    { concurrency: 3 });
    return this;
  }

  // Fetches and returns the requested table, or null if it's missing. This allows documents to
  // load with missing metadata tables (should only matter if migrations are also broken).
  private async _fetchTableIfPresent(tableName: string): Promise<Buffer | null> {
    try {
      return await this.docStorage.fetchTable(tableName);
    } catch (err) {
      if (/no such table/.test(err.message)) { return null; }
      throw err;
    }
  }

  // It's a bit risky letting "Calculate" (and other formula-dependent calls) to disable
  // inactivityTimer, since a user formulas with an infinite loop can disable it forever.
  // TODO find a solution to this issue.
  @ActiveDoc.keepDocOpen
  private async _finishInitialization(docSession: OptDocSession, docData: DocData, startTime: number): Promise<void> {
    try {
      const insightLog = insightLogEntry();
      insightLog?.addMeta(this.getLogMeta(docSession));

      await this._tableMetadataLoader.wait();
      await this._tableMetadataLoader.clean();
      insightLog?.mark("metadata");

      const tables = docData.getMetaTable("_grist_Tables");
      const skipLoadingUserTables = this._recoveryMode;
      const onDemandCount =
        skipLoadingUserTables ? tables.numRecords() : tables.filterRowIds({ onDemand: true }).length;

      if (this._isSnapshot) {
        log.rawInfo("Loading complete", {
          ...this.getLogMeta(docSession),
          num_on_demand_tables: onDemandCount,
        });
      } else {
        if (!skipLoadingUserTables) {
          const pendingTableNames = tables.filterRecords({ onDemand: false }).map(r => r.tableId);
          pendingTableNames.sort();   // Sort for a consistent order (affects DocRegressionTest)
          await this._loadTables(docSession, pendingTableNames);
        }
        insightLog?.mark("userdata");
        const tableStats = await this._pyCall("get_table_stats");
        log.rawInfo("Loading complete, table statistics retrieved...", {
          ...this.getLogMeta(docSession),
          ...tableStats,
          num_on_demand_tables: onDemandCount,
        });
        await this._pyCall("initialize", this._options?.docUrl);

        // Report preliminary usage. The "Calculate" action below also reports usage, but
        // since it may take a while to complete, it's helpful to report an early measurement.
        await this._reportDataEngineMemoryThrottled?.();

        if (this.isTimingOn) {
          await this._doStartTiming();
        }
        insightLog?.mark("initialize");

        // Calculations are not associated specifically with the user opening the document.
        // TODO: be careful with which users can create formulas.
        await this._applyUserActionsAsSystem([["Calculate"]]);
      }

      this._fullyLoaded = true;
      const endTime = Date.now();
      const loadMs = endTime - startTime;
      // Adjust the inactivity timer: if the load took under 1 sec, use the regular timeout; if it
      // took longer, scale it up proportionately.
      const closeTimeout = Math.max(loadMs, 1000) * Deps.ACTIVEDOC_TIMEOUT;
      this._inactivityTimer.setDelay(closeTimeout);

      insightLog?.addMeta({ loadMs, closeTimeout });

      const docUsage = getDocSessionUsage(docSession);
      if (!docUsage) {
        // This looks be the first time this installation of Grist is touching
        // the document. If it has any shares, the home db needs to know.
        // TODO: could offer a UI to control whether shares are activated.
        // Syncs first: a shares failure reaches the caller and must not skip the syncs half.
        await this.syncSyncs(docSession);
        await this.syncShares(docSession, { skipIfNoShares: true });
      }
      await this._initializeDocUsage(docSession);

      // Start the periodic work, unless this doc has already started shutting down.
      if (!this.muted) {
        for (const interval of this._intervals) {
          interval.enable();
        }
      }
    } catch (err) {
      this._fullyLoaded = true;
      if (!this._shuttingDown) {
        this._log.warn(docSession, "_finishInitialization stopped with %s", err);
        throw new Error("ActiveDoc initialization failed: " + String(err));
      }
    }
  }

  private _logSnapshotProgress(docSession: OptDocSession) {
    const snapshotProgress = this._docManager.storageManager.getSnapshotProgress(this.docName);
    const lastWindowTime = (snapshotProgress.lastWindowStartedAt &&
      snapshotProgress.lastWindowDoneAt &&
      snapshotProgress.lastWindowDoneAt > snapshotProgress.lastWindowStartedAt) ?
      snapshotProgress.lastWindowDoneAt : Date.now();
    const delay = snapshotProgress.lastWindowStartedAt ?
      lastWindowTime - snapshotProgress.lastWindowStartedAt : null;
    log.rawDebug("snapshot status", {
      ...this.getLogMeta(docSession),
      ...snapshotProgress,
      lastChangeAt: normalizedDateTimeString(snapshotProgress.lastChangeAt),
      lastWindowStartedAt: normalizedDateTimeString(snapshotProgress.lastWindowStartedAt),
      lastWindowDoneAt: normalizedDateTimeString(snapshotProgress.lastWindowDoneAt),
      delay,
    });
  }

  private async _logDocMetrics(docSession: OptDocSession, triggeredBy: DocMetricsTrigger) {
    const extraMetrics = this._drainMcpMetrics(triggeredBy);
    let numDocShares: number | undefined;
    if (!this._isForkOrSnapshot) {
      try {
        numDocShares = await this.getHomeDbManager()?.getDocShareCount(this.docName);
      } catch (e) {
        this._log.warn(docSession, "failed to get doc share count", e);
      }
    }
    this.logTelemetryEvent(docSession, "documentUsage", {
      limited: {
        triggeredBy,
        isPublic: (this.doc as unknown as APIDocument)?.public ?? false,
        rowCount: this._docUsage?.rowCount?.total,
        dataSizeBytes: this._docUsage?.dataSizeBytes,
        attachmentsSize: this._docUsage?.attachmentsSizeBytes,
        ...this._getAccessRuleMetrics(),
        ...this._getAttachmentMetrics(),
        ...this._getChartMetrics(),
        ...this._getWidgetMetrics(),
        ...this._getColumnMetrics(),
        ...this._getTableMetrics(),
        ...this._getCustomWidgetMetrics(),
        ...extraMetrics,
      },
      full: {
        dataLimitStatus: this.dataLimitInfo.status,
        numDocShares,
      },
    });
    // Log progress on making snapshots periodically, to catch anything
    // excessively slow.
    this._logSnapshotProgress(docSession);
  }

  private _drainMcpMetrics(triggeredBy: DocMetricsTrigger): Record<string, number> {
    if (triggeredBy === "docOpen") { return {}; }
    const metrics: Record<string, number> = {};
    metrics.mcpToolCallsDelta = this._mcpToolCalls;
    metrics.mcpUsersDelta = this._mcpUsers.size;
    this._mcpToolCalls = 0;
    this._mcpUsers.clear();
    return metrics;
  }

  private _getAccessRuleMetrics() {
    const accessRules = this.docData?.getMetaTable("_grist_ACLRules");
    const numAccessRules = accessRules?.numRecords() ?? 0;
    const numUserAttributes = accessRules?.getRecords().filter(r => r.userAttributes).length ?? 0;

    return {
      numAccessRules,
      numUserAttributes,
    };
  }

  private _getAttachmentMetrics() {
    const attachments = this.docData?.getMetaTable("_grist_Attachments");
    const numAttachments = attachments?.numRecords() ?? 0;
    const attachmentTypes = attachments?.getRecords()
      // Exclude the leading ".", if any.
      .map(r => r.fileExt?.trim()?.slice(1))
      .filter(ext => Boolean(ext));
    const uniqueAttachmentTypes = [...new Set(attachmentTypes ?? [])];
    return {
      numAttachments,
      attachmentTypes: uniqueAttachmentTypes,
    };
  }

  private _getChartMetrics() {
    const viewSections = this.docData?.getMetaTable("_grist_Views_section");
    const viewSectionRecords = viewSections?.getRecords() ?? [];
    const chartRecords = viewSectionRecords?.filter(r => r.parentKey === "chart") ?? [];
    const chartTypes = chartRecords.map(r => r.chartType || "bar");
    const numCharts = chartRecords.length;
    const numLinkedCharts = chartRecords.filter(r => r.linkSrcSectionRef).length;

    return {
      numCharts,
      chartTypes,
      numLinkedCharts,
    };
  }

  private _getWidgetMetrics() {
    const viewSections = this.docData?.getMetaTable("_grist_Views_section");
    const viewSectionRecords = viewSections?.getRecords() ?? [];
    const numLinkedWidgets = viewSectionRecords.filter(r => r.linkSrcSectionRef).length;

    return {
      numLinkedWidgets,
    };
  }

  private _getColumnMetrics() {
    const columns = this.docData?.getMetaTable("_grist_Tables_column");
    const columnRecords = columns?.getRecords().filter(r => !isHiddenCol(r.colId)) ?? [];
    const numColumns = columnRecords.length;
    const numColumnsWithConditionalFormatting = columnRecords.filter(r => r.rules).length;
    const numFormulaColumns = columnRecords.filter(r => r.isFormula && r.formula).length;
    const numTriggerFormulaColumns = columnRecords.filter(r => !r.isFormula && r.formula).length;

    const tables = this.docData?.getMetaTable("_grist_Tables");
    const tableRecords = tables?.getRecords().filter(r =>
      r.tableId && !r.tableId.startsWith("GristHidden_")) ?? [];
    const summaryTables = tableRecords.filter(r => r.summarySourceTable);
    const summaryTableIds = new Set([...summaryTables.map(t => t.id)]);
    const numSummaryFormulaColumns = columnRecords.filter(r =>
      r.isFormula && summaryTableIds.has(r.parentId)).length;

    const viewSectionFields = this.docData?.getMetaTable("_grist_Views_section_field");
    const viewSectionFieldRecords = viewSectionFields?.getRecords() ?? [];
    const numFieldsWithConditionalFormatting = viewSectionFieldRecords.filter(r => r.rules).length;

    return {
      numColumns,
      numColumnsWithConditionalFormatting,
      numFormulaColumns,
      numTriggerFormulaColumns,
      numSummaryFormulaColumns,
      numFieldsWithConditionalFormatting,
    };
  }

  private _getTableMetrics() {
    const tables = this.docData?.getMetaTable("_grist_Tables");
    const tableRecords = tables?.getRecords().filter(r =>
      r.tableId && !r.tableId.startsWith("GristHidden_")) ?? [];
    const numTables = tableRecords.length;
    const numOnDemandTables = tableRecords.filter(r => r.onDemand).length;

    const viewSections = this.docData?.getMetaTable("_grist_Views_section");
    const viewSectionRecords = viewSections?.getRecords() ?? [];
    const numTablesWithConditionalFormatting = viewSectionRecords.filter(r => r.rules).length;

    const summaryTables = tableRecords.filter(r => r.summarySourceTable);
    const numSummaryTables = summaryTables.length;

    return {
      numTables,
      numOnDemandTables,
      numTablesWithConditionalFormatting,
      numSummaryTables,
    };
  }

  private _getCustomWidgetMetrics() {
    const viewSections = this.docData?.getMetaTable("_grist_Views_section");
    const viewSectionRecords = viewSections?.getRecords() ?? [];
    const customWidgetIds: string[] = [];
    for (const r of viewSectionRecords) {
      const { customView } = safeJsonParse(r.options, {}) ?? {};
      if (!customView) { continue; }

      const { pluginId, url } = safeJsonParse(customView, {}) ?? {};
      if (typeof url !== "string" || !url) { continue; }

      const isGristLabsWidget = url.startsWith(commonUrls.gristLabsCustomWidgets);
      customWidgetIds.push(isGristLabsWidget ? (typeof pluginId === "string" ? pluginId : "") : "externalId");
    }
    const numCustomWidgets = customWidgetIds.length;

    return {
      numCustomWidgets,
      customWidgetIds,
    };
  }

  private async _fetchQueryFromDB(query: ServerQuery, onDemand: boolean): Promise<TableDataAction> {
    // Expand query to compute formulas (or include placeholders for them).
    const expandedQuery = expandQuery(query, this.docData!, onDemand);
    const marshalled = await this.docStorage.fetchQuery(expandedQuery);
    const table = this.docStorage.decodeMarshalledData(marshalled, query.tableId);

    // Substitute in constant values for errors / placeholders.
    if (expandedQuery.constants) {
      for (const colId of Object.keys(expandedQuery.constants)) {
        const constant = expandedQuery.constants[colId];
        table[colId] = table[colId].map(() => constant);
      }
    }
    return toTableDataAction(query.tableId, table);
  }

  private async _fetchQueryFromDataEngine(query: ServerQuery): Promise<TableDataAction> {
    return this._pyCall("fetch_table", query.tableId, true, query.filters);
  }

  private async _reportDataEngineMemory() {
    if (!this._dataEngine || this._shuttingDown) {
      return;
    }

    const dataEngine = await this._getEngine();
    const memoryUsedBytes = await dataEngine.reportMemoryUsage();
    this._memoryUsedMB = memoryUsedBytes / (1024 * 1024);
    this._docManager.setMemoryUsedMB(this, this._memoryUsedMB);
  }

  private async _initializeDocUsage(docSession: OptDocSession) {
    const promises: Promise<unknown>[] = [];
    // We'll defer syncing/broadcasting usage until everything is calculated.
    const options = { syncUsageToDatabase: false, broadcastUsageToClients: false };
    if (this._docUsage?.dataSizeBytes === undefined) {
      promises.push(this._updateDataSize(options));
    }
    if (this._docUsage?.attachmentsSizeBytes === undefined) {
      promises.push(this._updateAttachmentsSize(options));
    }
    if (promises.length) {
      try {
        await Promise.all(promises);
        this._syncDocUsageToDatabase();
        await this._broadcastDocUsageToClients();
      } catch (e) {
        this._log.warn(docSession, "failed to initialize doc usage", e);
      }
    }
    try {
      await this._logDocMetrics(docSession, "docOpen");
    } catch (e) {
      this._log.warn(docSession, "failed to log doc metrics", e);
    }
  }

  private _getAuditEventProperties<Action extends AuditEventAction>(): Partial<AuditEventProperties<Action>> {
    const org = this.doc?.workspace.org;
    return {
      context: {
        site: org ? pick(org, "id") : undefined,
      },
    };
  }

  private _getTelemetryMeta(docSession: OptDocSession | null): TelemetryMetadataByLevel {
    return merge(
      getTelemetryMeta(docSession),
      {
        limited: {
          docIdDigest: this._docName,
        },
        full: {
          siteId: this.doc?.workspace.org.id,
          siteType: this._product?.name,
        },
      },
    );
  }

  /**
   * Called before a migration.  Makes sure a back-up is made.
   */
  private async _beforeMigration(docSession: OptDocSession, versionType: "storage" | "schema",
    currentVersion: number, newVersion: number) {
    this._migrating++;
    const label = `migrate-${versionType}-last-v${currentVersion}-before-v${newVersion}`;
    this._docManager.markAsChanged(this);  // Give backup current time.
    const location = await this._docManager.makeBackup(this, label);
    this._log.info(docSession, "_beforeMigration: backup made with label %s at %s", label, location);
    this.emit("backupMade", location);
  }

  /**
   * Called after a migration.
   */
  private async _afterMigration(docSession: OptDocSession, versionType: "storage" | "schema",
    newVersion: number, success: boolean) {
    this._migrating--;
    // Mark as changed even if migration is not successful, out of caution.
    if (!this._migrating) { this._docManager.markAsChanged(this); }
  }

  /**
   * Call a method in the sandbox, without checking the _modificationLock.  Calls to
   * the sandbox are naturally serialized.
   */
  private async _rawPyCall(funcName: string, ...varArgs: unknown[]): Promise<any> {
    const dataEngine = await this._getEngine();
    try {
      const data = await dataEngine.pyCall(funcName, ...varArgs);
      this._lastPyCallResponseSize = dataEngine.getLastResponseNumBytes?.();
      return data;
    } catch (e) {
      if (e instanceof UnavailableSandboxMethodError && this._isSnapshot) {
        throw new UnavailableSandboxMethodError("pyCall is not available in snapshots");
      }

      throw e;
    }
  }

  /**
   * Call a method in the sandbox, while checking on the _modificationLock.  If the
   * lock is held, the call will wait until the lock is released, and then hold
   * the lock itself while operating.
   */
  private _pyCall(funcName: string, ...varArgs: unknown[]): Promise<any> {
    return this._modificationLock.runExclusive(() => this._rawPyCall(funcName, ...varArgs));
  }

  private async _getEngine(): Promise<ISandbox> {
    if (this._shuttingDown) {
      throw new Error("shutting down, data engine unavailable");
    }
    if (this._dataEngine) { return this._dataEngine; }

    this._dataEngine = this._isSnapshot ? this._makeNullEngine() : this._makeEngine();
    return this._dataEngine;
  }

  private _getDocumentSettings(): DocumentSettings {
    const docSettings = this.docData?.docSettings();
    if (!docSettings) {
      throw new Error("No document settings found");
    }
    return docSettings;
  }

  private async _updateDocumentSettings(docSessions: OptDocSession, settings: DocumentSettings): Promise<void> {
    const docInfo = this.docData?.docInfo();
    if (!docInfo) {
      throw new Error("No document info found");
    }
    await this.applyUserActions(docSessions, [
      // Use docInfo.id to avoid hard-coding a reference to a specific row id, in case it changes.
      ["UpdateRecord", "_grist_DocInfo", docInfo.id, { documentSettings: JSON.stringify(settings) }],
    ]);
  }

  private async _makeEngine(): Promise<ISandbox> {
    // Figure out what kind of engine we need for this document.
    const preferredPythonVersion = "3";
    return createSandbox({
      server: this._server,
      docId: this._docName,
      preferredPythonVersion,
      sandboxOptions: {
        exports: {
          request: (key: string, args: SandboxRequest) => this._requests.handleSingleRequestWithCache(key, args),
          guessColInfo,
          convertFromColumn,
        },
      },
    });
  }

  private async _makeNullEngine(): Promise<ISandbox> {
    return new NullSandbox();
  }

  /**
   * Throw an error if the provided upload would exceed the total attachment filesize limit for
   * this document.
   */
  private async _assertUploadInfoSizeBelowLimit(upload: UploadInfo) {
    // Minor flaw: while we don't double-count existing duplicate files in the total size,
    // we don't check here if any of the uploaded files already exist and could be left out of the calculation.
    const uploadSizeBytes = sum(upload.files.map(f => f.size));
    await this._assertAttachmentSizeBelowLimit(uploadSizeBytes, {
      checkProduct: true,
      checkInternal: true,
    });
  }

  private async _assertAttachmentSizeBelowLimit(uploadSizeBytes: number, options: {
    checkProduct: boolean,
    checkInternal: boolean,
  }) {
    let currentSize = this._docUsage?.attachmentsSizeBytes;
    currentSize = currentSize ?? await this._updateAttachmentsSize({ syncUsageToDatabase: false });
    const futureSize = currentSize + uploadSizeBytes;

    const productMaxSize = this._product?.features?.baseMaxAttachmentsBytesPerDocument;

    if (options.checkProduct && productMaxSize !== undefined && futureSize > productMaxSize) {
      // TODO probably want a nicer error message here.
      throw new LimitExceededError("Exceeded attachments limit for document");
    }

    // If not using external attachments, apply installation limit on size.
    // Technically the attachmentStoreId being set doesn't mean all attachments
    // are actually stored externally, and a determined person could
    // work around this limit at the API level. That's fine, their
    // reward will be pain.
    if (options.checkInternal && Deps.MAX_INTERNAL_ATTACHMENTS_BYTES &&
      futureSize > Deps.MAX_INTERNAL_ATTACHMENTS_BYTES &&
      !this.docData?.docSettings().attachmentStoreId) {
      throw new LimitExceededError("Exceeded internal attachments limit for document");
    }
  }

  /**
   * Calculates the total attachments size in bytes, sets it in _docUsage, and returns it.
   *
   * Allows specifying `options` for toggling whether usage is synced to
   * the home database and/or broadcast to clients.
   */
  private async _updateAttachmentsSize(options?: UpdateUsageOptions): Promise<number> {
    const attachmentsSizeBytes = await this.docStorage.getTotalAttachmentFileSizes();
    await this._updateDocUsage({ attachmentsSizeBytes }, options);
    return attachmentsSizeBytes;
  }

  private _getCachedAttachmentColumns(): AttachmentColumns {
    if (!this.docData) { return new Map(); }
    if (!this._attachmentColumns) {
      this._attachmentColumns = getAttachmentColumns(this.docData);
    }
    return this._attachmentColumns;
  }

  /**
   * Waits for the data engine to be ready before calling `cb`, creating the
   * engine if needed.
   *
   * Optionally shuts down and removes the engine after.
   *
   * NOTE: This method should be used with care, particularly when `shutdownAfter`
   * is set. Currently, it's only used to run migrations on snapshots (which don't
   * normally start the data engine).
   */
  private async _withDataEngine(
    cb: () => Promise<void>,
    options: { shutdownAfter?: boolean } = {},
  ) {
    const { shutdownAfter } = options;
    this._dataEngine = this._dataEngine || this._makeEngine();
    let engine = await this._dataEngine;
    if (engine instanceof NullSandbox) {
      // Make sure the current engine isn't a stub, which may be the case when the
      // document is a snapshot. Normally, `shutdownAfter` will be true in such
      // scenarios, so we'll revert back to using a stubbed engine after calling `cb`.
      this._dataEngine = this._makeEngine();
      engine = await this._dataEngine;
    }

    try {
      await cb();
    } finally {
      if (shutdownAfter) {
        await (await this._dataEngine)?.shutdown();
        this._dataEngine = null;
      }
    }
  }

  /**
   * Compact the document, if DocStorage judges it worth doing. A VACUUM copies the
   * document before replacing the original, so it needs up to twice the document's size
   * in free disk space. Errors are logged and swallowed, so that a document that could
   * not be compacted still shuts down cleanly.
   */
  private async _compactOnShutdown() {
    try {
      await this.docStorage.vacuum();
    } catch (err) {
      if (err.code === "ENOENT") {
        this._log.warn(null, `Vacuum on inactive: Doc ${this.docName} is no longer available`);
      } else {
        this._log.warn(null, `Vacuum on inactive: Doc ${this.docName}\n ${err}`);
      }
    }
  }

  private async _onInactive() {
    if (Deps.ACTIVEDOC_TIMEOUT_ACTION === "shutdown") {
      await this.shutdown({ compact: true });
    }
  }

  private _getHomeDbManagerOrFail() {
    const dbManager = this.getHomeDbManager();
    if (!dbManager) {
      throw new Error("HomeDbManager not available");
    }

    return dbManager;
  }

  private _doStartTiming() {
    return  this._pyCall("start_timing");
  }

  private _logForkDocumentEvents(
    docSession: OptDocSession,
    { document, fork }: { document: Document; fork: ForkResult },
  ) {
    this.logAuditEvent(docSession, {
      action: "document.fork",
      details: {
        document: pick(document, "id", "name"),
        fork: {
          id: fork.forkId,
          document_id: fork.docId,
          url_id: fork.urlId,
        },
      },
    });
    this.logTelemetryEvent(docSession, "documentForked", {
      limited: {
        forkIdDigest: fork.forkId,
        forkDocIdDigest: fork.docId,
        trunkIdDigest: document.id,
        isTemplate: document.type === "template",
        lastActivity: document.updatedAt,
      },
    });
  }

  /**
   * Register the underlying SQLiteDB we have so that it can
   * be used for backup operations. It is important to use
   * the same SQLite connection for all operations.
   */
  private _registerSQLiteDB() {
    this._docManager.registerSQLiteDB(this.docName, this.docStorage.getDB());
  }

  private _colMetadataRecords(
    metaTables: { [p: string]: TableDataAction },
    tableRef: number,
    includeHidden = false): ColumnMetadata[] {
    const [, , colRefs, columnData] = metaTables._grist_Tables_column;

    // colId is pulled out of fields and used as the root id
    const fieldNames = without(Object.keys(columnData), "colId");

    const columns: ColumnMetadata[] = [];
    (columnData.colId as string[]).forEach((id, index) => {
      const hasNoId = !id;
      const isHidden = hasNoId || isHiddenCol(id);
      const fromDifferentTable = columnData.parentId[index] !== tableRef;
      const skip = (isHidden && !includeHidden) || hasNoId || fromDifferentTable;
      if (skip) {
        return;
      }
      const column: ColumnMetadata = { id, fields: {
        colRef: colRefs[index],
        label: String(columnData.label?.[index] ?? ""),
        isFormula: Boolean(columnData.isFormula?.[index]),
        type: String(columnData.type?.[index] ?? ""),
      } };
      const otherFieldNames = without(fieldNames, "label", "isFormula", "type");
      for (const key of otherFieldNames) {
        column.fields[key] = columnData[key][index];
      }
      columns.push(column);
    });
    return columns;
  }
}

// Helper to initialize a sandbox action bundle with no values.
function createEmptySandboxActionBundle(): SandboxActionBundle {
  return {
    envelopes: [],
    stored: [],
    direct: [],
    calc: [],
    undo: [],
    retValues: [],
    rowCount: { total: 0 },
  };
}

// Helper that converts a Grist table id to a ref.
export function tableIdToRef(metaTables: { [p: string]: TableDataAction }, tableId: string) {
  const [, , tableRefs, tableData] = metaTables._grist_Tables;
  const tableRowIndex = tableData.tableId.indexOf(tableId);
  if (tableRowIndex === -1) {
    throw new ApiError(`Table not found "${tableId}"`, 404);
  }
  return tableRefs[tableRowIndex];
}

// Helper that converts a Grist column colId to a ref given the corresponding table.
export function colIdToRef(metaTables: { [p: string]: TableDataAction }, tableId: string, colId: string) {
  const tableRef = tableIdToRef(metaTables, tableId);

  const [, , colRefs, columnData] = metaTables._grist_Tables_column;
  const colRowIndex = columnData.colId.findIndex((_, i) => (
    columnData.colId[i] === colId && columnData.parentId[i] === tableRef
  ));
  if (colRowIndex === -1) {
    throw new ApiError(`Column not found "${colId}"`, 404);
  }
  return colRefs[colRowIndex];
}

// Helper that check if tableRef is used instead of tableId and return real tableId
// If metaTables is not define, activeDoc and req allow it to be created
interface MetaTables {
  metaTables: { [p: string]: TableDataAction }
}
interface ActiveDocAndReq {
  activeDoc: ActiveDoc, req: RequestWithLogin
}
export async function getRealTableId(
  tableId: string,
  options:  MetaTables | ActiveDocAndReq,
): Promise<string> {
  if (parseInt(tableId)) {
    const metaTables = "metaTables" in options ?
      options.metaTables :
      await getMetaTables(options.activeDoc, options.req);
    const [, , tableRefs, tableData] = metaTables._grist_Tables;
    if (tableRefs.includes(parseInt(tableId))) {
      const tableRowIndex = tableRefs.indexOf(parseInt(tableId));
      return tableData.tableId[tableRowIndex]!.toString();
    }
  }
  return tableId;
}

export function sanitizeApplyUAOptions(options?: ApplyUAOptions): ApplyUAOptions {
  return pick(options || {}, ["desc", "otherId", "linkId", "parseStrings"]);
}

/**
 * Create a sandbox in its default initial state and with default logging.
 */
export function createSandbox(options: {
  server: GristServer,
  docId: string,
  preferredPythonVersion: "3",
  sandboxOptions?: Partial<ISandboxOptions>,
}) {
  const { docId, preferredPythonVersion, sandboxOptions, server } = options;
  return server.create.NSandbox({
    comment: docId,
    logCalls: false,
    logTimes: true,
    logMeta: { docId },
    preferredPythonVersion,
    sandboxOptions,
  });
}

/**
 * Extract telemetry metadata from session.
 */
function getTelemetryMeta(docSession: OptDocSession | null): TelemetryMetadataByLevel {
  if (!docSession) { return {}; }

  const access = getDocSessionAccessOrNull(docSession);
  return {
    limited: {
      access,
    },
    full: {
      userId: docSession.userId,
      altSessionId: docSession.altSessionId,
    },
  };
}

export function attachmentToArchiveFilePath(fileDetails: { fileIdent: string, fileName: string }): string {
  const fileIdentParts = fileDetails.fileIdent.split(".");
  const fileHash = fileIdentParts[0];
  const fileIdentExt = path.extname(fileDetails.fileIdent);
  const fileNameExt = path.extname(fileDetails.fileName);
  const fileNameNoExt = path.basename(fileDetails.fileName, fileNameExt);
  // We need to make sure the downloaded attachment's extension matches Grist's internal
  // file extension, otherwise we can't recreate the file identifier when uploading.
  // They might not match, as the upload process considers things like mime type when
  // adding the extension to the file identifier.
  return `${fileHash}_${fileNameNoExt}${fileIdentExt}`;
}

export function archiveFilePathToAttachmentIdent(filePath: string): string {
  const fileName = path.basename(filePath);
  const fileHash = fileName.split("_")[0];
  const fileExt = path.extname(fileName);
  return `${fileHash}${fileExt}`;
}
