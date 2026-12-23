import { ApiError } from "app/common/ApiError";
import { OpenDocMode } from "app/common/DocListAPI";
import { ErrorWithCode } from "app/common/ErrorWithCode";
// import {Document} from 'app/gen-server/entity/Document';
import { Role } from "app/common/roles";
import { DocAuthKey, DocAuthResult, HomeDBDocAuth } from "app/gen-server/lib/homedb/Interfaces";
import { assertAccess } from "app/server/lib/Authorizer";
import { AuthSession } from "app/server/lib/AuthSession";

/**
 *
 * Handle authorization for a single document accessed by a given user.
 *
 */
export interface DocAuthorizer {
  getAuthKey(): DocAuthKey;

  // Check access, throw error if the requested level of access isn't available.
  // Pass writes when the role does not say whether the call changes the document.
  assertAccess(role: "viewers" | "editors" | "owners", options?: { writes?: boolean }): Promise<void>;

  // Get the lasted access information calculated for the doc.  This is useful
  // for logging - but access control itself should use assertAccess() to
  // ensure the data is fresh.
  getCachedAuth(): DocAuthResult;
}

interface DocAuthorizerOptions {
  dbManager: HomeDBDocAuth;
  urlId: string;
  openMode: OpenDocMode;
  authSession: AuthSession;
}

/**
 *
 * Handle authorization for a single document and user.
 *
 */
export class DocAuthorizerImpl implements DocAuthorizer {
  public readonly openMode: OpenDocMode;
  private _key: DocAuthKey;
  private _docAuth?: DocAuthResult;
  constructor(
    private _options: DocAuthorizerOptions,
  ) {
    this.openMode = _options.openMode;
    const { dbManager, authSession } = _options;
    const userId = authSession.userId || dbManager.getAnonymousUserId();
    this._key = { urlId: _options.urlId, userId, org: authSession.org || "" };
  }

  public getAuthKey(): DocAuthKey {
    return this._key;
  }

  public async assertAccess(role: "viewers" | "editors" | "owners",
    options: { writes?: boolean } = {}): Promise<void> {
    if (!await this._options.authSession.isStillValid()) {
      this._docAuth = { docId: null, access: null, removed: null, disabled: null, readOnlyReason: null,
        accessIsPublic: false,
        error: new ApiError("signed out", 401) };
      // Throw directly, since the assertAccess() helper turns a 401 into a 403.
      throw new ErrorWithCode("AUTH_NO_VIEW", "No view access", { status: 401, accessMode: this.openMode });
    }
    const docAuth = await this._options.dbManager.getDocAuthCached(this._key);
    this._docAuth = docAuth;
    assertAccess(role, docAuth, { openMode: this.openMode, writes: options.writes });
  }

  public getCachedAuth(): DocAuthResult {
    if (!this._docAuth) { throw Error("no cached authentication"); }
    return this._docAuth;
  }
}

export class DummyAuthorizer implements DocAuthorizer {
  constructor(public role: Role | null, public docId: string) {}
  public getAuthKey(): DocAuthKey { throw new Error("Not supported in standalone"); }
  public async assertAccess() { /* noop */ }
  public getCachedAuth(): DocAuthResult {
    return {
      access: this.role,
      accessIsPublic: false,
      docId: this.docId,
      removed: false,
      disabled: false,
      readOnlyReason: null,
    };
  }
}
