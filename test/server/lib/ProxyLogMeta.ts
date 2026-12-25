import { prepareDatabase } from "test/server/lib/helpers/PrepareDatabase";
import { TestServer } from "test/server/lib/helpers/TestServer";
import { assertMatchArray, createTestDir, EnvironmentSnapshot, setTmpLogLevel } from "test/server/testUtils";
import { waitForIt } from "test/server/wait";

import { PassThrough } from "stream";

import { assert } from "chai";
import fetch from "node-fetch";
import WebSocket from "ws";

describe("ProxyLogMeta", function() {
  this.timeout(60000);
  setTmpLogLevel("warn");

  const requestId = "Self=1-67891234-12456789abcdef012345678;Root=1-67891233-abcdef012345678912345678";

  // The headers that a proxy would add to a request from a client at 1.2.3.4, when that client had
  // sent "X-Forwarded-For: 9.9.9.9" to pose as another address. The test sends them itself, from
  // localhost, to a server that is set to trust localhost as a proxy.
  const proxyHeaders = { "X-Amzn-Trace-Id": requestId, "X-Forwarded-For": "9.9.9.9, 1.2.3.4" };
  const allSettings = {
    GRIST_REQUEST_ID_HEADER: "X-Amzn-Trace-Id",
    GRIST_LOG_CLIENT_IP: "true",
    GRIST_TRUST_PROXY: "loopback",
  };
  let testDir: string;
  let oldEnv: EnvironmentSnapshot;
  let servers: TestServer[] = [];

  before(async function() {
    oldEnv = new EnvironmentSnapshot();
    testDir = await createTestDir("ProxyLogMeta");
    await prepareDatabase(testDir, oldEnv);
  });

  afterEach(async function() {
    await TestServer.stopAll(servers);
    servers = [];
  });

  after(function() {
    oldEnv.restore();
  });

  // Starts a server with the given settings, and returns it with a function to read its log.
  async function startServer(serverTypes: string, suiteName: string, env: NodeJS.ProcessEnv, homeUrl?: string) {
    const output = new PassThrough();
    let serverLog = "";
    output.on("data", data => serverLog += data.toString());
    const server = await TestServer.startServer(serverTypes, testDir, suiteName,
      { GRIST_LOG_HTTP: "true", GRIST_LOG_AS_JSON: "true", GRIST_LOG_LEVEL: "debug", ...env }, homeUrl, { output });
    servers.push(server);
    const getLogLines = () => serverLog.split("\n").filter(line => line.startsWith("{")).map(l => JSON.parse(l));
    return { server, getLogLines };
  }

  // Makes one request to a server with the given settings, and returns the log lines about it.
  async function getLogLinesOfRequest(suiteName: string, env: NodeJS.ProcessEnv): Promise<any[]> {
    const { server, getLogLines } = await startServer("home", suiteName, env);
    const path = "/session/access/active";
    const resp = await fetch(`${server.serverUrl}/api${path}`,
      { headers: { ...proxyHeaders, Origin: server.serverUrl } });
    assert.equal(resp.status, 200);
    // The access line comes last, when the response is done.
    const getLines = () => getLogLines().filter(line => (line.path ?? line.req)?.endsWith(path));
    await waitForIt(() => assert.lengthOf(getLines(), 3), 2000, 100);
    return getLines();
  }

  it("logs the proxy's request id and the IP address a trusted proxy reported", async function() {
    const lines = await getLogLinesOfRequest("all", allSettings);
    assertMatchArray(lines.map(line => line.message ?? ""), [/^Auth\[GET\]/, /^allowHost/, /^$/]);
    assert.deepEqual(lines.map(line => line.requestId), [requestId, requestId, requestId]);
    assert.deepEqual(lines.map(line => line.clientIp), ["1.2.3.4", "1.2.3.4", "1.2.3.4"]);
  });

  it("logs the connecting address when no proxy is trusted", async function() {
    const lines = await getLogLinesOfRequest("untrusted", { GRIST_LOG_CLIENT_IP: "true" });
    const clientIp = lines[0].clientIp;
    assert.oneOf(clientIp, ["127.0.0.1", "::1"]);
    assertMatchArray(lines.map(line => line.message ?? ""), [/^Auth\[GET\]/, /^allowHost/, /^$/]);
    assert.deepEqual(lines.map(line => line.hasOwnProperty("requestId")), [false, false, false]);
    assert.deepEqual(lines.map(line => line.clientIp), [clientIp, clientIp, clientIp]);
  });

  it("logs no request id and no address by default", async function() {
    const lines = await getLogLinesOfRequest("default", {});
    assertMatchArray(lines.map(line => line.message ?? ""), [/^Auth\[GET\]/, /^allowHost/, /^$/]);
    assert.deepEqual(lines.map(line => line.hasOwnProperty("requestId")), [false, false, false]);
    assert.deepEqual(lines.map(line => line.hasOwnProperty("clientIp")), [false, false, false]);
  });

  it("keeps the request id and the client address when a request is forwarded", async function() {
    if (!process.env.TEST_REDIS_URL) { return this.skip(); }
    const home = await startServer("home", "forward-home", allSettings);
    const docs = await startServer("docs", "forward-docs", allSettings, home.server.serverUrl);
    const userApi = home.server.makeUserApi("docs");
    const docId = await userApi.newDoc({ name: "testdoc" }, (await userApi.getOrgWorkspaces("current"))[0].id);

    const resp = await fetch(`${home.server.serverUrl}/o/docs/api/docs/${docId}/tables/Table1/records`, {
      method: "POST",
      headers: { ...proxyHeaders, "Authorization": "Bearer api_key_for_chimpy", "Content-Type": "application/json" },
      body: JSON.stringify({ records: [{ fields: { A: 1 } }] }),
    });
    assert.equal(resp.status, 200);
    await waitForIt(() => {
      const authLine = docs.getLogLines().find(line => line.message?.startsWith("Auth[") && line.requestId);
      assert.deepInclude(authLine, { requestId, clientIp: "1.2.3.4" });
    }, 2000, 100);
    // Document work done for the request is logged with the same fields.
    await waitForIt(() => {
      const docLine = docs.getLogLines().find(line => line.message === "ActiveDoc applyUserActions done");
      assert.deepInclude(docLine, { requestId, clientIp: "1.2.3.4" });
    }, 2000, 100);
  });

  it("logs the request id and the client address with an API error", async function() {
    const { server, getLogLines } = await startServer("home", "error", allSettings);
    const resp = await fetch(`${server.serverUrl}/api/docs/no-such-doc`, { headers: proxyHeaders });
    assert.equal(resp.status, 404);
    await waitForIt(() => {
      const errorLine = getLogLines().find(line => line.message?.startsWith("Error during api call"));
      assert.deepInclude(errorLine, { requestId, clientIp: "1.2.3.4" });
    }, 2000, 100);
  });

  it("logs the request id with a forwarded telemetry event, and leaves out the client address", async function() {
    const { server, getLogLines } = await startServer("home", "telemetry",
      { ...allSettings, GRIST_TEST_SERVER_DEPLOYMENT_TYPE: "saas", GRIST_TELEMETRY_LEVEL: "limited" });
    for (const metadata of [
      { limited: { watchTimeSeconds: 30 } },
      { watchTimeSeconds: 30, eventSource: "grist-core", installationId: "other-installation" },
    ]) {
      const resp = await fetch(`${server.serverUrl}/api/telemetry`, {
        method: "POST",
        headers: { ...proxyHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ event: "watchedVideoTour", metadata }),
      });
      assert.equal(resp.status, 200);
    }
    await waitForIt(() => {
      const lines = getLogLines().filter(line => line.eventName === "watchedVideoTour");
      // Only the request id tells who sent a forwarded event.
      assert.deepEqual(lines.map(line => line.requestId), [undefined, requestId]);
      // Telemetry is kept for longer than other log lines.
      assert.deepEqual(lines.map(line => line.clientIp), [undefined, undefined]);
    }, 2000, 100);
  });

  it("logs the request id and the client address of a websocket connection", async function() {
    const { server, getLogLines } = await startServer("home,docs", "websocket", allSettings);
    const ws = new WebSocket(`${server.serverUrl.replace("http", "ws")}/o/docs`, { headers: proxyHeaders });
    // Wait for the server's greeting, since closing any sooner makes the server log a failure to send it.
    await new Promise(resolve => ws.once("message", resolve));
    ws.close();
    await waitForIt(() => {
      const lines = getLogLines().filter(line => /^(Comm:|Client) /.test(line.message));
      assertMatchArray(lines.map(line => line.message),
        [/Got Websocket connection/, /sending clientConnect/, /websocket closed/]);
      assert.deepEqual(lines.map(line => line.requestId), [requestId, requestId, requestId]);
      assert.deepEqual(lines.map(line => line.clientIp), ["1.2.3.4", "1.2.3.4", "1.2.3.4"]);
    }, 2000, 100);
  });
});
