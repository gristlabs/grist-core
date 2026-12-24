import { cookieName } from "app/server/lib/gristSessions";
import { TestServer } from "test/gen-server/apiUtils";
import * as testUtils from "test/server/testUtils";

import * as path from "path";
import zlib from "zlib";

import { assert } from "chai";
import * as cookie from "cookie";
import * as fse from "fs-extra";
import fetch, { Response } from "node-fetch";

describe("SamlConfig", () => {
  testUtils.setTmpLogLevel("error");

  const spKey = path.resolve(testUtils.fixturesRoot, "saml/saml.key");
  const spCert = path.resolve(testUtils.fixturesRoot, "saml/saml.crt");
  const idpCert = path.resolve(testUtils.fixturesRoot, "saml/keycloak.pem");
  const spHost = "https://grist.localhost";
  // A keycloak-styled URL
  const idpHost = "http://localhost:8080/realms/grist/protocol/saml/clients/grist";

  // Static SAML assertion fixtures, valid until February 17, 2075.
  // May Grist reign's be long.
  const loginSamlPath = path.resolve(testUtils.fixturesRoot, "saml/saml-login");
  const logoutSamlPath = path.resolve(testUtils.fixturesRoot, "saml/saml-logout");

  const setupTestServer = (enabled: boolean) => {
    let homeUrl: string;
    let oldEnv: testUtils.EnvironmentSnapshot;
    let server: TestServer;

    const env = enabled ? {
      GRIST_SAML_SP_HOST: spHost,
      GRIST_SAML_IDP_UNENCRYPTED: "1",
      GRIST_SAML_IDP_LOGIN: idpHost,
      GRIST_SAML_IDP_LOGOUT: idpHost,
      GRIST_SAML_IDP_CERTS: idpCert,
      GRIST_SAML_SP_KEY: spKey,
      GRIST_SAML_SP_CERT: spCert,
    } : {};

    beforeEach(async function() {
      oldEnv = new testUtils.EnvironmentSnapshot();
      process.env.TYPEORM_DATABASE = ":memory:";
      process.env.GRIST_TEST_SERVER_DEPLOYMENT_TYPE = "core";
      Object.assign(process.env, env);
      server = new TestServer(this);
      homeUrl = await server.start();
    });

    afterEach(async () => {
      oldEnv.restore();
      await server.stop();
    });

    return {
      homeUrl: () => homeUrl,
      sessionUrl: () => `${homeUrl}/test/session`,
      getDbManager: () => server.dbManager,
    };
  };

  describe("when disabled", () => {
    const { homeUrl } = setupTestServer(false);
    it("should not have the metadata url", async () => {
      const url = `${homeUrl()}/saml/metadata.xml`;
      const res = await fetch(url);
      assert.equal(res.status, 404);
    });
  });

  describe("when enabled", () => {
    const { homeUrl, sessionUrl, getDbManager } = setupTestServer(true);

    // Starts a browser session, returning the headers that identify it.
    async function startSession() {
      const sessionResp = await fetch(sessionUrl());
      const sid = cookie.parse(sessionResp.headers.get("set-cookie"))[cookieName];
      return { Cookie: `${cookieName}=${sid}` };
    }

    // Starts a login in the given session. Returns the RelayState for the IdP to send back.
    async function startLogin(headers: { Cookie: string }) {
      const loginResp = await fetch(`${homeUrl()}/saml/login`, { redirect: "manual", headers });
      return new URL(loginResp.headers.get("location") || "").searchParams.get("RelayState") || "";
    }

    // Plays the IdP delivering a login to Grist. It is a cross-site POST, so carries no cookie.
    async function postLogin(relayState?: string) {
      const loginSamlPayload = await fse.readFile(loginSamlPath);
      return fetch(`${homeUrl()}/saml/assert`, {
        redirect: "manual",
        method: "POST",
        body: new URLSearchParams({
          SAMLResponse: loginSamlPayload.toString(),
          ...(relayState && { RelayState: relayState }),
        }),
      });
    }

    // Follows the redirect from /saml/assert, as a browser that sends the given headers.
    async function completeLogin(samlResp: Response, headers?: { Cookie: string }) {
      assert.equal(samlResp.status, 302, "should redirect");
      // The redirect is to the SP host, which is not where the test server is.
      const url = samlResp.headers.get("location")!.replace(spHost, homeUrl());
      return fetch(url, { redirect: "manual", headers });
    }

    async function getLoggedInEmail(headers: { Cookie: string }) {
      const resp = await fetch(`${homeUrl()}/api/profile/user`, { headers });
      return (await resp.json()).email;
    }

    it("should return the server identity", async () => {
      const url = `${homeUrl()}/saml/metadata.xml`;
      const res = await fetch(url);
      const xml = await res.text();
      assert.match(xml, /entityID="https:\/\/grist.localhost\/saml\/metadata.xml"/);
    });

    it("should allow logins and logouts via redirect", async () => {
      // Ensure a clean start
      let jordi = await getDbManager().getExistingUserByLogin("jordi@getgrist.com");
      assert.equal(jordi, undefined, "jordi should not exist");

      // Get a session started
      const headers = await startSession();

      // Let's get redirected to the SAML IdP
      const loginResp = await fetch(`${homeUrl()}/saml/login`, {
        redirect: "manual",
        headers,
      });
      assert.equal(loginResp.status, 302, "should redirect");

      const idpUrl = new URL(loginResp.headers.get("location") || "");
      assert.equal(idpUrl.origin + idpUrl.pathname, idpHost, "should redirect to IdP host");
      const relayState = idpUrl.searchParams.get("RelayState") || "";
      assert.match(relayState, /permit-external-[0-9a-f-]+/, "should have a relay state");
      const samlRequest = decodeSaml(idpUrl.searchParams.get("SAMLRequest") || "");
      assert.match(samlRequest, new RegExp(`AssertionConsumerServiceURL="${spHost}/saml/assert"`),
        "SAML request should redirect back to Grist");

      // Now we pretend that the IdP server authenticated the user and
      // sent back a SAML login, which we post back to the SAML
      // processing endpoint.
      const samlResp = await postLogin(relayState);
      const completeResp = await completeLogin(samlResp, headers);
      assert.equal(completeResp.status, 302, "should redirect");
      const spUrl = new URL(completeResp.headers.get("location") || "");
      assert.equal(spUrl.origin + spUrl.pathname, homeUrl() + "/", "should redirect to main");

      // Finish following the redirect
      await fetch(spUrl.href, { headers });

      // Let's check the user was created via SAML
      jordi = await getDbManager().getExistingUserByLogin("jordi@getgrist.com");
      assert.ok(jordi, "jordi should exist");
      assert.ok(jordi?.firstLoginAt instanceof Date, "jordi should have logged in");

      // Check that we are in fact logged-in.
      assert.equal(await getLoggedInEmail(headers), "jordi@getgrist.com");

      // Finally, we log out
      const logoutResp = await fetch(`${homeUrl()}/o/docs/logout`, {
        redirect: "manual",
        headers,
      });
      const idpLogoutUrl = new URL(logoutResp.headers.get("location") || "");
      assert.equal(idpLogoutUrl.origin + idpLogoutUrl.pathname, idpHost, "should redirect to IdP host");
      const samlLogoutRequest = decodeSaml(idpLogoutUrl.searchParams.get("SAMLRequest") || "");
      assert.match(samlLogoutRequest, /samlp:LogoutRequest/,
        "SAML logout request should have the right root element");

      const logoutRelayState = idpLogoutUrl.searchParams.get("RelayState") || "";
      assert.match(logoutRelayState, /permit-external-[0-9a-f-]+/, "should have a relay state");

      // Pretend that the IdP server sent back a logout response
      const logoutSamlPayload = await fse.readFile(logoutSamlPath);
      const samlLogoutResp = await fetch(`${homeUrl()}/saml/assert`, {
        redirect: "manual",
        method: "POST",
        body: new URLSearchParams({
          SAMLResponse: logoutSamlPayload.toString(),
          RelayState: logoutRelayState,
        }),
      });
      assert.equal(samlLogoutResp.status, 302, "should redirect");
      const spLogoutUrl = new URL(samlLogoutResp.headers.get("location") || "");
      assert.equal(spLogoutUrl.href, `${spHost}/signed-out`, "should redirect to the signed-out page");

      // Finish the logout redirect, and check we are logged out.
      assert.equal((await fetch(`${homeUrl()}/signed-out`, { headers })).status, 200);
      assert.equal(await getLoggedInEmail(headers), "anon@getgrist.com");
    });

    it("should allow IdP-initiated logins", async () => {
      // Ensure a clean start
      let jordi = await getDbManager().getExistingUserByLogin("jordi@getgrist.com");
      assert.equal(jordi, undefined, "jordi should not exist");

      // Grist, our SP, is sitting there quietly, minding its own
      // business, when suddenly AN UNSOLICITED SAML LOGIN APPEARS.
      const samlResp = await postLogin();  // No RelayState, the SAML comes unrequested, nothing to relay
      const completeResp = await completeLogin(samlResp);
      const sid = cookie.parse(completeResp.headers.get("set-cookie")).SameSite.split("=")[1];
      const headers = { Cookie: `${cookieName}=${sid}` };

      assert.equal(completeResp.status, 302, "should redirect");
      const spUrl = new URL(completeResp.headers.get("location") || "");
      assert.equal(spUrl.origin + spUrl.pathname, homeUrl() + "/", "should redirect to main");

      // Finish following the redirect
      await fetch(spUrl.href, { headers });

      // Let's check the user was created via SAML
      jordi = await getDbManager().getExistingUserByLogin("jordi@getgrist.com");
      assert.ok(jordi, "jordi should exist");
      assert.ok(jordi?.firstLoginAt instanceof Date, "jordi should have logged in");
    });

    it("should follow redirects from IdP-initiated logins", async () => {
      // Grist, our unsuspecting SP, once again sits quietly when
      // suddenly A SAML REQUEST WITH VALID REDIRECT COMES OUTTA
      // NOWHERE
      const samlResp = await postLogin(`${homeUrl()}/admin`);
      const completeResp = await completeLogin(samlResp);
      assert.equal(completeResp.status, 302, "should redirect");
      const spUrl = new URL(completeResp.headers.get("location") || "");
      assert.equal(spUrl.origin + spUrl.pathname, `${homeUrl()}/admin`, "should redirect to admin");
    });

    it("should ignore invalid redirects from IdP-initiated logins", async () => {
      // This time, Grist, our innocent SP as before, is not caught
      // unaware when a SAML assert arrives, but without a valid
      // redirection URL.
      const samlResp = await postLogin(`https://evilcorp.com`);
      const completeResp = await completeLogin(samlResp);
      assert.equal(completeResp.status, 302, "should redirect");
      const spUrl = new URL(completeResp.headers.get("location") || "");
      assert.equal(spUrl.origin + spUrl.pathname, homeUrl() + "/", "should redirect to main");
    });

    it("should not complete a login in a session other than the one that started it", async () => {
      // One person starts a login, and gets another's browser to finish it. Whichever of them
      // signed in at the IdP, the login must not pass to the other.
      const starter = await startSession();
      const relayState = await startLogin(starter);
      const other = await startSession();
      const completeResp = await completeLogin(await postLogin(relayState), other);
      assert.equal(completeResp.status, 403);

      // A user gets created on the first visit from a session that is logged in.
      await fetch(homeUrl(), { headers: starter });
      await fetch(homeUrl(), { headers: other });
      const jordi = await getDbManager().getExistingUserByLogin("jordi@getgrist.com");
      assert.equal(jordi, undefined, "neither should be logged in as jordi");
    });

    it("should allow a login started by a browser with no session yet", async () => {
      const loginResp = await fetch(`${homeUrl()}/saml/login`, { redirect: "manual" });
      const relayState = new URL(loginResp.headers.get("location") || "").searchParams.get("RelayState") || "";
      const sid = cookie.parse(loginResp.headers.get("set-cookie") || "")[cookieName];
      assert.ok(sid, "should start a session");
      const completeResp = await completeLogin(await postLogin(relayState), { Cookie: `${cookieName}=${sid}` });
      assert.equal(completeResp.status, 302);
    });

    it("should complete a login on the SP host, whatever host the login was started on", async () => {
      // Whoever starts a login can claim any host in the Host header. If the browser that signed
      // in were sent there to complete the login, that host could complete it instead.
      const headers = { ...await startSession(), Host: "evil.example" };
      const samlResp = await postLogin(await startLogin(headers));
      assert.equal(new URL(samlResp.headers.get("location") || "").origin, spHost);
    });

    it("should go to the SP host after logout, whatever host the logout was started on", async () => {
      // Whoever starts a logout can claim any host in the Host header, and pass the IdP link on.
      const headers = { ...await startSession(), Host: "evil.example" };
      const logoutResp = await fetch(`${homeUrl()}/o/docs/logout`, { redirect: "manual", headers });
      const relayState = new URL(logoutResp.headers.get("location") || "").searchParams.get("RelayState") || "";
      const samlResp = await fetch(`${homeUrl()}/saml/assert`, {
        redirect: "manual",
        method: "POST",
        body: new URLSearchParams({
          SAMLResponse: (await fse.readFile(logoutSamlPath)).toString(),
          RelayState: relayState,
        }),
      });
      assert.equal(samlResp.headers.get("location"), `${spHost}/signed-out`);
    });

    it("should not complete the same login twice", async () => {
      const samlResp = await postLogin();
      assert.equal((await completeLogin(samlResp)).status, 302);
      assert.equal((await completeLogin(samlResp)).status, 400);
    });
  });
});

function decodeSaml(encodedSAML: string) {
  const buffer = Buffer.from(encodedSAML, "base64");
  return zlib.inflateRawSync(buffer).toString();
}
