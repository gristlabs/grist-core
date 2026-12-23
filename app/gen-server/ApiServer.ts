import { ApiError } from "app/common/ApiError";
import { isAffirmative } from "app/common/gutil";
import { FullUser } from "app/common/LoginSessionAPI";
import { checkSubdomainValidity } from "app/common/orgNameUtils";
import { BasicRole, OWNER } from "app/common/roles";
import * as SATypes from "app/common/ServiceAccountTypes";
import ServiceAccountTI from "app/common/ServiceAccountTypes-ti";
import { AccountInfo,
  DOCTYPE_NORMAL,
  DOCTYPE_TEMPLATE,
  DOCTYPE_TUTORIAL,
  OrganizationProperties,
  PermissionDelta,
  PersonalSiteUsage } from "app/common/UserAPI";
import { Document } from "app/gen-server/entity/Document";
import { Organization } from "app/gen-server/entity/Organization";
import { User } from "app/gen-server/entity/User";
import { Workspace } from "app/gen-server/entity/Workspace";
import { BillingOptions, HomeDBManager, Scope } from "app/gen-server/lib/homedb/HomeDBManager";
import { DocumentAccessChanges, OrgAccessChanges, PreviousAndCurrent,
  QueryResult, WorkspaceAccessChanges } from "app/gen-server/lib/homedb/Interfaces";
import { Permissions } from "app/gen-server/lib/Permissions";
import { appSettings } from "app/server/lib/AppSettings";
import { addAssistantConfigToDoc, getAssistantOrgConfig } from "app/server/lib/Assistant";
import { getAuthorizedUserId, getUserId, getUserProfiles, RequestWithLogin,
  resetUserSessions } from "app/server/lib/Authorizer";
import { getSessionUser, linkOrgWithEmail } from "app/server/lib/BrowserSession";
import { expressWrap } from "app/server/lib/expressWrap";
import { RequestWithOrg } from "app/server/lib/extractOrg";
import { GristServer } from "app/server/lib/GristServer";
import { getCookieDomain } from "app/server/lib/gristSessions";
import { getCanAnyoneCreateOrgs, getPersonalOrgsEnabled, getTemplateOrg } from "app/server/lib/gristSettings";
import log from "app/server/lib/log";
import { clearSessionCacheIfNeeded, getDocScope, getScope, integerParam,
  isParameterOn, optStringParam, sendOkReply, sendReply, stringParam } from "app/server/lib/requestUtils";
import { billingMonthlyApiUsageKey } from "app/server/lib/usageKeys";

import * as crypto from "crypto";

import * as cookie from "cookie";
import { Request } from "express";
import * as express from "express";
import pick from "lodash/pick";
import * as moment from "moment";
import * as t from "ts-interface-checker";

const ALLOW_DEPRECATED_BARE_ORG_DELETE = appSettings.section("api").flag("allowBareOrgDelete").readBool({
  envVar: "GRIST_ALLOW_DEPRECATED_BARE_ORG_DELETE",
});

const { PatchServiceAccount, PostServiceAccount } = t.createCheckers(ServiceAccountTI);

for (const checker of [PatchServiceAccount, PostServiceAccount]) {
  checker.setReportedPath("body");
}

/**
 * Middleware for validating request's body with a Checker instance.
 */
function validateStrict(checker: t.Checker): express.RequestHandler {
  return (req, res, next) => {
    try {
      checker.strictCheck(req.body);
    } catch (err) {
      log.warn(`Error during api call to ${req.path}: Invalid payload: ${String(err)}`);
      throw new ApiError("Invalid payload", 400, { userError: String(err) });
    }
    next();
  };
}

// Fetch the org this request was made for, or null if it isn't tied to a particular org.
// Early middleware should have put the org in the request object for us.
export function getOrgFromRequest(req: Request): string | null {
  return (req as RequestWithOrg).org || null;
}

/**
 * Compute the signature of the user's email address using HelpScout's secret key, to prove to
 * HelpScout the user identity for identifying customer information and conversation history.
 */
function helpScoutSign(email: string): string | undefined {
  const secretKey = process.env.HELP_SCOUT_SECRET_KEY_V2;
  if (!secretKey) { return undefined; }
  return crypto.createHmac("sha256", secretKey).update(email).digest("hex");
}

/**
 * Fetch an identifier for an organization from the "oid" parameter of the request.
 *   - Integers are accepted, and will be compared with values in orgs.id column
 *   - Strings are accepted, and will be compared with values in orgs.domain column
 *     (or, if they match the pattern docs-NNNN, will check orgs.owner_id)
 *   - The special string "current" is replaced with the current org domain embedded
 *     in the url
 *   - If there is no identifier available, a 400 error is thrown.
 */
export function getOrgKey(req: Request): string | number {
  let orgKey: string | null = stringParam(req.params.oid, "oid");
  if (orgKey === "current") {
    orgKey = getOrgFromRequest(req);
  }
  if (!orgKey) {
    throw new ApiError("No organization chosen", 400);
  } else if (/^\d+$/.test(orgKey)) {
    return parseInt(orgKey, 10);
  }
  return orgKey;
}

// Adds an non-personal org with a new billingAccount, with the given name and domain.
// Returns a QueryResult with the orgId on success.
export function addOrg(
  dbManager: HomeDBManager,
  userId: number,
  props: Partial<OrganizationProperties>,
  options?: {
    product?: string,
    billing?: BillingOptions,
  },
): Promise<Organization> {
  return dbManager.connection.transaction(async (manager) => {
    const user = await manager.findOne(User, { where: { id: userId } });
    if (!user) { return handleDeletedUser(); }
    const query = await dbManager.addOrg(user, props, {
      ...options,
      setUserAsOwner: false,
      useNewPlan: true,
    }, manager);
    if (query.status !== 200) { throw new ApiError(query.errMessage!, query.status); }
    return query.data!;
  });
}

/**
 * Provides a REST API for the landing page, which returns user's workspaces, organizations and documents.
 * Temporarily sqlite database is used. Later it will be changed to RDS Aurora or PostgreSQL.
 */
export class ApiServer {
  /**
   * Add API endpoints to the specified connection. An error handler is added to /api to make sure
   * all error responses have a body in json format.
   *
   * Note that it expects bodyParser, userId, and jsonErrorHandler middleware to be set up outside
   * to apply to these routes, and trustOrigin too for cross-domain requests.
   */
  constructor(
    private _gristServer: GristServer,
    private _app: express.Application,
    private _dbManager: HomeDBManager,
  ) {
    this._addEndpoints();
  }

