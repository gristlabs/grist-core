import { concatenateSummaries, summarizeAction } from "app/common/ActionSummarizer";
import { QueryFilters } from "app/common/ActiveDocAPI";
import { ApiError } from "app/common/ApiError";
import { BrowserSettings } from "app/common/BrowserSettings";
import {
  BulkColValues,
  fromTableDataAction,
  TableColValues,
  TableRecordValue,
  UserAction,
} from "app/common/DocActions";
import { DocData } from "app/common/DocData";
import { DocState, DocStateComparison, DocStates } from "app/common/DocState";
import { ErrorWithCode } from "app/common/ErrorWithCode";
import { INITIAL_FIELDS_COUNT } from "app/common/Forms";
import {
  extractTypeFromColType,
  getReferencedTableId,
  isBlankValue,
  isFullReferencingType,
  isHiddenCol,
  isRaisedException,
} from "app/common/gristTypes";
import { buildUrlId, parseUrlId, SHARE_KEY_PREFIX } from "app/common/gristUrls";
import { isAffirmative, isNonNullish, safeJsonParse } from "app/common/gutil";
import { schema, SchemaTypes } from "app/common/schema";
import { MetaRowRecord, MetaTableData } from "app/common/TableData";
import {
  ArchiveUploadResult,
  CreatableArchiveFormats,
  DocReplacementOptions,
  ExpandTableOption,
  NEW_DOCUMENT_CODE,
} from "app/common/UserAPI";
import { WidgetType } from "app/common/widgetTypes";
import { Document } from "app/gen-server/entity/Document";
import { Workspace } from "app/gen-server/entity/Workspace";
import { forwardDocApiRequest, getDocWorkerInternalUrl } from "app/gen-server/lib/DocApiProxy";
import { HomeDBManager } from "app/gen-server/lib/homedb/HomeDBManager";
import { QueryResult } from "app/gen-server/lib/homedb/Interfaces";
import * as Types from "app/plugin/DocApiTypes";
import DocApiTypesTI from "app/plugin/DocApiTypes-ti";
import { CellFormatType } from "app/plugin/GristAPI";
import GristApiTI from "app/plugin/GristAPI-ti";
import GristDataTI from "app/plugin/GristData-ti";
import { OpOptions } from "app/plugin/TableOperations";
import { TableOperationsImpl, TableOperationsPlatform } from "app/plugin/TableOperationsImpl";
import { ActiveDoc, getRealTableId } from "app/server/lib/ActiveDoc";
import { getDocPoolIdFromDocInfo } from "app/server/lib/AttachmentStore";
import {
  getConfiguredStandardAttachmentStore,
  IAttachmentStoreProvider,
} from "app/server/lib/AttachmentStoreProvider";
import {
  assertAccess,
  getAuthorizedUserId,
  getOrSetDocAuth,
  getUserId,
  isAnonymousUser,
  RequestWithLogin,
} from "app/server/lib/Authorizer";
import { DocApiTriggers } from "app/server/lib/DocApiTriggers";
import { DocApiUsageTracker } from "app/server/lib/DocApiUsageTracker";
import {
  applyQueryParameters,
  confirmDocIdForRead,
  getCellFormatParameter,
  getErrorPlatform,
  getQueryParameters,
  handleSandboxError,
  QueryParameters,
  validate,
  validateCore,
  WithDocHandler,
} from "app/server/lib/DocApiUtils";
import { DocManager } from "app/server/lib/DocManager";
import { docSessionFromRequest, makeExceptionalDocSession, OptDocSession } from "app/server/lib/DocSession";
import { DocWorker } from "app/server/lib/DocWorker";
import { IDocWorkerMap } from "app/server/lib/DocWorkerMap";
import { DownloadOptions, parseExportParameters } from "app/server/lib/Export";
import { downloadDSV } from "app/server/lib/ExportDSV";
import { collectTableSchemaInFrictionlessFormat } from "app/server/lib/ExportTableSchema";
import { streamXLSX } from "app/server/lib/ExportXLSX";
import { expressWrap } from "app/server/lib/expressWrap";
import { filterDocumentInPlace, makeFilterOptions } from "app/server/lib/filterUtils";
import { googleAuthTokenMiddleware } from "app/server/lib/GoogleAuth";
import { exportToDrive } from "app/server/lib/GoogleExport";
import { GristServer } from "app/server/lib/GristServer";
import { getAnonPlaygroundEnabled } from "app/server/lib/gristSettings";
import { HashUtil } from "app/server/lib/HashUtil";
import { makeForkIds } from "app/server/lib/idUtils";
import log from "app/server/lib/log";
import {
  getDocId,
  getDocScope,
  getExtraAttachmentOptions,
  getScope,
  integerParam,
  isParameterOn,
  optBooleanParam,
  optIntegerParam,
  optStringParam,
  sendOkReply,
  sendReply,
  stringParam,
} from "app/server/lib/requestUtils";
import { runSQLQuery } from "app/server/lib/runSQLQuery";
import { localeFromRequest } from "app/server/lib/ServerLocale";
import { getDocSessionShare } from "app/server/lib/sessionUtils";
import {
  fetchDoc,
  globalUploadSet,
  handleOptionalUpload,
  handleUpload,
  makeAccessId,
  parseMultipartFormRequest,
} from "app/server/lib/uploads";

import * as assert from "assert";
import * as path from "path";

import contentDisposition from "content-disposition";
import { Application, NextFunction, Request, RequestHandler, Response } from "express";
import * as _ from "lodash";
import LRUCache from "lru-cache";
import * as mimeTypes from "mime-types";
import * as moment from "moment";
import * as t from "ts-interface-checker";

// Schema validators for api endpoints that creates or updates records.
const {
  RecordsPatch, RecordsPost, RecordsPut,
  RecordsListPost,
  ColumnsPost, ColumnsPatch, ColumnsPut,
  SqlPost,
  TablesPost, TablesPatch,
  SetAttachmentStorePost,
} = t.createCheckers(DocApiTypesTI, GristDataTI, GristApiTI);

for (const checker of [RecordsPatch, RecordsPost, RecordsPut, RecordsListPost, ColumnsPost, ColumnsPatch,
  SqlPost, TablesPost, TablesPatch]) {
  checker.setReportedPath("body");
}

export class DocWorkerApi {
  private _tracker: DocApiUsageTracker;

  constructor(private _app: Application, private _docWorker: DocWorker,
    private _docWorkerMap: IDocWorkerMap, private _docManager: DocManager,
    private _dbManager: HomeDBManager, private _attachmentStoreProvider: IAttachmentStoreProvider,
    private _grist: GristServer, tracker?: DocApiUsageTracker) {
    this._tracker = tracker ?? new DocApiUsageTracker({
      getRedisClient: () => this._docWorkerMap.getRedisClient(),
      telemetry: this._grist.getTelemetry(),
    });
  }

