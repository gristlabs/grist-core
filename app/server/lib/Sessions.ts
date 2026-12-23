import { ScopedSession, SessionResetLookup, SessionUserObj } from "app/server/lib/BrowserSession";
import { RequestWithOrg } from "app/server/lib/extractOrg";
import { cookieName, SessionStore } from "app/server/lib/gristSessions";

import { IncomingMessage } from "http";

import * as cookie from "cookie";
import * as cookieParser from "cookie-parser";
import { Request } from "express";

/**
 *
 * A collection of all the sessions relevant to this instance of Grist.
 *
 * This collection was previously maintained by the Comm object.  This
 * class is added as a stepping stone to disentangling session management
 * from code related to websockets.
 *
 * The collection caches all existing interfaces to sessions.
 * ScopedSessions play an important role in
 * hosted Grist and address per-organization scoping of identity.
 *
 * TODO: now this is separated out, we could refactor to share sessions
 * across organizations.  Currently, when a user moves between organizations,
 * the session interfaces are not shared.  This was for simplicity in working
 * with existing code.
 *
 */
export class Sessions {
  private _sessions = new Map<string, ScopedSession>();

  constructor(private _sessionSecret: string, private _sessionStore: SessionStore,
    private _lookupSessionReset: SessionResetLookup) {
  }

  /**
   * Get the session id and organization from the request (or just pass it in if known), and
   * return the identified session.
   */
  public getOrCreateSessionFromRequest(req: RequestWithOrg | Request, options?: {
    sessionId?: string,
    org?: string
  }): ScopedSession {
    const sid = options?.sessionId ?? this.getSessionIdFromRequest(req);
    const org = options?.org ?? ("org" in req ? req.org : undefined);
    if (!sid) { throw new Error("session not found"); }
    return this.getOrCreateSession(sid, org, "");  // TODO: allow for tying to a preferred user.
  }

  /**
   * Get or create a session given the session id and organization name.
   */
  public getOrCreateSession(sid: string, org: string | undefined, userSelector: string = ""): ScopedSession {
    org = org || "";
    const key = this._getSessionOrgKey(sid, org, userSelector);
    if (!this._sessions.has(key)) {
      const scopedSession = new ScopedSession(sid, this._sessionStore, org, userSelector,
        this._lookupSessionReset);
      this._sessions.set(key, scopedSession);
    }
    return this._sessions.get(key)!;
  }

  /**
   * Whether a session with the given users is still good. It isn't if any of them had their sessions
   * reset since signing in to it.
   */
  public async areUsersCurrent(users: SessionUserObj[]): Promise<boolean> {
    const checks = await Promise.all(users.map(async (user) => {
      if (!user?.profile) { return true; }
      const { profile: { email }, sessionResetAt: stamp = null } = user;
      // Recheck a mismatch uncached, since the user may have signed in after a reset not yet seen here.
      return await this._lookupSessionReset(email) === stamp ||
        await this._lookupSessionReset(email, { fresh: true }) === stamp;
    }));
    return checks.every(Boolean);
  }

  /**
   * Called when a session is modified, and any caching should be invalidated.
   * Currently just removes all caching, if there is any. This caching is a bit
   * of a weird corner of Grist, it is used in development for historic reasons
   * but not in production.
   * TODO: make more fine grained, or rethink.
   */
  public clearCacheIfNeeded(options?: {
    email?: string,
    org?: string | null,
    sessionID?: string,
  }) {
    if (!(process.env.GRIST_HOST || process.env.GRIST_HOSTED)) {
      this._sessions.clear();
    }
  }

  /**
   * Returns the sessionId from the signed grist cookie.
   */
  public getSessionIdFromCookie(gristCookie: string): string | false {
    return cookieParser.signedCookie(gristCookie, this._sessionSecret);
  }

  /**
   * Get the session id from the request. Returns null if not found.
   */
  public getSessionIdFromRequest(req: Request | IncomingMessage): string | null {
    // Prefer the id set by express-session. It differs from the cookie's if that session has ended.
    const expressSessionId = (req as any).sessionID;
    if (expressSessionId) { return expressSessionId; }
    if (req.headers.cookie) {
      const cookies = cookie.parse(req.headers.cookie);
      const sessionId = this.getSessionIdFromCookie(cookies[cookieName]);
      if (sessionId) { return sessionId; }
    }
    return null;
  }

  /**
   * Clear all sessions from the session store.
   * This will remove all session data from Redis/SQLite and clear the in-memory cache.
   *
   * `keepSessionId` names a single session to survive. The store can only be cleared as
   * a whole (it exposes no way to delete or list entries selectively), so that session
   * is read first and written back afterwards.
   */
  public async clearAllSessions(keepSessionId?: string): Promise<void> {
    const kept = keepSessionId ? await this._sessionStore.getAsync(keepSessionId) : null;
    this._sessions.clear();
    await this._sessionStore.clearAsync();
    if (kept) {
      await this._sessionStore.setAsync(keepSessionId!, kept);
    }
  }

  /**
   * Get a per-organization, per-session key.
   * Grist has historically cached sessions in memory by their session id.
   * With the introduction of per-organization identity, that cache is now
   * needs to be keyed by the session id and organization name.
   * Also, clients may now want to be tied to a particular user available within
   * a session, so we add that into key too.
   */
  private _getSessionOrgKey(sid: string, org: string, userSelector: string): string {
    return `${sid}__${org}__${userSelector}`;
  }
}