  private _addEndpoints(): void {
    // Add middleware that permits OAuth tokens on some endpoints (when OAuth support is present).
    this._gristServer.create.addOAuthMiddleware(this._app, ["home"]);

    const requireInstallAdmin = this._gristServer.getInstallAdmin().getMiddlewareRequireAdmin();

    // GET /api/orgs
    // Get all organizations user may have some access to.
    this._app.get("/api/orgs", expressWrap(async (req, res) => {
      const scope = getScope(req);
      const merged = isParameterOn(req.query.merged);
      const query = merged ?
        await this._dbManager.getMergedOrgs(scope) :
        await this._dbManager.getOrgs(scope);
      return sendReply(req, res, query);
    }));

    // GET /api/workspace/:wid
    // Get workspace by id, returning nested documents that user has access to.
    this._app.get("/api/workspaces/:wid", expressWrap(async (req, res) => {
      const wsId = integerParam(req.params.wid, "wid");
      const query = await this._dbManager.getWorkspace(getScope(req), wsId);
      return sendReply(req, res, query);
    }));

    // GET /api/orgs/:oid
    // Get organization by id
    this._app.get("/api/orgs/:oid", expressWrap(async (req, res) => {
      const org = getOrgKey(req);
      const query = await this._dbManager.getOrg(getScope(req), org);
      return sendReply(req, res, query);
    }));

    // GET /api/orgs/:oid/workspaces
    // Get all workspaces and nested documents of organization that user has access to.
    this._app.get("/api/orgs/:oid/workspaces", expressWrap(async (req, res) => {
      const org = getOrgKey(req);
      const query = await this._dbManager.getOrgWorkspaces(getScope(req), org);
      return sendReply(req, res, query);
    }));

    // GET /api/orgs/:oid/usage
    // Get usage summary of all un-deleted documents in the organization.
    // Only accessible to org owners.
    this._app.get("/api/orgs/:oid/usage", expressWrap(async (req, res) => {
      const org = getOrgKey(req);
      const usage = await this._dbManager.getOrgUsageSummary(getScope(req), org);
      return sendOkReply(req, res, usage);
    }));

    // POST /api/orgs
    // Body params: name (required), domain
    // Create a new org.
    this._app.post("/api/orgs", expressWrap(async (req, res) => {
      // Don't let anonymous users end up owning organizations, it will be confusing.
      // Maybe if the user has presented credentials this would be ok - but addOrg
      // doesn't have access to that information yet, so punting on this.

      if (!getCanAnyoneCreateOrgs()) {
        const isAdmin = await this._gristServer.getInstallAdmin().isAdminReq(req);
        if (!isAdmin) {
          throw new ApiError("Only admins can create new teams", 403);
        }
      }

      const userId = getAuthorizedUserId(req);
      const org = await addOrg(this._dbManager, userId, req.body);
      this._logCreateSiteEvents(req, org);
      return sendOkReply(req, res, org.id);
    }));

    // PATCH /api/orgs/:oid
    // Body params: name, domain
    // Update the specified org.
    this._app.patch("/api/orgs/:oid", expressWrap(async (req, res) => {
      const org = getOrgKey(req);
      const { data, ...result } = await this._dbManager.updateOrg(getScope(req), org, req.body);
      if (data && (req.body.name || req.body.domain)) {
        this._logRenameSiteEvents(req as RequestWithLogin, data);
      }
      return sendReply(req, res, result);
    }));

    // DELETE /api/orgs/:oid/:name
    // Delete the specified org and all included workspaces and docs.
    // The :name should match the orgs.domain or orgs.name, or be the string
    // "force-delete".
    this._app.delete("/api/orgs/:oid/:name", expressWrap(async (req, res) => {
      const name = stringParam(req.params.name, "name");
      await this._deleteOrg(req, res, name);
    }));

    this._app.delete("/api/orgs/:oid", expressWrap(async (req, res) => {
      if (ALLOW_DEPRECATED_BARE_ORG_DELETE) {
        await this._deleteOrg(req, res, "force-delete");
      } else {
        throw new ApiError(
          "This endpoint is no longer supported. Use DELETE /api/orgs/:oid/:name instead.",
          410,
        );
      }
    }));

    // POST /api/orgs/:oid/workspaces
    // Body params: name
    // Create a new workspace owned by the specific organization.
    this._app.post("/api/orgs/:oid/workspaces", expressWrap(async (req, res) => {
      const org = getOrgKey(req);
      const { data, ...result } = await this._dbManager.addWorkspace(getScope(req), org, req.body);
      if (data) { this._logCreateWorkspaceEvents(req, data); }
      return sendReply(req, res, { ...result, data: data?.id });
    }));

    // PATCH /api/workspaces/:wid
    // Body params: name
    // Update the specified workspace.
    this._app.patch("/api/workspaces/:wid", expressWrap(async (req, res) => {
      const wsId = integerParam(req.params.wid, "wid");
      const { data, ...result } = await this._dbManager.updateWorkspace(getScope(req), wsId, req.body);
      if (data && "name" in req.body) { this._logRenameWorkspaceEvents(req, data); }
      return sendReply(req, res, { ...result, data: data?.current.id });
    }));

    // DELETE /api/workspaces/:wid
    // Delete the specified workspace and all included docs.
    this._app.delete("/api/workspaces/:wid", expressWrap(async (req, res) => {
      const wsId = integerParam(req.params.wid, "wid");
      await this._hardDeleteWorkspace(req, wsId);
      return sendReply(req, res, { status: 200, data: wsId });
    }));

    // POST /api/workspaces/:wid/remove
    // Soft-delete the specified workspace.  If query parameter "permanent" is set,
    // delete permanently.
    this._app.post("/api/workspaces/:wid/remove", expressWrap(async (req, res) => {
      const wsId = integerParam(req.params.wid, "wid");
      if (isParameterOn(req.query.permanent)) {
        await this._hardDeleteWorkspace(req, wsId);
        return sendReply(req, res, { status: 200, data: wsId });
      } else {
        const { data } = await this._dbManager.softDeleteWorkspace(getScope(req), wsId);
        if (data) { this._logRemoveWorkspaceEvents(req, data); }
        return sendOkReply(req, res);
      }
    }));

    // POST /api/workspaces/:wid/unremove
    // Recover the specified workspace if it was previously soft-deleted and is
    // still available.
    this._app.post("/api/workspaces/:wid/unremove", expressWrap(async (req, res) => {
      const wsId = integerParam(req.params.wid, "wid");
      const { data } = await this._dbManager.undeleteWorkspace(getScope(req), wsId);
      if (data) { this._logRestoreWorkspaceEvents(req, data); }
      return sendOkReply(req, res);
    }));

    // POST /api/workspaces/:wid/docs
    // Create a new doc owned by the specific workspace.
    this._app.post("/api/workspaces/:wid/docs", expressWrap(async (req, res) => {
      const wsId = integerParam(req.params.wid, "wid");
      const { data, ...result } = await this._dbManager.addDocument(getScope(req), wsId, req.body);
      if (data) { this._logCreateDocumentEvents(req, data); }
      return sendReply(req, res, { ...result, data: data?.id });
    }));

    // GET /api/templates/
    // Get all templates.
    this._app.get("/api/templates/", expressWrap(async (req, res) => {
      const templateOrg = getTemplateOrg();
      if (!templateOrg) {
        throw new ApiError("Template org is not configured", 501);
      }

      const query = await this._dbManager.getOrgWorkspaces(getScope(req), templateOrg);
      return sendReply(req, res, query);
    }));

    // GET /api/templates/:did
    // Get information about a template.
    this._app.get("/api/templates/:did", expressWrap(async (req, res) => {
      const templateOrg = getTemplateOrg();
      if (!templateOrg) {
        throw new ApiError("Template org is not configured", 501);
      }

      const query = await this._dbManager.getDoc({ ...getScope(req), org: templateOrg });
      return sendOkReply(req, res, query);
    }));

    // GET /api/widgets/
    // Get all widget definitions from external source.
    this._app.get("/api/widgets/", expressWrap(async (req, res) => {
      const widgetList = await this._gristServer
        .getWidgetRepository()
        .getWidgets();
      return sendOkReply(req, res, widgetList);
    }));

    // PATCH /api/docs/:did
    // Update the specified doc.
    this._app.patch("/api/docs/:did", expressWrap(async (req, res) => {
      const validDocTypes = [
        DOCTYPE_NORMAL,
        DOCTYPE_TEMPLATE,
        DOCTYPE_TUTORIAL,
      ];

      if ("type" in req.body && !validDocTypes.includes(req.body.type)) {
        const errMsg = "Bad Request. 'type' key authorized values : " +
          `'${DOCTYPE_TEMPLATE}', '${DOCTYPE_TUTORIAL}' or ${DOCTYPE_NORMAL}`;
        return res.status(400).send({ error: errMsg });
      }

      const { data, ...result } = await this._dbManager.updateDocument(getDocScope(req), req.body);

      if (data && "name" in req.body) { this._logRenameDocumentEvents(req, data); }
      return sendReply(req, res, { ...result, data: data?.current.id });
    }));

    // POST /api/docs/:did/unremove
    // Recover the specified doc if it was previously soft-deleted and is
    // still available.
    this._app.post("/api/docs/:did/unremove", expressWrap(async (req, res) => {
      const { data } = await this._dbManager.undeleteDocument(getDocScope(req));
      if (data) { this._logRestoreDocumentEvents(req, data); }
      return sendOkReply(req, res);
    }));

    // PATCH /api/orgs/:oid/access
    // Update the specified org acl rules.
    this._app.patch("/api/orgs/:oid/access", expressWrap(async (req, res) => {
      const org = getOrgKey(req);
      const delta = req.body.delta;
      const { data, ...result } = await this._dbManager.updateOrgPermissions(getScope(req), org, delta);
      if (data) { this._logChangeSiteAccessEvents(req as RequestWithLogin, data); }
      return sendReply(req, res, result);
    }));

    // PATCH /api/workspaces/:wid/access
    // Update the specified workspace acl rules.
    this._app.patch("/api/workspaces/:wid/access", expressWrap(async (req, res) => {
      const workspaceId = integerParam(req.params.wid, "wid");
      const delta = req.body.delta;
      const { data, ...result } = await this._dbManager.updateWorkspacePermissions(getScope(req), workspaceId, delta);
      if (data) { this._logChangeWorkspaceAccessEvents(req as RequestWithLogin, data); }
      return sendReply(req, res, result);
    }));

    // GET /api/docs/:did
    // Get information about a document.
    this._app.get("/api/docs/:did", expressWrap(async (req, res) => {
      const query = await this._dbManager.getDoc(req);
      await addAssistantConfigToDoc(this._dbManager, query);
      return sendOkReply(req, res, query);
    }));

    // PATCH /api/docs/:did/access
    // Update the specified doc acl rules.
    this._app.patch("/api/docs/:did/access", expressWrap(async (req, res) => {
      const delta = req.body.delta;
      const { data, ...result } = await this._dbManager.updateDocPermissions(getDocScope(req), delta);
      if (data) { this._logChangeDocumentAccessEvents(req, data); }
      this._logInvitedDocUserTelemetryEvents(req, delta);
      return sendReply(req, res, result);
    }));

    // PATCH /api/docs/:did/move
    // Move the doc to the workspace specified in the body.
    this._app.patch("/api/docs/:did/move", expressWrap(async (req, res) => {
      const workspaceId = integerParam(req.body.workspace, "workspace");
      const { data, ...result } = await this._dbManager.moveDoc(getDocScope(req), workspaceId);
      if (data) { this._logMoveDocumentEvents(req, data); }
      return sendReply(req, res, { ...result, data: data?.current.id });
    }));

    this._app.patch("/api/docs/:did/pin", expressWrap(async (req, res) => {
      const { data, ...result } = await this._dbManager.pinDoc(getDocScope(req), true);
      if (data) { this._logPinDocumentEvents(req, data); }
      return sendReply(req, res, result);
    }));

    this._app.patch("/api/docs/:did/unpin", expressWrap(async (req, res) => {
      const { data, ...result } = await this._dbManager.pinDoc(getDocScope(req), false);
      if (data) { this._logUnpinDocumentEvents(req, data); }
      return sendReply(req, res, result);
    }));

    // GET /api/orgs/:oid/access
    // Get user access information regarding an org
    this._app.get("/api/orgs/:oid/access", expressWrap(async (req, res) => {
      const org = getOrgKey(req);
      const query = await this._withPrivilegedViewForUser(
        org, req, scope => this._dbManager.getOrgAccess(scope, org),
      );
      return sendReply(req, res, query);
    }));

    // GET /api/workspaces/:wid/access
    // Get user access information regarding a workspace
    this._app.get("/api/workspaces/:wid/access", expressWrap(async (req, res) => {
      const workspaceId = integerParam(req.params.wid, "wid");
      const query = await this._dbManager.getWorkspaceAccess(getScope(req), workspaceId);
      return sendReply(req, res, query);
    }));

    // GET /api/docs/:did/access
    // Get user access information regarding a doc
    this._app.get("/api/docs/:did/access", expressWrap(async (req, res) => {
      const query = await this._dbManager.getDocAccess(getDocScope(req));
      return sendReply(req, res, query);
    }));

    // GET /api/profile/user
    // Get user's profile
    this._app.get("/api/profile/user", expressWrap(async (req, res) => {
      const fullUser = await this._getFullUser(req);
      // Limit credentials to mostly public info.
      if ((req as RequestWithLogin).authSession?.credential) {
        return sendOkReply(req, res, pick(fullUser, "email", "name", "picture", "ref", "locale"));
      }
      const result: AccountInfo = { ...fullUser, personalSite: await this._getPersonalSiteUsage(req) };
      return sendOkReply(req, res, result, { allowedFields: new Set(["allowGoogleLogin"]) });
    }));

    // POST /api/profile/user/name
    // Body params: string
    // Update users profile.
    this._app.post("/api/profile/user/name", expressWrap(async (req, res) => {
      const userId = getAuthorizedUserId(req);
      if (!(req.body?.name)) {
        throw new ApiError("Name expected in the body", 400);
      }
      const name = req.body.name;
      const { previous, current } = await this._dbManager.updateUser(userId, { name });
      this._logChangeUserNameEvents(req, { previous, current });
      res.sendStatus(200);
    }));

    // POST /api/profile/user/locale
    // Body params: string
    // Update users profile.
    this._app.post("/api/profile/user/locale", expressWrap(async (req, res) => {
      const userId = getAuthorizedUserId(req);
      await this._dbManager.updateUserOptions(userId, { locale: req.body.locale || null });
      res.append("Set-Cookie", cookie.serialize("grist_user_locale", req.body.locale || "", {
        httpOnly: false,    // make available to client-side scripts
        domain: getCookieDomain(req),
        path: "/",
        secure: true,
        maxAge: req.body.locale ? 31536000 : 0,
        sameSite: "None", // there is no security concern to expose this information.
      }));
      res.sendStatus(200);
    }));

    // POST /api/profile/allowGoogleLogin
    // Update user's preference for allowing Google login.
    this._app.post("/api/profile/allowGoogleLogin", expressWrap(async (req, res) => {
      const userId = getAuthorizedUserId(req);
      const fullUser = await this._getFullUser(req);
      if (fullUser.loginMethod !== "Email + Password") {
        throw new ApiError("Only users signed in via email can enable/disable Google login", 401);
      }

      const allowGoogleLogin: boolean | undefined = req.body.allowGoogleLogin;
      if (allowGoogleLogin === undefined) {
        throw new ApiError("Missing body param: allowGoogleLogin", 400);
      }

      await this._dbManager.updateUserOptions(userId, { allowGoogleLogin });
      res.sendStatus(200);
    }));

    this._app.post("/api/profile/isConsultant", expressWrap(async (req, res) => {
      const userId = getAuthorizedUserId(req);
      if (userId !== this._dbManager.getSupportUserId()) {
        throw new ApiError("Only support user can enable/disable isConsultant", 401);
      }
      const isConsultant: boolean | undefined = req.body.isConsultant;
      const targetUserId: number | undefined = req.body.userId;
      if (isConsultant === undefined) {
        throw new ApiError("Missing body param: isConsultant", 400);
      }
      if (targetUserId === undefined) {
        throw new ApiError("Missing body param: targetUserId", 400);
      }
      await this._dbManager.updateUserOptions(targetUserId, {
        isConsultant,
      });
      res.sendStatus(200);
    }));

    // POST /api/profile/reset-sessions
    // Sign the user out of all sessions except the one making this request.
    this._app.post("/api/profile/reset-sessions", expressWrap(async (req, res) => {
      const userId = getAuthorizedUserId(req);
      await resetUserSessions(this._dbManager, userId, req);
      await sendOkReply(req, res);
    }));

    // POST /api/users/:userId/reset-sessions
    // Sign the given user out of all sessions. An admin who resets themselves keeps the current one.
    this._app.post("/api/users/:userId/reset-sessions", requireInstallAdmin, expressWrap(async (req, res) => {
      const targetUserId = integerParam(req.params.userId, "userId");
      await resetUserSessions(this._dbManager, targetUserId, req);
      await sendOkReply(req, res);
    }));

    this._app.post("/api/users/:userId/disable", requireInstallAdmin, expressWrap(async (req, res) => {
      const reason = optStringParam(req.body.reason, "reason");
      await this._changeUserDisablement(req, new Date(), reason);
      await sendOkReply(req, res);
    }));

    this._app.post("/api/users/:userId/enable", requireInstallAdmin, expressWrap(async (req, res) => {
      await this._changeUserDisablement(req, null);
      await sendOkReply(req, res);
    }));

    // GET /api/profile/apikey
    // Get user's apiKey
    this._app.get("/api/profile/apikey", expressWrap(async (req, res) => {
      try {
        const userId = getUserId(req);
        const apiKey = await this._dbManager.getApiKey(userId);
        res.status(200).send(apiKey);
      } catch (e) {
        throw new ApiError(e, 400);
      }
    }));

    // POST /api/profile/apikey
    // Update user's apiKey
    this._app.post("/api/profile/apikey", expressWrap(async (req, res) => {
      const userId = getAuthorizedUserId(req);
      const force = req.body ? req.body.force : false;
      const user = await this._dbManager.createApiKey(userId, force);
      this._logCreateUserAPIKeyEvents(req, user);
      res.status(200).send(user.apiKey);
    }));

    // DELETE /api/profile/apiKey
    // Delete apiKey
    this._app.delete("/api/profile/apikey", expressWrap(async (req, res) => {
      const userId = getAuthorizedUserId(req);
      try {
        const user = await this._dbManager.deleteApiKey(userId);
        this._logDeleteUserAPIKeyEvents(req, user);
        res.sendStatus(200);
      } catch (e) {
        throw new ApiError(e, 400);
      }
    }));

    // GET /api/session/access/active
    // Returns active user and active org (if any)
    this._app.get("/api/session/access/active", expressWrap(async (req, res) => {
      const fullUser = await this._getFullUser(req, { includePrefs: true });
      const domain = getOrgFromRequest(req);
      const org = domain ? (await this._withPrivilegedViewForUser(
        domain, req, scope => this._dbManager.getOrg(scope, domain),
      )) : null;
      let orgError = (org?.errMessage) ? { error: org.errMessage, status: org.status } : undefined;
      if (!domain && !fullUser.anonymous && !getPersonalOrgsEnabled()) {
        orgError = { error: "Personal orgs are disabled and no team site is available", status: 404 };
      }
      if (org?.data?.billingAccount) {
      // Flatten features into single object for client side code that is using BillingAccount client side model.
        org.data.billingAccount.features = org.data.billingAccount.getEffectiveFeatures();
        // Report the member count when the plan caps it, so the client can warn as the site
        // approaches the cap rather than only failing when someone is added.
        const userLimit = await this._dbManager.getUserLimitStatus(org.data);
        if (org.data.access === OWNER || org.data.billingAccount.isManager) {
          // The number itself is billing detail, and goes only to those who can act on it.
          org.data.billableMemberCount = userLimit?.count;
          // Report the api calls made this month, so a banner on any page can warn before a
          // script stops working.
          org.data.apiUsage = (await this._getApiCallsUsage(org.data)).apiCalls;
        }
        // Why the site's documents are held read-only, if they are. Handing over the count
        // keeps this to the one lookup made above.
        org.data.readOnlyReason = await this._dbManager.getSiteReadOnlyReason(org.data, { userLimit });
      }
      if (org?.data) {
        // The site's own assistant settings, which every user on the site needs, so unlike the
        // billing figures above they are not held back from non-owners. Left absent when the
        // site decided nothing.
        // The id, not the domain: a team org need not have a domain at all.
        const assistant = await getAssistantOrgConfig(this._dbManager, org.data.id, getUserId(req));
        if (assistant) { org.data.aiAssistant = assistant; }
      }
      return sendOkReply(req, res, {
        user: { ...fullUser,
          helpScoutSignature: helpScoutSign(fullUser.email),
          isInstallAdmin: await this._gristServer.getInstallAdmin().isAdminReq(req) || undefined,
        },
        org: (org?.data) || null,
        orgError,
      });
    }));

    // POST /api/session/access/active
    // Body params: email (required)
    // Body params: org (optional) - string subdomain or 'current', for which org's active user to modify.
    // Sets active user for active org
    this._app.post("/api/session/access/active", expressWrap(async (req, res) => {
      const mreq = req as RequestWithLogin;
      let domain = optStringParam(req.body.org, "org");
      if (!domain || domain === "current") {
        domain = getOrgFromRequest(mreq) || "";
      }
      const email = req.body.email;
      if (!email) { throw new ApiError("email required", 400); }
      try {
        // Modify session copy in request. Will be saved to persistent storage before responding
        // by express-session middleware.
        linkOrgWithEmail(mreq.session, req.body.email, domain);
        clearSessionCacheIfNeeded(req, { sessionID: mreq.sessionID });
        return sendOkReply(req, res, { email });
      } catch (e) {
        throw new ApiError("email not available", 403);
      }
    }));

    // GET /api/session/access/all
    // Returns all user profiles (with ids) and all orgs they can access.
    // Flattens personal orgs into a single org.
    this._app.get("/api/session/access/all", expressWrap(async (req, res) => {
      const scope = { ...getScope(req), users: getUserProfiles(req) };
      const orgs = await this._dbManager.getMergedOrgs(scope);
      if (orgs.errMessage) { throw new ApiError(orgs.errMessage, orgs.status); }
      // Annotate only the caller's own personal site, as it's the only site where this value is needed.
      // Any other sites would be wasted lookups.
      const personalOrg = orgs.data?.find(org => Boolean(org.owner));
      if (personalOrg) {
        const aiAssistant = await getAssistantOrgConfig(
          this._dbManager, this._dbManager.mergedOrgDomain(), getUserId(req),
        );
        if (aiAssistant) { personalOrg.aiAssistant = aiAssistant; }
      }
      return sendOkReply(req, res, {
        users: await this._dbManager.completeProfiles(scope.users),
        orgs: orgs.data,
      });
    }));

    // DELETE /users/:uid
    // Delete the specified user, their personal organization, removing them from all groups.
    // Not available to the anonymous user.
    // TODO: should orphan orgs, inaccessible by anyone else, get deleted when last user
    // leaves?
    this._app.delete("/api/users/:uid", expressWrap(async (req, res) => {
      const userIdToDelete = parseInt(req.params.uid, 10);
      if (!(req.body?.name !== undefined)) {
        throw new ApiError("to confirm deletion of a user, provide their name", 400);
      }
      const { data, ...result } = await this._dbManager.deleteUser(getScope(req), userIdToDelete, req.body.name);
      if (data) { this._logDeleteUserEvents(req, data); }
      return sendReply(req, res, result);
    }));

    // POST /api/domains/check
    // Validates a subdomain and checks whether it is available.
    // Returns { valid, available } — never throws for validation/availability failures.
    this._app.post("/api/domains/check", expressWrap(async (req, res) => {
      void getAuthorizedUserId(req); // Require authorization (not anonymous user)
      const { domain } = req.body;
      if (!domain) { throw new ApiError("domain required", 400); }
      let valid = true;
      try {
        checkSubdomainValidity(domain);
      } catch {
        valid = false;
      }
      const available = valid ? await this._dbManager.isDomainAvailable(domain) : false;
      return sendOkReply(req, res, { valid, available });
    }));

    if (isAffirmative(process.env.GRIST_ENABLE_SERVICE_ACCOUNTS)) {
      // POST /service-accounts/
      // Creates a new service account attached to the user making the api call.
      this._app.post("/api/service-accounts", validateStrict(PostServiceAccount), expressWrap(async (req, res) => {
        const ownerId = getAuthorizedUserId(req);
        const body = req.body as SATypes.PostServiceAccount;
        const options = {
          label: body.label,
          description: body.description,
          expiresAt: new Date(body.expiresAt),
        };
        const serviceAccount = await this._dbManager.createServiceAccount(
          ownerId, options,
        );
        const resp: SATypes.ServiceAccountCreationResponse = {
          id: serviceAccount.id,
          login: serviceAccount.serviceUser.loginEmail!,
          key: serviceAccount.serviceUser.apiKey!,
          label: serviceAccount.label,
          description: serviceAccount.description,
          expiresAt: serviceAccount.expiresAt.toISOString(),
          hasValidKey: true,
        };

        return sendOkReply(req, res, resp);
      }));

      // GET /service-accounts/
      // Reads all service accounts attached to the user making the api call.
      this._app.get("/api/service-accounts", expressWrap(async (req, res) => {
        const userId = getAuthorizedUserId(req);
        const data = await this._dbManager.getOwnedServiceAccounts(userId);
        const resp: Partial<SATypes.ServiceAccountApiResponse>[] = data.map((serviceAccount) => {
          const hasValidKey = serviceAccount.serviceUser.apiKey !== null;
          return {
            id: serviceAccount.id,
            login: serviceAccount.serviceUser.loginEmail!,
            label: serviceAccount.label,
            description: serviceAccount.description,
            expiresAt: serviceAccount.expiresAt.toISOString(),
            hasValidKey,
          };
        });
        return sendOkReply(req, res, resp);
      }));

      // GET /service-accounts/:said
      // Reads one particular service account of the user making the api call.
      this._app.get("/api/service-accounts/:said", expressWrap(async (req, res) => {
        const userId = getAuthorizedUserId(req);
        const serviceAccountId = parseInt(req.params.said);
        const serviceAccount = await this._dbManager.getServiceAccount(serviceAccountId);
        this._dbManager.assertServiceAccountExistingAndOwned(serviceAccount, userId);
        const hasValidKey = serviceAccount.serviceUser.apiKey !== null;
        const resp: Partial<SATypes.ServiceAccountApiResponse> = {
          id: serviceAccount.id,
          login: serviceAccount.serviceUser.loginEmail!,
          label: serviceAccount.label,
          description: serviceAccount.description,
          expiresAt: serviceAccount.expiresAt.toISOString(),
          hasValidKey,
        };
        return sendOkReply(req, res, resp);
      }));

      // PATCH /service-accounts/:said
      // Modifies one particular service account of the user making the api call.
      this._app.patch("/api/service-accounts/:said", validateStrict(PatchServiceAccount), expressWrap(
        async (req, res) => {
          const userId = getAuthorizedUserId(req);
          const serviceAccountId = parseInt(req.params.said);
          const payload = req.body as SATypes.PatchServiceAccount;
          const updateProps = {
            ...(payload.label ? { label: payload.label } : {}),
            ...(payload.description ? { description: payload.description } : {}),
            ...(payload.expiresAt ? { expiresAt: new Date(payload.expiresAt) } : {}),
            expiresAt: payload.expiresAt !== undefined ? new Date(payload.expiresAt) : undefined,
          };

          const resp = await this._dbManager.updateServiceAccount(
            serviceAccountId, updateProps, { expectedOwnerId: userId },
          );
          if (!resp) {
            throw new ApiError(`No such service account as "${serviceAccountId}"`, 404);
          }
          return sendOkReply(req, res);
        }),
      );

      // DELETE /service-accounts/:said
      // Deletes one particular service account of the user making the api call.
      this._app.delete("/api/service-accounts/:said", expressWrap(async (req, res) => {
        const userId = getAuthorizedUserId(req);
        const serviceAccountId = parseInt(req.params.said);
        const resp = await this._dbManager.deleteServiceAccount(serviceAccountId, { expectedOwnerId: userId });
        if (resp === null) {
          throw new ApiError(`No such service account as "${serviceAccountId}"`, 404);
        }
        return sendOkReply(req, res);
      }));

      // POST /service-accounts/:said/apikey
      // Regenerate and return the apikey of a given Service Account
      this._app.post("/api/service-accounts/:said/apikey", expressWrap(async (req, res) => {
        const userId = getAuthorizedUserId(req);
        const serviceAccountId = parseInt(req.params.said);
        const serviceAccount = await this._dbManager.createServiceAccountApiKey(
          serviceAccountId, { expectedOwnerId: userId },
        );
        if (serviceAccount === null) {
          throw new ApiError(
            `Can't regenerate api key of non existing service account ${serviceAccountId}`,
            404,
          );
        }
        const resp: SATypes.ServiceAccountCreationResponse = {
          id: serviceAccount.id,
          key: serviceAccount.serviceUser.apiKey!,
          login: serviceAccount.serviceUser.loginEmail!,
          label: serviceAccount.label,
          description: serviceAccount.description,
          expiresAt: serviceAccount.expiresAt.toISOString(),
          hasValidKey: true,
        };
        return sendOkReply(req, res, resp);
      }));

      // DELETE /service-accounts/:said/apikey
      // Deletes the apikey of a given Service Account by deleting the key
      this._app.delete("/api/service-accounts/:said/apikey", expressWrap(async (req, res) => {
        const userId = getAuthorizedUserId(req);
        const serviceAccountId = parseInt(req.params.said);
        const serviceAccount = await this._dbManager.deleteServiceAccountApiKey(
          serviceAccountId, { expectedOwnerId: userId },
        );
        if (serviceAccount == null) {
          throw new ApiError(
            `Can't delete api key of non existing service account ${serviceAccountId}`,
            404,
          );
        }
        return sendOkReply(req, res);
      }));
    }
  }