  /**
   * Adds endpoints for the doc api.
   *
   * Note that it expects bodyParser, userId, and jsonErrorHandler middleware to be set up outside
   * to apply to these routes.
   */
  public addEndpoints() {
    this._app.use((req, res, next) => {
      if (req.url.startsWith("/api/s/")) {
        req.url = req.url.replace("/api/s/", `/api/docs/${SHARE_KEY_PREFIX}`);
      }
      next();
    });

    // Add middleware that permits OAuth tokens on some endpoints (when OAuth support is present).
    this._grist.create.addOAuthMiddleware(this._app, ["doc"]);

    // Some endpoints require the admin
    const requireInstallAdmin = this._grist.getInstallAdmin().getMiddlewareRequireAdmin();

    // check document exists (not soft deleted) and user can view it
    const canView = expressWrap(this._assertAccess.bind(this, "viewers", {}));
    // check document exists (not soft deleted) and user can edit it
    const canEdit = expressWrap(this._assertAccess.bind(this, "editors", {}));
    // as canEdit, for operations that leave the document unchanged, such as reloading it.
    // These stay available while the document is held read-only.
    const canEditNotWriting = expressWrap(this._assertAccess.bind(this, "editors", { writes: false }));
    const checkAnonymousCreation = expressWrap(this._checkAnonymousCreation.bind(this));
    // Owner access says nothing about whether an endpoint writes, so owner-only endpoints
    // say which they are. Reads stay available while the document is held read-only.
    const isOwnerRead = expressWrap(this._assertAccess.bind(this, "owners", {}));
    const isOwnerWrite = expressWrap(this._assertAccess.bind(this, "owners", { writes: true }));
    // check user can edit document, with soft-deleted and disabled documents being acceptable
    const canEditMaybeRemovedOrDisabled =
      expressWrap(this._assertAccess.bind(this, "editors", { allowRemovedOrDisabled: true }));
    // converts google code to access token and adds it to request object
    const decodeGoogleToken = expressWrap(googleAuthTokenMiddleware.bind(null));

    const throttled = this._tracker.throttle.bind(this._tracker);

    const withDoc = (callback: WithDocHandler) => throttled(this._requireActiveDoc(callback));

    // Endpoints that aren't part of grist-core, but still need an ActiveDoc, are registered
    // here so that they get the same access middleware as the ones below.
    this._grist.create.addExtraDocWorkerEndpoints?.(this._grist, {
      app: this._app,
      dbManager: this._dbManager,
      docWorkerMap: this._docWorkerMap,
      canView,
      canEdit,
      isOwnerRead,
      isOwnerWrite,
      withDoc,
    });
    // Apply user actions to a document.
    this._app.post("/api/docs/:docId/apply", canEdit, withDoc(async (activeDoc, req, res) => {
      const parseStrings = !isAffirmative(req.query.noparse);
      res.json(await activeDoc.applyUserActions(docSessionFromRequest(req), req.body, { parseStrings }));
    }));

    async function readTable(
      req: RequestWithLogin,
      activeDoc: ActiveDoc,
      tableId: string,
      filters: QueryFilters,
      params: QueryParameters & { immediate?: boolean },
    ) {
      // Option to skip waiting for document initialization.
      const immediate = isAffirmative(params.immediate);
      if (!Object.keys(filters).every(col => Array.isArray(filters[col]))) {
        throw new ApiError("Invalid query: filter values must be arrays", 400);
      }
      const session = docSessionFromRequest(req);
      const { tableData } = await handleSandboxError(tableId, [], activeDoc.fetchQuery(
        session, { tableId, filters }, !immediate));
      // For metaTables we don't need to specify columns, search will infer it from the sort expression.
      const isMetaTable = tableId.startsWith("_grist");
      const columns = isMetaTable ? null :
        await handleSandboxError("", [], activeDoc.getTableCols(session, tableId, true));
      // Apply sort/limit parameters, if set.  TODO: move sorting/limiting into data engine
      // and sql.
      return applyQueryParameters(fromTableDataAction(tableData), params, columns);
    }

    async function getTableData(activeDoc: ActiveDoc, req: RequestWithLogin, optTableId?: string) {
      const filters = req.query.filter ? JSON.parse(String(req.query.filter)) : {};
      // Option to skip waiting for document initialization.
      const immediate = isAffirmative(req.query.immediate);
      const tableId = await getRealTableId(optTableId || req.params.tableId, { activeDoc, req });
      const params = getQueryParameters(req);
      return await readTable(req, activeDoc, tableId, filters, { ...params, immediate });
    }

    function asRecords(
      columnData: TableColValues,
      opts?: {
        optTableId?: string;
        includeHidden?: boolean;
        includeId?: boolean;
        cellFormat?: CellFormatType;
      },
    ): TableRecordValue[] {
      const fieldNames = Object.keys(columnData).filter((k) => {
        if (!opts?.includeId && k === "id") {
          return false;
        }
        if (!opts?.includeHidden && isHiddenCol(k)) {
          return false;
        }
        return true;
      });
      const keepExceptions = (opts?.cellFormat === "typed");
      return columnData.id.map((id, index) => {
        const result: TableRecordValue = { id, fields: {} };
        for (const key of fieldNames) {
          let value = columnData[key][index];
          if (!keepExceptions && isRaisedException(value)) {
            _.set(result, ["errors", key], (value as string[])[1]);
            value = null;
          }
          result.fields[key] = value;
        }
        return result;
      });
    }

    async function getTableRecords(
      activeDoc: ActiveDoc, req: RequestWithLogin,
      opts?: { optTableId?: string; includeHidden?: boolean, cellFormat?: CellFormatType },
    ): Promise<TableRecordValue[]> {
      const columnData = await getTableData(activeDoc, req, opts?.optTableId);
      return asRecords(columnData, opts);
    }

    // Get the specified table in column-oriented format
    this._app.get("/api/docs/:docId/tables/:tableId/data", canView,
      withDoc(async (activeDoc, req, res) => {
        res.json(await getTableData(activeDoc, req));
      }),
    );

    // Get the specified table in record-oriented format
    this._app.get("/api/docs/:docId/tables/:tableId/records", canView,
      withDoc(async (activeDoc, req, res) => {
        const cellFormat = getCellFormatParameter(req);
        const records = await getTableRecords(activeDoc, req,
          { includeHidden: isAffirmative(req.query.hidden), cellFormat },
        );
        res.json({ records });
      }),
    );

    // Get the specified table in record-oriented format, with parameters in the POST body.
    this._app.post("/api/docs/:docId/tables/:tableId/records/list", canView, validate(RecordsListPost),
      withDoc(async (activeDoc, req, res) => {
        const params = req.body as Types.RecordsListPost;
        const tableId = await getRealTableId(req.params.tableId, { activeDoc, req });
        const columnData = await readTable(req, activeDoc, tableId, params.filter ?? {}, params);
        const records = asRecords(columnData, { includeHidden: params.hidden, cellFormat: params.cellFormat });
        res.json({ records });
      }),
    );

    // Get the columns of the specified table in recordish format
    this._app.get("/api/docs/:docId/tables/:tableId/columns", canView,
      withDoc(async (activeDoc, req, res) => {
        const tableId = await getRealTableId(req.params.tableId, { activeDoc, req });
        const includeHidden = isAffirmative(req.query.hidden);
        const columns = await handleSandboxError("", [],
          activeDoc.getTableCols(docSessionFromRequest(req), tableId, includeHidden));
        res.json({ columns });
      }),
    );

    // Get the tables of the specified document in recordish format
    this._app.get("/api/docs/:docId/tables", canView,
      withDoc(async (activeDoc, req, res) => {
        const expand = optStringParam(req.query.expand, "expand")?.split(",") ?? [];
        const expandOptions = ExpandTableOption.checkAll(expand);
        const includeHidden = isAffirmative(req.query.hidden);
        const tables = await handleSandboxError("", [],
          activeDoc.getTables(docSessionFromRequest(req), expandOptions, includeHidden));
        res.json({ tables });
      }),
    );

    // The upload should be a multipart post with an 'upload' field containing one or more files.
    // Returns the list of rowIds for the rows created in the _grist_Attachments table.
    this._app.post("/api/docs/:docId/attachments", canEdit, withDoc(async (activeDoc, req, res) => {
      const uploadResult = await handleUpload(req, res);
      res.json(await activeDoc.addAttachments(docSessionFromRequest(req), uploadResult.uploadId));
    }));

    // Doc-scoped upload: registers an upload in globalUploadSet on the doc-owning worker.
    // The resulting uploadId is then consumable on this same worker.
    // DocApiProxy ensures requests land on the right worker, even when a load balancer sends it to a different node.
    this._app.post("/api/docs/:docId/uploads", canView, withDoc(async (activeDoc, req, res) => {
      res.json(await handleUpload(req, res));
    }));

    // Select the fields from an attachment record that we want to return to the user,
    // and convert the timeUploaded from a number to an ISO string.
    function cleanAttachmentRecord(record: MetaRowRecord<"_grist_Attachments">) {
      const { fileName, fileSize, timeUploaded: time } = record;
      const timeUploaded = (typeof time === "number") ? new Date(time).toISOString() : undefined;
      return { fileName, fileSize, timeUploaded };
    }

    // Returns cleaned metadata for all attachments in /records format.
    this._app.get("/api/docs/:docId/attachments", canView, withDoc(async (activeDoc, req, res) => {
      const rawRecords = await getTableRecords(activeDoc, req, { optTableId: "_grist_Attachments" });
      const records = rawRecords.map(r => ({
        id: r.id,
        fields: cleanAttachmentRecord(r.fields as MetaRowRecord<"_grist_Attachments">),
      }));
      res.json({ records });
    }));

    // Starts transferring all attachments to the named store, if it exists.
    this._app.post("/api/docs/:docId/attachments/transferAll", isOwnerWrite,
      withDoc(async (activeDoc, req, res) => {
        await activeDoc.startTransferringAllAttachmentsToDefaultStore();
        // Respond with the current status to allow for immediate UI updates.
        res.json(await activeDoc.attachmentTransferStatus());
      }));

    // Returns the status of any current / pending attachment transfers
    this._app.get("/api/docs/:docId/attachments/transferStatus", canView, withDoc(async (activeDoc, req, res) => {
      res.json(await activeDoc.attachmentTransferStatus());
    }));

    this._app.get("/api/docs/:docId/attachments/store", canView,
      withDoc(async (activeDoc, req, res) => {
        const storeId = await activeDoc.getAttachmentStore();
        res.json({
          type: storeId ? "external" : "internal",
        });
      }),
    );

    this._app.post("/api/docs/:docId/attachments/store", isOwnerWrite, validate(SetAttachmentStorePost),
      withDoc(async (activeDoc, req, res) => {
        const body = req.body as Types.SetAttachmentStorePost;
        if (body.type === "internal") {
          await activeDoc.setAttachmentStoreFromLabel(docSessionFromRequest(req), undefined);
        }

        if (body.type === "external") {
          const storeLabel = getConfiguredStandardAttachmentStore();
          if (storeLabel === undefined) {
            throw new ApiError("server is not configured with an external store", 400);
          }
          // This store might not exist - that's acceptable, and should be handled elsewhere.
          await activeDoc.setAttachmentStoreFromLabel(docSessionFromRequest(req), storeLabel);
        }

        res.json({
          store: await activeDoc.getAttachmentStore(),
        });
      }),
    );

    this._app.get("/api/docs/:docId/attachments/stores", isOwnerRead,
      withDoc(async (activeDoc, req, res) => {
        const configs = this._attachmentStoreProvider.listAllConfigs();
        const labels: Types.AttachmentStoreDesc[] = configs.map(c => ({ label: c.label }));
        res.json({ stores: labels });
      }),
    );

    // Responds with an archive of all attachment contents, with suitable Content-Type and Content-Disposition.
    this._app.get("/api/docs/:docId/attachments/archive", canView, withDoc(async (activeDoc, req, res) => {
      const archiveFormatStr = optStringParam(req.query.format, "format", {
        allowed: CreatableArchiveFormats.values,
        allowEmpty: true,
      });

      const archiveFormat = CreatableArchiveFormats.parse(archiveFormatStr) || "zip";
      const archive = await activeDoc.getAttachmentsArchive(docSessionFromRequest(req), archiveFormat);
      const docName = await this._getDownloadFilename(req, "Attachments", activeDoc.doc);
      res.status(200)
        .type(archive.mimeType)
        // Construct a content-disposition header of the form 'attachment; filename="NAME"'
        .set("Content-Disposition",
          contentDisposition(`${docName}.${archive.fileExtension}`, { type: "attachment" }))
        // Avoid storing because this could be huge.
        .set("Cache-Control", "no-store");

      try {
        await archive.packInto(res, { endDestStream: false });
      } catch (err) {
        if (!res.headersSent) {
          // Nothing streamed yet, so report a regular error response.
          res.removeHeader("Content-Type");
          res.removeHeader("Content-Disposition");
          throw err;
        }

        // This only behaves sensibly if the 'download' attribute is on the <a> tag.
        // Otherwise you get a poor user experience, such as:
        // - Destroy the stream: open a new tab with a connection reset error.
        // - Return some data without res.destroy(): download shows as successful, despite being corrupt.
        // Sending headers then resetting the connection shows as 'Download failed', regardless of the
        // 'download' attribute being set.
        res.destroy(err);
        const meta = {
          docId: activeDoc.doc?.id,
          archiveFormat,
          altSessionId: req.altSessionId,
        };
        if (err?.code === "ERR_STREAM_PREMATURE_CLOSE") {
          log.rawWarn("Client closed archive download stream before completion", meta);
        } else {
          log.rawError(`Error while packing attachment archive: ${err.stack ?? err.message}`, meta);
        }
      }
      res.end();
    }));

    this._app.post("/api/docs/:docId/attachments/archive", isOwnerWrite, withDoc(async (activeDoc, req, res) => {
      let archivePromise: Promise<ArchiveUploadResult> | undefined;

      await parseMultipartFormRequest(
        req,
        async (file) => {
          if (archivePromise || !file.name.endsWith(".tar") || file.contentType !== "application/x-tar") { return; }
          archivePromise = activeDoc.addMissingFilesFromArchive(docSessionFromRequest(req), file.stream);
          await archivePromise;
        },
      );

      if (!archivePromise) {
        throw new ApiError("No .tar file found in request", 400);
      }

      // parseMultipartFormRequest ignores handler errors.
      // Await this here to ensure errors are thrown.
      try {
        res.json(await archivePromise);
      } catch (err) {
        if (err instanceof Error && err.message === "Unexpected end of data") {
          throw new Error("File is not a valid .tar");
        }
        throw err;
      }
    }));

    // Returns cleaned metadata for a given attachment ID (i.e. a rowId in _grist_Attachments table).
    this._app.get("/api/docs/:docId/attachments/:attId", canView, withDoc(async (activeDoc, req, res) => {
      const attId = integerParam(req.params.attId, "attId");
      const options = getExtraAttachmentOptions(req);
      const attRecord = await activeDoc.getAttachmentMetadata(docSessionFromRequest(req), attId, options);
      res.json(cleanAttachmentRecord(attRecord));
    }));

    // Responds with attachment contents, with suitable Content-Type and Content-Disposition.
    this._app.get("/api/docs/:docId/attachments/:attId/download", canView, withDoc(async (activeDoc, req, res) => {
      const attId = integerParam(req.params.attId, "attId");
      const options = getExtraAttachmentOptions(req);
      // getAttachmentData below will throw if user does not have access to attachment.
      const attRecord = activeDoc.getAttachmentMetadataWithoutAccessControl(attId);
      const fileIdent = attRecord.fileIdent as string;
      const ext = path.extname(fileIdent);

      // Only text/html is forced to download, kept as a blocklist for backward compatibility.
      // Other types can also run script when navigated to directly (e.g. SVG, XHTML); the CSP
      // sandbox header below is the real mitigation. This should eventually flip to an allowlist
      // of known-inert types (images, PDF, plain text).
      let inline = isAffirmative(req.query.inline);
      if (mimeTypes.lookup(ext) === "text/html") { inline = false; }

      const nameOverride = optStringParam(req.query.name, "name");
      const origName = attRecord.fileName as string;
      const derivedName = ext ? path.basename(origName, path.extname(origName)) + ext : origName;
      const fileName = nameOverride ?? derivedName;

      try {
        const fileData = await activeDoc.getAttachmentData(docSessionFromRequest(req), attRecord, options);
        res.status(200)
          .type(ext)
          .set("Content-Disposition", contentDisposition(fileName, { type: inline ? "inline" : "attachment" }))
          .set("Cache-Control", "private, max-age=3600")
          .set("Content-Security-Policy", "sandbox; default-src 'none'")
          .send(fileData);
      } catch (e) {
        // Avoid ACL denials becoming 500 internal server errors.
        if (e instanceof ErrorWithCode && e.code === "ACL_DENY") {
          res.status(404).send(e.message);
          return;
        }
        throw e;
      }
    }));

    // Mostly for testing
    this._app.post("/api/docs/:docId/attachments/updateUsed", canEdit, withDoc(async (activeDoc, req, res) => {
      await activeDoc.updateUsedAttachmentsIfNeeded();
      res.json(null);
    }));
    this._app.post("/api/docs/:docId/attachments/removeUnused", isOwnerWrite,
      withDoc(async (activeDoc, req, res) => {
        const expiredOnly = isAffirmative(req.query.expiredonly);
        const verifyFiles = isAffirmative(req.query.verifyfiles);
        await activeDoc.removeUnusedAttachments(expiredOnly);
        if (verifyFiles) {
          await verifyAttachmentFiles(activeDoc);
        }
        res.json(null);
      }));
    this._app.post("/api/docs/:docId/attachments/verifyFiles", isOwnerRead, withDoc(async (activeDoc, req, res) => {
      await verifyAttachmentFiles(activeDoc);
      res.json(null);
    }));

    async function verifyAttachmentFiles(activeDoc: ActiveDoc) {
      assert.deepStrictEqual(
        await activeDoc.docStorage.all(`SELECT DISTINCT fileIdent AS ident FROM _grist_Attachments ORDER BY ident`),
        await activeDoc.docStorage.all(`SELECT                       ident FROM _gristsys_Files    ORDER BY ident`),
      );
    }

    // Adds records given in a column oriented format,
    // returns an array of row IDs
    this._app.post("/api/docs/:docId/tables/:tableId/data", canEdit,
      withDoc(async (activeDoc, req, res) => {
        const colValues = req.body as BulkColValues;
        const linkId = getDocSessionShare(docSessionFromRequest(req));
        if (linkId) {
          if (!activeDoc.docData) { throw new ApiError("DocData not available", 500); }
          this._assertFormDataSubmissionLengths({
            docData: activeDoc.docData,
            linkId,
            tableId: req.params.tableId,
            colValues,
          });
        }
        const count = colValues[Object.keys(colValues)[0]].length;
        const op = await getTableOperations(req, activeDoc);
        const ids = await op.addRecords(count, colValues);
        res.json(ids);
      }),
    );

    // Adds records given in a record oriented format,
    // returns in the same format as GET /records but without the fields object for now
    // WARNING: The `req.body` object is modified in place.
    this._app.post("/api/docs/:docId/tables/:tableId/records", canEdit,
      withDoc(async (activeDoc, req, res) => {
        let body = req.body;
        if (isAffirmative(req.query.flat)) {
          if (!body.records && Array.isArray(body)) {
            for (const [i, rec] of body.entries()) {
              if (!rec.fields) {
                // If ids arrive in a loosely formatted flat payload,
                // remove them since we cannot honor them. If not loosely
                // formatted, throw an error later. TODO: would be useful
                // to have a way to exclude or rename fields via query
                // parameters.
                if (rec.id) { delete rec.id; }
                body[i] = { fields: rec };
              }
            }
            body = { records: body };
          }
        }
        validateCore(RecordsPost, req, body);
        // A form's "Maximum characters" is part of the form, which is stored in the document,
        // not of the text field's DOM attributes. Check submissions that arrive through a
        // form's share against it (see #2807).
        const linkId = getDocSessionShare(docSessionFromRequest(req));
        if (linkId) {
          if (!activeDoc.docData) { throw new ApiError("DocData not available", 500); }
          this._assertFormSubmissionLengths({
            docData: activeDoc.docData,
            linkId,
            tableId: req.params.tableId,
            records: body.records,
          });
        }
        const ops = await getTableOperations(req, activeDoc);
        const records = await ops.create(body.records);
        if (req.query.utm_source === "grist-forms") {
          activeDoc.logTelemetryEvent(docSessionFromRequest(req), "submittedForm");
        }
        res.json({ records });
      }),
    );

    // A GET /sql endpoint that takes a query like ?q=select+*+from+Table1
    // Not very useful, apart from testing - see the POST endpoint for
    // serious use.
    // If SQL statements that modify the DB are ever supported, they should
    // not be permitted by this endpoint.
    this._app.get(
      "/api/docs/:docId/sql", canView,
      withDoc(async (activeDoc, req, res) => {
        const sql = stringParam(req.query.q, "q");
        await this._runSql(activeDoc, req, res, { sql });
      }));

    // A POST /sql endpoint, accepting a body like:
    // { "sql": "select * from Table1 where name = ?", "args": ["Paul"] }
    // Only SELECT statements are currently supported.
    this._app.post(
      "/api/docs/:docId/sql", canView, validate(SqlPost),
      withDoc(async (activeDoc, req, res) => {
        await this._runSql(activeDoc, req, res, req.body);
      }));

    // Create columns in a table, given as records of the _grist_Tables_column metatable.
    this._app.post("/api/docs/:docId/tables/:tableId/columns", canEdit, validate(ColumnsPost),
      withDoc(async (activeDoc, req, res) => {
        const body = req.body as Types.ColumnsPost;
        const tableId = await getRealTableId(req.params.tableId, { activeDoc, req });
        const actions = body.columns.map(({ fields, id: colId }) =>
          // AddVisibleColumn adds the column to all widgets of the table.
          // This isn't necessarily what the user wants, but it seems like a good default.
          // Maybe there should be a query param to control this?
          ["AddVisibleColumn", tableId, colId, fields || {}],
        );
        const { retValues } = await handleSandboxError(tableId, [],
          activeDoc.applyUserActions(docSessionFromRequest(req), actions),
        );
        const columns = retValues.map(({ colId }) => ({ id: colId }));
        res.json({ columns });
      }),
    );

    // Create new tables in a doc. Unlike POST /records or /columns, each 'record' (table) should have a `columns`
    // property in the same format as POST /columns above, and no `fields` property.
    this._app.post("/api/docs/:docId/tables", canEdit, validate(TablesPost),
      withDoc(async (activeDoc, req, res) => {
        const body = req.body as Types.TablesPost;
        const actions = body.tables.map(({ columns, id }) => {
          const colInfos = columns.map(({ fields, id: colId }) => ({ ...fields, id: colId }));
          return ["AddTable", id, colInfos];
        });
        const { retValues } = await activeDoc.applyUserActions(docSessionFromRequest(req), actions);
        const tables = retValues.map(({ table_id }) => ({ id: table_id }));
        res.json({ tables });
      }),
    );

    this._app.post("/api/docs/:docId/tables/:tableId/data/delete", canEdit, withDoc(async (activeDoc, req, res) => {
      const rowIds = req.body;
      const op = await getTableOperations(req, activeDoc);
      await op.destroy(rowIds);
      res.json(null);
    }));

    // Download full document
    // TODO: look at download behavior if ActiveDoc is shutdown during call (cannot
    // use withDoc wrapper)
    this._app.get("/api/docs/:docId/download", canView, throttled(async (req, res) => {
      // Support a dryRun flag to check if user has the right to download the
      // full document.
      const dryRun = isAffirmative(req.query.dryrun || req.query.dryRun);
      const dryRunSuccess = () => res.status(200).json({ dryRun: "allowed" });

      const filename = await this._getDownloadFilename(req);

      // We want to be have a way download broken docs that ActiveDoc may not be able
      // to load.  So, if the user owns the document, we unconditionally let them
      // download.
      if (await this._isOwner(req, { acceptTrunkForSnapshot: true })) {
        if (dryRun) { dryRunSuccess(); return; }
        try {
          // We carefully avoid creating an ActiveDoc for the document being downloaded,
          // in case it is broken in some way.  It is convenient to be able to download
          // broken files for diagnosis/recovery.
          return await this._docWorker.downloadDoc(req, res, this._docManager.storageManager, filename);
        } catch (e) {
          if (e.message?.match(/does not exist yet/)) {
            // The document has never been seen on file system / s3.  It may be new, so
            // we try again after having created an ActiveDoc for the document.
            await this._getActiveDoc(req);
            return this._docWorker.downloadDoc(req, res, this._docManager.storageManager, filename);
          } else {
            throw e;
          }
        }
      } else {
        // If the user is not an owner, we load the document as an ActiveDoc, and then
        // check if the user has download permissions.
        const activeDoc = await this._getActiveDoc(req);
        if (!await activeDoc.canDownload(docSessionFromRequest(req))) {
          throw new ApiError("not authorized to download this document", 403);
        }
        if (dryRun) { dryRunSuccess(); return; }
        return this._docWorker.downloadDoc(req, res, this._docManager.storageManager, filename);
      }
    }));

    // Fork the specified document.
    this._app.post("/api/docs/:docId/fork", canView, withDoc(async (activeDoc, req, res) => {
      const result = await activeDoc.fork(docSessionFromRequest(req));
      res.json(result);
    }));

    // Initiate a fork.  Used internally to implement ActiveDoc.fork.  Only usable via a Permit.
    this._app.post("/api/docs/:docId/create-fork", canEdit, throttled(async (req, res) => {
      const docId = stringParam(req.params.docId, "docId");
      const srcDocId = stringParam(req.body.srcDocId, "srcDocId");
      if (srcDocId !== req.specialPermit?.otherDocId) { throw new Error("access denied"); }
      const fname = await this._docManager.storageManager.prepareFork(srcDocId, docId);
      await filterDocumentInPlace(docSessionFromRequest(req), fname, makeFilterOptions());
      res.json({ srcDocId, docId });
    }));

    // Update records given in column format
    // The records to update are identified by their id column.
    this._app.patch("/api/docs/:docId/tables/:tableId/data", canEdit,
      withDoc(async (activeDoc, req, res) => {
        const columnValues = req.body;
        const rowIds = columnValues.id;
        // sandbox expects no id column
        delete columnValues.id;
        const ops = await getTableOperations(req, activeDoc);
        await ops.updateRecords(columnValues, rowIds);
        res.json(null);
      }),
    );

    // Update records given in records format
    this._app.patch("/api/docs/:docId/tables/:tableId/records", canEdit, validate(RecordsPatch),
      withDoc(async (activeDoc, req, res) => {
        const body = req.body as Types.RecordsPatch;
        const ops = await getTableOperations(req, activeDoc);
        await ops.update(body.records);
        res.json(null);
      }),
    );

    // Delete records
    this._app.post("/api/docs/:docId/tables/:tableId/records/delete", canEdit,
      withDoc(async (activeDoc, req, res) => {
        const rowIds = req.body;
        const op = await getTableOperations(req, activeDoc);
        await op.destroy(rowIds);
        res.json(null);
      }),
    );

    // Update columns given in records format
    this._app.patch("/api/docs/:docId/tables/:tableId/columns", canEdit, validate(ColumnsPatch),
      withDoc(async (activeDoc, req, res) => {
        const tablesTable = activeDoc.docData!.getMetaTable("_grist_Tables");
        const columnsTable = activeDoc.docData!.getMetaTable("_grist_Tables_column");
        const tableId = await getRealTableId(req.params.tableId, { activeDoc, req });
        const tableRef = tablesTable.findMatchingRowId({ tableId });
        if (!tableRef) {
          throw new ApiError(`Table not found "${tableId}"`, 404);
        }
        const body = req.body as Types.ColumnsPatch;
        const columns: Types.Record[] = body.columns.map((col) => {
          const id = columnsTable.findMatchingRowId({ parentId: tableRef, colId: col.id });
          if (!id) {
            throw new ApiError(`Column not found "${col.id}"`, 404);
          }
          return { ...col, id };
        });
        const ops = await getTableOperations(req, activeDoc, "_grist_Tables_column");
        await ops.update(columns);
        res.json(null);
      }),
    );

    // Update tables given in records format
    this._app.patch("/api/docs/:docId/tables", canEdit, validate(TablesPatch),
      withDoc(async (activeDoc, req, res) => {
        const tablesTable = activeDoc.docData!.getMetaTable("_grist_Tables");
        const body = req.body as Types.TablesPatch;
        const tables: Types.Record[] = body.tables.map((table) => {
          const id = tablesTable.findMatchingRowId({ tableId: table.id });
          if (!id) {
            throw new ApiError(`Table not found "${table.id}"`, 404);
          }
          return { ...table, id };
        });
        const ops = await getTableOperations(req, activeDoc, "_grist_Tables");
        await ops.update(tables);
        res.json(null);
      }),
    );

    // Add or update records given in records format
    this._app.put("/api/docs/:docId/tables/:tableId/records", canEdit, validate(RecordsPut),
      withDoc(async (activeDoc, req, res) => {
        const ops = await getTableOperations(req, activeDoc);
        const body = req.body as Types.RecordsPut;
        const options = {
          add: !isAffirmative(req.query.noadd),
          update: !isAffirmative(req.query.noupdate),
          onMany: stringParam(req.query.onmany || "first", "onmany", {
            allowed: ["first", "none", "all"],
          }) as "first" | "none" | "all" | undefined,
          allowEmptyRequire: isAffirmative(req.query.allow_empty_require),
        };
        res.json(await ops.upsert(body.records, options));
      }),
    );

    // Add or update records given in records format
    this._app.put("/api/docs/:docId/tables/:tableId/columns", canEdit, validate(ColumnsPut),
      withDoc(async (activeDoc, req, res) => {
        const tablesTable = activeDoc.docData!.getMetaTable("_grist_Tables");
        const columnsTable = activeDoc.docData!.getMetaTable("_grist_Tables_column");
        const tableId = await getRealTableId(req.params.tableId, { activeDoc, req });
        const tableRef = tablesTable.findMatchingRowId({ tableId });
        if (!tableRef) {
          throw new ApiError(`Table not found "${tableId}"`, 404);
        }
        const body = req.body as Types.ColumnsPut;

        const addActions: UserAction[] = [];
        const updateActions: UserAction[] = [];
        const updatedColumnsIds = new Set();

        for (const col of body.columns) {
          const id = columnsTable.findMatchingRowId({ parentId: tableRef, colId: col.id });
          if (id) {
            updateActions.push(["UpdateRecord", "_grist_Tables_column", id, col.fields]);
            updatedColumnsIds.add(id);
          } else {
            addActions.push(["AddVisibleColumn", tableId, col.id, col.fields]);
          }
        }

        const getRemoveAction = async () => {
          const columns = await handleSandboxError("", [],
            activeDoc.getTableCols(docSessionFromRequest(req), tableId));
          const columnsToRemove = columns
            .map(col => col.fields.colRef)
            .filter(colRef => !updatedColumnsIds.has(colRef));

          return ["BulkRemoveRecord", "_grist_Tables_column", columnsToRemove];
        };

        const actions = [
          ...(!isAffirmative(req.query.noupdate) ? updateActions : []),
          ...(!isAffirmative(req.query.noadd) ? addActions : []),
          ...(isAffirmative(req.query.replaceall) ? [await getRemoveAction()] : []),
        ];
        await handleSandboxError(tableId, [],
          activeDoc.applyUserActions(docSessionFromRequest(req), actions),
        );
        res.json(null);
      }),
    );

    this._app.delete("/api/docs/:docId/tables/:tableId/columns/:colId", canEdit,
      withDoc(async (activeDoc, req, res) => {
        const { colId } = req.params;
        const tableId = await getRealTableId(req.params.tableId, { activeDoc, req });
        const actions = [["RemoveColumn", tableId, colId]];
        await handleSandboxError(tableId, [colId],
          activeDoc.applyUserActions(docSessionFromRequest(req), actions),
        );
        res.json(null);
      }),
    );

    // Reload a document forcibly (in fact this closes the doc, it will be automatically
    // reopened on use).
    this._app.post("/api/docs/:docId/force-reload", canEditNotWriting, async (req, res) => {
      const mreq = req as RequestWithLogin;
      const activeDoc = await this._getActiveDoc(mreq);
      const document = activeDoc.doc || { id: activeDoc.docName };
      await activeDoc.reloadDoc();
      this._logReloadDocumentEvents(mreq, document);
      res.json(null);
    });

    this._app.post("/api/docs/:docId/recover", canEdit, throttled(async (req, res) => {
      const recoveryModeRaw = req.body.recoveryMode;
      const recoveryMode = (typeof recoveryModeRaw === "boolean") ? recoveryModeRaw : undefined;
      if (!await this._isOwner(req)) { throw new Error("Only owners can control recovery mode"); }
      this._docManager.setRecovery(getDocId(req), recoveryMode ?? true);
      const activeDoc = await this._docManager.fetchDoc(docSessionFromRequest(req), getDocId(req), recoveryMode);
      res.json({
        recoveryMode: activeDoc.recoveryMode,
      });
    }));

    // DELETE /api/docs/:docId
    // Delete the specified doc.
    this._app.delete("/api/docs/:docId", canEditMaybeRemovedOrDisabled, throttled(async (req, res) => {
      const { data } = await this._removeDoc(req, res, true);
      if (data) { this._logDeleteDocumentEvents(req, data); }
    }));

    // POST /api/docs/:docId/remove
    // Soft-delete the specified doc.  If query parameter "permanent" is set,
    // delete permanently.
    this._app.post("/api/docs/:docId/remove", canEditMaybeRemovedOrDisabled, throttled(async (req, res) => {
      const permanent = isParameterOn(req.query.permanent);
      const { data } = await this._removeDoc(req, res, permanent);
      if (data) {
        if (permanent) {
          this._logDeleteDocumentEvents(req, data);
        } else {
          this._logRemoveDocumentEvents(req, data);
        }
      }
    }));

    // POST /api/docs/:docId/disable
    // Disables doc (removes all non-admin access except listing or deleting the doc)
    this._app.post("/api/docs/:docId/disable", requireInstallAdmin, expressWrap(async (req, res) => {
      await this._toggleDisabledStatus(req, res, "disable");
    }));

    // POST /api/docs/:docId/enable
    // Enables the specified doc if it was previously disabled
    this._app.post("/api/docs/:docId/enable", requireInstallAdmin, expressWrap(async (req, res) => {
      await this._toggleDisabledStatus(req, res, "enable");
    }));

    this._app.get("/api/docs/:docId/snapshots", canView, withDoc(async (activeDoc, req, res) => {
      const docSession = docSessionFromRequest(req);
      const { snapshots } = await activeDoc.getSnapshots(docSession, isAffirmative(req.query.raw));
      res.json({ snapshots });
    }));

    this._app.get("/api/docs/:docId/usersForViewAs", isOwnerRead, withDoc(async (activeDoc, req, res) => {
      const docSession = docSessionFromRequest(req);
      res.json(await activeDoc.getUsersForViewAs(docSession));
    }));

    this._app.post("/api/docs/:docId/snapshots/remove", isOwnerWrite, withDoc(async (activeDoc, req, res) => {
      const docSession = docSessionFromRequest(req);
      const snapshotIds = req.body.snapshotIds as string[];
      if (snapshotIds) {
        await activeDoc.removeSnapshots(docSession, snapshotIds);
        res.json({ snapshotIds });
        return;
      }
      if (req.body.select === "unlisted") {
        // Remove any snapshots not listed in inventory.  Ideally, there should be no
        // snapshots, and this undocumented feature is just for fixing up problems.
        const full = (await activeDoc.getSnapshots(docSession, true)).snapshots.map(s => s.snapshotId);
        const listed = new Set((await activeDoc.getSnapshots(docSession)).snapshots.map(s => s.snapshotId));
        const unlisted = full.filter(snapshotId => !listed.has(snapshotId));
        await activeDoc.removeSnapshots(docSession, unlisted);
        res.json({ snapshotIds: unlisted });
        return;
      }
      if (req.body.select === "past") {
        // Remove all but the latest snapshot.  Useful for sanitizing history if something
        // bad snuck into previous snapshots and they are not valuable to preserve.
        const past = (await activeDoc.getSnapshots(docSession, true)).snapshots.map(s => s.snapshotId);
        past.shift();  // remove current version.
        await activeDoc.removeSnapshots(docSession, past);
        res.json({ snapshotIds: past });
        return;
      }
      throw new Error("please specify snapshotIds to remove");
    }));

    this._app.post("/api/docs/:docId/flush", canEditNotWriting, throttled(async (req, res) => {
      const activeDocPromise = this._getActiveDocIfAvailable(req);
      if (!activeDocPromise) {
        // Only need to flush if doc is actually open.
        res.json(false);
        return;
      }
      const activeDoc = await activeDocPromise;
      await activeDoc.flushDoc();
      res.json(true);
    }));

    // Administrative endpoint, that checks if a document is in the expected group,
    // and frees it for reassignment if not.  Has no effect if document is in the
    // expected group.  Does not require specific rights.  Returns true if the document
    // is freed up for reassignment, otherwise false.
    //
    // Optionally accepts a `group` query param for updating the document's group prior
    // to (possible) reassignment. A blank string unsets the current group, if any.
    // (Requires a special permit.)
    this._app.post("/api/docs/:docId/assign", canEditNotWriting, throttled(async (req, res) => {
      const docId = getDocId(req);
      const group = optStringParam(req.query.group, "group");
      if (group !== undefined && req.specialPermit?.action === "assign-doc") {
        if (group.trim() === "") {
          await this._docWorkerMap.removeDocGroup(docId);
        } else {
          await this._docWorkerMap.updateDocGroup(docId, group);
        }
      }
      const status = await this._docWorkerMap.getDocWorker(docId);
      if (!status) { res.json(false); return; }
      const workerGroup = await this._docWorkerMap.getWorkerGroup(status.docWorker.id);
      const docGroup = await this._docWorkerMap.getDocGroup(docId);
      if (docGroup === workerGroup) { res.json(false); return; }
      const activeDoc = await this._getActiveDoc(req);
      await activeDoc.flushDoc();
      // flushDoc terminates once there's no pending operation on the document.
      // There could still be async operations in progress.  We mute their effect,
      // as if they never happened.
      activeDoc.docClients.interruptAllClients();
      activeDoc.setMuted();
      await activeDoc.shutdown();
      await this._docWorkerMap.releaseAssignment(status.docWorker.id, docId);
      res.json(true);
    }));

    // This endpoint cannot use withDoc since it is expected behavior for the ActiveDoc it
    // starts with to become muted.
    this._app.post("/api/docs/:docId/replace", canEdit, throttled(async (req, res) => {
      const docSession = docSessionFromRequest(req);
      const activeDoc = await this._getActiveDoc(req);
      const options: DocReplacementOptions = {};
      if (req.body.sourceDocId) {
        options.sourceDocId = await this._confirmDocIdForRead(req, String(req.body.sourceDocId));
        // Make sure that if we wanted to download the full source, we would be allowed.
        const result = await forwardDocApiRequest(
          await getDocWorkerInternalUrl(this._docWorkerMap, options.sourceDocId), req,
          { method: "GET", subpath: `/api/docs/${options.sourceDocId}/download?dryrun=1` });
        if (result.status !== 200) {
          const jsonResult = JSON.parse(result.text);
          throw new ApiError(jsonResult.error, result.status);
        }
        // We should make sure the source document has flushed recently.
        // It may not be served by the same worker, so work through the api.
        await forwardDocApiRequest(
          await getDocWorkerInternalUrl(this._docWorkerMap, options.sourceDocId), req,
          { method: "POST", subpath: `/api/docs/${options.sourceDocId}/flush` });
        if (req.body.resetTutorialMetadata) {
          const scope = getDocScope(req);
          const tutorialTrunkId = options.sourceDocId;
          await this._dbManager.connection.transaction(async (manager) => {
            // Fetch the tutorial trunk so we can replace the tutorial fork's name.
            const tutorialTrunk = await this._dbManager.getDoc({ ...scope, urlId: tutorialTrunkId }, manager);
            await this._dbManager.updateDocument(
              scope,
              {
                name: tutorialTrunk.name,
                options: {
                  tutorial: {
                    lastSlideIndex: 0,
                    percentComplete: 0,
                  },
                },
              },
              manager,
            );
          });
          const { forkId } = parseUrlId(scope.urlId);
          activeDoc.logTelemetryEvent(docSession, "tutorialRestarted", {
            full: {
              tutorialForkIdDigest: forkId,
              tutorialTrunkIdDigest: tutorialTrunkId,
            },
          });
        }
      }
      if (req.body.snapshotId) {
        options.snapshotId = String(req.body.snapshotId);
      }
      const document = activeDoc.doc || { id: activeDoc.docName };
      await activeDoc.replace(docSession, options);
      this._logReplaceDocumentEvents(req, document, options);
      res.json(null);
    }));

    this._app.get("/api/docs/:docId/states", canView, withDoc(async (activeDoc, req, res) => {
      const docSession = docSessionFromRequest(req);
      res.json(await this._getStates(docSession, activeDoc));
    }));

    this._app.post("/api/docs/:docId/states/remove", isOwnerWrite, withDoc(async (activeDoc, req, res) => {
      const docSession = docSessionFromRequest(req);
      const keep = integerParam(req.body.keep, "keep");
      await activeDoc.deleteActions(docSession, keep);
      this._logTruncateDocumentHistoryEvents(activeDoc, req, { keep });
      res.json(null);
    }));

    this._app.get("/api/docs/:docId/compare/:docId2", canView, withDoc(async (activeDoc, req, res) => {
      const docSession = docSessionFromRequest(req);
      if (!await activeDoc.canCopyEverything(docSession)) {
        throw new ApiError("insufficient access", 403);
      }
      const showDetails = isAffirmative(req.query.detail);
      const maxRows = optIntegerParam(req.query.maxRows, "maxRows", {
        nullable: true,
        isValid: n => n > 0,
      });
      const docId2 = req.params.docId2;
      const comp = await this._compareDoc(req, activeDoc, {
        showDetails,
        docId2,
        maxRows,
      });
      res.json(comp);
    }));

    // Give details about what changed between two versions of a document.
    this._app.get("/api/docs/:docId/compare", canView, withDoc(async (activeDoc, req, res) => {
      const docSession = docSessionFromRequest(req);
      if (!await activeDoc.canCopyEverything(docSession)) {
        throw new ApiError("insufficient access", 403);
      }
      // This could be a relatively slow operation if actions are large.
      const leftHash = stringParam(req.query.left || "HEAD", "left");
      const rightHash = stringParam(req.query.right || "HEAD", "right");
      const maxRows = optIntegerParam(req.query.maxRows, "maxRows", {
        nullable: true,
        isValid: n => n > 0,
      });
      const { states } = await this._getStates(docSession, activeDoc);
      res.json(
        await getChanges(docSession, activeDoc, {
          states,
          leftHash,
          rightHash,
          maxRows,
        }),
      );
    }));

    /**
     * Take the content of the document, relative to a trunk, and make
     * it a proposal to the trunk document.
     */
    this._app.post("/api/docs/:docId/propose", canEdit, withDoc(async (activeDoc, req, res) => {
      const urlId = activeDoc.docName;
      const parts = parseUrlId(urlId || "");
      const retracted = Boolean(req.body.retracted);
      if (!parts.forkId) {
        throw new ApiError("Can only propose from a fork", 400);
      }
      const comparisonUrlId = parts.trunkId;
      const comp = await this._compareDoc(req, activeDoc, {
        showDetails: true,
        docId2: comparisonUrlId,
        maxRows: null,
      });
      const proposal = await this._dbManager.setProposal({
        srcDocId: parts.forkId,
        destDocId: parts.trunkId,
        comparison: comp,
        retracted,
      });
      if (!retracted) {
        // Notify all subscribers of the proposal. This includes changes to an existing proposal;
        // we may want to distinguish updates to existing proposals later, but for now it's simpler
        // just to notify subscribers unconditionally.
        await this._grist.getDocNotificationManager()?.notifySubscribersOfSuggestion(parts.trunkId, proposal);
      }
      res.json(proposal);
    }));

    /**
     * List the proposals associated with a document.
     * if an `outgoing` flag is provided, then proposals
     * where the document is the source are listed. Otherwise
     * proposals where the document is the desination are listed.
     */
    this._app.get("/api/docs/:docId/proposals", canView, withDoc(async (activeDoc, req, res) => {
      const docSession = docSessionFromRequest(req);
      if (!await activeDoc.canCopyEverything(docSession)) {
        throw new ApiError("access denied", 400);
      }
      const parsed = parseUrlId(activeDoc.docName);
      const docId = parsed.forkId || parsed.trunkId;
      const isOutgoing = optBooleanParam(req.query.outgoing, "outgoing");
      const options = isOutgoing ? {
        srcDocId: docId,
      } : {
        destDocId: docId,
      };
      const result = await this._dbManager.getProposals(options);
      const owner = await activeDoc.isOwner(docSession);
      if (!owner) {
        for (const proposal of result) {
          const creator = proposal.srcDoc.creator;
          if (creator.anonymous) {
            proposal.srcDocId = "hidden";
            proposal.srcDoc.id = "hidden";
          }
        }
      }
      await sendReply(req, res, {
        data: { proposals: result },
        status: 200,
      });
    }));

    this._app.post("/api/docs/:docId/proposals/:proposalId/apply", canEdit, withDoc(async (activeDoc, req, res) => {
      const proposalId = integerParam(req.params.proposalId, "proposalId");
      const docSession = docSessionFromRequest(req);
      const changes = await activeDoc.applyProposal(docSession, proposalId);
      await sendReply(req, res, { data: { proposalId, changes }, status: 200 });
    }));

    // Do an import targeted at a specific workspace. Although the URL fits ApiServer, this
    // endpoint is handled only by DocWorker, so is handled here.
    // This endpoint either uploads a new file to import, or accepts an existing uploadId.
    this._app.post("/api/workspaces/:wid/import", expressWrap(async (req, res) => {
      const mreq = req as RequestWithLogin;
      const userId = getUserId(req);
      const wsId = integerParam(req.params.wid, "wid");

      let params: { [key: string]: any } = {};
      if (req.is("multipart/form-data")) {
        const formResult = await handleOptionalUpload(req, res);
        params = formResult.parameters ?? {};
        if (formResult.upload) {
          params.uploadId = formResult.upload.uploadId;
        }
      } else {
        params = req.body;
      }

      const uploadId = integerParam(params.uploadId, "uploadId");

      const browserSettings = params.browserSettings ?? {
        timezone: params.timezone,
        locale: localeFromRequest(req),
      };

      const result = await this._importDocumentToWorkspace(mreq, {
        userId,
        uploadId,
        workspaceId: wsId,
        documentName: optStringParam(params.documentName, "documentName"),
        browserSettings,
      });
      res.json(result);
    }));

    this._app.get("/api/docs/:docId/download/table-schema", canView, withDoc(async (activeDoc, req, res) => {
      const doc = await this._dbManager.getDoc(req);
      const options = await this._getDownloadOptions(req, doc);
      const tableSchema = await collectTableSchemaInFrictionlessFormat(activeDoc, req, options);
      const apiPath = await this._grist.getResourceUrl(doc, { purpose: "api" });
      const query = new URLSearchParams(req.query as { [key: string]: string });
      const tableSchemaPath = `${apiPath}/download/csv?${query.toString()}`;
      res.send({
        format: "csv",
        mediatype: "text/csv",
        encoding: "utf-8",
        path: tableSchemaPath,
        dialect: {
          delimiter: ",",
          doubleQuote: true,
        },
        ...tableSchema,
      });
    }));

    this._app.get("/api/docs/:docId/download/csv", canView, withDoc(async (activeDoc, req, res) => {
      const options = await this._getDownloadOptions(req);

      await downloadDSV(activeDoc, req, res, { ...options, delimiter: "," });
    }));

    this._app.get("/api/docs/:docId/download/tsv", canView, withDoc(async (activeDoc, req, res) => {
      const options = await this._getDownloadOptions(req);

      await downloadDSV(activeDoc, req, res, { ...options, delimiter: "\t" });
    }));

    this._app.get("/api/docs/:docId/download/dsv", canView, withDoc(async (activeDoc, req, res) => {
      const options = await this._getDownloadOptions(req);

      await downloadDSV(activeDoc, req, res, { ...options, delimiter: "💩" });
    }));

    this._app.get("/api/docs/:docId/download/xlsx", canView, withDoc(async (activeDoc, req, res) => {
      const options: DownloadOptions = (!_.isEmpty(req.query) && !_.isEqual(Object.keys(req.query), ["title"])) ?
        await this._getDownloadOptions(req) :
        {
          filename: await this._getDownloadFilename(req),
          header: "label",
        };
      await downloadXLSX(activeDoc, req, res, options);
    }));

    this._app.get("/api/docs/:docId/send-to-drive", canView, decodeGoogleToken, withDoc(exportToDrive));

    /**
     * Send a request to the assistant to get completions. Increases the
     * usage of the assistant for the billing account in case of success.
     */
    this._app.post("/api/docs/:docId/assistant", canView, withDoc(async (activeDoc, req, res) => {
      const docSession = docSessionFromRequest(req);
      const request = req.body;
      res.json(await activeDoc.getAssistance(docSession, request));
    }),
    );

    /**
     * Create a document.
     *
     * When an upload is included, it is imported as the initial state of the document.
     *
     * When a source document id is included, its structure and (optionally) data is
     * included in the new document.
     *
     * In all other cases, the document is left empty.
     *
     * If a workspace id is included, the document will be saved there instead of
     * being left "unsaved".
     *
     * Returns the id of the created document.
     *
     * TODO: unify this with the other document creation and import endpoints.
     */
    this._app.post("/api/docs", checkAnonymousCreation, expressWrap(async (req, res) => {
      const mreq = req as RequestWithLogin;
      const userId = getUserId(req);

      let uploadId: number | undefined;
      let parameters: { [key: string]: any };
      if (req.is("multipart/form-data")) {
        const formResult = await handleOptionalUpload(req, res);
        if (formResult.upload) {
          uploadId = formResult.upload.uploadId;
        }
        parameters = formResult.parameters || {};
      } else {
        parameters = req.body;
      }

      const sourceDocumentId = optStringParam(parameters.sourceDocumentId, "sourceDocumentId");
      const workspaceId = optIntegerParam(parameters.workspaceId, "workspaceId");
      const browserSettings: BrowserSettings = {};
      if (parameters.timezone) { browserSettings.timezone = parameters.timezone; }
      browserSettings.locale = localeFromRequest(req);

      let docId: string;
      if (sourceDocumentId !== undefined) {
        docId = await this._copyDocToWorkspace(req, {
          userId,
          sourceDocumentId,
          workspaceId: integerParam(parameters.workspaceId, "workspaceId"),
          documentName: optStringParam(parameters.documentName, "documentName"),
          asTemplate: optBooleanParam(parameters.asTemplate, "asTemplate"),
        });
      } else if (uploadId !== undefined) {
        const result = await this._importDocumentToWorkspace(mreq, {
          userId,
          uploadId,
          documentName: optStringParam(parameters.documentName, "documentName"),
          workspaceId,
          browserSettings,
        });
        docId = result.id;
        this._logImportDocumentEvents(mreq, result);
      } else if (workspaceId !== undefined) {
        docId = await this._createNewSavedDoc(req, {
          workspaceId: workspaceId,
          documentName: optStringParam(parameters.documentName, "documentName"),
        });
      } else {
        docId = await this._createNewUnsavedDoc(req, {
          userId,
          browserSettings,
        });
      }

      return res.status(200).json(docId);
    }));

    this._app.post("/api/docs/:docId/copy", canView, expressWrap(async (req, res) => {
      const userId = getUserId(req);

      const parameters: { [key: string]: any } = req.body;

      const docId = await this._copyDocToWorkspace(req, {
        userId,
        sourceDocumentId: stringParam(req.params.docId, "docId"),
        workspaceId: optIntegerParam(parameters.workspaceId, "workspaceId"),
        documentName: optStringParam(parameters.documentName, "documentName"),
        asTemplate: optBooleanParam(parameters.asTemplate, "asTemplate"),
      });

      return res.status(200).json(docId);
    }));

    /**
     * Get the specified view section's form data.
     */
    this._app.get("/api/docs/:docId/forms/:vsId", canView,
      withDoc(async (activeDoc, req, res) => {
        if (!activeDoc.docData) {
          throw new ApiError("DocData not available", 500);
        }

        const sectionId = integerParam(req.params.vsId, "vsId");
        const docSession = docSessionFromRequest(req);
        const linkId = getDocSessionShare(docSession);
        if (linkId) {
          /* If accessed via a share, the share's `linkId` will be present and
           * we'll need to check that the form is in fact published, and that the
           * share key is associated with the form, before granting access to the
           * form. */
          this._assertIsPublishedForm({
            docData: activeDoc.docData,
            linkId,
            sectionId,
          });
        }

        const metaTables = await activeDoc.fetchMetaTables(docSession);
        const metaTable = <TableId extends keyof SchemaTypes>(tableId: TableId) =>
          new MetaTableData(tableId, metaTables[tableId] ?? null, schema[tableId]);

        const Views_section = metaTable("_grist_Views_section");
        const section = Views_section.getRecord(sectionId);
        if (!section || !section.tableRef || section.parentKey !== WidgetType.Form) {
          throw new ApiError("Form not found", 404, { code: "FormNotFound" });
        }

        // Covers both access paths (share and in-doc preview), so a form whose records would be
        // refused is never served.
        this._assertFormTableAcceptsRecords({
          docData: activeDoc.docData,
          tableRef: section.tableRef,
        });

        const Views_section_field = metaTable("_grist_Views_section_field");
        const Tables_column = metaTable("_grist_Tables_column");
        const fields = Views_section_field
          .filterRecords({ parentId: sectionId })
          .filter((f) => {
            const col = Tables_column.getRecord(f.colRef);
            // Formulas are currently unsupported.
            return col && !(col.isFormula && col.formula);
          });

        let { layoutSpec: formLayoutSpec } = section;
        if (!formLayoutSpec) {
          formLayoutSpec = JSON.stringify({
            type: "Layout",
            children: [
              { type: "Label" },
              { type: "Label" },
              {
                type: "Section",
                children: [
                  { type: "Label" },
                  { type: "Label" },
                  ...fields.slice(0, INITIAL_FIELDS_COUNT).map(f => ({
                    type: "Field",
                    leaf: f.id,
                  })),
                ],
              },
            ],
          });
        }

        // Cache the table reads based on tableId. We are caching only the promise, not the result.
        const table = _.memoize((tableId: string) =>
          readTable(req, activeDoc, tableId, {}, {}).then(r => asRecords(r, { includeId: true })));

        const getTableValues = async (tableId: string, colId: string) => {
          const records = await table(tableId);
          return records.map(r => [r.id as number, r.fields[colId]] as const);
        };

        const Tables = metaTable("_grist_Tables");

        const getRefTableValues = async (col: MetaRowRecord<"_grist_Tables_column">) => {
          const refTableId = getReferencedTableId(col.type);
          let refColId: string;
          if (col.visibleCol) {
            const refCol = Tables_column.getRecord(col.visibleCol);
            if (!refCol) { return []; }

            refColId = refCol.colId as string;
          } else {
            refColId = "id";
          }
          if (!refTableId || typeof refTableId !== "string" || !refColId) { return []; }

          const values = await getTableValues(refTableId, refColId);
          return values.filter(([_id, value]) => !isBlankValue(value));
        };

        const formFields = await Promise.all(fields.map(async (field) => {
          const col = Tables_column.getRecord(field.colRef);
          if (!col) { throw new Error(`Column ${field.colRef} not found`); }

          const fieldOptions = safeJsonParse(field.widgetOptions as string, {});
          const colOptions = safeJsonParse(col.widgetOptions as string, {});
          const options = { ...colOptions, ...fieldOptions };
          const type = extractTypeFromColType(col.type as string);
          const colId = col.colId as string;

          return [field.id, {
            colId,
            description: fieldOptions.description || col.description,
            question: options.question || col.label || colId,
            options,
            type,
            refValues: isFullReferencingType(col.type) ? await getRefTableValues(col) : null,
          }] as const;
        }));
        const formFieldsById = Object.fromEntries(formFields);

        const getTableName = () => {
          const rawSectionRef = Tables.getRecord(section.tableRef)?.rawViewSectionRef;
          if (!rawSectionRef) { return null; }

          const rawSection = Views_section.getRecord(rawSectionRef);
          return rawSection?.title ?? null;
        };

        const formTableId = await getRealTableId(String(section.tableRef), { activeDoc, req });
        const formTitle = section.title || getTableName() || formTableId;

        this._grist.getTelemetry().logEvent(req, "visitedForm", {
          full: {
            docIdDigest: activeDoc.docName,
            userId: req.userId,
            altSessionId: req.altSessionId,
          },
        });

        res.status(200).json({
          formFieldsById,
          formLayoutSpec,
          formTableId,
          formTitle,
        });
      }),
    );

    // GET /api/docs/:docId/timings
    // Checks if timing is on for the document.
    this._app.get("/api/docs/:docId/timing", isOwnerRead, withDoc(async (activeDoc, req, res) => {
      if (!activeDoc.isTimingOn) {
        res.json({ status: "disabled" });
      } else {
        const timing =  await activeDoc.getTimings();
        const status = timing ? "active" : "pending";
        res.json({ status, timing });
      }
    }));

    // POST /api/docs/:docId/timings/start
    // Start a timing for the document.
    this._app.post("/api/docs/:docId/timing/start", isOwnerRead, withDoc(async (activeDoc, req, res) => {
      if (activeDoc.isTimingOn) {
        res.status(400).json({ error: `Timing already started for ${activeDoc.docName}` });
        return;
      }
      // isTimingOn flag is switched synchronously.
      await activeDoc.startTiming();
      res.sendStatus(200);
    }));

    // POST /api/docs/:docId/timings/stop
    // Stop a timing for the document.
    this._app.post("/api/docs/:docId/timing/stop", isOwnerRead, withDoc(async (activeDoc, req, res) => {
      if (!activeDoc.isTimingOn) {
        res.status(400).json({ error: `Timing not started for ${activeDoc.docName}` });
        return;
      }
      res.json(await activeDoc.stopTiming());
    }));

    const webhooks = new DocApiTriggers(
      this._app,
      this._dbManager,
    );

    webhooks.addEndpoints({
      withDoc,
      checkOwner: this._isOwner.bind(this),
      middlewares: {
        isOwnerRead,
        isOwnerWrite,
        canEdit,
      },
    });
  }

