import * as gu from "test/nbrowser/gristUtils";
import { openFixture, setupTestSuite } from "test/projects/testUtils";

import { assert, driver, WebElement } from "mocha-webdriver";

function waitEqual(func: () => Promise<boolean>, expected: boolean, waitMs: number) {
  return gu.waitToPass(async () => assert.equal(await func(), expected), waitMs);
}

describe("a11yLabels", function() {
  setupTestSuite();
  this.timeout(20000);

  before(async function() {
    await openFixture("a11yLabels");
  });

  afterEach(async function() {
    await blurActive();
    await driver.find(".test-park").mouseMove();
    await waitEqual(() => driver.find(".test-tooltip").isPresent(), false, 1500);
  });

  describe("misuse", function() {
    it("iconLabel throws on hosts that are not actions", async function() {
      await assertOk("icon-button");
      await assertNotNameable("icon-div", "iconLabel", "div");
      await assertNotNameable("icon-dialog", "iconLabel", "dialog");
      await assertNotNameable("icon-input", "iconLabel", "input");
    });

    it("regionLabel throws on hosts that are not regions", async function() {
      await assertNotNameable("region-button", "regionLabel", "button");
      await assertNotNameable("region-div", "regionLabel", "div");
      await assertOk("region-dialog");
      await assertNotNameable("region-input", "regionLabel", "input");
    });

    it("inputLabel throws on hosts that are not inputs", async function() {
      await assertNotNameable("input-button", "inputLabel", "button");
      await assertNotNameable("input-div", "inputLabel", "div");
      await assertNotNameable("input-dialog", "inputLabel", "dialog");
      await assertOk("input-input");
    });

    it("clarifyingLabel throws on hosts that are not actions", async function() {
      // clarifyingLabel reuses the icon nameable kind, so errors are prefixed "iconLabel".
      await assertOk("clarifying-button");
      await assertNotNameable("clarifying-div", "iconLabel", "div");
      await assertNotNameable("clarifying-dialog", "iconLabel", "dialog");
      await assertNotNameable("clarifying-input", "iconLabel", "input");
    });
  });

  describe("accessible name", function() {
    it("iconLabel appends visually-hidden text", async function() {
      const host = await driver.find(".test-icon-button-host");
      assert.isNull(await host.getAttribute("aria-label"));
      assert.equal(await textContent(host.find(".test-vh-text")), "Search");
    });

    it("regionLabel sets aria-label", async function() {
      const host = await driver.find(".test-region-dialog-host");
      assert.equal(await host.getAttribute("aria-label"), "Settings");
      assert.equal(await host.find(".test-vh-text").isPresent(), false);
    });

    it("inputLabel sets aria-label", async function() {
      const host = await driver.find(".test-input-input-host");
      assert.equal(await host.getAttribute("aria-label"), "Name");
      assert.equal(await host.find(".test-vh-text").isPresent(), false);
    });

    it("clarifyingLabel appends visually-hidden text", async function() {
      const host = await driver.find(".test-clarifying-button-host");
      assert.isNull(await host.getAttribute("aria-label"));
      assert.equal(await textContent(host.find(".test-vh-text")), "Allow Read");
    });
  });

  describe("tooltips", function() {
    it("iconLabel opens on mouse and keyboard", async function() {
      await assertTooltipOnMouseAndKeyboard(".test-icon-button-host", "Search");
    });

    it("inputLabel opens on mouse and keyboard", async function() {
      await assertTooltipOnMouseAndKeyboard(".test-input-input-host", "Name");
    });

    it("clarifyingLabel opens on mouse and keyboard", async function() {
      await assertTooltipOnMouseAndKeyboard(".test-clarifying-button-host", "Allow Read");
    });

    it("regionLabel does not open a tooltip", async function() {
      const host = await driver.find(".test-region-dialog-host");
      await host.mouseMove();
      await driver.sleep(400);
      assert.equal(await driver.find(".test-tooltip").isPresent(), false);

      await focus(host);
      await driver.sleep(100);
      assert.equal(await driver.find(".test-tooltip").isPresent(), false);
    });

    it("showTooltip: false keeps the name but never opens a tooltip", async function() {
      const host = await driver.find(".test-icon-notip-button-host");
      assert.equal(await textContent(host.find(".test-vh-text")), "Quiet icon");
      await assertNoTooltip(host);
    });
  });
});

async function assertOk(id: string) {
  assert.equal(await driver.find(`.test-${id}-error`).isPresent(), false);
  assert.equal(await driver.find(`.test-${id}-host`).isPresent(), true);
}

async function assertNotNameable(id: string, labelFn: string, tag: string) {
  const err = await driver.find(`.test-${id}-error`);
  assert.equal(await err.isPresent(), true);
  assert.match(await err.getText(), new RegExp(`^${labelFn}: <${tag}.*?> is not nameable$`));
}

async function assertTooltipOnMouseAndKeyboard(selector: string, text: string) {
  const host = await driver.find(selector);

  await host.mouseMove();
  await waitEqual(() => driver.find(".test-tooltip").isDisplayed(), true, 500);
  assert.equal(await driver.find(".test-tooltip").getText(), text);

  await driver.find(".test-park").mouseMove();
  await waitEqual(() => driver.find(".test-tooltip").isPresent(), false, 1500);

  await focus(host);
  await waitEqual(() => driver.find(".test-tooltip").isDisplayed(), true, 500);
  assert.equal(await driver.find(".test-tooltip").getText(), text);

  await blurActive();
  await waitEqual(() => driver.find(".test-tooltip").isPresent(), false, 1500);
}

async function assertNoTooltip(host: WebElement) {
  await host.mouseMove();
  await driver.sleep(400);
  assert.equal(await driver.find(".test-tooltip").isPresent(), false);

  await focus(host);
  await driver.sleep(100);
  assert.equal(await driver.find(".test-tooltip").isPresent(), false);
  assert.isNull(await host.getAttribute("aria-describedby"));

  await blurActive();
  await driver.find(".test-park").mouseMove();
}

async function focus(el: WebElement) {
  await driver.executeScript((elem: HTMLElement) => { elem.focus(); }, el);
}

async function blurActive() {
  await driver.executeScript(() => { (document.activeElement as HTMLElement | null)?.blur(); });
}

/** getText() skips visually-hidden nodes; read textContent instead. */
async function textContent(el: Promise<WebElement> | WebElement) {
  return driver.executeScript((elem: HTMLElement) => elem.textContent, await el);
}
