import * as gu from "test/nbrowser/gristUtils";
import { server, setupTestSuite } from "test/nbrowser/testUtils";
import { EnvironmentSnapshot } from "test/server/testUtils";

import { assert, driver } from "mocha-webdriver";

/**
 * Tests the popup that gets a Google authorization code for "Send to Google Drive" and for
 * importing from Google Drive. Google itself is skipped: the popup opens blank, and the test
 * takes it to the page that Google sends the user back to.
 */
describe("GoogleAuthPopup", function() {
  this.timeout(20000);
  const cleanup = setupTestSuite();
  let oldEnv: EnvironmentSnapshot;

  before(async function() {
    oldEnv = new EnvironmentSnapshot();
    process.env.GOOGLE_CLIENT_ID = "test-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-client-secret";
    await server.restart();
    const session = await gu.session().teamSite.login();
    await session.tempDoc(cleanup, "Hello.grist");
  });

  after(async function() {
    oldEnv.restore();
    await server.restart();
  });

  // Takes the popup to the page Google sends the user back to, with the given `state`.
  async function returnFromGoogle(state: string) {
    const url = `${new URL(server.getHost()).origin}/auth/google?code=TEST-CODE&state=${encodeURIComponent(state)}`;
    const [main, popup] = await driver.getAllWindowHandles();
    await driver.switchTo().window(popup);
    await driver.get(url);
    await driver.switchTo().window(main);
  }

  // Returns the URLs of the requests to send the doc to Google Drive that the page has completed.
  function getSendRequests(): Promise<string[]> {
    return driver.executeScript(() => performance.getEntriesByType("resource").map(e => e.name)
      .filter(name => name.includes("/send-to-drive")));
  }

  it("hands the code to the page that opened the popup", async function() {
    // Keep the popup off Google, whose pages would also clear the opener that the popup reports to.
    await driver.executeScript(() => {
      const open = window.open;
      window.open = (url, ...args) => open("about:blank", ...args);
    });
    await driver.find(".test-tb-share").click();
    await driver.findContentWait(".test-tb-share-option", /Send to Google Drive/, 1000).click();
    await gu.waitToPass(async () => assert.lengthOf(await driver.getAllWindowHandles(), 2));

    // With the `state` that the flow sets, the page gets the code, closes the popup, and uses the code.
    await returnFromGoogle(await driver.executeScript(() => window.location.origin));
    await gu.waitToPass(async () => assert.lengthOf(await driver.getAllWindowHandles(), 1));
    // The request fails, since Google doesn't know the code, but shows what the page did with it.
    await gu.waitToPass(async () => {
      const requests = await getSendRequests();
      assert.lengthOf(requests, 1);
      assert.equal(new URL(requests[0]).searchParams.get("code"), "TEST-CODE");
    }, 5000);
  });
});