  /**
   * Throws if the specified section is not a published form.
   */
  private _assertIsPublishedForm(params: {
    docData: DocData,
    linkId: string,
    sectionId: number,
  }) {
    const { docData, linkId, sectionId } = params;

    // Check that the request is for a valid section in the document.
    const sections = docData.getMetaTable("_grist_Views_section");
    const section = sections.getRecord(sectionId);
    if (!section) { throw new ApiError("Form not found", 404, { code: "FormNotFound" }); }

    // Check that the section is for a form.
    const sectionShareOptions = safeJsonParse(section.shareOptions, {});
    if (!sectionShareOptions.form) { throw new ApiError("Form not found", 404, { code: "FormNotFound" }); }

    // Check that the form is associated with a share.
    const viewId = section.parentId;
    const pages = docData.getMetaTable("_grist_Pages");
    const page = pages.getRecords().find(p => p.viewRef === viewId);
    if (!page) { throw new ApiError("Form not found", 404, { code: "FormNotFound" }); }

    const shares = docData.getMetaTable("_grist_Shares");
    const share = shares.getRecord(page.shareRef);
    if (!share) { throw new ApiError("Form not found", 404, { code: "FormNotFound" }); }

    // Check that the share's link id matches the expected link id.
    if (share.linkId !== linkId) { throw new ApiError("Form not found", 404, { code: "FormNotFound" }); }

    // Finally, check that both the section and share are published.
    if (!sectionShareOptions.publish || !safeJsonParse(share.options, {})?.publish) {
      throw new ApiError("Form not published", 404, { code: "FormNotPublished" });
    }
  }

