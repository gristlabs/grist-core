/**
 * Utilities that simplify writing browser tests against Grist, which
 * have only mocha-webdriver as a code dependency. Separated out to
 * make easier to borrow for grist-widget repo.
 *
 * If you are seeing this code outside the grist-core repo, please don't
 * edit it, it is just a copy and local changes will prevent updating it
 * easily.
 */

import { CommandName } from "app/client/components/commandList";
import { DocAction, UserAction } from "app/common/DocActions";

import escapeRegExp from "lodash/escapeRegExp";
import { error, WebDriver, WebElement, WebElementCondition, WebElementPromise } from "mocha-webdriver";

type SectionTypes = "Table" | "Card" | "Card List" | "Chart" | "Custom" | "Form";

// it is sometimes useful in debugging to turn off automatic cleanup of docs and workspaces.
export const noCleanup = Boolean(process.env.NO_CLEANUP);

/** Selector for visually-hidden a11y label nodes that should be ignored in visible-text helpers. */
export const visuallyHiddenSelector = ".test-vh-text";

export class GristWebDriverUtils {
  public constructor(public driver: WebDriver) {
  }

  public isSidePanelOpen(which: "right" | "left"): Promise<boolean> {
    return this.driver.find(`.test-${which}-panel`).matches("[class*=-open]");
  }

  /**
   * Waits for all pending comm requests from the client to the doc worker to complete. This taps into
   * Grist's communication object in the browser to get the count of pending requests.
   *
   * Simply call this after some request has been made, and when it resolves, you know that request
   * has been processed.
   * @param optTimeout: Timeout in ms, defaults to 5000.
   */
  public async waitForServer(optTimeout: number = 5000) {
    await this.driver.wait(() => this.driver.executeScript(
      "return window.gristApp && (!window.gristApp.comm || !window.gristApp.comm.hasActiveRequests())" +
      " && window.gristApp.testNumPendingApiRequests() === 0",
    )
      // The catch is in case executeScript() fails. This is rare but happens occasionally when
      // browser is busy (e.g. sorting) and doesn't respond quickly enough. The timeout selenium
      // allows for a response is short (and I see no place to configure it); by catching, we'll
      // let the call fail until our intended timeout expires.
      .catch((e) => { console.log("Ignoring executeScript error", String(e)); }),
    optTimeout,
    "Timed out waiting for server requests to complete",
    );
  }

  public async waitForSidePanel(which: "left" | "right", state: "expanded" | "collapsed") {
    // This part is fragile, makes tests flaky and should be replaced.
    await this.driver.findWait(`.test-${which}-panel[data-fully-${state}]`, 5000);
  }

  /*
   * Toggles (opens or closes) the right or left panel and wait for the transition to complete. An optional
   * argument can specify the desired state.
   */
  public async toggleSidePanel(which: "right" | "left", goal: "open" | "close" | "toggle" = "toggle") {
    const isOpen = await this.isSidePanelOpen(which);
    if ((goal === "open" && isOpen) || (goal === "close" && !isOpen)) {
      return;
    }

    // Adds '-ns' when narrow screen
    const suffix = (await this.getWindowDimensions()).width < 768 ? "-ns" : "";

    // click the opener and wait for the duration of the transition
    await this.driver.find(`.test-${which}-opener${suffix}`).doClick();
    const newState = isOpen ? "collapsed" : "expanded";
    await this.waitForSidePanel(which, newState);
  }

  /**
   * Gets browser window dimensions.
   */
  public async getWindowDimensions(): Promise<WindowDimensions> {
    const { width, height } = await this.driver.manage().window().getRect();
    return { width, height };
  }

  /**
   * Sets browser window dimensions.
   */
  public setWindowDimensions(width: number, height: number) {
    return this.driver.manage().window().setRect({ width, height });
  }

  // Add a new widget to the current page using the 'Add New' menu.
  public async addNewSection(
    typeRe: RegExp | SectionTypes, tableRe: RegExp | string, options?: PageWidgetPickerOptions,
  ) {
    // Click the 'Add widget to page' entry in the 'Add New' menu
    await this.driver.findWait(".test-dp-add-new", 2000).doClick();
    await this.driver.findWait(".test-dp-add-widget-to-page", 500).doClick();

    // add widget
    await this.selectWidget(typeRe, tableRe, options);
  }

