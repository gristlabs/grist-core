import { parseUrlId } from "app/common/gristUrls";
import { User } from "app/gen-server/entity/User";
import { HomeDBManager } from "app/gen-server/lib/homedb/HomeDBManager";
import { DocManager } from "app/server/lib/DocManager";
import { expressWrap } from "app/server/lib/expressWrap";
import { FlexServer } from "app/server/lib/FlexServer";
import { setUserInSession } from "app/server/lib/GristServer";
import { sessionCookie, TestSession } from "test/gen-server/apiUtils";
import { createInitialDb, removeConnection, setUpDB } from "test/gen-server/seed";
import { configForUser, getGristConfig } from "test/gen-server/testUtils";
import { createDocTools } from "test/server/docTools";
import { openClient, openClientWithHeaders } from "test/server/gristClient";
import * as testUtils from "test/server/testUtils";

import axios, { AxiosResponse } from "axios";
import { assert } from "chai";
import { toPairs } from "lodash";
import { v4 as uuidv4 } from "uuid";

let serverUrl: string;
let server: FlexServer;
let dbManager: HomeDBManager;

async function activateServer(home: FlexServer, docManager: DocManager) {
  await home.initHomeDBManager();
  await home.addLoginMiddleware();
  home.addHosts();
  home.addDocWorkerMap();
  home.addAccessMiddleware();
  dbManager = home.getHomeDBManager();
  await home.addLoginMiddleware();
  home.addSessions();
  home.addHealthCheck();
  docManager.testSetHomeDbManager(dbManager);
  home.testSetDocManager(docManager);
  await home.start();
  home.addAccessMiddleware();
  home.addApiMiddleware();
  home.addJsonSupport();
  await home.addLandingPages();
  home.addWidgetRepository();
  home.addHomeApi();
  home.addAuditLogger();
  await home.addScimApi();
  await home.addTelemetry();
  home.addAssistant();
  await home.addDoc();
  // Signs in the way login systems do.
  home.app.get("/test/sign-in", expressWrap(async (req, res) => {
    const email = String(req.query.email);
    await setUserInSession(req, home, { email, name: email });
    res.sendStatus(200);
  }));
  home.addExtraHomeEndpoints();
  home.addExtraDocEndpoints();
  home.addApiErrorHandlers();
  home.finalizeEndpoints();
  await home.finalizePlugins(null);
  home.setReady(true);
  serverUrl = home.getOwnUrl();
}

/**
 * Count the number of sessions in the session store (whenever we use SQLite or Redis).
 */
function countSessions(flexServer: FlexServer = server): Promise<number> {
  const store = flexServer["_sessionStore"];
  return store.lengthAsync();
}

const anon = configForUser("Anonymous");
const chimpy = configForUser("Chimpy");
const charon = configForUser("Charon");

const fixtures: { [docName: string]: string | null } = {
  Bananas: "Hello.grist",
  Pluto: "Hello.grist",
};