  /**
   * Throws if the form's table cannot accept new records, which a form exists to create.
   */
  private _assertFormTableAcceptsRecords(params: {
    docData: DocData,
    tableRef: number,
  }) {
    const { docData, tableRef } = params;

    // Use unfiltered metadata so ACLs don't affect errors.
    const table = docData.getMetaTable("_grist_Tables").getRecord(tableRef);
    if (!table) { throw new ApiError("Form not found", 404, { code: "FormNotFound" }); }

    if (Boolean(table.summarySourceTable) || Boolean(table.locked)) {
      throw new ApiError("Form not published", 404, { code: "FormNotPublished" });
    }
  }

  /**
   * Throws if a record submitted through a form share has a text value longer than the
   * "Maximum characters" set on the matching form field (its `formTextMaximumLength` option).
   *
   * The form page keeps respondents from typing past the limit with the `maxlength` attribute of
   * the text field, which anyone can change in the browser's devtools, or skip altogether by
   * posting to the form's endpoint (see #2807). The limit belongs to the form, which is stored in
   * the document, so the endpoint the form page posts to is where it can be held.
   *
   * Only requests that arrive through a share are checked. A form option describes a form, not
   * the table: the document API is not the form's endpoint, and other ways of writing to the
   * table are not subject to it. Callers are responsible for making that distinction.
   */
  private _assertFormSubmissionLengths(params: {
    docData: DocData,
    linkId: string,
    tableId: string,
    records: Types.RecordsPost["records"],
  }) {
    const limits = this._getFormTextMaximumLengths(params);
    if (limits.size === 0) { return; }

    for (const record of params.records) {
      for (const [colId, value] of Object.entries(record.fields ?? {})) {
        this._assertValueFitsFormLimit(value, limits.get(colId));
      }
    }
  }

