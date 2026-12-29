import { SessionObj } from "app/server/lib/BrowserSession";
import { createDummyGristServer } from "app/server/lib/GristServer";
import { cookieName, initGristSessions, SessionStore } from "app/server/lib/gristSessions";
import { listenPromise } from "app/server/lib/serverUtils";
import { Sessions } from "app/server/lib/Sessions";
import { createTmpDir } from "test/server/docTools";
import { captureLog, EnvironmentSnapshot } from "test/server/testUtils";

import * as http from "http";
import { AddressInfo } from "net";

import { promisifyAll } from "bluebird";
import { assert } from "chai";
import express from "express";
import fetch from "node-fetch";
import { createClient, RedisClient } from "redis";

promisifyAll(RedisClient.prototype);

const SESSION: SessionObj = { cookie: {} };

// A key standing in for pub/sub, job queues and the doc worker map, which all
// share the same redis db as sessions.
const NON_SESSION_KEY = "gristSessions-test-not-a-session";

describe("gristSessions", function() {
  // The redis store is loaded by require() and cast, so TypeScript cannot check
  // that it really implements SessionStore.
  describe("redis session store", function() {
    let oldEnv: EnvironmentSnapshot;
    let cli: RedisClient;
    let store: SessionStore;
    let sessions: Sessions;

    before(function() {
      // The server suite sets TEST_REDIS_URL, the nbrowser suite sets REDIS_URL.
      if (!process.env.TEST_REDIS_URL && !process.env.REDIS_URL) { this.skip(); }
    });

    beforeEach(function() {
      oldEnv = new EnvironmentSnapshot();
      // The store picks redis over sqlite based on REDIS_URL.
      process.env.REDIS_URL = process.env.TEST_REDIS_URL || process.env.REDIS_URL;
      cli = createClient(process.env.REDIS_URL);
      // The redis branch ignores instanceRoot, no sqlite file is created.
      const inst = initGristSessions("anything", createDummyGristServer());
      store = inst.sessionStore;
      sessions = inst.sessions;
    });

    afterEach(async function() {
      await store.close();
      await cli.flushdbAsync();
      await cli.quitAsync();
      oldEnv.restore();
    });

    it("removes every session", async function() {
      await store.setAsync("session-a", SESSION);
      await store.setAsync("session-b", SESSION);

      await sessions.clearAllSessions();

      assert.isNotOk(await store.getAsync("session-a"));
      assert.isNotOk(await store.getAsync("session-b"));
    });

    it("keeps keys that are not sessions", async function() {
      await cli.setAsync(NON_SESSION_KEY, "keep me");
      await store.setAsync("session-a", SESSION);

      await sessions.clearAllSessions();

      assert.isNotOk(await store.getAsync("session-a"));
      assert.equal(await cli.getAsync(NON_SESSION_KEY), "keep me");
    });

    // Covers the clearAsync workaround in createSessionStoreFactory, without which
    // connect-redis sends DEL with no keys and redis rejects it.
    it("clears an empty store", async function() {
      assert.equal(await store.lengthAsync(), 0);
      await sessions.clearAllSessions();
    });
  });

  describe("session cookie", function() {
    let oldEnv: EnvironmentSnapshot;
    let server: http.Server | undefined;
    let store: SessionStore;

    beforeEach(function() {
      oldEnv = new EnvironmentSnapshot();
      delete process.env.REDIS_URL;
      delete process.env.TEST_REDIS_URL;
    });

    afterEach(async function() {
      if (server) {
        await new Promise(resolve => server!.close(resolve));
        await store.close();
        server = undefined;
      }
      oldEnv.restore();
    });

    // Returns the Set-Cookie header of the response to a request for the given path, carrying the
    // given X-Forwarded-Proto header. The first call in a test starts a server with the current
    // settings, which logs in anyone who visits "/", and leaves the session alone on "/other".
    async function getSetCookie(xForwardedProto?: string, path = "/"): Promise<string | null> {
      if (!server) {
        const inst = initGristSessions(await createTmpDir(), createDummyGristServer());
        store = inst.sessionStore;
        const app = express();
        app.use(inst.sessionMiddleware);
        app.get("/", (req, res) => {
          (req as any).session.users = [{ userId: 1 }];
          res.send("ok");
        });
        app.get("/other", (req, res) => { res.send("ok"); });
        server = http.createServer(app);
        await listenPromise(server.listen(0, "localhost"));
      }
      const url = `http://localhost:${(server.address() as AddressInfo).port}${path}`;
      const headers: { [k: string]: string } = xForwardedProto ? { "X-Forwarded-Proto": xForwardedProto } : {};
      const resp = await fetch(url, { headers });
      assert.equal(resp.status, 200);
      return resp.headers.get("set-cookie");
    }

    it("is not Secure by default", async function() {
      const cookie = await getSetCookie();
      assert.isTrue(cookie!.startsWith(`${cookieName}=`));
      assert.notMatch(cookie!, /;\s*Secure/i);
    });

    it("is not Secure when only GRIST_TRUST_PROXY is set", async function() {
      process.env.GRIST_TRUST_PROXY = "true";
      assert.notMatch((await getSetCookie("https"))!, /;\s*Secure/i);
    });

    it("is Secure behind a trusted proxy that forwards HTTPS", async function() {
      process.env.GRIST_SECURE_SESSION_COOKIE = "true";
      process.env.GRIST_TRUST_PROXY = "true";
      assert.match((await getSetCookie("https"))!, /;\s*Secure/i);
    });

    it("is not sent over plain HTTP when Secure is required", async function() {
      process.env.GRIST_SECURE_SESSION_COOKIE = "true";
      process.env.GRIST_TRUST_PROXY = "true";
      assert.isNull(await getSetCookie("http"));
    });

    it("ignores X-Forwarded-Proto unless GRIST_TRUST_PROXY is set", async function() {
      process.env.GRIST_SECURE_SESSION_COOKIE = "true";
      assert.isNull(await getSetCookie("https"));
    });

    it("logs a warning, once, when it drops the session cookie", async function() {
      process.env.GRIST_SECURE_SESSION_COOKIE = "true";
      const messages = await captureLog("warn", async () => {
        assert.isNull(await getSetCookie("https"));
        assert.isNull(await getSetCookie("https"));
      });
      assert.lengthOf(messages, 1);
      assert.match(messages[0], /session cookie not set .*X-Forwarded-Proto: https, GRIST_TRUST_PROXY: false/);
    });

    it("does not log a warning when no session cookie is due", async function() {
      process.env.GRIST_SECURE_SESSION_COOKIE = "true";
      const messages = await captureLog("warn", async () => {
        assert.isNull(await getSetCookie(undefined, "/other"));
      });
      assert.deepEqual(messages, []);
    });
  });
});