  // Select type and table that matches respectively typeRe and tableRe and save. The widget picker
  // must be already opened when calling this function.
  public async selectWidget(
    typeRe: RegExp | string,
    tableRe: RegExp | string = "",
    options: PageWidgetPickerOptions = {},
  ) {
    const { customWidget, dismissTips, dontAdd, selectBy, summarize, tableName } = options;
    const driver = this.driver;
    if (dismissTips) { await this.dismissBehavioralPrompts(); }

    // select right type
    await driver.findContentWait(".test-wselect-type", typeRe, 500).doClick();

    if (dismissTips) { await this.dismissBehavioralPrompts(); }

    if (tableRe) {
      const tableEl = driver.findContentWait(".test-wselect-table", tableRe, 100);

      // unselect all selected columns
      for (const col of (await driver.findAll(".test-wselect-column[class*=-selected]"))) {
        await col.click();
      }

      // let's select table
      await tableEl.click();

      if (dismissTips) { await this.dismissBehavioralPrompts(); }

      const pivotEl = tableEl.find(".test-wselect-pivot");
      if (await pivotEl.isPresent()) {
        await this.toggleSelectable(pivotEl, Boolean(summarize));
      }

      if (summarize) {
        for (const columnEl of await driver.findAll(".test-wselect-column")) {
          const label = await columnEl.getText();
          // TODO: Matching cols with regexp calls for trouble and adds no value. I think function should be
          // rewritten using string matching only.
          const goal = Boolean(summarize.find(r => label.match(r)));
          await this.toggleSelectable(columnEl, goal);
        }
      }

      if (selectBy) {
        // select link
        await driver.findWait(".test-wselect-selectby", 100).doClick();
        await driver.findContentWait(".test-wselect-selectby option", selectBy, 100).doClick();
      }
    }

    if (dontAdd) { return; }

    // add the widget
    await driver.find(".test-wselect-addBtn").doClick();

    // if we selected a new table, there will be a popup for a name
    const prompts = await driver.findAll(".test-modal-prompt");
    const prompt = prompts[0];
    if (prompt) {
      if (tableName) {
        await this.waitAppFocus(false);
        await prompt.doClear();
        await prompt.click();
        await prompt.sendKeys(tableName);
      }
      await driver.find(".test-modal-confirm").click();
    }

    if (customWidget) {
      await this.waitForServer();
      await driver.findContent(".test-custom-widget-gallery-widget-name", customWidget).click();
      await driver.find(".test-custom-widget-gallery-save").click();
    }

    await this.waitForServer();
  }

  /**
   * Dismisses all behavioral prompts that are present.
   */
  public async dismissBehavioralPrompts() {
    let i = 0;
    const max = 10;

    // Keep dismissing prompts until there are no more, up to a maximum of 10 times.
    while (i < max && await this.driver.find(".test-behavioral-prompt").isPresent()) {
      try {
        await this.driver.findWait(".test-behavioral-prompt-dismiss", 100).click();
      } catch (e) {
        if (await this.driver.find(".test-behavioral-prompt").isPresent()) {
          throw e;
        }
        break;
      }
      await this.waitForServer();
      i += 1;
    }
  }

  /**
   * Toggle elem if not selected. Expects elem to be clickable and to have a class ending with
   * -selected when selected.
   */
  public async toggleSelectable(elem: WebElement, goal: boolean) {
    const isSelected = await elem.matches("[class*=-selected]");
    if (goal !== isSelected) {
      await elem.click();
    }
  }

  public async waitToPass(check: () => Promise<void>, timeMs: number = 4000) {
    try {
      let delay: number = 10;
      await this.driver.wait(async () => {
        try {
          await check();
        } catch (e) {
          // Throttle operations a little bit.
          await this.driver.sleep(delay);
          if (delay < 50) { delay += 10; }
          return false;
        }
        return true;
      }, timeMs);
    } catch (e) {
      await check();
    }
  }

  /**
   * Refresh browser and dismiss alert that is shown (for refreshing during edits).
   */
  public async refreshDismiss({ ignore } = { ignore: false }) {
    await this.driver.navigate().refresh();
    await this.acceptAlert({ ignore });
    await this.waitForDocToLoad();
  }

  /**
   * Accepts an alert.
   */
  public async acceptAlert({ ignore } = { ignore: false }) {
    try {
      await (await this.driver.switchTo().alert()).accept();
    } catch (e) {
      if (!ignore) {
        throw new Error(`Failed to accept alert: ${String(e)}`);
      }
      // If we are ignoring the alert, just log the error.
      console.warn(`Ignoring alert accept error: ${String(e)}`);
    }
  }