  /**
   * Throws if a value submitted through a form share has a text value longer than the matching
   * form field allows. Used by the column-oriented variant of the record creation endpoint.
   */
  private _assertFormDataSubmissionLengths(params: {
    docData: DocData,
    linkId: string,
    tableId: string,
    colValues: BulkColValues,
  }) {
    const limits = this._getFormTextMaximumLengths(params);
    if (limits.size === 0) { return; }

    for (const [colId, values] of Object.entries(params.colValues)) {
      const limit = limits.get(colId);
      if (!limit) { continue; }
      for (const value of values) {
        this._assertValueFitsFormLimit(value, limit);
      }
    }
  }

  private _assertValueFitsFormLimit(value: unknown, limit?: { maximum: number, question: string }) {
    if (!limit) { return; }
    // Text arrives as a string; a number would be stored as its text, so measure that too.
    const text = typeof value === "string" ? value :
      typeof value === "number" ? String(value) : null;
    if (text === null || text.length <= limit.maximum) { return; }

    const message = `Too many characters for "${limit.question}": ` +
      `this form allows at most ${limit.maximum}, but ${text.length} were submitted.`;
    throw new ApiError(message, 400, {
      code: "FormValueTooLong",
      userError: message,
      formValueTooLong: {
        question: limit.question,
        maximum: limit.maximum,
        length: text.length,
      },
    });
  }

