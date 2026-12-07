import * as gu from "test/nbrowser/gristUtils";
import { loadRawData, openRawData, testWhoSeesWhat } from "test/nbrowser/tableSyncTestUtils";
import { setupTestSuite } from "test/nbrowser/testUtils";

import { assert, driver } from "mocha-webdriver";

describe("TableSync", function() {
  this.timeout("60s");
  const cleanup = setupTestSuite();
  const restartWithEnv = gu.withEnvironmentSnapshot();

  afterEach(() => gu.checkForErrors());

  describe("core", function() {
    // The default user is the install admin, the others are not.
    before(() => restartWithEnv({
      GRIST_TEST_SERVER_DEPLOYMENT_TYPE: "core",
      GRIST_DEFAULT_EMAIL: gu.session().email,
    }));

    testWhoSeesWhat(cleanup, [
      ["admin", "Choose full Grist edition", "Choose full Grist edition"],
      ["owners", "Ask the admin for this", "Ask the admin for this"],
      ["editors", "Ask the admin for this", "Ask the admin for this"],
      ["viewers", "Learn more", "card only"],
    ]);

    it("updates the info after asking the admin in the card", async function() {
      await openRawData(cleanup);
      await driver.findWait(".test-raw-data-sync-info-community .test-notifications-ask", 2000);
      const card = await openCard();
      await card.findWait(".test-notifications-ask", 2000).click();
      const asked = await driver.findWait(".test-raw-data-sync-info-community .test-notifications-asked", 2000);
      assert.match(await asked.getText(), /^You.* asked for this\.$/);
    });

    it("keeps the info closed after a reload", async function() {
      await openRawData(cleanup);
      await driver.findWait(".test-raw-data-sync-info-close", 2000).click();
      await gu.waitForServer();
      assert.isFalse(await driver.find(".test-raw-data-sync-info-community").isPresent());

      await driver.navigate().refresh();
      await driver.findWait(".test-raw-data-sync-button-community", 5000);
      assert.isFalse(await driver.find(".test-raw-data-sync-info-community").isPresent());
    });

    it("links install admins to the edition in the admin panel", async function() {
      const admin = await gu.session().teamSite.login({ showTips: true });
      await loadRawData(admin, await admin.tempNewDoc(cleanup, "TableSyncInfoAdmin", { load: false }));
      const link = await driver.findWait(".test-raw-data-sync-info-edition", 2000);
      assert.equal(await link.getText(), "Choose full Grist edition");
      assert.match(await link.getAttribute("href"), /\/admin#edition$/);

      const button = await (await openCard()).findWait(".test-raw-data-sync-card-edition", 2000);
      assert.equal(await button.getText(), "Choose full Grist edition");
      assert.match(await button.getAttribute("href"), /\/admin#edition$/);
    });
  });

  describe("electron", function() {
    before(() => restartWithEnv({ GRIST_TEST_SERVER_DEPLOYMENT_TYPE: "electron" }));

    testWhoSeesWhat(cleanup, [["owners", null, null]]);
  });

  async function openCard() {
    await driver.findWait(".test-raw-data-sync-tables", 2000).click();
    return driver.findWait(".test-raw-data-sync-tables-card", 2000);
  }
});