  /**
   * Returns whether an alert is shown.
   */
  public async isAlertShown() {
    try {
      await this.driver.switchTo().alert();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Wait for the doc to be loaded, to the point of finishing fetch for the data on the current
   * page. If you navigate from a doc page, use e.g. waitForUrl() before waitForDocToLoad() to
   * ensure you are checking the new page and not the old.
   */
  public async waitForDocToLoad(timeoutMs: number = 10000): Promise<void> {
    await this.driver.findWait(".viewsection_title", timeoutMs);
    await this.waitForServer();
  }

  public async reloadDoc(opt: { skipAlert?: boolean } = {}) {
    await this.driver.navigate().refresh();
    if (opt.skipAlert && await this.isAlertShown()) { await this.acceptAlert(); }
    await this.waitForDocToLoad();
  }

  /**
   * Goes back in browser history and waits for a live app. Going back to a separately loaded page
   * restores it from the browser's cache with its app already disposed, and the page then reloads
   * itself (see onpageshow in app.js). back() can return before the reload.
   */
  public async goBack(opt: { skipAlert?: boolean } = {}) {
    // A back step within the same page load fires popstate on this window, even when the URL
    // doesn't change. Otherwise the window is replaced, and the new one has no marker for this
    // call (a page restored from the cache may have a stale one, and must reload to pass).
    const token = String(Math.random());
    await this.driver.executeScript((tok: string) => {
      const marker = (window as any).testGoBack = { token: tok, done: false };
      window.addEventListener("popstate", () => { marker.done = true; }, { once: true });
    }, token);
    await this.driver.navigate().back();
    if (opt.skipAlert && await this.isAlertShown()) { await this.acceptAlert(); }
    await this.driver.wait(() => this.driver.executeScript((tok: string) => {
      const marker = (window as any).testGoBack;
      const app = (window as any).gristApp;
      const moved = marker ? (marker.token === tok && marker.done) : true;
      // Pages other than the main app (e.g. forms) have a plain gristApp that is never disposed.
      return moved && Boolean(app) && !app.isDisposed?.();
    }, token).catch(() => false), 5000, "waiting for a live app after going back");
  }

  /**
   * Sends UserActions using client api from the browser.
   */
  public async sendActions(actions: (DocAction | UserAction)[], optTimeout: number = 5000) {
    // Make quick test that we have a list of actions not just a single action, by checking
    // if the first element is an array.
    if (actions.length && !Array.isArray(actions[0])) {
      throw new Error("actions argument should be a list of actions, not a single action");
    }

    // The browser outlives a test file, so put the script timeout back for whatever runs next.
    const timeouts = await this.driver.manage().getTimeouts();
    await this.driver.manage().setTimeouts({ script: optTimeout });
    let result: unknown;
    try {
      result = await this.driver.executeAsyncScript(`
        const done = arguments[arguments.length - 1];
        const prom = gristDocPageModel.gristDoc.get().docModel.docData.sendActions(${JSON.stringify(actions)});
        prom.then(() => done(null));
        prom.catch((err) => done(String(err?.message || err)));
      `);
    } finally {
      await this.driver.manage().setTimeouts(timeouts);
    }
    if (result) {
      throw new Error(result as string);
    }
    await this.waitForServer();
  }

  /**
   * Runs a Grist command in the browser window.
   */
  public async sendCommand(name: CommandName, argument: any = null) {
    await this.driver.executeAsyncScript((name: any, argument: any, done: any) => {
      const result = (window as any).gristApp.allCommands[name].run(argument);
      if (result?.finally) {
        result.finally(done);
      } else {
        done();
      }
    }, name, argument);
    await this.waitForServer();
  }

  public async openAccountMenu() {
    await this.driver.findWait(".test-dm-account", 2000).click();
    // Since the AccountWidget loads orgs and the user data asynchronously, the menu
    // can expand itself causing the click to land on a wrong button.
    await this.waitForServer();
    await this.driver.findWait(".test-site-switcher-org", 2000);
    await this.driver.sleep(250);  // There's still some jitter (scroll-bar? other user accounts?)
  }

  public async openProfileSettingsPage(): Promise<ProfileSettingsPage> {
    await this.openAccountMenu();
    await this.driver.find(".grist-floating-menu .test-dm-account-settings").click();
    // close alert if it is shown
    if (await this.isAlertShown()) {
      await this.acceptAlert();
    }
    await this.driver.findWait(".test-account-page-login-method", 5000);
    await this.waitForServer();
    return new ProfileSettingsPage(this);
  }

  /**
   * Click the Undo button and wait for server. If optCount is given, click Undo that many times.
   */
  public async undo(optCount: number = 1, optTimeout?: number) {
    await this.waitForServer(optTimeout);
    for (let i = 0; i < optCount; ++i) {
      await this.driver.find(".test-undo").doClick();
      await this.waitForServer(optTimeout);
    }
  }

  /**
   * Changes browser window dimensions for the duration of a test suite.
   */
  public resizeWindowForSuite(width: number, height: number) {
    let oldDimensions: WindowDimensions;
    before(async () => {
      oldDimensions = await this.getWindowDimensions();
      await this.setWindowDimensions(width, height);
    });
    after(async () => {
      await this.setWindowDimensions(oldDimensions.width, oldDimensions.height);
    });
  }

  /**
   * Changes browser window dimensions to FullHd for a test suite.
   */
  public bigScreen(size: "big" | "medium" = "medium") {
    // Note that the default (small) is 1024x640.
    if (size === "medium") {
      this.resizeWindowForSuite(1440, 900);
    } else {
      this.resizeWindowForSuite(1920, 1080);
    }
  }

  /**
   * Shrinks browser window dimensions to trigger mobile mode for a test suite.
   */
  public narrowScreen() {
    this.resizeWindowForSuite(400, 750);
  }

  /**
 * Returns visible cells of the GridView from a single column and one or more rows. Options may be
 * given as arguments directly, or as an object.
 * - col: column name, or 0-based column index
 * - rowNums: array of 1-based row numbers, as visible in the row headers on the left of the grid.
 * - section: optional name of the section to use; will use active section if omitted.
 *
 * If given by an object, then an array of columns is also supported. In this case, the return
 * value is still a single array, listing all values from the first row, then the second, etc.
 *
 * Returns cell text by default. Mapper may be `identity` to return the cell objects.
 */
  public async getVisibleGridCells(col: number | string, rows: number[], section?: string): Promise<string[]>;
  public async getVisibleGridCells<T = string>(options: IColSelect<T> | IColsSelect<T>): Promise<T[]>;
  public async getVisibleGridCells<T>(
    colOrOptions: number | string | IColSelect<T> | IColsSelect<T>, _rowNums?: number[], _section?: string,
  ): Promise<T[]> {
    const { cols, rowNums, section, mapper }: IColsSelect<any> =
      typeof colOrOptions !== "object" ? { cols: [colOrOptions], rowNums: _rowNums!, section: _section } :
        "cols" in colOrOptions ? colOrOptions :
          { ...colOrOptions, cols: [colOrOptions.col] };

    if (rowNums.includes(0)) {
      // Row-numbers should be what the users sees: 0 is a mistake, so fail with a helpful message.
      throw new Error("rowNum must not be 0");
    }

    const sectionElem = section ? await this.getSection(section) : await this.driver.findWait(".active_section", 4000);
    // Match the visible title only: description info buttons add visually-hidden "Info" text
    // inside .column_name, which would break exactMatch on the header as a whole.
    const colIndexes = await Promise.all(cols.map(async col => typeof col === "number" ? col :
      await sectionElem.findContentWait(".column_name .test-column-title-text", this.exactMatch(col), 1000)
        .findClosest(".column_name").index()));

    // Take each cell from the row that shows its number. Reading the row numbers and the cells in
    // separate passes, and lining the two up by position, gives a cell from a layout that is gone
    // when the section is rebuilt in between. Wait out any pending scroll to the cursor first.
    const findCells = () => this.driver.executeScript<(WebElement | null)[] | false>(
      (elem: HTMLElement, wanted: number[], nthChildren: number[]) => {
        if ((window as any).gristApp?.testNumPendingScrolls?.()) { return false; }
        return wanted.flatMap((rowNum) => {
          const row = Array.from(elem.querySelectorAll(".gridview_row")).find(r =>
            parseInt(r.querySelector<HTMLElement>(".gridview_data_row_num")?.innerText ?? "", 10) === rowNum);
          return nthChildren.map(nth =>
            row?.querySelector(`.record:not(.column_names) .field:nth-child(${nth})`) ?? null);
        });
      }, sectionElem, rowNums, colIndexes.map(i => i + 1));
    const cells = await this.driver.wait(findCells, 2000, "Timed out waiting for the grid to scroll") as
      (WebElement | null)[];

    // A row number that is not on screen has no cell, and read as undefined before this too.
    const read = mapper ?? ((el: WebElement) => el.getText());
    return Promise.all(cells.map(async cell => cell === null ? undefined : await read(cell))) as Promise<T[]>;
  }

  /**
   * Returns a visible GridView cell. Options may be given as arguments directly, or as an object.
   * - col: column name, or 0-based column index
   * - rowNum: 1-based row numbers, as visible in the row headers on the left of the grid.
   * - section: optional name of the section to use; will use active section if omitted.
   */
  public getCell(col: number | string, rowNum: number, section?: string): WebElementPromise;
  public getCell(options: ICellSelect): WebElementPromise;
  public getCell(colOrOptions: number | string | ICellSelect, rowNum?: number, section?: string): WebElementPromise {
    const mapper = async (el: WebElement) => el;
    const options: IColSelect<WebElement> = (typeof colOrOptions === "object" ?
      { col: colOrOptions.col, rowNums: [colOrOptions.rowNum], section: colOrOptions.section, mapper } :
      { col: colOrOptions, rowNums: [rowNum!], section, mapper });
    return new WebElementPromise(this.driver, this.getVisibleGridCells(options).then((elems) => {
      if (!elems[0]) {
        throw new error.NoSuchElementError(`Row ${options.rowNums[0]} is not rendered in the grid`);
      }
      return elems[0];
    }));
  }

  /** Waits for the app's hidden clipboard element to hold the focus, or to have given it up. */
  public async waitAppFocus(yesNo: boolean = true): Promise<void> {
    await this.driver.wait(async () => (await this.driver.find(".copypaste").hasFocus()) === yesNo, 5000);
  }

  public waitCellFocus(cell: WebElement | WebElementPromise, timeout: number = 1000) {
    return cell.findWait(".has_cursor", timeout);
  }

  /**
   * Same as calling WebElement.getText(), but omits nodes matching visuallyHiddenSelector.
   *
   * Implementation is made that way so that the result matches getText() as much as we can,
   * for example to keep linebreaks returning "\n".
   */
  public async getVisibleText(element: WebElement): Promise<string> {
    await this.driver.executeScript(`
      const el = arguments[0];
      if (!el || typeof el.querySelectorAll !== "function") { return; }
      const nodes = [...el.querySelectorAll(arguments[1])];
      for (const node of nodes) {
        node.__gristPrevDisplay = node.style.display;
        node.style.display = 'none';
      }
      el.__gristVhNodes = nodes;
    `, element, visuallyHiddenSelector);
    try {
      return await element.getText();
    } finally {
      await this.driver.executeScript(`
        const el = arguments[0];
        if (!el || !el.__gristVhNodes) { return; }
        for (const node of el.__gristVhNodes) {
          node.style.display = node.__gristPrevDisplay;
          delete node.__gristPrevDisplay;
        }
        delete el.__gristVhNodes;
      `, element);
    }
  }

  /**
   * Like mocha-webdriver's findContent, but ignores visually-hidden nodes.
   * `content` may be a plain string (substring match) or a RegExp.
   */
  public findVisibleContent(selector: string, content: RegExp | string): WebElementPromise {
    return new WebElementPromise(this.driver, (async () => {
      const elem = await this._findVisibleContentIfPresent(selector, content);
      if (!elem) {
        throw new error.NoSuchElementError(`No elements match ${selector} and ${content}`);
      }
      return elem;
    })());
  }

  /**
   * Like mocha-webdriver's findContentWait, but ignores visually-hidden nodes.
   */
  public findVisibleContentWait(
    selector: string,
    content: RegExp | string,
    timeoutMSec: number,
    message?: string,
  ): WebElementPromise {
    const condition = new WebElementCondition(
      `for element matching ${selector} and ${content}`,
      // Cast matches mocha-webdriver's makeWebElementCondition hack for selenium's typings.
      () => this._findVisibleContentIfPresent(selector, content) as any,
    );
    return this.driver.wait(condition, timeoutMSec, message);
  }

  /**
   * Returns a WebElementPromise for the .viewsection_content element for the section which contains
   * the given text (case insensitive) content.
   */
  public getSection(sectionOrTitle: string | WebElement): WebElement | WebElementPromise {
    if (typeof sectionOrTitle !== "string") { return sectionOrTitle; }
    // Titles may include a description info button with visually-hidden "Info" text.
    return this.findVisibleContent(
      `.test-viewsection-title`,
      this.exactMatch(sectionOrTitle, "i"),
    ).findClosest(".viewsection_content");
  }

  /**
   * Helper for exact string matches using interfaces that expect a RegExp. E.g.
   *    driver.findContent('.selector', exactMatch("Foo"))
   *
   * TODO It would be nice if mocha-webdriver allowed exact string match in findContent() (it now
   * supports a substring match, but we still need a helper for an exact match).
   */
  public exactMatch(value: string, flags?: string): RegExp {
    return new RegExp(`^${escapeRegExp(value)}$`, flags);
  }

  /**
   * Click into a section without disrupting cursor positions.
   */
  public async selectSectionByTitle(title: string | RegExp) {
    try {
      if (typeof title === "string") {
        title = this.exactMatch(title, "i");
      }
      // .test-viewsection is a special 1px width element added for tests only.
      // Use findVisibleContent so description info buttons' hidden "Info" text is ignored.
      await this.findVisibleContent(`.test-viewsection-title`, title).find(".test-viewsection-blank").click();
    } catch (e) {
      // We might be in mobile view.
      await this.findVisibleContent(`.test-viewsection-title`, title).findClosest(".view_leaf").click();
    }
  }

  /**
   * Click into a section without disrupting cursor positions.
   */
  public async selectSectionByIndex(index: number) {
    const sections = await this.driver.findAll(".test-viewsection-title");
    const section = sections.at(-1);
    if (section === undefined) {
      throw new Error(`No view section at index ${index}`);
    }
    try {
      // .test-viewsection is a special 1px width element added for tests only.
      await section.find(".test-viewsection-blank").click();
    } catch (e) {
      // We might be in mobile view.
      await section.findClosest(".view_leaf").click();
    }
  }

  private async _findVisibleContentIfPresent(
    selector: string,
    content: RegExp | string,
  ): Promise<WebElement | null> {
    const contentRE = typeof content === "string" ?
      new RegExp(content.replace(/[-/\\^$*+?.()|[\]{}]/g, "\\$&")) :
      content;
    return await this.driver.executeScript<WebElement | null>(() => {
      const sel = arguments[0] as string;
      const contentRE = new RegExp(arguments[1].source, arguments[1].flags);
      const vhSel = arguments[2] as string;
      const elements = [...document.querySelectorAll(sel)];
      return elements.find((el) => {
        const clone = el.cloneNode(true) as HTMLElement;
        clone.querySelectorAll(vhSel).forEach(vh => vh.remove());
        return contentRE.test(clone.innerText);
      }) ?? null;
    }, selector, { source: contentRE.source, flags: contentRE.flags }, visuallyHiddenSelector);
  }
}

export interface WindowDimensions {
  width: number;
  height: number;
}

export interface PageWidgetPickerOptions {
  tableName?: string;
  /** Optional pattern of SELECT BY option to pick. */
  selectBy?: RegExp | string;
  /** Optional list of patterns to match Group By columns. */
  summarize?: (RegExp | string)[];
  /** If true, configure the widget selection without actually adding to the page. */
  dontAdd?: boolean;
  /** If true, dismiss any tooltips that are shown. */
  dismissTips?: boolean;
  /** Optional pattern of custom widget name to select in the gallery. */
  customWidget?: RegExp | string;
}

export class ProfileSettingsPage {
  private _driver: WebDriver;
  private _gu: GristWebDriverUtils;

  constructor(gu: GristWebDriverUtils) {
    this._gu = gu;
    this._driver = gu.driver;
  }

  public async setLanguage(language: string) {
    await this._driver.findWait(".test-account-page-language .test-select-open", 100).click();
    await this._driver.findContentWait(".test-select-menu li", language, 100).click();
    await this._gu.waitForServer();
  }
}

export interface IColsSelect<T = WebElement> {
  cols: (number | string)[];
  rowNums: number[];
  section?: string | WebElement;
  mapper?: (e: WebElement) => Promise<T>;
}

export interface IColSelect<T = WebElement> {
  col: number | string;
  rowNums: number[];
  section?: string | WebElement;
  mapper?: (e: WebElement) => Promise<T>;
}

export interface ICellSelect {
  col: number | string;
  rowNum: number;
  section?: string | WebElement;
}
