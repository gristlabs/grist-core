import { addGoogleAuthEndpoint } from "app/server/lib/GoogleAuth";
import { getHomeUrl } from "app/server/lib/gristSettings";
import { getAppRoot } from "app/server/lib/places";
import { makeMessagePage } from "app/server/lib/sendAppPage";
import { serveSomething, Serving } from "test/server/customUtil";
import { EnvironmentSnapshot } from "test/server/testUtils";

import * as path from "path";

import { assert } from "chai";
import fetch from "node-fetch";

describe("GoogleAuth", function() {
  let oldEnv: EnvironmentSnapshot;
  let serving: Serving;

  // Makes the request that Google's redirect makes at the end of the flow, as it reaches our server
  // when the callback page is at the given origin.
  async function getCallbackPage(origin: string, state: string, result = "code=SECRET") {
    const { host, protocol } = new URL(origin);
    const resp = await fetch(`${serving.url}/auth/google?${result}&state=${encodeURIComponent(state)}`,
      { headers: { "Host": host, "X-Forwarded-Proto": protocol.replace(":", "") } });
    return { status: resp.status, body: await resp.text() };
  }

  async function assertPosts(origin: string, state: string) {
    const { status, body } = await getCallbackPage(origin, state);
    assert.equal(status, 200);
    assert.include(body, `window.message = {"code":"SECRET","origin":${JSON.stringify(state)}};`);
    assert.include(body, "postMessage(message, message.origin)");
  }

  async function assertRejects(origin: string, state: string) {
    for (const result of ["code=SECRET", "error=access_denied"]) {
      const { status, body } = await getCallbackPage(origin, state, result);
      assert.include([400, 403], status, `status for ${result} with state ${state}`);
      assert.notInclude(body, "postMessage", `page for ${result} with state ${state}`);
      assert.notInclude(body, "SECRET");
    }
  }

  beforeEach(async function() {
    oldEnv = new EnvironmentSnapshot();
    process.env.GOOGLE_CLIENT_SECRET = "test-secret";
    // Without a home URL, the request's headers decide which protocol the `state` must have.
    delete process.env.APP_HOME_URL;
    getHomeUrl.cache.clear();
    serving = await serveSomething((app) => {
      addGoogleAuthEndpoint(app, makeMessagePage(path.resolve(getAppRoot(), "static")));
    });
  });

  afterEach(async function() {
    await serving.shutdown();
    oldEnv.restore();
    getHomeUrl.cache.clear();
  });

  const foreignStates = (ours: string) => [
    "https://evil.com",
    "javascript:alert(1)",
    "//evil.com",
    `//${ours}`,
    `https://a@${ours}`,
    `https://${ours}"+alert(1)+"`,
    `https://${ours}'`,
    `https://${ours}.`,
    `https://${ours}/`,
    `https://${ours}/path`,
    `https://${ours}.evil.com`,
    `https://evil.com/${ours}`,
    `ftp://${ours}`,
    "null",
    "",
  ];

  it("posts the code only to origins of a multi-subdomain installation", async function() {
    const callbackOrigin = "https://docs.getgrist.com";
    await assertPosts(callbackOrigin, "https://nasa.getgrist.com");
    await assertPosts(callbackOrigin, "https://docs.getgrist.com");

    for (const state of foreignStates("nasa.getgrist.com")) {
      await assertRejects(callbackOrigin, state);
    }
    await assertRejects(callbackOrigin, "http://nasa.getgrist.com");
    await assertRejects(callbackOrigin, "https://getgrist.com.evil.com");
    await assertRejects(callbackOrigin, "https://evilgetgrist.com");
  });

  it("posts the code only to the home URL of a single-domain installation", async function() {
    await assertPosts("http://grist.example.com", "http://grist.example.com");
    // This shows today's behavior, which isn't the ideal one: allowHost() only compares base
    // domains, so a sibling host is accepted too. It should be rejected once allowHost() is stricter.
    await assertPosts("http://grist.example.com", "http://wiki.example.com");
    await assertPosts(serving.url, serving.url);

    for (const state of foreignStates("grist.example.com")) {
      await assertRejects("http://grist.example.com", state);
    }
    await assertRejects("http://grist.example.com", "https://grist.example.com");
    for (const state of foreignStates(new URL(serving.url).host)) {
      await assertRejects(serving.url, state);
    }
  });
});