  /**
   * Read the text length limits of the forms a share serves for a table, keyed by column id.
   *
   * Finds the share, the pages published through it, the form sections on those pages, and the
   * fields of those sections, then keeps the "Maximum characters" of each field. This mirrors
   * how ACLRulesReader grants a share access to its forms.
   *
   * A page can hold several forms over the same table, and a submission doesn't say which one it
   * came from, so for a column with more than one limit the most permissive one is kept: refusing
   * a value that one of the forms allows would be wrong, while a value no form allows is still
   * refused.
   */
  private _getFormTextMaximumLengths(params: {
    docData: DocData,
    linkId: string,
    tableId: string,
  }): Map<string, { maximum: number, question: string }> {
    const { docData, linkId, tableId } = params;
    const limits = new Map<string, { maximum: number, question: string }>();

    // Use unfiltered metadata throughout: ACLs must not be able to hide a limit from the check.
    const shareIds = new Set(docData.getMetaTable("_grist_Shares").getRecords()
      .filter(share => share.linkId === linkId)
      .map(share => share.id));
    if (shareIds.size === 0) { return limits; }

    const viewIds = new Set(docData.getMetaTable("_grist_Pages").getRecords()
      .filter(page => shareIds.has(page.shareRef))
      .map(page => page.viewRef));
    if (viewIds.size === 0) { return limits; }

    const tables = docData.getMetaTable("_grist_Tables").getRecords();
    const table = tables.find(t => t.tableId === tableId) ??
      (/^\d+$/.test(tableId) ? tables.find(t => t.id === Number(tableId)) : undefined);
    if (!table) { return limits; }

    const sectionIds = new Set(docData.getMetaTable("_grist_Views_section").getRecords()
      .filter((section) => {
        const shareOptions = safeJsonParse(section.shareOptions, {});
        return viewIds.has(section.parentId) &&
          section.tableRef === table.id &&
          Boolean(shareOptions.publish) &&
          Boolean(shareOptions.form);
      })
      .map(section => section.id));
    if (sectionIds.size === 0) { return limits; }

    const columns = new Map(docData.getMetaTable("_grist_Tables_column").getRecords()
      .map(column => [column.id, column] as const));

    for (const field of docData.getMetaTable("_grist_Views_section_field").getRecords()) {
      if (!sectionIds.has(field.parentId)) { continue; }
      const column = columns.get(field.colRef);
      if (!column) { continue; }

      // Merge column and field widget options the same way the form endpoint does.
      const options = {
        ...safeJsonParse(column.widgetOptions, {}),
        ...safeJsonParse(field.widgetOptions, {}),
      };
      const maximum = Math.floor(Number(options.formTextMaximumLength) || 0);
      if (maximum <= 0) { continue; }

      const colId = column.colId;
      const existing = limits.get(colId);
      if (existing && existing.maximum >= maximum) { continue; }
      limits.set(colId, { maximum, question: options.question || column.label || colId });
    }

    return limits;
  }

  private async _copyDocToWorkspace(req: Request, options: {
    userId: number,
    sourceDocumentId: string,
    workspaceId?: number,
    documentName?: string,
    asTemplate?: boolean,
  }): Promise<string> {
    const mreq = req as RequestWithLogin;
    const { userId, sourceDocumentId, workspaceId, documentName, asTemplate = false } = options;

    // First, upload a copy of the document.
    let uploadResult;
    try {
      const accessId = makeAccessId(req, getAuthorizedUserId(req));
      uploadResult = await fetchDoc(this._grist, this._docWorkerMap, sourceDocumentId, req, accessId, asTemplate);
      globalUploadSet.changeUploadName(uploadResult.uploadId, accessId, `${documentName ?? sourceDocumentId}.grist`);
    } catch (err) {
      if ((err as ApiError).status === 403) {
        throw new ApiError("Insufficient access to document to copy it entirely", 403);
      }

      throw err;
    }

    // Then, import the copy to the workspace.
    const { id, title: name } = await this._docManager.importDocToWorkspace(mreq, {
      userId,
      uploadId: uploadResult.uploadId,
      documentName,
      workspaceId,
      telemetryMetadata: {
        limited: {
          isImport: false,
          sourceDocIdDigest: sourceDocumentId,
        },
        full: {
          userId: mreq.userId,
          altSessionId: mreq.altSessionId,
        },
      },
    });
    this._logDuplicateDocumentEvents(mreq, {
      original: { id: sourceDocumentId },
      duplicate: {
        id,
        name,
        workspace: workspaceId !== undefined ? { id: workspaceId } : undefined,
      },
      asTemplate,
    })
      .catch(e => log.error("DocApi failed to log duplicate document events", e));
    return id;
  }

