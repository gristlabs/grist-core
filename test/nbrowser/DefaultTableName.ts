import { getCreate } from "app/server/lib/create";
import * as gu from "test/nbrowser/gristUtils";
import { server, setupTestSuite } from "test/nbrowser/testUtils";
import * as testUtils from "test/server/testUtils";

import fs from "fs";
import os from "os";
import path from "path";

import { assert, driver } from "mocha-webdriver";

/**
 * A table nobody has named is stored without a title, under an identifier the data engine picks
 * (Table1, Table2...). The name shown for it, and for the page created with it, comes from the
 * user's language; nothing translated is stored.
 */
describe("DefaultTableName", function() {
  this.timeout(60000);
  const cleanup = setupTestSuite();

  let oldEnv: testUtils.EnvironmentSnapshot;
  let session: gu.Session;
  let docId: string;

  before(async function() {
    if (server.isExternalServer()) {
      this.skip();
    }
    oldEnv = new testUtils.EnvironmentSnapshot();
    // Stand in for a translated interface: give the default table name another wording.
    const localeDir = copyLocales();
    const filePath = path.join(localeDir, "en.client.json");
    const resources = JSON.parse(fs.readFileSync(filePath, "utf8"));
    resources.TableRec = { ...resources.TableRec, "Table{{number}}": "Tabelo {{number}}" };
    fs.writeFileSync(filePath, JSON.stringify(resources));
    process.env.GRIST_LOCALES_DIR = localeDir;
    await server.restart();

    session = await gu.session().teamSite.login();
    docId = await session.tempNewDoc(cleanup, "DefaultTableName");
  });

  after(async function() {
    if (oldEnv) {
      oldEnv.restore();
      await server.restart();
    }
  });

  async function storedNames() {
    const api = session.createHomeApi().getDocAPI(docId);
    const tables = await api.getRecords("_grist_Tables");
    const sections = await api.getRecords("_grist_Views_section");
    const views = await api.getRecords("_grist_Views");
    return {
      tableIds: tables.map(r => r.fields.tableId),
      rawTitles: tables.map(r => sections.find(s => s.id === r.fields.rawViewSectionRef)!.fields.title),
      pages: views.map(r => r.fields.name),
    };
  }

  it("shows the first table of a new document under the default name of the user's language", async function() {
    assert.deepEqual(await gu.getPageNames(), ["Tabelo 1"]);
    assert.equal(await gu.getCurrentPageName(), "Tabelo 1");
    assert.equal(await gu.getSectionTitle(), "TABELO 1");
    // Nothing translated is stored.
    assert.deepEqual(await storedNames(), { tableIds: ["Table1"], rawTitles: [""], pages: ["Table1"] });
  });

  it("numbers a second unnamed table by its identifier", async function() {
    await gu.addNewTable();
    assert.deepEqual(await gu.getPageNames(), ["Tabelo 1", "Tabelo 2"]);
    assert.deepEqual(await storedNames(),
      { tableIds: ["Table1", "Table2"], rawTitles: ["", ""], pages: ["Table1", "Table2"] });
  });

  it("does not store the default name when a page rename is left untouched", async function() {
    await gu.openPageMenu("Tabelo 2");
    await driver.find(".test-docpage-rename").click();
    await driver.find(".test-docpage-editor").sendKeys("\uE007");  // Enter
    await gu.waitForServer();
    assert.deepEqual(await gu.getPageNames(), ["Tabelo 1", "Tabelo 2"]);
    assert.deepEqual((await storedNames()).pages, ["Table1", "Table2"]);
  });

  it("clears a page's own name from its menu", async function() {
    await gu.renamePage("Tabelo 2", "My page");
    assert.deepEqual(await gu.getPageNames(), ["Tabelo 1", "My page"]);
    assert.deepEqual((await storedNames()).pages, ["Table1", "My page"]);
    await gu.openPageMenu("My page");
    await gu.findOpenMenuItem(".test-docpage-clear-name").click();
    await gu.waitForServer();
    // The page is named after its table again, which has no name: both show the default one.
    assert.deepEqual(await gu.getPageNames(), ["Tabelo 1", "Tabelo 2"]);
    assert.deepEqual((await storedNames()).pages, ["Table1", "Table2"]);
    // A page that has no name of its own has none to clear.
    await gu.openPageMenu("Tabelo 2");
    assert.equal(await gu.findOpenMenuItem(".test-docpage-clear-name").getAttribute("aria-disabled"), "true");
    await driver.sendKeys("\uE00C");  // Escape
  });

  it("shows a name a user gave as it is", async function() {
    await gu.renameTable("Table2", "People");
    assert.deepEqual(await gu.getPageNames(), ["Tabelo 1", "People"]);
    assert.deepEqual(await storedNames(),
      { tableIds: ["Table1", "People"], rawTitles: ["", "People"], pages: ["Table1", "People"] });
  });

  it("clears a table's name from the rename box", async function() {
    await gu.openPage("People");
    await driver.find(".active_section .test-viewsection-title .test-widget-title-text").click();
    await driver.findWait(".test-widget-title-popup", 1000);
    await driver.find(".test-widget-title-clear-table-name").click();
    await gu.waitForServer();
    // The table is shown under a default name again, and so is its page.
    assert.deepEqual(await gu.getPageNames(), ["Tabelo 1", "Tabelo 2"]);
    assert.deepEqual(await storedNames(),
      { tableIds: ["Table1", "Table2"], rawTitles: ["", ""], pages: ["Table1", "Table2"] });
    // A table that has no name has none to clear.
    await driver.find(".active_section .test-viewsection-title .test-widget-title-text").click();
    await driver.findWait(".test-widget-title-popup", 1000);
    assert.isFalse(await driver.find(".test-widget-title-clear-table-name").isPresent());
    await driver.find(".test-widget-title-cancel").click();
  });

  it("clears a table's name from the raw data menu", async function() {
    await gu.renameTable("Table2", "People");
    await driver.find(".test-tools-raw").click();
    await driver.findWait(".test-raw-data-table-menu", 2000);
    const openTableMenu = (tableId: string) =>
      driver.find(`.test-raw-data-table .test-raw-data-table-id-${tableId}`)
        .findClosest(".test-raw-data-table").find(".test-raw-data-table-menu").click();
    await openTableMenu("People");
    await gu.findOpenMenuItem(".test-raw-data-menu-clear-table-name").click();
    await gu.waitForServer();
    assert.deepEqual(await storedNames(),
      { tableIds: ["Table1", "Table2"], rawTitles: ["", ""], pages: ["Table1", "Table2"] });
    assert.deepEqual(await gu.getPageNames(), ["Tabelo 1", "Tabelo 2"]);
    // Nothing to clear now: the item is disabled.
    await openTableMenu("Table2");
    assert.equal(
      await gu.findOpenMenuItem(".test-raw-data-menu-clear-table-name").getAttribute("aria-disabled"), "true");
    await driver.sendKeys("\uE00C");  // Escape
    await gu.openPage("Tabelo 1");
  });

  it("leaves a page alone when it is only named like a table that has a name", async function() {
    // A table with a name of its own keeps the identifier Table1 when the name has nothing an
    // identifier can hold; a page called "Table1" is then not a default name.
    await gu.renameTable("Table1", "\u062c\u062f\u0648\u0644");
    await gu.renamePage("\u062c\u062f\u0648\u0644", "Table1");
    assert.deepEqual(await gu.getPageNames(), ["Table1", "Tabelo 2"]);
  });

  function copyLocales() {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "grist_test_"));
    const localeDirectory = getCreate().getLocaleDirs()[0];
    for (const file of fs.readdirSync(localeDirectory)) {
      fs.copyFileSync(path.join(localeDirectory, file), path.join(tempDirectory, file));
    }
    return tempDirectory;
  }
});