  private async _deleteOrg(req: Request, res: express.Response, name: string) {
    const orgKey = getOrgKey(req);
    const requirePermissions = Permissions.REMOVE | Permissions.SCHEMA_EDIT;
    const org: Organization = this._dbManager.unwrapQueryResult(
      await this._dbManager.getOrg(getScope(req), orgKey, undefined,
        { requirePermissions }),
    );
    const okToDelete = ((org.domain && name === org.domain) ||
      (org.name && name === org.name) ||
      name === "force-delete");
    if (!okToDelete) {
      throw new ApiError("Name does not match organization", 400);
    }
    const doom = await this._gristServer.getDoomTool();
    try {
      await doom.deleteOrg(org.id);
      this._logDeleteSiteEvents(req, org);
      return sendReply(req, res, { status: 200, data: org.id });
    } catch (e) {
      this._logDeleteSiteEvents(req, org, String(e));
      throw e;
    }
  }

  private async _getFullUser(req: Request, options: { includePrefs?: boolean } = {}): Promise<FullUser> {
    const mreq = req as RequestWithLogin;
    const { userId, org } = getScope(mreq);
    const user = await this._dbManager.getUser(userId, options);
    if (!user) { throw new ApiError("unable to find user", 400); }

    const fullUser = this._dbManager.makeFullUser(user);
    const sessionUser = getSessionUser(mreq.session, org || "", fullUser.email);
    const loginMethod = sessionUser?.profile ? sessionUser.profile.loginMethod : undefined;
    const allowGoogleLogin = user.options?.allowGoogleLogin ?? true;
    return { ...fullUser, loginMethod, allowGoogleLogin };
  }