  private async _importDocumentToWorkspace(mreq: RequestWithLogin, options: {
    userId: number,
    uploadId: number,
    documentName?: string,
    workspaceId?: number,
    browserSettings?: BrowserSettings,
  }) {
    const result = await this._docManager.importDocToWorkspace(mreq, {
      userId: options.userId,
      uploadId: options.uploadId,
      documentName: options.documentName,
      workspaceId: options.workspaceId,
      browserSettings: options.browserSettings,
      telemetryMetadata: {
        limited: {
          isImport: true,
          sourceDocIdDigest: undefined,
        },
        full: {
          userId: mreq.userId,
          altSessionId: mreq.altSessionId,
        },
      },
    });
    this._logImportDocumentEvents(mreq, result);
    return result;
  }

  private async _createNewSavedDoc(req: Request, options: {
    workspaceId: number,
    documentName?: string,
  }): Promise<string> {
    const { documentName, workspaceId } = options;
    const { status, data, errMessage } = await this._dbManager.addDocument(getScope(req), workspaceId, {
      name: documentName ?? req.t("DocApi.UntitledDocument"),
    });
    if (status !== 200) {
      throw new ApiError(errMessage || "unable to create document", status);
    }

    this._logCreateDocumentEvents(req, data!);
    return data!.id;
  }

  private async _createNewUnsavedDoc(req: Request, options: {
    userId: number,
    browserSettings?: BrowserSettings,
  }): Promise<string> {
    const mreq = req as RequestWithLogin;
    const { userId, browserSettings } = options;
    const isAnonymous = isAnonymousUser(req);
    const result = makeForkIds({
      userId,
      isAnonymous,
      trunkDocId: NEW_DOCUMENT_CODE,
      trunkUrlId: NEW_DOCUMENT_CODE,
    });
    const id = result.docId;
    await this._docManager.createNamedDoc(
      makeExceptionalDocSession("nascent", { req: mreq, browserSettings }),
      id,
    );
    this._logCreateDocumentEvents(req as RequestWithLogin, { id, name: "Untitled" });
    return id;
  }

  private async _confirmDocIdForRead(req: Request, urlId: string): Promise<string> {
    return confirmDocIdForRead(this._dbManager, req, urlId);
  }

  private async _getDownloadFilename(req: Request, tableId?: string, optDoc?: Document): Promise<string> {
    let filename = optStringParam(req.query.title, "title");
    if (!filename) {
      // Query DB for doc metadata to get the doc data.
      const doc = optDoc || await this._dbManager.getDoc(req);
      const docTitle = doc.name;
      const suffix = tableId ? (tableId === docTitle ? "" : `-${tableId}`) : "";
      filename = docTitle + suffix || "document";
    }
    return filename;
  }

  private async _getDownloadOptions(req: Request, doc?: Document): Promise<DownloadOptions> {
    const params = parseExportParameters(req);
    return {
      ...params,
      filename: await this._getDownloadFilename(req, params.tableId, doc),
    };
  }

  private _getActiveDoc(req: RequestWithLogin): Promise<ActiveDoc> {
    return this._docManager.fetchDoc(docSessionFromRequest(req), getDocId(req));
  }

  private _getActiveDocIfAvailable(req: RequestWithLogin): Promise<ActiveDoc> | undefined {
    return this._docManager.getActiveDoc(getDocId(req));
  }

  /**
   * Disallow document creation for anonymous users if GRIST_ANON_PLAYGROUND is set to false.
   */
  private async _checkAnonymousCreation(req: Request, res: Response, next: NextFunction) {
    if (isAnonymousUser(req) && !getAnonPlaygroundEnabled()) {
      throw new ApiError("Anonymous document creation is disabled", 403);
    }
    next();
  }

  private async _assertAccess(role: "viewers" | "editors" | "owners" | null,
    options: { allowRemovedOrDisabled?: boolean, writes?: boolean },
    req: Request, res: Response, next: NextFunction) {
    const scope = getDocScope(req);
    const allowRemovedOrDisabled =
      scope.showAll || scope.showRemoved || Boolean(options.allowRemovedOrDisabled);
    const docAuth = await getOrSetDocAuth(req as RequestWithLogin, this._dbManager, scope.urlId);
    if (role) {
      assertAccess(role, docAuth, {
        allowRemoved: allowRemovedOrDisabled,
        allowDisabled: allowRemovedOrDisabled,
        writes: options.writes });
    }
    next();
  }

  /**
   * Check if user is an owner of the document.
   * If acceptTrunkForSnapshot is set, being an owner of the trunk of the document (if it is a
   * snapshot) is sufficient. Uses cachedDoc, which could be stale if access has changed recently.
   */
  private async _isOwner(req: Request, options?: { acceptTrunkForSnapshot?: boolean }) {
    const scope = getDocScope(req);
    const docAuth = await getOrSetDocAuth(req as RequestWithLogin, this._dbManager, scope.urlId);
    if (docAuth.access === "owners") {
      return true;
    }
    if (options?.acceptTrunkForSnapshot && docAuth.cachedDoc?.trunkAccess === "owners") {
      const parts = parseUrlId(scope.urlId);
      if (parts.snapshotId) { return true; }
    }
    return false;
  }

  // Helper to generate a 503 if the ActiveDoc has been muted.
  private _checkForMute(activeDoc: ActiveDoc | undefined) {
    if (activeDoc?.muted) {
      throw new ApiError("Document in flux - try again later", 503);
    }
  }

  /**
   * Throws an error if, during processing, the ActiveDoc becomes "muted".  Also replaces any
   * other error that may have occurred if the ActiveDoc becomes "muted", since the document
   * shutting down during processing may have caused a variety of errors.
   *
   * Expects to be called within a handler that catches exceptions.
   */
  private _requireActiveDoc(callback: WithDocHandler): RequestHandler {
    return async (req, res) => {
      let activeDoc: ActiveDoc | undefined;
      try {
        activeDoc = await this._getActiveDoc(req as RequestWithLogin);
        await callback(activeDoc, req as RequestWithLogin, res);
        if (!res.headersSent) { this._checkForMute(activeDoc); }
      } catch (err) {
        this._checkForMute(activeDoc);
        throw err;
      }
    };
  }

  private async _getStates(docSession: OptDocSession, activeDoc: ActiveDoc): Promise<DocStates> {
    const states = await activeDoc.getRecentStates(docSession);
    return {
      states,
    };
  }

  private async _removeDoc(req: Request, res: Response, permanent: boolean): Promise<QueryResult<Document>> {
    const scope = getDocScope(req);
    const docId = getDocId(req);
    let result: QueryResult<Document>;
    if (permanent) {
      const { forkId } = parseUrlId(docId);
      if (!forkId) {
        // Soft delete the doc first, to de-list the document.
        await this._dbManager.softDeleteDocument(scope);
      }
      // Delete document content from storage. Include forks if doc is a trunk.
      const forks = forkId ? [] : await this._dbManager.getDocForks(docId);
      const docsToDelete = [
        docId,
        ...forks.map(fork =>
          buildUrlId({ forkId: fork.id, forkUserId: fork.createdBy!, trunkId: docId })),
      ];
      if (!forkId) {
        // Delete all remote document attachments before the doc itself.
        // This way we can re-attempt deletion if an error is thrown.
        const attachmentStores = await this._attachmentStoreProvider.getAllStores();
        log.info(`Deleting all attachments for ${docId} from ${attachmentStores.length} stores`);
        const poolDeletions = attachmentStores.map(
          store => store.removePool(getDocPoolIdFromDocInfo({ id: docId, trunkId: null })),
        );
        await Promise.all(poolDeletions);
      }
      await Promise.all(docsToDelete.map(docName => this._docManager.deleteDoc(null, docName, true)));
      // Permanently delete from database.
      result = await this._dbManager.deleteDocument(scope);
      this._dbManager.checkQueryResult(result);
      await sendReply(req, res, { ...result, data: result.data!.id });
    } else {
      result = await this._dbManager.softDeleteDocument(scope);
      await sendOkReply(req, res);
    }
    await this._dbManager.flushSingleDocAuthCache(scope, docId);
    await this._docManager.interruptDocClients(docId);
    return result;
  }

  /**
   * This method should only be called from the docs/:docId/disable
   * and docs/:docId/enable endpoints, which use middleware to check
   * for admin access. We therefore assume admin access in the body of
   * this function.
   */
  private async _toggleDisabledStatus(req: Request, res: Response, action: "enable" | "disable") {
    const mreq = req as RequestWithLogin;
    const docId = req.params.docId || req.params.did;

    // We have admin access, so grant a special permit to this doc
    mreq.specialPermit = { ...mreq.specialPermit, docId };

    const scope = getDocScope(req);
    const result = await this._dbManager.toggleDisableDocument(action, scope);

    await sendOkReply(req, res);
    await this._dbManager.flushSingleDocAuthCache(scope, docId);

    if (action === "disable") {
      await this._docManager.interruptDocClients(docId);
    }

    if (result.data) {
      this._logDisableToggleDocumentEvents(action, mreq, result.data);
    }
  }

  private async _runSql(
    activeDoc: ActiveDoc,
    req: RequestWithLogin,
    res: Response,
    options: Types.SqlPost,
  ) {
    try {
      const records = await runSQLQuery(req, activeDoc, options);
      this._logRunSQLQueryEvents(activeDoc, req, options);
      res.status(200).json({
        statement: options.sql,
        records: records.map(
          rec => ({
            fields: rec,
          }),
        ),
      });
    } catch (e) {
      if (e?.code === "SQLITE_INTERRUPT") {
        res.status(400).json({
          error: "a slow statement resulted in a database interrupt",
        });
      } else if (e?.code === "SQLITE_ERROR") {
        res.status(400).json({
          error: e?.message,
        });
      } else {
        throw e;
      }
    }
  }

  private _logCreateDocumentEvents(
    req: Request,
    document: { id: string; name: string; workspace?: Workspace },
  ) {
    const mreq = req as RequestWithLogin;
    const { id, name, workspace } = document;
    const org = workspace?.org;
    this._grist.getAuditLogger().logEvent(mreq, {
      action: "document.create",
      context: {
        site: org ? _.pick(org, "id", "name", "domain") : undefined,
      },
      details: {
        document: {
          id,
          name,
          workspace: workspace ? _.pick(workspace, "id", "name") : undefined,
        },
      },
    });
    this._grist.getTelemetry().logEvent(mreq, "documentCreated", {
      limited: {
        docIdDigest: id,
        sourceDocIdDigest: undefined,
        isImport: false,
        fileType: undefined,
        isSaved: workspace !== undefined,
      },
      full: {
        userId: mreq.userId,
        altSessionId: mreq.altSessionId,
      },
    });
    this._grist.getTelemetry().logEvent(mreq, "createdDoc-Empty", {
      full: {
        docIdDigest: id,
        userId: mreq.userId,
        altSessionId: mreq.altSessionId,
      },
    });
  }

  private _logDisableToggleDocumentEvents(action: "enable" | "disable", req: RequestWithLogin, document: Document) {
    this._grist.getAuditLogger().logEvent(req, {
      action: `document.${action}`,
      context: {
        site: _.pick(document.workspace.org, "id", "name", "domain"),
      },
      details: {
        document: {
          ..._.pick(document, "id", "name"),
          workspace: _.pick(document.workspace, "id", "name"),
        },
      },
    });
  }

  private _logRemoveDocumentEvents(req: RequestWithLogin, document: Document) {
    this._grist.getAuditLogger().logEvent(req, {
      action: "document.move_to_trash",
      context: {
        site: _.pick(document.workspace.org, "id", "name", "domain"),
      },
      details: {
        document: _.pick(document, "id", "name"),
      },
    });
  }

  private _logDeleteDocumentEvents(req: RequestWithLogin, document: Document) {
    // If we're deleting a fork, we need to get the org from the trunk.
    const org = document.workspace?.org ?? document.trunk?.workspace.org;
    this._grist.getAuditLogger().logEvent(req, {
      action: "document.delete",
      context: {
        site: _.pick(org, "id", "name", "domain"),
      },
      details: {
        document: _.pick(document, "id", "name"),
      },
    });
    this._grist.getTelemetry().logEvent(req, "deletedDoc", {
      full: {
        docIdDigest: document.id,
        userId: req.userId,
        altSessionId: req.altSessionId,
      },
    });
  }