describe("Authorizer", function() {
  this.timeout(3000);

  testUtils.setTmpLogLevel("fatal");

  const docTools = createDocTools({ persistAcrossCases: true, useFixturePlugins: false,
    server: () => (server = new FlexServer(0, "test docWorker")) });
  const docs: { [name: string]: { id: string } } = {};

  // Loads the fixtures documents so that they are available to the doc worker under the correct
  // names.
  async function loadFixtureDocs() {
    for (const [docName, fixtureDoc] of toPairs(fixtures)) {
      const docId = String(await dbManager.testGetId(docName));
      if (fixtureDoc) {
        await docTools.loadFixtureDocAs(fixtureDoc, docId);
      } else {
        await docTools.createDoc(docId);
      }
      docs[docName] = { id: docId };
    }
  }

  let oldEnv: testUtils.EnvironmentSnapshot;
  before(async function() {
    this.timeout(5000);
    setUpDB(this);
    await createInitialDb();
    await activateServer(server, docTools.getDocManager());
    await loadFixtureDocs();
  });
  beforeEach(function() {
    oldEnv = new testUtils.EnvironmentSnapshot();
  });

  after(async function() {
    const messages = await testUtils.captureLog("warn", async () => {
      await server.close();
      await removeConnection();
    });
    assert.lengthOf(messages, 0);
  });
  afterEach(function() {
    oldEnv.restore();
  });

  // TODO XXX Is it safe to remove this support now?
  // (It used to be implemented in getDocAccessInfo() in Authorizer.ts).
  it.skip("viewer gets redirect by title", async function() {
    const resp = await axios.get(`${serverUrl}/o/pr/doc/Bananas`, chimpy);
    assert.equal(resp.status, 200);
    assert.equal(getGristConfig(resp.data).assignmentId, "sampledocid_6");
    assert.match(resp.request.res.responseUrl, /\/doc\/sampledocid_6$/);
    const resp2 = await axios.get(`${serverUrl}/o/nasa/doc/Pluto`, chimpy);
    assert.equal(resp2.status, 200);
    assert.equal(getGristConfig(resp2.data).assignmentId, "sampledocid_2");
    assert.match(resp2.request.res.responseUrl, /\/doc\/sampledocid_2$/);
  });

  it("viewer loads document without slug in the URL", async function() {
    const docId = docs.Bananas.id;
    const resp = await axios.get(`${serverUrl}/o/pr/${docId}`, chimpy);
    assert.equal(resp.status, 200);
  });

  it("stranger gets consistent refusal regardless of title", async function() {
    const resp = await axios.get(`${serverUrl}/o/pr/doc/Bananas`, charon);
    assert.equal(resp.status, 404);
    assert.notMatch(resp.data, /sampledocid_6/);
    const resp2 = await axios.get(`${serverUrl}/o/pr/doc/Bananas2`, charon);
    assert.equal(resp2.status, 404);
    assert.notMatch(resp.data, /sampledocid_6/);
    assert.deepEqual(withoutTimestamp(resp.data),
      withoutTimestamp(resp2.data));
  });

  it("viewer can access title", async function() {
    const resp = await axios.get(`${serverUrl}/o/pr/doc/sampledocid_6`, chimpy);
    assert.equal(resp.status, 200);
    const config = getGristConfig(resp.data);
    assert.equal(config.getDoc![config.assignmentId!].name, "Bananas");
  });

  it("stranger cannot access title", async function() {
    const resp = await axios.get(`${serverUrl}/o/pr/doc/sampledocid_6`, charon);
    assert.equal(resp.status, 403);
    assert.notMatch(resp.data, /Bananas/);
  });

  it("viewer cannot access document from wrong org", async function() {
    const resp = await axios.get(`${serverUrl}/o/nasa/doc/sampledocid_6`, chimpy);
    assert.equal(resp.status, 404);
  });

  it("does not generate sessions when using an API key to avoid polluting " +
    "the store session needlessly", async function() {
    const nbSessionsBefore = await countSessions();
    const resp = await axios.get(`${serverUrl}/api/orgs`, chimpy);
    const nbSessionsAfter = await countSessions();
    assert.equal(resp.status, 200);
    assert.equal(nbSessionsAfter, nbSessionsBefore, "No new session should have been created during the API call");
  });

  it("does not generate sessions when using a permit", async function() {
    const permitKey = await server.getPermitStore().setPermit({ docId: docs.Bananas.id });
    const nbSessionsBefore = await countSessions();
    const resp = await axios.get(`${serverUrl}/api/docs/${docs.Bananas.id}/tables`, { headers: { Permit: permitKey } });
    const nbSessionsAfter = await countSessions();
    assert.equal(resp.status, 200);
    assert.equal(nbSessionsAfter, nbSessionsBefore, "No new session should have been created during the permit call");
  });

  // This checks we create an altSessionID for Anonymous users. Useful in particular to give them
  // rights through Access Rules.
  it("does generate a session when calling the API as anonymous", async function() {
    const nbSessionsBefore = await countSessions(server);
    const resp = await axios.get(`${serverUrl}/api/orgs`, anon);

    const nbSessionsAfter = await countSessions(server);
    assert.equal(resp.status, 200);
    assert.equal(nbSessionsAfter, nbSessionsBefore + 1, "A new session should have been created during the API call");
  });

  it("websocket allows openDoc for viewer", async function() {
    const cli = await openClient(server, "chimpy@getgrist.com", "pr");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    const openDoc = await cli.send("openDoc", "sampledocid_6");
    assert.equal(openDoc.error, undefined);
    assert.match(JSON.stringify(openDoc.data), /Table1/);
    await cli.close();
  });

  it("websocket forbids openDoc for stranger", async function() {
    const cli = await openClient(server, "charon@getgrist.com", "pr");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    const openDoc = await cli.send("openDoc", "sampledocid_6");
    assert.match(openDoc.error!, /No view access/);
    assert.equal(openDoc.data, undefined);
    assert.match(openDoc.errorCode!, /AUTH_NO_VIEW/);
    await cli.close();
  });

  it("websocket forbids applyUserActions for viewer", async function() {
    const cli = await openClient(server, "charon@getgrist.com", "nasa");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    const openDoc = await cli.send("openDoc", "sampledocid_2");
    assert.equal(openDoc.error, undefined);
    const nonce = uuidv4();
    const applyUserActions = await cli.send("applyUserActions",
      0,
      [["UpdateRecord", "Table1", 1, { A: nonce }], {}]);
    assert.lengthOf(cli.messages, 0);  // no user actions pushed to client
    assert.match(applyUserActions.error!, /No write access/);
    assert.match(applyUserActions.errorCode!, /AUTH_NO_EDIT/);
    const fetchTable = await cli.send("fetchTable", 0, "Table1");
    assert.equal(fetchTable.error, undefined);
    assert.notInclude(JSON.stringify(fetchTable.data), nonce);
    await cli.close();
  });

  it("websocket allows applyUserActions for editor", async function() {
    const cli = await openClient(server, "chimpy@getgrist.com", "nasa");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    const openDoc = await cli.send("openDoc", "sampledocid_2");
    assert.equal(openDoc.error, undefined);
    const nonce = uuidv4();
    const applyUserActions = await cli.send("applyUserActions",
      0,
      [["UpdateRecord", "Table1", 1, { A: nonce }]]);
    // Skip messages with no actions (since docUsage may or may not appear by now)
    const messagesWithActions = cli.messages.filter(m => m.data.docActions);
    assert.lengthOf(messagesWithActions, 1);  // user actions pushed to client
    assert.equal(applyUserActions.error, undefined);
    const fetchTable = await cli.send("fetchTable", 0, "Table1");
    assert.equal(fetchTable.error, undefined);
    assert.include(JSON.stringify(fetchTable.data), nonce);
    await cli.close();
  });

  it("can keep different simultaneous clients of a doc straight", async function() {
    const editor = await openClient(server, "chimpy@getgrist.com", "nasa");
    assert.equal((await editor.readMessage()).type, "clientConnect");
    const viewer = await openClient(server, "charon@getgrist.com", "nasa");
    assert.equal((await viewer.readMessage()).type, "clientConnect");
    const stranger = await openClient(server, "kiwi@getgrist.com", "nasa");
    assert.equal((await stranger.readMessage()).type, "clientConnect");

    editor.ignoreTrivialActions();
    viewer.ignoreTrivialActions();
    stranger.ignoreTrivialActions();
    assert.equal((await editor.send("openDoc", "sampledocid_2")).error, undefined);
    assert.equal((await viewer.send("openDoc", "sampledocid_2")).error, undefined);
    assert.match((await stranger.send("openDoc", "sampledocid_2")).error!, /No view access/);

    const action = [0, [["UpdateRecord", "Table1", 1, { A: "foo" }]]];
    assert.equal((await editor.send("applyUserActions", ...action)).error, undefined);
    assert.match((await viewer.send("applyUserActions", ...action)).error!, /No write access/);
    // Different message here because sending actions without a doc being open.
    assert.match((await stranger.send("applyUserActions", ...action)).error!, /Invalid/);
  });

  it("previewer has view access to docs", async function() {
    const cli = await openClient(server, "thumbnail@getgrist.com", "nasa");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    const openDoc = await cli.send("openDoc", "sampledocid_2");
    assert.equal(openDoc.error, undefined);
    const nonce = uuidv4();
    const applyUserActions = await cli.send("applyUserActions",
      0,
      [["UpdateRecord", "Table1", 1, { A: nonce }], {}]);
    assert.lengthOf(cli.messages, 0);  // no user actions pushed to client
    assert.match(applyUserActions.error!, /No write access/);
    assert.match(applyUserActions.errorCode!, /AUTH_NO_EDIT/);
    const fetchTable = await cli.send("fetchTable", 0, "Table1");
    assert.equal(fetchTable.error, undefined);
    assert.notInclude(JSON.stringify(fetchTable.data), nonce);
    await cli.close();
  });

  it("viewer can fork doc", async function() {
    const cli = await openClient(server, "charon@getgrist.com", "nasa");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    const openDoc = await cli.send("openDoc", "sampledocid_2");
    assert.equal(openDoc.error, undefined);
    const result = await cli.send("fork", 0);
    assert.equal(result.data.docId, result.data.urlId);
    const parts = parseUrlId(result.data.docId);
    assert.equal(parts.trunkId, "sampledocid_2");
    assert.isAbove(parts.forkId!.length, 4);
    assert.equal(parts.forkUserId, await dbManager.testGetId("Charon") as number);
  });

  it("anon can fork doc", async function() {
    // anon does not have access to doc initially
    const cli = await openClient(server, "anon@getgrist.com", "nasa");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    let openDoc = await cli.send("openDoc", "sampledocid_2");
    assert.match(openDoc.error!, /No view access/);

    // grant anon access to doc and retry
    await dbManager.updateDocPermissions({
      userId: await dbManager.testGetId("Chimpy") as number,
      urlId: "sampledocid_2",
      org: "nasa",
    }, { users: { "anon@getgrist.com": "viewers" } });
    dbManager.flushDocAuthCache();
    openDoc = await cli.send("openDoc", "sampledocid_2");
    assert.equal(openDoc.error, undefined);

    // make a fork
    const result = await cli.send("fork", 0);
    assert.equal(result.data.docId, result.data.urlId);
    const parts = parseUrlId(result.data.docId);
    assert.equal(parts.trunkId, "sampledocid_2");
    assert.isAbove(parts.forkId!.length, 4);
    assert.equal(parts.forkUserId, undefined);
  });

  it("websocket forbids fetchURL for viewer", async function() {
    const cli = await openClient(server, "charon@getgrist.com", "nasa");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    assert.equal((await cli.send("openDoc", "sampledocid_2")).error, undefined);
    const fetchURL = await cli.send("fetchURL", 0, "https://example.com/data.csv");
    assert.equal(fetchURL.errorCode, "AUTH_NO_EDIT");
    await cli.close();
  });

  it("anon cannot use fetchURL or the assistant", async function() {
    const scope = {
      userId: await dbManager.testGetId("Chimpy") as number,
      urlId: "sampledocid_2",
      org: "nasa",
    };
    await dbManager.updateDocPermissions(scope, { users: { "anon@getgrist.com": "editors" } });
    dbManager.flushDocAuthCache();
    const cli = await openClient(server, "anon@getgrist.com", "nasa");
    try {
      cli.ignoreTrivialActions();
      assert.equal((await cli.readMessage()).type, "clientConnect");
      assert.equal((await cli.send("openDoc", "sampledocid_2")).error, undefined);
      const fetchURL = await cli.send("fetchURL", 0, "https://example.com/data.csv");
      assert.match(fetchURL.error!, /Sign in to import from a URL/);
      const assistance = await cli.send("getAssistance", 0, { conversationId: "c1", context: {}, text: "Hi" });
      assert.match(assistance.error!, /Sign in to use the assistant/);
    } finally {
      await cli.close();
      await dbManager.updateDocPermissions(scope, { users: { "anon@getgrist.com": null } });
      dbManager.flushDocAuthCache();
    }
  });

  for (const { method, getAuth } of [
    { method: "API key", getAuth: async () => chimpy },
    { method: "session cookie", getAuth: getChimpyCookie },
  ]) {
    it(`forbids access to disabled users via ${method}`, async function() {
      const auth = await getAuth();
      const docId = docs.Bananas.id;

      // At first, Chimpy can get the bananas
      let resp = await axios.get(`${serverUrl}/o/pr/${docId}`, auth);
      assert.equal(resp.status, 200, "bananas first acquired");
      resp = await axios.get(`${serverUrl}/o/pr/${docId}/records`, auth);
      assert.equal(resp.status, 200, "bananas first acquired in detail");

      // A non-document request is fine too.
      resp = await axios.get(`${serverUrl}/`, auth);
      assert.equal(resp.status, 200, "home page visible");

      const sadChimpy = await dbManager.getUserByLogin("chimpy@getgrist.com");
      try {
        // But, oh no! Chimpy has been getting too greedy with the bananas,
        // so down comes the banhammer!
        sadChimpy.disabledAt = new Date();
        sadChimpy.disabledReason = "Too many bananas";
        await sadChimpy.save();

        // No more bananas!
        resp = await axios.get(`${serverUrl}/o/pr/${docId}`, auth);
        assert.equal(resp.status, 403, "bananas denied!");
        resp = await axios.get(`${serverUrl}/o/pr/${docId}/records`, auth);
        assert.equal(resp.status, 403, "banana details denied!");

        // Not even the home page is allowed!
        resp = await axios.get(`${serverUrl}/`, auth);
        assert.equal(resp.status, 403, "home page denied!");

        // At least chimpy is told what the banhammer came down for.
        resp = await axios.get(`${serverUrl}/o/pr/api/docs/${docId}`, auth);
        assert.equal(resp.status, 403, "banana metadata denied!");
        assert.equal(resp.data.error, "User is disabled (Reason: Too many bananas)");

        // And when nothing was recorded, chimpy is told that much too.
        sadChimpy.disabledReason = null;
        await sadChimpy.save();
        resp = await axios.get(`${serverUrl}/o/pr/api/docs/${docId}`, auth);
        assert.equal(resp.status, 403, "banana metadata still denied!");
        assert.equal(resp.data.error, "User is disabled (Reason: No reason provided)");
      } finally {
        // It's okay, chimpy, you learned your lesson
        sadChimpy.disabledAt = null;
        sadChimpy.disabledReason = null;
        await sadChimpy.save();
      }

      // You can have your bananas back
      resp = await axios.get(`${serverUrl}/o/pr/${docId}`, auth);
      assert.equal(resp.status, 200, "bananas granted again");
      resp = await axios.get(`${serverUrl}/o/pr/${docId}/records`, auth);
      assert.equal(resp.status, 200, "banana detailed granted again");

      // You can also look at stuff outside of a document.
      resp = await axios.get(`${serverUrl}/`, auth);
      assert.equal(resp.status, 200, "home page visible again");
    });
  }

  describe("session reset", function() {
    const docId = "sampledocid_6";
    let chimpyId: number;
    let homeUrl: string;

    async function whoAmI(auth: { headers: Record<string, string> }, org = "pr") {
      const resp = await axios.get(`${homeUrl}/o/${org}/api/session/access/active`, auth);
      return resp.data.user.email;
    }

    before(async function() {
      // Go back to the main server's manager, since an earlier test switches to that of its own server.
      dbManager = server.getHomeDBManager();
      docTools.getDocManager().testSetHomeDbManager(dbManager);
      chimpyId = await dbManager.testGetId("Chimpy") as number;
      homeUrl = server.getOwnUrl();
    });

    afterEach(async function() {
      await dbManager.connection.query("UPDATE users SET session_reset_at = NULL");
      dbManager.clearCaches();
    });

    it("signs out other sessions but keeps the current one", async function() {
      const here = await getChimpyCookie();
      const elsewhere = await getChimpyCookie();
      const resp = await axios.post(`${homeUrl}/o/pr/api/profile/reset-sessions`, null, here);
      assert.equal(resp.status, 200);

      // The current session continues under a new cookie, so a stolen copy of the old one fails.
      const hereNow = withCookieFrom(resp, here);
      assert.equal(await whoAmI(hereNow), "chimpy@getgrist.com");
      assert.equal(await whoAmI(here), "anon@getgrist.com");
      assert.equal(await whoAmI(elsewhere), "anon@getgrist.com");
    });

    it("signs out everyone in a session that the user is part of", async function() {
      const shared = new TestSession(server);
      await shared.getCookieLogin("pr", { email: "chimpy@getgrist.com", name: "Chimpy" });
      const asCharon = await shared.getCookieLogin("nasa", { email: "charon@getgrist.com", name: "Charon" });
      const charonAlone = await new TestSession(server).getCookieLogin("nasa",
        { email: "charon@getgrist.com", name: "Charon" });

      await dbManager.resetUserSessions(chimpyId);
      // Try a websocket first, since a request would end the session for it.
      const cli = await openClientWithHeaders(server, "nasa", { Cookie: asCharon.headers.Cookie });
      assert.equal((await cli.readMessage()).type, "clientConnect");
      const openDoc = await cli.send("openDoc", "sampledocid_2");
      assert.equal(openDoc.errorCode, "AUTH_NO_VIEW");
      assert.equal(openDoc.status, 401);
      await cli.close();

      const resp = await axios.get(`${homeUrl}/o/nasa/api/session/access/all`, asCharon);
      assert.deepEqual(resp.data.users.map((u: any) => u.email), ["anon@getgrist.com"]);
      assert.equal(await whoAmI(charonAlone, "nasa"), "charon@getgrist.com");
    });

    it("keeps a copied cookie signed out if signing in is the first request after a reset", async function() {
      const copy = await getChimpyCookie();
      await dbManager.resetUserSessions(chimpyId);
      const resp = await axios.get(`${homeUrl}/test/sign-in`, { ...copy, params: { email: "chimpy@getgrist.com" } });
      assert.equal(await whoAmI(withCookieFrom(resp, copy)), "chimpy@getgrist.com");
      assert.equal(await whoAmI(copy), "anon@getgrist.com");
    });

    it("fails if sessions are not in use", async function() {
      process.env.GRIST_IGNORE_SESSION = "true";
      const resp = await axios.post(`${homeUrl}/o/pr/api/profile/reset-sessions`, null, chimpy);
      assert.equal(resp.status, 400);
      assert.match(resp.data.error, /does not use sessions/);
    });

    it("does not affect API keys", async function() {
      await dbManager.resetUserSessions(chimpyId);
      assert.equal((await axios.get(`${homeUrl}/o/pr/api/docs/${docId}`, chimpy)).status, 200);
    });

    it("cuts off open websockets", async function() {
      // Chimpy can edit this one, so can make a change for the websocket to hear about.
      const plutoId = "sampledocid_2";
      const cli = await openClient(server, "chimpy@getgrist.com", "nasa");
      cli.ignoreTrivialActions();
      assert.equal((await cli.readMessage()).type, "clientConnect");
      assert.equal((await cli.send("openDoc", plutoId)).error, undefined);
      assert.equal((await cli.send("fetchTable", 0, "Table1")).error, undefined);

      await dbManager.resetUserSessions(chimpyId);
      // A change made elsewhere arrives as a shutdown rather than as data.
      const resp = await axios.post(`${homeUrl}/o/nasa/api/docs/${plutoId}/apply`,
        [["UpdateRecord", "Table1", 1, { A: "after reset" }]], chimpy);
      assert.equal(resp.status, 200);
      assert.equal((await cli.readMessage()).type, "docShutdown");
      assert.match((await cli.send("fetchTable", 0, "Table1")).error!, /No view access/);
      await cli.close();
    });

    it("lets the current browser reconnect its websockets with its new cookie", async function() {
      const here = await getChimpyCookie();
      const cli = await openClientWithHeaders(server, "pr", { Cookie: here.headers.Cookie });
      cli.ignoreTrivialActions();
      assert.equal((await cli.readMessage()).type, "clientConnect");
      assert.equal((await cli.send("openDoc", docId)).error, undefined);

      const resp = await axios.post(`${homeUrl}/o/pr/api/profile/reset-sessions`, null, here);
      assert.equal(resp.status, 200);
      assert.match((await cli.send("fetchTable", 0, "Table1")).error!, /No view access/);
      await cli.close();

      const cli2 = await openClientWithHeaders(server, "pr", { Cookie: withCookieFrom(resp, here).headers.Cookie });
      cli2.ignoreTrivialActions();
      assert.equal((await cli2.readMessage()).type, "clientConnect");
      assert.equal((await cli2.send("openDoc", docId)).error, undefined);
      assert.equal((await cli2.send("fetchTable", 0, "Table1")).error, undefined);
      await cli2.close();
    });

    it("accepts a sign-in made after a reset that this server has not noticed", async function() {
      // Cache Chimpy's reset time, then change it without invalidating the cache.
      assert.equal(await whoAmI(await getChimpyCookie()), "chimpy@getgrist.com");
      await dbManager.connection.manager.update(User, chimpyId, { sessionResetAt: new Date() });
      assert.equal(await whoAmI(await getChimpyCookie()), "chimpy@getgrist.com");
    });

    it("lets an install admin reset another user", async function() {
      process.env.GRIST_DEFAULT_EMAIL = "chimpy@getgrist.com";
      const charonSession = await new TestSession(server).getCookieLogin("nasa",
        { email: "charon@getgrist.com", name: "Charon" });
      const charonId = await dbManager.testGetId("Charon") as number;
      const resp = await axios.post(`${homeUrl}/api/users/${charonId}/reset-sessions`, null, chimpy);
      assert.equal(resp.status, 200);
      assert.equal(await whoAmI(charonSession, "nasa"), "anon@getgrist.com");
    });

    it("lets only install admins reset another user", async function() {
      const resp = await axios.post(`${homeUrl}/api/users/${chimpyId}/reset-sessions`, null, charon);
      assert.equal(resp.status, 403);
    });
  });

  it("can set user via GRIST_PROXY_AUTH_HEADER", async function() {
    // GRIST_PROXY_AUTH_HEADER now only affects requests directly when GRIST_IGNORE_SESSION is
    // also set. (These variables are reset by our beforeEach/afterEach hooks.)
    process.env.GRIST_PROXY_AUTH_HEADER = "X-email";
    process.env.GRIST_IGNORE_SESSION = "true";
    process.env.GRIST_TEST_SERVER_DEPLOYMENT_TYPE = "enterprise";
    // We'll need a local setup for this test
    const localServer = new FlexServer(0, "test docWorker");
    await activateServer(localServer, docTools.getDocManager());

    // User can access a doc by setting header.
    const docUrl = `${localServer.getOwnUrl()}/o/pr/api/docs/sampledocid_6`;
    const resp = await axios.get(docUrl, {
      headers: { "X-email": "chimpy@getgrist.com" },
    });
    assert.equal(resp.data.name, "Bananas");

    // Unknown user is denied.
    await assert.isRejected(axios.get(docUrl, {
      headers: { "X-email": "notchimpy@getgrist.com" },
    }));

    // User can access a doc via websocket by setting header.
    let cli = await openClient(localServer, "chimpy@getgrist.com", "pr", "X-email");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    let openDoc = await cli.send("openDoc", "sampledocid_6");
    assert.equal(openDoc.error, undefined);
    assert.match(JSON.stringify(openDoc.data), /Table1/);
    await cli.close();

    // Unknown user is denied.
    cli = await openClient(localServer, "notchimpy@getgrist.com", "pr", "X-email");
    cli.ignoreTrivialActions();
    assert.equal((await cli.readMessage()).type, "clientConnect");
    openDoc = await cli.send("openDoc", "sampledocid_6");
    assert.match(openDoc.error!, /No view access/);
    assert.equal(openDoc.data, undefined);
    assert.match(openDoc.errorCode!, /AUTH_NO_VIEW/);
    await cli.close();
    await localServer.close();
  });
});

function withoutTimestamp(txt: string): string {
  return txt.replace(/"timestampMs":[ 0-9]+/, '"timestampMs": NNNN');
}

// Returns `auth` with its session cookie replaced by the one `resp` set.
function withCookieFrom(resp: AxiosResponse, auth: { headers: Record<string, string> }) {
  return { ...auth, headers: { ...auth.headers, Cookie: sessionCookie(resp) } };
}

async function getChimpyCookie() {
  const session = new TestSession(server);
  return await session.getCookieLogin(
    "pr", { email: "chimpy@getgrist.com", name: "Chimpy" },
  );
}