  /**
   * Run a query, and, if it is denied and the user is the support or admin
   * user, rerun the query with permission to view the current
   * org. This is a bit inefficient, but only affects the support/admin
   * user. We wait to add the special permission only if needed, since
   * it will in fact override any other access the special user has
   * been granted, which could reduce their apparent access if that is
   * part of what is returned by the query.
   */
  private async _withPrivilegedViewForUser<T>(
    org: string | number, req: express.Request,
    op: (scope: Scope) => Promise<QueryResult<T>>,
  ): Promise<QueryResult<T>> {
    const scope = getScope(req);
    const userId = getUserId(req);
    const result = await op(scope);

    if (result.status === 200) {
      return result;
    }

    if (userId === this._dbManager.getSupportUserId() ||
      await this._gristServer.getInstallAdmin()?.isAdminReq(req)) {
      const extendedScope: Scope = { ...scope, specialPermit: { org } };
      return await op(extendedScope);
    }
    return result;
  }

  private async _changeUserDisablement(req: express.Request, disabledAt: Date, disabledReason?: string): Promise<void>;
  // Enforce the type of disabledReason to be undefined when the disabledAt date is null.
  private async _changeUserDisablement(req: express.Request, disabledAt: null): Promise<void>;
  private async _changeUserDisablement(
    req: express.Request, disabledAt: Date | null, disabledReason?: string,
  ): Promise<void> {
    const mreq = req as RequestWithLogin;
    const userId = mreq.userId;
    const targetUserId = integerParam(req.params.userId, "userId");
    if (targetUserId === userId) {
      throw new ApiError("you cannot disable yourself", 400);
    }
    await this._dbManager.updateUser(targetUserId, {
      disabledAt,
      disabledReason: disabledReason || null,
    });
  }

