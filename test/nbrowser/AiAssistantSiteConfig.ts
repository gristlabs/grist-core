import * as gu from "test/nbrowser/gristUtils";
import { server, setupTestSuite } from "test/nbrowser/testUtils";

import axios from "axios";
import { assert, driver } from "mocha-webdriver";

/**
 * Site owners can turn the AI Assistant off for their whole site. The setting is an org config
 * row, offered on the site settings, billing and personal site pages.
 */
describe("AiAssistantSiteConfig", function() {
  this.timeout(60000);
  const cleanup = setupTestSuite();

  const restartWithEnv = gu.withEnvironmentSnapshot();

  const section = () => driver.find(".test-ai-assistant-settings-section");
  const toggle = () => driver.find(".test-ai-assistant-settings-toggle");

  async function isAssistantEnabled() {
    return (await toggle().find("input").getAttribute("checked")) !== null;
  }

  function isAssistantInPageConfig() {
    return driver.executeScript<boolean>("return Boolean(window.gristConfig.assistant)");
  }

  function assistantVersionInPageConfig() {
    return driver.executeScript<number | undefined>("return window.gristConfig.assistant?.version");
  }

  async function waitForToggle() {
    await driver.findWait(".test-ai-assistant-settings-toggle", 5000);
  }

  const composer = () => driver.find(".test-home-assistant");

  // The left panel's Assistant entry, which is absent when the document has no assistant. The
  // welcome tour's class is the only marker it carries.
  const docPanelEntry = () => driver.find(".tour-assistant");

  /**
   * Clicks the toggle, waits for the control to show the state that was chosen, and waits for
   * the write to have been answered.
   */
  async function clickToggle() {
    const wasEnabled = await isAssistantEnabled();
    await toggle().click();
    await gu.waitToPass(async () => assert.equal(await isAssistantEnabled(), !wasEnabled), 5000);
    await gu.waitForServer();
  }

  // Logs in on each call, since the environment blocks below restart the server.
  async function loadSiteSettings() {
    const session = await gu.session().teamSite.login();
    await driver.get(server.getUrl(session.orgDomain, "/site-settings"));
    await driver.findWait(".test-ts-page", 5000);
  }

  async function loadPersonalSitePage() {
    const session = await gu.session().personalSite.login();
    await driver.get(server.getUrl(session.orgDomain, "/account/personal-site"));
  }

  /**
   * Clears a site's stored settings, as the browser session's own user. The fixture's API-key
   * users are other people, whom these owner-only endpoints refuse.
   */
  async function deleteStoredSettings(org: string) {
    const api = gu.session().teamSite.createHomeApi();
    const response = await axios.request({
      method: "DELETE",
      url: `${server.getHost()}/api/orgs/${org}/configs/ai_assistant`,
      headers: { Authorization: `Bearer ${await api.fetchApiKey()}` },
      validateStatus: () => true,
    });
    // Asserted, so that a refused delete fails here rather than quietly leaving the assistant
    // off for every later suite. Settings that were never stored give a 404, which is fine.
    assert.oneOf(response.status, [200, 404]);
  }

  afterEach(() => gu.checkForErrors());

  after(async function() {
    // The fixture sites are shared with every later suite, so don't leave the assistant off on
    // one if a step above failed before switching it back on.
    await loadSiteSettings();
    for (const org of [gu.session().teamSite.orgDomain, gu.session().personalSite.orgDomain]) {
      await deleteStoredSettings(org);
    }
    // setupTestSuite's own logout ran before this hook logged in again.
    await gu.removeLogin();
  });

  describe("with no assistant on the install", function() {
    before(async function() {
      await restartWithEnv({
        ASSISTANT_CHAT_COMPLETION_ENDPOINT: null,
        ASSISTANT_API_KEY: null,
        OPENAI_API_KEY: null,
      });
    });

    it("offers nothing to configure", async function() {
      await loadSiteSettings();
      assert.isFalse(await section().isPresent());
    });
  });

  describe("with an assistant on the install", function() {
    before(async function() {
      await restartWithEnv({
        // Never called; it only has to make the install look assistant-enabled.
        ASSISTANT_CHAT_COMPLETION_ENDPOINT: "http://localhost:1/v1/chat/completions",
      });
    });

    it("lets an owner turn a team site's assistant off and back on", async function() {
      await loadSiteSettings();
      await waitForToggle();
      assert.isTrue(await isAssistantEnabled());

      await clickToggle();
      await loadSiteSettings();
      await waitForToggle();
      assert.isFalse(await isAssistantEnabled());

      // A site that has turned the assistant off still has to be able to turn it back on.
      assert.isTrue(await section().isDisplayed());

      await clickToggle();
      await loadSiteSettings();
      await waitForToggle();
      assert.isTrue(await isAssistantEnabled());
    });

    it("lets a user turn their personal site's assistant off and back on", async function() {
      await loadPersonalSitePage();
      await waitForToggle();
      assert.isTrue(await isAssistantEnabled());

      await clickToggle();
      // The control moves and stays - nothing rebuilds the page to put the stored state back.
      // The reloads below are what prove the choice was stored.
      assert.isFalse(await isAssistantEnabled());

      await loadPersonalSitePage();
      await waitForToggle();
      assert.isFalse(await isAssistantEnabled());

      await clickToggle();
      await loadPersonalSitePage();
      await waitForToggle();
      assert.isTrue(await isAssistantEnabled());
    });

    it("hides the home page composer from a site that turned the assistant off", async function() {
      const session = await gu.session().teamSite.login();
      await session.loadDocMenu("/");
      // The composer belongs to the version 2 assistant, and grist-core builds version 1, so
      // there is nothing there to hide.
      if (await assistantVersionInPageConfig() !== 2) { this.skip(); }
      // Presence, not display: the gate leaves the composer out of the page altogether, while
      // the intro animates whatever it does build into view.
      assert.isTrue(await composer().isPresent());

      await loadSiteSettings();
      await waitForToggle();
      await clickToggle();

      await session.loadDocMenu("/");
      // A page showing no document is told what the install configured whatever the site chose,
      // so the composer has to be going by the site's own state on the org it fetched.
      assert.isTrue(await isAssistantInPageConfig());
      assert.isFalse(await composer().isPresent());

      await loadSiteSettings();
      await waitForToggle();
      await clickToggle();
    });

    it("hides the assistant from a document whose site turned it off", async function() {
      const session = await gu.session().teamSite.login();
      const docId = await session.tempNewDoc(cleanup, "AiAssistantSite");
      // The document panel belongs to the version 2 assistant, and grist-core builds version 1,
      // which has no such panel.
      if (await assistantVersionInPageConfig() !== 2) { this.skip(); }
      assert.isTrue(await docPanelEntry().isPresent());

      await loadSiteSettings();
      await waitForToggle();
      await clickToggle();

      await session.loadDoc(`/doc/${docId}`);
      // The page is told what the install configured, so the document is going by its own site.
      assert.isTrue(await isAssistantInPageConfig());
      assert.isFalse(await docPanelEntry().isPresent());

      await loadSiteSettings();
      await waitForToggle();
      await clickToggle();
    });
  });
});
