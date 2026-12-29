import { parseSubdomain } from "app/common/gristUrls";
import { isNumber } from "app/common/gutil";
import { RequestWithOrg } from "app/server/lib/extractOrg";
import { GristServer } from "app/server/lib/GristServer";
import log from "app/server/lib/log";
import { fromCallback } from "app/server/lib/serverUtils";
import { Sessions } from "app/server/lib/Sessions";

import * as crypto from "crypto";
import * as path from "path";

import session from "@gristlabs/express-session";
import { promisifyAll } from "bluebird";
import * as express from "express";
import assignIn from "lodash/assignIn";
import onHeaders from "on-headers";
import { createClient } from "redis";

export const cookieName = process.env.GRIST_SESSION_COOKIE || "grist_sid";

export const COOKIE_MAX_AGE =
  process.env.COOKIE_MAX_AGE === "none" ? null :
    isNumber(process.env.COOKIE_MAX_AGE || "") ? Number(process.env.COOKIE_MAX_AGE) :
      90 * 24 * 60 * 60 * 1000;  // 90 days in milliseconds

// RedisStore and SqliteStore are expected to provide a set/get interface for sessions.
export interface SessionStore {
  getAsync(sid: string): Promise<any>;
  setAsync(sid: string, session: any): Promise<void>;
  clearAsync(): Promise<void>;
  close(): Promise<void>;
  lengthAsync(): Promise<number>;
}

/**
 *
 * A V1 session.  A session can be associated with a number of users.
 * There may be a preferred association between users and organizations:
 * specifically, if from the url we can tell that we are showing material
 * for a given organization, we should pick a user that has access to that
 * organization.
 *
 * This interface plays no role at all yet!  Working on refactoring existing
 * sessions step by step to get closer to this.
 *
 */
export interface IGristSession {

  // V1 Hosted Grist - known available users.
  users: {
    userId?: number;
  }[];

  // V1 Hosted Grist - known user/org relationships.
  orgs: {
    orgId: number;
    userId: number;
  }[];
}

function createSessionStoreFactory(sessionsDB: string): () => SessionStore {
  if (process.env.REDIS_URL) {
    // Note that ./build excludes this module from the electron build.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const RedisStore = require("connect-redis")(session);
    promisifyAll(RedisStore.prototype);
    return () => {
      const client = createClient(process.env.REDIS_URL);
      client.on("error",
        (err: unknown) => {
          log.error(`createSessionStoreFactory: redisClient error`, String(err));
        },
      );
      const store = new RedisStore({ client });
      const clearAsync = store.clearAsync.bind(store);
      return assignIn(store, {
        async clearAsync() {
          // connect-redis sends DEL with no keys when the store is empty, which redis rejects.
          // Both calls scan all keys, so this stays O(N) like the original clearAsync(). That is
          // fine, since clearing the store is a very rare operation.
          if (await store.lengthAsync() > 0) { await clearAsync(); }
        },
        async close() {
          // Quit the client, so that it doesn't attempt to reconnect (which matters for some
          // tests), and so that node becomes close-able.
          await fromCallback(cb => store.client.quit(cb));
        } });
    };
  } else {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const SQLiteStore = require("@gristlabs/connect-sqlite3")(session);
    promisifyAll(SQLiteStore.prototype);
    return () => {
      const store = new SQLiteStore({
        dir: path.dirname(sessionsDB),
        db: path.basename(sessionsDB),    // SQLiteStore no longer appends a .db suffix.
        table: "sessions",
      });
      // In testing, and monorepo's "yarn start", session is accessed from multiple
      // processes, so could hit lock failures.
      // connect-sqlite3 has a concurrentDb: true flag that can be set, but
      // it puts the database in WAL mode, which would have implications
      // for self-hosters (a second file to think about). Instead we just
      // set a busy timeout.
      store.db.run("PRAGMA busy_timeout = 1000");

      return assignIn(store, { async close() {} });
    };
  }
}

export function getAllowedOrgForSessionID(sessionID: string): { org: string, host: string } | null {
  if (sessionID.startsWith("c-") && sessionID.includes("@")) {
    const [, org, host] = sessionID.split("@");
    if (!host) { throw new Error("Invalid session ID"); }
    return { org, host };
  }
  // Otherwise sessions start with 'g-', but we also accept older sessions without a prefix.
  return null;
}

/**
 * Set up Grist Sessions, either in a sqlite db or via redis.
 * @param instanceRoot: path to storage area in case we need to make a sqlite db.
 */