  private async _hardDeleteWorkspace(req: Request, wsId: number) {
    const ws = this._dbManager.unwrapQueryResult(
      await this._dbManager.getWorkspace(
        {
          ...getScope(req),
          showAll: true,  // fine to hard-delete a soft-deleted workspace
        },
        wsId, undefined,
        {
          requirePermissions: Permissions.REMOVE | Permissions.SCHEMA_EDIT,
        }),
    );
    try {
      const doom = await this._gristServer.getDoomTool();
      await doom.deleteWorkspace(ws.id);
      this._logDeleteWorkspaceEvents(req, ws);
    } catch (error) {
      this._logDeleteWorkspaceEvents(req, ws, error);
      throw error;
    }
    return ws;
  }

  private _logCreateDocumentEvents(req: Request, document: Document) {
    const mreq = req as RequestWithLogin;
    this._gristServer.getAuditLogger().logEvent(mreq, {
      action: "document.create",
      context: {
        site: pick(document.workspace.org, "id", "name", "domain"),
      },
      details: {
        document: {
          ...pick(document, "id", "name"),
          workspace: pick(document.workspace, "id", "name"),
        },
      },
    });
    this._gristServer.getTelemetry().logEvent(mreq, "documentCreated", {
      limited: {
        docIdDigest: document.id,
        sourceDocIdDigest: undefined,
        isImport: false,
        fileType: undefined,
        isSaved: true,
      },
      full: {
        userId: mreq.userId,
        altSessionId: mreq.altSessionId,
      },
    });
    this._gristServer.getTelemetry().logEvent(mreq, "createdDoc-Empty", {
      full: {
        docIdDigest: document.id,
        userId: mreq.userId,
        altSessionId: mreq.altSessionId,
      },
    });
  }

