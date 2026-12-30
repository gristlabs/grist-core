import log from "app/server/lib/log";
import {
  agents, clearEgressCaches, fetchUntrustedWithAgent, generateProxyAgents,
  getEgressAllowedInternalIpsConfig, GristProxyAgent, shouldProxyBypass, UntrustedUrlBlockedError,
} from "app/server/lib/ProxyAgent";
import { getAvailablePort } from "app/server/lib/serverUtils";
import { serveSomething, Serving } from "test/server/customUtil";
import { TestProxyServer } from "test/server/lib/helpers/TestProxyServer";
import { assertMatchArray, captureLog, EnvironmentSnapshot } from "test/server/testUtils";

import * as os from "os";

import { assert } from "chai";
import ipAddr from "ipaddr.js";
import fetch from "node-fetch";
import sinon from "sinon";

describe("ProxyAgent", function() {
  let oldEnv: EnvironmentSnapshot;
  let warnStub: sinon.SinonStub;
  let sandbox: sinon.SinonSandbox;

  const proxyForTrustedUrlExample = "https://localhost:9000";
  const proxyForUntrustedUrlExample = "https://localhost:9001";
  beforeEach(function() {
    oldEnv = new EnvironmentSnapshot();
    sandbox = sinon.createSandbox();
    // Internal addresses are blocked unless opted into, and these tests rely on that default.
    delete process.env.GRIST_EGRESS_ALLOWED_INTERNAL_IPS;
    // The config and the agents built from it are memoized, and all server tests share one
    // process, so a stale value would leak into (and out of) this file.
    clearEgressCaches();
  });

  afterEach(function() {
    sandbox?.restore();
    oldEnv.restore();
    clearEgressCaches();
  });

  describe("configuration", function() {
    beforeEach(() => {
      warnStub = sandbox.stub(log, "warn");
    });

    it("should create a proxy agent for trusted URLs when using https_proxy env var", function() {
      process.env.https_proxy = proxyForTrustedUrlExample;

      const proxyAgents = generateProxyAgents();

      assert.instanceOf(proxyAgents.trusted, GristProxyAgent);
      assert.isUndefined(proxyAgents.untrusted);
      sinon.assert.notCalled(warnStub);
    });

    it("should create a proxy agent for trusted URLs when using HTTPS_PROXY env var", function() {
      process.env.HTTPS_PROXY = proxyForTrustedUrlExample;

      const proxyAgents = generateProxyAgents();

      assert.instanceOf(proxyAgents.trusted, GristProxyAgent);
      assert.isUndefined(proxyAgents.untrusted);
      sinon.assert.notCalled(warnStub);
    });

    it("should create a proxy agent for untrusted URLs when using GRIST_PROXY_FOR_UNTRUSTED_URLS env var", function() {
      process.env.GRIST_PROXY_FOR_UNTRUSTED_URLS = proxyForUntrustedUrlExample;

      const proxyAgents = generateProxyAgents();

      assert.instanceOf(proxyAgents.untrusted, GristProxyAgent);
      assert.isUndefined(proxyAgents.trusted);
      sinon.assert.notCalled(warnStub);
    });

    it("should create both proxy agents for untrusted and trusted URLS using " +
      "GRIST_PROXY_FOR_UNTRUSTED_URLS and HTTPS_PROXY", function() {
      process.env.GRIST_PROXY_FOR_UNTRUSTED_URLS = proxyForUntrustedUrlExample;
      process.env.HTTPS_PROXY = proxyForTrustedUrlExample;

      const proxyAgents = generateProxyAgents();

      assert.instanceOf(proxyAgents.untrusted, GristProxyAgent);
      assert.instanceOf(proxyAgents.trusted, GristProxyAgent);
      sinon.assert.notCalled(warnStub);
    });

    it("should create a proxy agent for untrusted URLs when using GRIST_HTTPS_PROXY env var " +
      "and show a deprecation message", function() {
      process.env.GRIST_HTTPS_PROXY = proxyForUntrustedUrlExample;

      const proxyAgents = generateProxyAgents();

      assert.instanceOf(proxyAgents.untrusted, GristProxyAgent);
      assert.isUndefined(proxyAgents.trusted);
      sinon.assert.calledWithMatch(
        warnStub, /GRIST_HTTPS_PROXY.*GRIST_PROXY_FOR_UNTRUSTED_URLS="https:\/\/localhost:9001/,
      );
    });

    it('should create no proxy agent when GRIST_PROXY_FOR_UNTRUSTED_URLS is set to "direct"', function() {
      process.env.GRIST_PROXY_FOR_UNTRUSTED_URLS = "direct";

      const proxyAgents = generateProxyAgents();

      assert.isUndefined(proxyAgents.untrusted);
    });

    it("should pass the no_proxy env var to the trusted proxy agent only", function() {
      process.env.HTTPS_PROXY = proxyForTrustedUrlExample;
      process.env.GRIST_PROXY_FOR_UNTRUSTED_URLS = proxyForUntrustedUrlExample;
      process.env.no_proxy = "example.com, .internal";

      const proxyAgents = generateProxyAgents();

      assert.equal(proxyAgents.trusted?.noProxy, "example.com, .internal");
      assert.isUndefined(proxyAgents.untrusted?.noProxy);
    });

    it("should prefer NO_PROXY over no_proxy", function() {
      process.env.HTTPS_PROXY = proxyForTrustedUrlExample;
      process.env.NO_PROXY = "from-upper";
      process.env.no_proxy = "from-lower";

      const proxyAgents = generateProxyAgents();

      assert.equal(proxyAgents.trusted?.noProxy, "from-upper");
    });
  });

  describe("shouldProxyBypass", function() {
    it("returns false when the bypass list is empty or undefined", function() {
      assert.isFalse(shouldProxyBypass("https://example.com", undefined));
      assert.isFalse(shouldProxyBypass("https://example.com", ""));
      assert.isFalse(shouldProxyBypass("https://example.com", "  , "));
    });

    it("bypasses everything when the list is '*'", function() {
      assert.isTrue(shouldProxyBypass("https://example.com", "*"));
      assert.isTrue(shouldProxyBypass("http://10.0.0.1:8080", "other, *"));
    });

    it("matches an exact host", function() {
      assert.isTrue(shouldProxyBypass("https://example.com/path", "example.com"));
      assert.isFalse(shouldProxyBypass("https://notexample.com", "example.com"));
    });

    it("matches a domain suffix, with or without a leading dot", function() {
      assert.isTrue(shouldProxyBypass("https://api.internal.example.com", ".example.com"));
      assert.isTrue(shouldProxyBypass("https://api.internal.example.com", "example.com"));
      assert.isFalse(shouldProxyBypass("https://example.com.evil.com", "example.com"));
    });

    it("splits the list on commas and whitespace", function() {
      assert.isTrue(shouldProxyBypass("https://b.com", "a.com, b.com\tc.com"));
      assert.isTrue(shouldProxyBypass("https://c.com", "a.com, b.com\tc.com"));
      assert.isFalse(shouldProxyBypass("https://d.com", "a.com, b.com\tc.com"));
    });

    it("honors an optional port on a bypass entry", function() {
      assert.isTrue(shouldProxyBypass("https://example.com", "example.com:443"));
      assert.isFalse(shouldProxyBypass("https://example.com", "example.com:8443"));
      assert.isTrue(shouldProxyBypass("http://example.com:8080", "example.com:8080"));
    });

    it("is case-insensitive on the host", function() {
      assert.isTrue(shouldProxyBypass("https://EXAMPLE.com", "example.com"));
      assert.isTrue(shouldProxyBypass("https://example.com", "EXAMPLE.COM"));
    });

    it("matches IPv6 hosts, with or without brackets and port", function() {
      assert.isTrue(shouldProxyBypass("http://[::1]:8080", "::1"));
      assert.isTrue(shouldProxyBypass("http://[::1]:8080", "[::1]"));
      assert.isTrue(shouldProxyBypass("http://[::1]:8080", "[::1]:8080"));
      assert.isFalse(shouldProxyBypass("http://[::1]:8080", "[::1]:9090"));
      assert.isFalse(shouldProxyBypass("http://[::2]:8080", "::1"));
    });
  });

  describe("proxy bypass", async function() {
    let serving: Serving;
    let testProxyServer: TestProxyServer;
    let proxyUrl: string;

    beforeEach(async function() {
      const port = await getAvailablePort(22340);
      testProxyServer = await TestProxyServer.Prepare(port);
      serving = await serveSomething((app) => {
        app.all("/200", (_, res) => { res.sendStatus(200); res.end(); });
      });
      proxyUrl = `http://localhost:${testProxyServer.port}`;
    });

    afterEach(async function() {
      await serving.shutdown();
      await testProxyServer.dispose().catch(() => {});
    });

    it("routes a trusted request through the proxy when the host is not on the bypass list", async function() {
      process.env.HTTPS_PROXY = proxyUrl;
      const { trusted } = generateProxyAgents();

      assert.equal((await fetch(serving.url + "/200", { agent: trusted })).status, 200);
      assert.equal(testProxyServer.proxyCallCounter, 1, "The proxy should have been called");
    });

    it("connects a trusted request directly when the host is on the no_proxy bypass list", async function() {
      process.env.HTTPS_PROXY = proxyUrl;
      process.env.no_proxy = "localhost, 127.0.0.1";
      const { trusted } = generateProxyAgents();

      assert.equal((await fetch(serving.url + "/200", { agent: trusted })).status, 200);
      assert.equal(testProxyServer.proxyCallCounter, 0, "The proxy should have been bypassed");
    });

    it("keeps untrusted requests on the proxy even when the host is on the bypass list", async function() {
      // The untrusted proxy owns the egress policy (Grist skips IP filtering when it's set), so
      // no_proxy must not let user-supplied URLs go around it.
      process.env.GRIST_PROXY_FOR_UNTRUSTED_URLS = proxyUrl;
      process.env.no_proxy = "localhost, 127.0.0.1";
      sandbox.stub(agents, "untrusted").value(generateProxyAgents().untrusted);

      assert.equal((await fetchUntrustedWithAgent(serving.url + "/200")).status, 200);
      assert.equal(testProxyServer.proxyCallCounter, 1, "The proxy should have been called");
    });
  });

  describe("proxy error handling", async function() {
    // Handling requests
    let serving: Serving;
    // Proxy server emulation to test possible behaviours of real life server
    let testProxyServer: TestProxyServer;

    beforeEach(async function() {
      // Set up a server and a proxy.
      const port = await getAvailablePort(22340);
      testProxyServer = await TestProxyServer.Prepare(port);
      serving = await serveSomething((app) => {
        app.all("/200", (_, res) => { res.sendStatus(200); res.end(); });
        app.all("/404", (_, res) => { res.sendStatus(404); res.end(); });
      });
      const proxyUrl = `http://localhost:${testProxyServer.port}`;
      process.env.GRIST_PROXY_FOR_UNTRUSTED_URLS = proxyUrl;
      sandbox.stub(agents, "untrusted").value(generateProxyAgents().untrusted);
    });

    afterEach(async function() {
      await serving.shutdown();
      await testProxyServer.dispose().catch(() => {});
    });

    it("should not report error when proxy is working", async function() {
      // Normally fetch through proxy works and produces no errors, even for failing status.
      const logMessages1 = await captureLog("warn", async () => {
        assert.equal((await fetchUntrustedWithAgent(serving.url + "/200")).status, 200);
        assert.equal((await fetchUntrustedWithAgent(serving.url + "/404")).status, 404);
      });
      assert.equal(testProxyServer.proxyCallCounter, 2, "The proxy should have been called twice");
      assert.deepEqual(logMessages1, []);
    });

    it("should report error when proxy fails", async function() {
      // if the proxy isn't listening, fetches produces error messages.
      await testProxyServer.dispose();
      // Error message depends a little on node version.
      const logMessages2 = await captureLog("warn", async () => {
        await assert.isRejected(fetchUntrustedWithAgent(serving.url + "/200"), /(request.*failed)|(ECONNREFUSED)/);
        await assert.isRejected(fetchUntrustedWithAgent(serving.url + "/404"), /(request.*failed)|(ECONNREFUSED)/);
      });

      // We rely on "ProxyAgent error" message to detect issues with the proxy server.
      // Error message depends a little on node version.
      assertMatchArray(logMessages2, [
        /warn: ProxyAgent error.*((request.*failed)|(ECONNREFUSED)|(AggregateError))/,
        /warn: ProxyAgent error.*((request.*failed)|(ECONNREFUSED)|(AggregateError))/,
      ]);
    });
  });

  describe("getEgressAllowedInternalIpsConfig", function() {
    function readConfig(envValue: string) {
      process.env.GRIST_EGRESS_ALLOWED_INTERNAL_IPS = envValue;
      clearEgressCaches();
      return getEgressAllowedInternalIpsConfig();
    }

    function readNormalized(envValue: string) {
      return readConfig(envValue).normalized;
    }

    it("normalizes IPs and CIDR ranges into a canonical range form", function() {
      // Passing IP ranges to request-filtering-agent avoids direct string comparisons,
      // which are problematic with the varying forms an IPv6 address can take.
      // This enforces that IPs are expressed as ranges, and in a normal form.
      assert.deepEqual(
        readNormalized(" 192.168.0.1, 8.8.8.8 ,10.0.0.0/8 , 0:0:0:0:0:0:0:1,fd00::/8, ::/0, 0.0.0.0/0 "),
        ["192.168.0.1/32", "8.8.8.8/32", "10.0.0.0/8", "::1/128", "fd00::/8", "::/0", "0.0.0.0/0"],
      );
      // Every spelling of the same IPv6 address, bracketed form included, lands on one form.
      assert.deepEqual(
        readNormalized("::1, 0:0:0:0:0:0:0:1, 0000:0000:0000:0000:0000:0000:0000:0001, [::1], fd00:0000::0001"),
        ["::1/128", "::1/128", "::1/128", "::1/128", "fd00::1/128"],
      );
    });

    it("drops entries that are neither an IP nor a range, and accepts an empty value", function() {
      // inet_aton shorthand ("10/8", "2130706433", "0x7f000001") is dropped rather than expanded -
      // these forms are easy to misread, so accepting them could silently allow an address the
      // operator never meant to write. A dropped entry is also reported once, not per request.
      const warnStub = sandbox.stub(log, "warn");
      const dropped = [
        // "*" is only honoured as the sole entry; mixed in here it is dropped like any other
        // unparseable value.
        "not-an-ip", "example.com", "999.1.1.1", "10.0.0.0/99", "[10.0.0.0/8]", "*",
        "10/8", "2130706433", "0x7f000001",
      ];

      assert.deepEqual(readNormalized(`${dropped.join(", ")}, ,8.8.8.8`), ["8.8.8.8/32"]);

      sinon.assert.calledOnce(warnStub);
      const warnMessage = warnStub.firstCall.args.join(" ");
      assert.match(warnMessage, /GRIST_EGRESS_ALLOWED_INTERNAL_IPS/);
      for (const entry of dropped) {
        assert.include(warnMessage, entry);
      }

      assert.deepEqual(readNormalized(""), []);
      const config = getEgressAllowedInternalIpsConfig();
      assert.isFalse(config.allowAll);
      assert.equal(config.envVar, "GRIST_EGRESS_ALLOWED_INTERNAL_IPS");
    });

    it('treats a lone "*" as disabling the filter, and drops it when mixed', function() {
      const loneWildcard = readConfig(" * ");
      assert.isTrue(loneWildcard.allowAll);
      assert.deepEqual(loneWildcard.normalized, []);

      const warnStub = sandbox.stub(log, "warn");
      const mixedWildcard = readConfig("*,10.0.0.0/8");
      assert.isFalse(mixedWildcard.allowAll);
      assert.deepEqual(mixedWildcard.normalized, ["10.0.0.0/8"]);

      sinon.assert.calledOnce(warnStub);
      assert.include(warnStub.firstCall.args.join(" "), "*");
    });
  });

  describe("fetchUntrustedWithAgent", function() {
    let serving: Serving;
    // The test server addressed as a literal loopback IP. Node resolves "localhost" to
    // either loopback address, and request-filtering-agent checks every resolved address,
    // so addressing the IP directly keeps these tests deterministic.
    let loopbackUrl: string;
    let ipv6LoopbackUrl: string;
    // A private LAN address of this host, served by the same test server. Undefined if there's no LAN ip.
    let lanIp: string | undefined;
    let lanUrl: string | undefined;
    let requestPaths: string[];

    beforeEach(async function() {
      requestPaths = [];
      serving = await serveSomething((app) => {
        app.get("/ok", (req, res) => { requestPaths.push(req.path); res.sendStatus(200); res.end(); });
        app.get("/redirect-private", (req, res) => {
          requestPaths.push(req.path);
          res.redirect(302, "http://10.0.0.1/blocked");
        });
      });
      const servingPort = new URL(serving.url).port;
      loopbackUrl = `http://127.0.0.1:${servingPort}`;
      ipv6LoopbackUrl = `http://[::1]:${servingPort}`;
      lanIp = findPrivateLanIp();
      lanUrl = lanIp && `http://${lanIp}:${servingPort}`;
    });

    afterEach(async function() {
      await serving.shutdown();
    });

    function findPrivateLanIp(): string | undefined {
      for (const addresses of Object.values(os.networkInterfaces())) {
        for (const { address, family, internal } of addresses || []) {
          if (family === "IPv4" && !internal && ipAddr.parse(address).range() === "private") {
            return address;
          }
        }
      }
      return undefined;
    }

    function allowInternalIps(envValue: string) {
      process.env.GRIST_EGRESS_ALLOWED_INTERNAL_IPS = envValue;
      clearEgressCaches();
    }

    async function expectBlocked(promise: Promise<unknown>) {
      const err = await promise.then(() => undefined, e => e);
      assert.instanceOf(err, UntrustedUrlBlockedError);
      assert.match((err as Error).message, /internal network target/);
      return err as UntrustedUrlBlockedError;
    }

    it("blocks an internal address by default, without contacting it", async function() {
      await expectBlocked(fetchUntrustedWithAgent(loopbackUrl + "/ok"));
      if (lanUrl) {
        await expectBlocked(fetchUntrustedWithAgent(lanUrl + "/ok"));
      }

      assert.deepEqual(requestPaths, [], "the server should never be contacted");
    });

    it("reaches an internal address listed in GRIST_EGRESS_ALLOWED_INTERNAL_IPS", async function() {
      // Either as the exact IP...
      allowInternalIps("127.0.0.1");
      assert.equal((await fetchUntrustedWithAgent(loopbackUrl + "/ok")).status, 200);
      // ...or as a CIDR range covering it...
      allowInternalIps("127.0.0.0/8");
      assert.equal((await fetchUntrustedWithAgent(loopbackUrl + "/ok")).status, 200);
      const expectedPaths = ["/ok", "/ok"];

      // ...or spelled differently from the address requested, which matches because entries
      // are normalized into ranges rather than compared as strings. The shared server's
      // host-less listen() binds dual-stack wherever IPv6 exists, but CI runners may lack IPv6
      // loopback entirely; there the bind falls back to IPv4 only and the socket can't be
      // opened, so that one error is tolerated and the leg skipped. Catching only it is what
      // keeps a filter regression (UntrustedUrlBlockedError) or a binding change
      // (ECONNREFUSED) failing loudly.
      allowInternalIps("0:0:0:0:0:0:0:1");
      const ipv6Response = await fetchUntrustedWithAgent(ipv6LoopbackUrl + "/ok")
        .catch((e) => {
          if (e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT") { return null; }
          throw e;
        });
      if (ipv6Response) {
        assert.equal(ipv6Response.status, 200);
        expectedPaths.push("/ok");
      }

      if (lanIp && lanUrl) {
        allowInternalIps(lanIp);
        assert.equal((await fetchUntrustedWithAgent(lanUrl + "/ok")).status, 200);
        expectedPaths.push("/ok");
      }

      assert.deepEqual(requestPaths, expectedPaths);
    });

    it('reaches internal addresses when GRIST_EGRESS_ALLOWED_INTERNAL_IPS is "*"', async function() {
      allowInternalIps("*");
      assert.equal((await fetchUntrustedWithAgent(loopbackUrl + "/ok")).status, 200);
      const expectedPaths = ["/ok"];

      if (lanUrl) {
        assert.equal((await fetchUntrustedWithAgent(lanUrl + "/ok")).status, 200);
        expectedPaths.push("/ok");
      }

      assert.deepEqual(requestPaths, expectedPaths);
    });

    it('keeps filtering when "*" is mixed with other entries', async function() {
      sandbox.stub(log, "warn");
      allowInternalIps("*,8.8.8.8");

      await expectBlocked(fetchUntrustedWithAgent(loopbackUrl + "/ok"));

      assert.deepEqual(requestPaths, []);
    });

    it("blocks a redirect from an allowed hop to an internal address", async function() {
      // Each hop gets its own agent, so the allowance for the first hop doesn't carry over.
      allowInternalIps("127.0.0.1");

      await expectBlocked(fetchUntrustedWithAgent(loopbackUrl + "/redirect-private"));

      assert.deepEqual(requestPaths, ["/redirect-private"], "only the first hop should be contacted");
    });

    it("recognises request-filtering-agent's block error", async function() {
      // The library exposes no error class or code, so a blocked target is detected from its
      // message. Drive the real library, so that a dependency bump which changes the wording
      // fails here instead of silently reclassifying blocks as retryable transport errors.
      const err = await expectBlocked(fetchUntrustedWithAgent(loopbackUrl + "/ok"));

      assert.match(err.cause?.message || "", /DNS lookup .* is not allowed/);
    });

    it("doesn't treat arbitrary errors as request-filtering-agent's block error", async function() {
      // A closed port on loopback refuses the connection immediately, with no network
      // dependence. A reserved remote range (e.g. TEST-NET-1) would also have nothing
      // listening, but packets to it are silently dropped on some networks, leaving the fetch
      // to hang until the test times out. Loopback is a special range, so it has to be allowed
      // for the request to reach the transport at all.
      allowInternalIps("127.0.0.1");
      const closedPort = await getAvailablePort(22400);

      const err = await fetchUntrustedWithAgent(`http://127.0.0.1:${closedPort}/ok`)
        .then(() => undefined, e => e);

      assert.instanceOf(err, Error);
      assert.notInstanceOf(err, UntrustedUrlBlockedError);
      // Pin that this was a real transport error, rather than any other failure.
      assert.match(`${err.code} ${err.message}`, /ECONNREFUSED/);
    });

    describe("with an untrusted proxy configured", function() {
      let testProxyServer: TestProxyServer;

      beforeEach(async function() {
        testProxyServer = await TestProxyServer.Prepare(await getAvailablePort(22340));
        process.env.GRIST_PROXY_FOR_UNTRUSTED_URLS = `http://localhost:${testProxyServer.port}`;
        sandbox.stub(agents, "untrusted").value(generateProxyAgents().untrusted);
      });

      afterEach(async function() {
        await testProxyServer.dispose().catch(() => {});
      });

      it("skips IP filtering, since the proxy owns the egress policy", async function() {
        // No GRIST_EGRESS_ALLOWED_INTERNAL_IPS entry covers this loopback destination.
        assert.equal((await fetchUntrustedWithAgent(loopbackUrl + "/ok")).status, 200);

        assert.equal(testProxyServer.proxyCallCounter, 1, "the proxy should have been called");
        assert.deepEqual(requestPaths, ["/ok"]);
      });
    });
  });
});