export function initGristSessions(instanceRoot: string, server: GristServer) {
  // TODO: We may need to evaluate the usage of space in the SQLite store grist-sessions.db
  // since entries are created on the first get request.
  const sessionsDB: string = path.join(instanceRoot, "grist-sessions.db");

  // The extra step with the creator function is used in server.js to create a new session store
  // after unpausing the server.
  const sessionStoreCreator = createSessionStoreFactory(sessionsDB);
  const sessionStore = sessionStoreCreator();

  // Use a separate session IDs for custom domains than for native ones. Because a custom domain
  // cookie could be stolen (with some effort) by the custom domain's owner, we limit the damage
  // by only honoring custom-domain cookies for requests to that domain.
  const generateId = (req: RequestWithOrg) => {
    // Generate 256 bits of cryptographically random data to use as the session ID.
    // This ensures security against brute-force session hijacking even without signing the session ID.
    const randomNumbers = crypto.getRandomValues(new Uint8Array(32));
    const uid = Buffer.from(randomNumbers).toString("hex");
    return req.isCustomHost ? `c-${uid}@${req.org}@${req.get("host")}` : `g-${uid}`;
  };
  const sessionSecret = server.create.sessionSecret();
  const trustProxy = isTrustProxyEnabled();
  const secureCookie = isSecureSessionCookieEnabled();
  const expressSessionMiddleware = session({
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    name: cookieName,
    requestDomain: getCookieDomain,
    // Opt-in: read X-Forwarded-Proto to learn whether the original request was HTTPS.
    // Scoped to the session middleware, unlike Express's app-wide "trust proxy" setting.
    proxy: trustProxy ? true : undefined,
    genid: generateId,
    cookie: {
      sameSite: "lax",
      // Opt-in: only sent over HTTPS when GRIST_SECURE_SESSION_COOKIE=true.
      // Only applies to new sessions: express-session restores the cookie options of an existing
      // session from the session store, so a session created before this was enabled keeps a
      // cookie without the Secure attribute (logging out does not create a new session).
      secure: secureCookie ? true : undefined,

      // We do not initially set max-age, leaving the cookie as a
      // session cookie until there's a successful login.  On the
      // redis back-end, the session associated with the cookie will
      // persist for 24 hours if there is no successful login.  Once
      // there is a successful login, max-age will be set to
      // COOKIE_MAX_AGE, making the cookie a persistent cookie.  The
      // session associated with the cookie will receive an updated
      // time-to-live, so that it persists for COOKIE_MAX_AGE.
    },
    store: sessionStore,
  });
  const sessionMiddleware = secureCookie ?
    warnOnDroppedSecureCookie(expressSessionMiddleware, trustProxy) :
    expressSessionMiddleware;

  const sessions = new Sessions(sessionSecret, sessionStore);

  return { sessions, sessionSecret, sessionStore, sessionMiddleware };
}

/**
 * Wraps the session middleware to log a warning, once, when it drops a Secure session cookie.
 * express-session silently refuses to send a Secure cookie on a request that doesn't look like
 * HTTPS, so a misconfigured proxy would otherwise only show up as logins failing for everyone.
 *
 * Rather than redoing express-session's check of whether the request is HTTPS, we look at the
 * outcome: a new session that holds data, but no cookie sent for it.
 */
function warnOnDroppedSecureCookie(
  sessionMiddleware: express.RequestHandler, trustProxy: boolean,
): express.RequestHandler {
  let warned = false;
  return (req, res, next) => {
    // Registered before the session middleware, so that this runs after express-session's own
    // header listener (on-headers runs the most recently added listener first).
    if (!warned) {
      onHeaders(res, () => {
        const sess = (req as any).session;
        const hasData = sess && Object.keys(sess).some(key => key !== "cookie");
        const hadCookie = req.headers.cookie?.includes(`${cookieName}=`);
        const setCookie = String(res.getHeader("set-cookie") ?? "");
        if (warned || !sess?.cookie?.secure || !hasData || hadCookie || setCookie.includes(`${cookieName}=`)) {
          return;
        }
        warned = true;
        log.warn("gristSessions: session cookie not set for %s%s, because it requires HTTPS and " +
          "this request did not arrive over HTTPS (X-Forwarded-Proto: %s, GRIST_TRUST_PROXY: %s). " +
          "Logging in will fail. Serve Grist over HTTPS, or set GRIST_TRUST_PROXY=true behind " +
          "a proxy that terminates TLS and sets X-Forwarded-Proto. Not logging this again.",
        req.get("host"), req.path, req.get("x-forwarded-proto") ?? "(none)", trustProxy);
      });
    }
    sessionMiddleware(req, res, next);
  };
}

/**
 * Whether to set the `Secure` attribute on the session cookie, so that browsers only send it over
 * HTTPS. Controlled by GRIST_SECURE_SESSION_COOKIE=true; off by default, since it would break
 * installations served over plain HTTP.
 *
 * When Grist runs behind a proxy that terminates TLS, it sees plain HTTP, and express-session
 * refuses to set a Secure cookie on such a request. In that case also set GRIST_TRUST_PROXY=true.
 */
export function isSecureSessionCookieEnabled(): boolean {
  return process.env.GRIST_SECURE_SESSION_COOKIE === "true";
}

/**
 * Whether the session middleware should trust the X-Forwarded-Proto header set by a reverse proxy.
 * Controlled by GRIST_TRUST_PROXY=true. Only enable it if all traffic goes through a proxy that
 * overwrites this header, since clients could otherwise spoof it.
 */
export function isTrustProxyEnabled(): boolean {
  return process.env.GRIST_TRUST_PROXY === "true";
}

export function getCookieDomain(req: express.Request) {
  const mreq = req as RequestWithOrg;
  if (mreq.isCustomHost) {
    // For custom hosts, omit the domain to make it a "host-only" cookie, to avoid it being
    // included into subdomain requests (since we would not control all the subdomains).
    return undefined;
  }

  const adaptDomain = process.env.GRIST_ADAPT_DOMAIN === "true";
  const fixedDomain = process.env.GRIST_SESSION_DOMAIN || process.env.GRIST_DOMAIN;

  if (adaptDomain) {
    const reqDomain = parseSubdomain(req.get("host"));
    if (reqDomain.base) { return reqDomain.base.split(":")[0]; }
  }
  return fixedDomain;
}