  private _logImportDocumentEvents(
    req: RequestWithLogin,
    { id}: { id: string },
  ) {
    this._grist.getTelemetry().logEvent(req, "createdDoc-FileImport", {
      full: {
        docIdDigest: id,
        userId: req.userId,
        altSessionId: req.altSessionId,
      },
    });
  }

  private _logReplaceDocumentEvents(
    req: RequestWithLogin,
    document: { id: string; workspace?: Workspace },
    { sourceDocId, snapshotId }: DocReplacementOptions,
  ) {
    const org = document.workspace?.org;
    this._grist.getAuditLogger().logEvent(req, {
      action: "document.replace",
      context: {
        site: org ? _.pick(org, "id") : undefined,
      },
      details: {
        document: _.pick(document, "id"),
        ...(snapshotId ?
          { snapshot: { id: snapshotId } } :
          sourceDocId ?
            { fork: { document_id: sourceDocId } } :
            undefined),
      },
    });
  }

  private async _logDuplicateDocumentEvents(req: RequestWithLogin, options: {
    original: { id: string },
    duplicate: { id: string; name: string; workspace?: { id: number } },
    asTemplate: boolean;
  }) {
    const original = await this._dbManager.getRawDocById(options.original.id);
    const { duplicate, asTemplate } = options;
    this._grist.getAuditLogger().logEvent(req, {
      action: "document.duplicate",
      context: {
        site: _.pick(original.workspace.org, "id", "name", "domain"),
      },
      details: {
        original: {
          document: _.pick(original, "id", "name"),
        },
        duplicate: {
          document: _.pick(duplicate, "id", "name", "workspace"),
        },
        options: {
          as_template: asTemplate,
        },
      },
    });
    const isTemplateCopy = original.type === "template";
    if (isTemplateCopy) {
      this._grist.getTelemetry().logEvent(req, "copiedTemplate", {
        full: {
          templateId: parseUrlId(original.urlId || original.id).trunkId,
          userId: req.userId,
          altSessionId: req.altSessionId,
        },
      });
    }
    this._grist.getTelemetry().logEvent(
      req,
      `createdDoc-${isTemplateCopy ? "CopyTemplate" : "CopyDoc"}`,
      {
        full: {
          docIdDigest: duplicate.id,
          userId: req.userId,
          altSessionId: req.altSessionId,
        },
      },
    );
  }

  private _logReloadDocumentEvents(
    req: RequestWithLogin,
    document: { id: string; workspace?: Workspace },
  ) {
    const org = document.workspace?.org;
    this._grist.getAuditLogger().logEvent(req, {
      action: "document.reload",
      context: {
        site: org ? _.pick(org, "id") : undefined,
      },
      details: {
        document: _.pick(document, "id"),
      },
    });
  }

  private _logTruncateDocumentHistoryEvents(
    activeDoc: ActiveDoc,
    req: RequestWithLogin,
    { keep }: { keep: number },
  ) {
    const document = activeDoc.doc || { id: activeDoc.docName };
    activeDoc.logAuditEvent(req, {
      action: "document.truncate_history",
      details: {
        document: _.pick(document, "id"),
        options: {
          keep_n_most_recent: keep,
        },
      },
    });
  }

  private _logRunSQLQueryEvents(
    activeDoc: ActiveDoc,
    req: RequestWithLogin,
    { sql: statement, args, timeout: timeout_ms }: Types.SqlPost,
  ) {
    activeDoc.logAuditEvent(req, {
      action: "document.run_sql_query",
      details: {
        document: {
          id: activeDoc.docName,
        },
        sql_query: {
          statement,
          arguments: args,
        },
        options: {
          timeout_ms,
        },
      },
    });
  }

  private async _compareDoc(req: RequestWithLogin, activeDoc: ActiveDoc,
    options: {
      showDetails: boolean,
      docId2: string,
      maxRows: number | null | undefined,
    }) {
    const { showDetails, maxRows } = options;
    const docSession = docSessionFromRequest(req);
    // May be a urlId, which would get its own worker assignment.
    const docId2 = await this._confirmDocIdForRead(req, options.docId2);
    const { states } = await this._getStates(docSession, activeDoc);
    const ref = await forwardDocApiRequest(
      await getDocWorkerInternalUrl(this._docWorkerMap, docId2), req,
      { method: "GET", subpath: `/api/docs/${docId2}/states` });
    if (ref.status !== 200) {
      throw new ApiError(ref.text, ref.status);
    }
    const states2: DocState[] = JSON.parse(ref.text).states;
    const left = states[0];
    const right = states2[0];
    if (!left || !right) {
      // This should not arise unless there's a bug.
      throw new Error("document with no history");
    }
    const rightHashes = new Set(states2.map(state => state.h));
    const parent = states.find(state => rightHashes.has(state.h)) || null;
    const leftChanged = parent && parent.h !== left.h;
    const rightChanged = parent && parent.h !== right.h;
    const summary = leftChanged ? (rightChanged ? "both" : "left") :
      (rightChanged ? "right" : (parent ? "same" : "unrelated"));
    const comparison: DocStateComparison = {
      left, right, parent, summary,
    };
    if (showDetails && parent) {
      // Calculate changes from the parent to the current version of this document.
      const leftChanges = (
        await getChanges(docSession, activeDoc, {
          states,
          leftHash: parent.h,
          rightHash: "HEAD",
          maxRows,
        })
      ).details!.rightChanges;

      // Calculate changes from the (common) parent to the current version of the other document.
      let subpath = `/api/docs/${docId2}/compare?left=${parent.h}`;
      if (maxRows !== undefined) {
        subpath += `&maxRows=${maxRows}`;
      }
      const rightChangesReq = await forwardDocApiRequest(
        await getDocWorkerInternalUrl(this._docWorkerMap, docId2), req,
        { method: "GET", subpath });
      if (rightChangesReq.status !== 200) {
        throw new ApiError(rightChangesReq.text, rightChangesReq.status);
      }
      const rightChanges = JSON.parse(rightChangesReq.text).details!.rightChanges;

      // Add the left and right changes as details to the result.
      comparison.details = { leftChanges, rightChanges };
    }

    return comparison;
  }
}

export function addDocApiRoutes(
  app: Application, docWorker: DocWorker, docWorkerMap: IDocWorkerMap, docManager: DocManager, dbManager: HomeDBManager,
  attachmentStoreProvider: IAttachmentStoreProvider, grist: GristServer, tracker?: DocApiUsageTracker,
) {
  const api = new DocWorkerApi(app, docWorker, docWorkerMap, docManager, dbManager, attachmentStoreProvider,
    grist, tracker);
  api.addEndpoints();
}

async function getTableOperations(
  req: RequestWithLogin,
  activeDoc: ActiveDoc,
  tableId?: string): Promise<TableOperationsImpl> {
  const options: OpOptions = {
    parseStrings: !isAffirmative(req.query.noparse),
  };
  const realTableId = await getRealTableId(tableId ?? req.params.tableId, { activeDoc, req });
  const platform: TableOperationsPlatform = {
    ...getErrorPlatform(realTableId),
    applyUserActions(actions, opts) {
      if (!activeDoc) { throw new Error("no document"); }
      return activeDoc.applyUserActions(
        docSessionFromRequest(req),
        actions,
        opts,
      );
    },
  };
  return new TableOperationsImpl(platform, options);
}

export interface DocApiUsagePeriod {
  unit: "day" | "hour" | "minute",
  format: string;
  periodsPerDay: number;
}

export const docApiUsagePeriods: DocApiUsagePeriod[] = [
  {
    unit: "day",
    format: "YYYY-MM-DD",
    periodsPerDay: 1,
  },
  {
    unit: "hour",
    format: "YYYY-MM-DDTHH",
    periodsPerDay: 24,
  },
  {
    unit: "minute",
    format: "YYYY-MM-DDTHH:mm",
    periodsPerDay: 24 * 60,
  },
];

/**
 * Returns a key used for redis and a local cache
 * which store the number of API requests made for the given document in the given period.
 * The key contains the current UTC date (and maybe hour and minute)
 * so that counts from previous periods are simply ignored and eventually evicted.
 * This means that the daily measured usage conceptually 'resets' at UTC midnight.
 * If `current` is false, returns a key for the next day/hour.
 */
export function docPeriodicApiUsageKey(docId: string, current: boolean, period: DocApiUsagePeriod, m: moment.Moment) {
  if (!current) {
    m = m.clone().add(1, period.unit);
  }
  return `doc-${docId}-periodicApiUsage-${m.format(period.format)}`;
}

/**
 * Checks whether the doc API usage fits within the daily maximum.
 * If so, returns an array of keys for each unit of time whose usage should be incremented.
 * If not, returns undefined.
 *
 * Description of the algorithm this is implementing:
 *
 * Maintain up to 5 buckets: current day, next day, current hour, next hour, current minute.
 * For each API request, check in order:
 * - if current_day < DAILY_LIMIT, allow; increment all 3 current buckets
 * - else if current_hour < DAILY_LIMIT/24, allow; increment next_day, current_hour, and
 * current_minute buckets.
 * - else if current_minute < DAILY_LIMIT/24/60, allow; increment next_day, next_hour, and
 * current_minute buckets.
 * - else reject.
 * I think it has pretty good properties:
 * - steady low usage may be maintained even if a burst exhausted the daily limit
 * - user could get close to twice the daily limit on the first day with steady usage after a
 * burst,
 *   but would then be limited to steady usage the next day.
 */
export function getDocApiUsageKeysToIncr(
  docId: string, usage: LRUCache<string, number>, dailyMax: number, m: moment.Moment,
): string[] | undefined {
  // Start with keys for the current day, minute, and hour
  const keys = docApiUsagePeriods.map(p => docPeriodicApiUsageKey(docId, true, p, m));
  for (let i = 0; i < docApiUsagePeriods.length; i++) {
    const period = docApiUsagePeriods[i];
    const key = keys[i];
    const periodMax = Math.ceil(dailyMax / period.periodsPerDay);
    const count = usage.get(key) || 0;
    if (count < periodMax) {
      return keys;
    }
    // Allocation for the current day/hour/minute has been exceeded, increment the next day/hour/minute instead.
    keys[i] = docPeriodicApiUsageKey(docId, false, period, m);
  }
  // Usage exceeded all the time buckets, so return undefined to reject the request.
}

/**
 * Converts `activeDoc` to XLSX and sends the converted data through `res`.
 */
export async function downloadXLSX(activeDoc: ActiveDoc, req: Request,
  res: Response, options: DownloadOptions) {
  const { filename } = options;
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", contentDisposition(filename + ".xlsx"));
  return streamXLSX(activeDoc, req, res, options);
}

/**
 *
 * Calculate changes between two document versions identified by leftHash and rightHash.
 * If rightHash is the latest version of the document, the ActionSummary for it will
 * contain a copy of updated and added rows.
 *
 * Currently will fail if leftHash is not an ancestor of rightHash (this restriction could
 * be lifted, but is adequate for now).
 *
 */
export async function getChanges(
  docSession: OptDocSession,
  activeDoc: ActiveDoc,
  options: {
    states: DocState[];
    leftHash: string;
    rightHash: string;
    maxRows?: number | null;
  },
): Promise<DocStateComparison> {
  // The change calculation currently cannot factor in
  // granular access rules, so we need broad read rights
  // to execute it.
  if (!await activeDoc.canCopyEverything(docSession)) {
    throw new ApiError("insufficient access", 403);
  }

  const { states, leftHash, rightHash, maxRows } = options;
  const finder = new HashUtil(states);
  const leftOffset = finder.hashToOffset(leftHash);
  const rightOffset = finder.hashToOffset(rightHash);
  if (rightOffset > leftOffset) {
    throw new Error("Comparisons currently require left to be an ancestor of right");
  }
  const actionNums: number[] = states.slice(rightOffset, leftOffset).map(state => state.n);
  const actions = (await activeDoc.getActions(actionNums)).reverse();
  // Combine the per-action summaries into one net diff for the range.
  // concatenateSummaries drops the changes that cancel out along the way.
  const totalAction = concatenateSummaries(
    actions.filter(isNonNullish).map(action => summarizeAction(action, { maximumInlineRows: maxRows })));
  const result: DocStateComparison = {
    left: states[leftOffset],
    right: states[rightOffset],
    parent: states[leftOffset],
    summary: (leftOffset === rightOffset) ? "same" : "right",
    details: {
      leftChanges: { tableRenames: [], tableDeltas: {} },
      rightChanges: totalAction,
    },
  };
  return result;
}
