import * as gu from "test/nbrowser/gristUtils";
import { setupTestSuite } from "test/nbrowser/testUtils";

import { assert, driver } from "mocha-webdriver";

describe("NumericTextBox", function() {
  this.timeout(20000);
  const cleanup = setupTestSuite();

  afterEach(() => gu.checkForErrors());

  before(async function() {
    const session = await gu.session().teamSite.login();
    await session.tempNewDoc(cleanup, "NumericTextBox");
    await gu.addColumn("Num", "Numeric");
    await gu.openColumnPanel();
  });

  it("should focus a decimals input when its label is clicked", async function() {
    const box = driver.find(".test-numeric-min-decimals");
    assert.equal(await box.find("input").hasFocus(), false);
    const { width } = await box.getRect();
    // The label sits at the left edge of the box; mouseMove() offsets are from the center.
    await box.mouseMove({ x: 16 - Math.floor(width / 2) });
    await driver.withActions(actions => actions.click());
    assert.equal(await box.find("input").hasFocus(), true);
  });
});