  private _logRenameDocumentEvents(
    req: Request,
    { previous, current }: PreviousAndCurrent<Document>,
  ) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "document.rename",
      context: {
        site: pick(current.workspace.org, "id", "name", "domain"),
      },
      details: {
        previous: {
          document: pick(previous, "id", "name"),
        },
        current: {
          document: pick(current, "id", "name"),
        },
      },
    });
  }

  private _logRestoreDocumentEvents(req: Request, document: Document) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "document.restore_from_trash",
      context: {
        site: pick(document.workspace.org, "id", "name", "domain"),
      },
      details: {
        document: {
          ...pick(document, "id", "name"),
          workspace: pick(document.workspace, "id", "name"),
        },
      },
    });
  }

  private _logChangeDocumentAccessEvents(
    req: Request,
    {
      document,
      accessChanges: { publicAccess, maxInheritedAccess, users },
    }: DocumentAccessChanges,
  ) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "document.change_access",
      context: {
        site: pick(document.workspace.org, "id", "name", "domain"),
      },
      details: {
        document: pick(document, "id", "name"),
        access_changes: {
          public_access: publicAccess,
          max_inherited_access: maxInheritedAccess,
          users,
        },
      },
    });
  }

  private _logInvitedDocUserTelemetryEvents(req: Request, delta: PermissionDelta) {
    if (!delta.users) { return; }

    const mreq = req as RequestWithLogin;
    const numInvitedUsersByAccess: Record<BasicRole, number> = {
      viewers: 0,
      editors: 0,
      owners: 0,
    };
    for (const [email, access] of Object.entries(delta.users)) {
      if (email === "everyone@getgrist.com") { continue; }
      if (access === null || access === "members") { continue; }

      numInvitedUsersByAccess[access] += 1;
    }
    for (const [access, count] of Object.entries(numInvitedUsersByAccess)) {
      if (count === 0) { continue; }

      this._gristServer.getTelemetry().logEvent(mreq, "invitedDocUser", {
        full: {
          access,
          count,
          userId: mreq.userId,
        },
      });
    }

    const publicAccess = delta.users["everyone@getgrist.com"];
    if (publicAccess !== undefined) {
      this._gristServer.getTelemetry().logEvent(
        mreq,
        publicAccess ? "madeDocPublic" : "madeDocPrivate",
        {
          full: {
            ...(publicAccess ? { access: publicAccess } : {}),
            userId: mreq.userId,
          },
        },
      );
    }
  }

  private _logMoveDocumentEvents(
    req: Request,
    { previous, current }: PreviousAndCurrent<Document>,
  ) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "document.move",
      context: {
        site: pick(current.workspace.org, "id", "name", "domain"),
      },
      details: {
        previous: {
          document: {
            ...pick(previous, "id", "name"),
            workspace: pick(previous.workspace, "id", "name"),
          },
        },
        current: {
          document: {
            ...pick(current, "id", "name"),
            workspace: pick(current.workspace, "id", "name"),
          },
        },
      },
    });
  }

  private _logPinDocumentEvents(req: Request, document: Document) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "document.pin",
      context: {
        site: pick(document.workspace.org, "id", "name", "domain"),
      },
      details: {
        document: pick(document, "id", "name"),
      },
    });
  }

  private _logUnpinDocumentEvents(req: Request, document: Document) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "document.unpin",
      context: {
        site: pick(document.workspace.org, "id", "name", "domain"),
      },
      details: {
        document: pick(document, "id", "name"),
      },
    });
  }

  private _logCreateWorkspaceEvents(req: Request, workspace: Workspace) {
    const mreq = req as RequestWithLogin;
    this._gristServer.getAuditLogger().logEvent(mreq, {
      action: "workspace.create",
      context: {
        site: pick(workspace.org, "id", "name", "domain"),
      },
      details: {
        workspace: pick(workspace, "id", "name"),
      },
    });
    this._gristServer.getTelemetry().logEvent(mreq, "createdWorkspace", {
      full: {
        workspaceId: workspace.id,
        userId: mreq.userId,
      },
    });
  }

  private _logRenameWorkspaceEvents(
    req: Request,
    { previous, current }: PreviousAndCurrent<Workspace>,
  ) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "workspace.rename",
      context: {
        site: pick(current.org, "id", "name", "domain"),
      },
      details: {
        previous: {
          workspace: pick(previous, "id", "name"),
        },
        current: {
          workspace: pick(current, "id", "name"),
        },
      },
    });
  }

  private _logRemoveWorkspaceEvents(req: Request, workspace: Workspace) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "workspace.move_to_trash",
      context: {
        site: pick(workspace.org, "id", "name", "domain"),
      },
      details: {
        workspace: pick(workspace, "id", "name"),
      },
    });
  }

  private _logDeleteWorkspaceEvents(req: Request, workspace: Workspace, error?: string) {
    const mreq = req as RequestWithLogin;
    this._gristServer.getAuditLogger().logEvent(mreq, {
      action: "workspace.delete",
      context: {
        site: pick(workspace.org, "id", "name", "domain"),
      },
      details: {
        workspace: pick(workspace, "id", "name"),
        error,
      },
    });
    this._gristServer.getTelemetry().logEvent(mreq, "deletedWorkspace", {
      full: {
        workspaceId: workspace.id,
        userId: mreq.userId,
      },
    });
  }

  private _logRestoreWorkspaceEvents(req: Request, workspace: Workspace) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "workspace.restore_from_trash",
      context: {
        site: pick(workspace.org, "id", "name", "domain"),
      },
      details: {
        workspace: pick(workspace, "id", "name"),
      },
    });
  }

  private _logChangeWorkspaceAccessEvents(
    req: RequestWithLogin,
    {
      workspace,
      accessChanges: { maxInheritedAccess, users },
    }: WorkspaceAccessChanges,
  ) {
    this._gristServer.getAuditLogger().logEvent(req, {
      action: "workspace.change_access",
      context: {
        site: pick(workspace.org, "id", "name", "domain"),
      },
      details: {
        workspace: pick(workspace, "id", "name"),
        access_changes: {
          max_inherited_access: maxInheritedAccess,
          users,
        },
      },
    });
  }

  /**
   * Reads what the account page shows about the signed in user's personal site. Undefined
   * when there is no personal site, or the user may not read its usage.
   */
  private async _getPersonalSiteUsage(req: Request): Promise<PersonalSiteUsage | undefined> {
    const org = await this._dbManager.getOrg(getScope(req), this._dbManager.mergedOrgDomain());
    if (org.status !== 200 || org.data?.access !== OWNER) { return undefined; }
    const usage: PersonalSiteUsage = await this._getApiCallsUsage(org.data);
    // A personal site has no subscription to raise the assistant limit, so the plan is the
    // only source for it. Only the usage is read from the db, and peek does not write there.
    const limit = org.data.billingAccount?.getEffectiveFeatures().baseMaxAssistantCalls;
    if (limit && limit > 0) {
      const used = (await this._dbManager.peekLimit(org.data.billingAccountId, "assistant"))?.usage ?? 0;
      usage.assistant = { used, limit };
    }
    // Left out when the plan limits neither, so the response does not carry an empty object.
    return Object.keys(usage).length > 0 ? usage : undefined;
  }

  /**
   * Reads the api calls a site made this month. Nothing is returned when the plan sets no
   * limit, or when there is no redis to keep the count in.
   */
  private async _getApiCallsUsage(org: Organization): Promise<PersonalSiteUsage> {
    const limit = org.billingAccount?.getEffectiveFeatures().maxApiCallsPerOrgMonth;
    const cli = this._gristServer.getDocWorkerMap()?.getRedisClient();
    if (!limit || !cli) { return {}; }
    const now = moment.utc();
    const used = Number(await cli.getAsync(billingMonthlyApiUsageKey(org.billingAccountId, now))) || 0;
    return { apiCalls: { used, limit, month: now.format("YYYY-MM") } };
  }

  private _logCreateSiteEvents(req: Request, org: Organization) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "site.create",
      details: {
        site: pick(org, "id", "name", "domain"),
      },
    });
  }

  private _logRenameSiteEvents(
    req: Request,
    { previous, current }: PreviousAndCurrent<Organization>,
  ) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "site.rename",
      context: {
        site: pick(current, "id", "name", "domain"),
      },
      details: {
        previous: {
          site: pick(previous, "id", "name", "domain"),
        },
        current: {
          site: pick(current, "id", "name", "domain"),
        },
      },
    });
  }

  private _logDeleteSiteEvents(req: Request, org: Organization,
    error?: string) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "site.delete",
      details: {
        site: pick(org, "id", "name", "domain"),
        error,
      },
    });
  }

  private _logChangeSiteAccessEvents(
    req: RequestWithLogin,
    { org, accessChanges: { users }, userLimitCleared }: OrgAccessChanges,
  ) {
    this._gristServer.getAuditLogger().logEvent(req, {
      action: "site.change_access",
      context: {
        site: pick(org, "id", "name", "domain"),
      },
      details: {
        site: pick(org, "id", "name", "domain"),
        access_changes: {
          users,
        },
      },
    });
    if (userLimitCleared) {
      this._gristServer.getTelemetry().logEvent(req, "limitStatusChanged", {
        full: {
          feature: "siteUsers",
          status: "cleared",
          planName: org.billingAccount.product?.name,
          siteId: org.id,
          userId: req.userId,
        },
      });
    }
  }

  private _logChangeUserNameEvents(
    req: Request,
    { previous, current }: PreviousAndCurrent<User>,
  ) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "user.change_name",
      details: {
        previous: {
          user: {
            ...pick(previous, "id", "name"),
            email: previous.loginEmail,
          },
        },
        current: {
          user: {
            ...pick(current, "id", "name"),
            email: current.loginEmail,
          },
        },
      },
    });
  }

  private _logCreateUserAPIKeyEvents(req: Request, user: User) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "user.create_api_key",
      details: {
        user: {
          ...pick(user, "id", "name"),
          email: user.loginEmail,
        },
      },
    });
  }

  private _logDeleteUserAPIKeyEvents(req: Request, user: User) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "user.delete_api_key",
      details: {
        user: {
          ...pick(user, "id", "name"),
          email: user.loginEmail,
        },
      },
    });
  }

  private _logDeleteUserEvents(req: Request, user: User) {
    this._gristServer.getAuditLogger().logEvent(req as RequestWithLogin, {
      action: "user.delete",
      details: {
        user: {
          ...pick(user, "id", "name"),
          email: user.loginEmail,
        },
      },
    });
  }
}

/**
 * Throw the error for when a user has been deleted since point of call (very unlikely to happen).
 */
function handleDeletedUser(): never {
  throw new ApiError("user not known", 401);
}
