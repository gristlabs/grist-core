import { openFixture, server } from "test/projects/testUtils";

import { assert, driver, Key, useServer } from "mocha-webdriver";

describe("searchDropdown", function() {
  useServer(server);

  beforeEach(async function() {
    await driver.find(".test-reset").click();
  });

  before(async function() {
    await openFixture("searchDropdown");
  });

  async function open() {
    await driver.findContent("button", "Add column").click();
    await driver.wait(isOpened, 1000);
    const input = driver.find(".test-sd-search input");
    await driver.wait(() => input.hasFocus(), 1000);
  }

  function isOpened() {
    return driver.find(".grist-floating-menu").isPresent();
  }

  async function shouldPopupEventuallyBeClosed() {
    await driver.wait(
      async () => (await isOpened()) === false,
      1000,
    );
  }

  function findItem(name: string) {
    return driver.findContent("li", name);
  }

  function getLogs() {
    return driver.findAll(".test-logs", e => e.getText());
  }

  async function getOptions(count?: number) {
    const opts = await  driver.findAll(".test-sd-searchable-list-item", e => e.getText());
    return opts.slice(0, count);
  }

  async function getSelected() {
    const sel = driver.find(".test-sd-searchable-list-item[class*=-sel]");
    return (await sel.isPresent()) ? sel.getText() : "";
  }

  it("click should log item", async function() {
    await open();
    await findItem("Santa").click();
    assert.deepEqual(await getLogs(), ["click: Santa"]);
  });

  it("typing should select first match", async function() {
    await open();
    assert.equal(await driver.find(".test-sd-searchable-list-item").getText(), "Foo");
    await driver.sendKeys("Rome");
    assert.equal(await driver.find(".test-sd-searchable-list-item").getText(), "Romeo");
    assert.equal(await getSelected(), "Romeo");
  });

  it("enter should log selected", async function() {
    await open();
    await driver.sendKeys("Rome", Key.ENTER);
    assert.deepEqual(await getLogs(), ["click: Romeo"]);
  });

  it("Escape should close", async function() {
    await open();
    await driver.sendKeys(Key.ESCAPE);
    await shouldPopupEventuallyBeClosed();
  });

  it("Should support arrow navigation", async function() {
    await open();
    assert.deepEqual(await getOptions(5), ["Foo", "Bar", "Fusion", "Maya", "Santa"]);
    assert.equal(await getSelected(), "");
    await driver.sendKeys(Key.ARROW_DOWN);
    assert.equal(await getSelected(), "Foo");
    await driver.sendKeys(Key.ARROW_DOWN);
    assert.equal(await getSelected(), "Bar");
    await driver.sendKeys(Key.ARROW_UP);
    assert.equal(await getSelected(), "Foo");
    await driver.sendKeys(Key.ARROW_UP);
    assert.equal(await getSelected(), "");
  });

  it("Typing should always update search string", async function() {
    await open();
    await driver.sendKeys("Rome");
    assert.equal(await driver.find(".grist-floating-menu input").value(), "Rome");
    await driver.sendKeys(Key.ARROW_DOWN, "ZZ");
    assert.equal(await driver.find(".grist-floating-menu input").value(), "RomeZZ");
  });

  it("Should keep left and right arrows for caret movement", async function() {
    await open();
    await driver.sendKeys("Rome");
    await driver.sendKeys(Key.ARROW_LEFT, "X");
    assert.equal(await driver.find(".grist-floating-menu input").value(), "RomXe");
    await driver.sendKeys(Key.ARROW_RIGHT, "Y");
    assert.equal(await driver.find(".grist-floating-menu input").value(), "RomXeY");
  });

  it("Should support mouse selection", async function() {
    await open();
    assert.equal(await getSelected(), "");
    await findItem("Clara").mouseMove();
    assert.equal(await getSelected(), "Clara");

    // should unselect on mouse leave
    await driver.find(".test-reset").mouseMove();
    assert.equal(await getSelected(), "");
  });

  it("Should trigger action on click", async function() {
    await open();
    await findItem("Romeo").doClick();
    assert.deepEqual(await getLogs(), ["click: Romeo"]);
  });

  it("click on header shouldn't close popup", async function() {
    await open();
    await driver.sendKeys("Rome");
    await driver.find("div[style*=icon-Search]").click();
    await driver.sleep(50); // Wait a little bit before checking the state of the popup
    assert.equal(await isOpened(), true);
  });

  it("should label the menu with the generated heading id", async function() {
    await driver.findContent("button", "View as").click();
    await driver.wait(isOpened, 1000);

    const menu = driver.find(".grist-floating-menu");
    const labelledBy = await menu.getAttribute("aria-labelledby");
    assert.isOk(labelledBy);
    const title = driver.find(`#${labelledBy}`);
    assert.match(await title.getText(), /^view as$/i);
    assert.equal(await title.getAttribute("id"), labelledBy);
  });

  it("should hide groups while filtering and rank matches across groups", async function() {
    await driver.findContent("button", "View as").click();
    await driver.wait(isOpened, 1000);
    const input = driver.find(".test-sd-search input");
    await driver.wait(() => input.hasFocus(), 1000);

    assert.equal(await driver.findContent(".grist-floating-menu", /Shared users/i).isPresent(), true);
    assert.equal(await driver.findContent(".grist-floating-menu", /Example Users/i).isPresent(), true);

    await driver.sendKeys("editor");
    assert.equal(await driver.findContent(".grist-floating-menu", /Shared users/i).isPresent(), false);
    assert.equal(await driver.findContent(".grist-floating-menu", /Example Users/i).isPresent(), false);
    const ranked = await driver.findAll(".grist-floating-menu li", e => e.getText());
    assert.deepEqual(ranked.slice(0, 3), [
      "editor@example.com Viewer",
      "Editor 1 editor1@example.com Editor",
      "Editor 2 editor2@example.com Editor",
    ]);

    await driver.executeScript(`
      const input = document.querySelector(".test-sd-search input");
      input.value = "";
      input.dispatchEvent(new Event("input", { bubbles: true }));
    `);
    await driver.wait(async () =>
      driver.findContent(".grist-floating-menu", /Shared users/i).isPresent(), 1000);
    assert.equal(await driver.findContent(".grist-floating-menu", /Example Users/i).isPresent(), true);
  });
});
