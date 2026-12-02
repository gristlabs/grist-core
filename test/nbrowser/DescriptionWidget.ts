import * as gu from "test/nbrowser/gristUtils";
import { setupTestSuite } from "test/nbrowser/testUtils";

import { assert, driver, Key } from "mocha-webdriver";

describe("DescriptionWidget", function() {
  this.timeout(20000);
  const cleanup = setupTestSuite();

  before(async () => {
    const mainSession = await gu.session().teamSite.login();
    await mainSession.tempDoc(cleanup, "CardView.grist", { load: true });
    await gu.openWidgetPanel();
  });

  const getDescriptionAddLink = () => driver.find(".test-right-panel .test-description-add");
  const getDescriptionPreview = () => driver.find(".test-right-panel .test-description-preview");
  const getDescriptionInput = () => driver.find(".test-right-panel .test-right-widget-description");

  it("should support basic edition in right panel", async () => {
    const newWidgetDesc = "This is the widget description\nIt is in two lines";
    await getDescriptionAddLink().click();
    await driver.sleep(10);
    assert.equal(await getDescriptionInput().hasFocus(), true);
    await gu.sendKeys(newWidgetDesc.split("\n")[0]);
    await gu.sendKeys(Key.chord(Key.SHIFT, Key.ENTER));
    await gu.sendKeys(newWidgetDesc.split("\n")[1]);
    // Click on other input to unselect descriptionInput
    await driver.find(".test-right-panel .test-right-widget-title").click();
    await gu.waitForServer();
    assert.equal(await getDescriptionAddLink().isPresent(), false);
    assert.equal(await getDescriptionPreview().isPresent(), true);
    assert.equal(await getDescriptionInput().isPresent(), false);

    await checkDescValueInWidgetTooltip("Table", newWidgetDesc);
  });

  it("should support clearing description in right panel", async function() {
    // Should support clearing the description after reload (there was a bug with that at one point).
    await gu.reloadDoc();
    assert.equal(await getDescriptionPreview().isPresent(), true);
    await getDescriptionPreview().click();
    await getDescriptionInput().sendKeys(Key.BACK_SPACE, Key.ENTER);
    await gu.waitForServer();

    assert.equal(await getDescriptionAddLink().isPresent(), true);
    assert.equal(await getDescriptionPreview().isPresent(), false);
    assert.equal(await getDescriptionInput().isPresent(), false);
  });

  it("should support basic edition in widget popup", async () => {
    const widgetName = "Table";
    const newWidgetDescFirstLine = "First line of the description";
    const newWidgetDescSecondLine = "Second line of the description";

    await addWidgetDescription(widgetName, newWidgetDescFirstLine, newWidgetDescSecondLine);
    await checkDescValueInWidgetTooltip(widgetName, `${newWidgetDescFirstLine}\n${newWidgetDescSecondLine}`);
  });

  it("should show info tooltip only if there is a description", async () => {
    const newWidgetDesc = "New description for widget Table";

    await addWidgetDescription("Table", newWidgetDesc);

    assert.isFalse(await getWidgetTooltip("Single card").isPresent());
    assert.isTrue(await getWidgetTooltip("Table").isPresent());

    await checkDescValueInWidgetTooltip("Table", newWidgetDesc);
  });

  it("shows link in a description", async () => {
    await addWidgetDescription("Table", "Some text with a https://www.grist.com link");

    assert.isFalse(await getWidgetTooltip("Single card").isPresent());
    assert.isTrue(await getWidgetTooltip("Table").isPresent());

    await openWidgetTooltip("Table");
    const descriptionTooltip = await driver
      .find(".test-widget-info-tooltip-popup");
    assert.equal(await gu.getVisibleText(descriptionTooltip), "Some text with a \nhttps://www.grist.com link");
    assert.equal(await descriptionTooltip.find(".test-text-link a").getAttribute("href"), "https://www.grist.com/");
    assert.equal(await gu.getVisibleText(await descriptionTooltip.find(".test-text-link")), "https://www.grist.com");
  });
});

async function waitForEditPopup() {
  await gu.waitToPass(async () => {
    assert.isTrue(await driver.find(".test-widget-title-popup").isDisplayed());
  });
}

async function waitForTooltip() {
  await gu.waitToPass(async () => {
    assert.isTrue(await driver.find(".test-widget-info-tooltip-popup").isDisplayed());
  });
}

function getWidgetTitle(widgetName: string) {
  return gu.findVisibleContent(".test-widget-title-text", `${widgetName}`);
}

function getWidgetTooltip(widgetName: string) {
  return getWidgetTitle(widgetName).findClosest(".test-viewsection-title").find(".test-widget-info-tooltip");
}

async function addWidgetDescription(widgetName: string, desc: string, descSecondLine: string = "") {
  // Click on the title and open the edition popup
  await getWidgetTitle(widgetName).click();
  await waitForEditPopup();
  const widgetEditPopup = await driver.find(".test-widget-title-popup");
  const widgetDescInput = await widgetEditPopup.find(".test-widget-title-section-description-input");

  // Edit the description of the widget inside the popup
  await widgetDescInput.click();
  await gu.clearInput();
  await widgetDescInput.sendKeys(desc);
  if (descSecondLine !== "") {
    await widgetDescInput.sendKeys(Key.ENTER, descSecondLine);
  }
  await widgetDescInput.sendKeys(Key.CONTROL, Key.ENTER);
  // The popup closes on a timer and saves as it closes.
  await gu.waitForNotPresent(".test-widget-title-popup", 1000);
  await gu.waitForServer();
}

async function openWidgetTooltip(widgetName: string) {
  // Prefer hover: openOnClick can race with focus/blur on the new <button> trigger.
  await getWidgetTooltip(widgetName).mouseMove();
  await waitForTooltip();
}

async function checkDescValueInWidgetTooltip(widgetName: string, desc: string) {
  await openWidgetTooltip(widgetName);
  const descriptionTooltip = await driver.find(".test-widget-info-tooltip-popup");
  assert.equal(await gu.getVisibleText(descriptionTooltip), desc);
}
