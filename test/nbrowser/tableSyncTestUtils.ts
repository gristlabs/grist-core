import { Features } from "app/common/Features";
import { BasicRole } from "app/common/roles";
import * as gu from "test/nbrowser/gristUtils";
import { server } from "test/nbrowser/testUtils";
import { Cleanup } from "test/server/testCleanup";

import { assert, driver } from "mocha-webdriver";

// Turns on `importFromGrist` on the session's site. Answers a function that undoes it.
export function enableTableSyncFeature(session: gu.Session): Promise<() => Promise<void>> {
  return addFeatures(session, { importFromGrist: true });
}

/** Adds the features to the session's site. Answers a function that undoes it. */
export async function addFeatures(session: gu.Session, features: Features): Promise<() => Promise<void>> {
  const db = await server.getDatabase();
  const userId = await session.getUserId();
  const org = await db.getOrg({ userId }, session.orgDomain ?? null);
  const orgId = org.data!.id;
  let previous: Features | null = null;
  await db.updateBillingAccount(db.getPreviewerUserId(), orgId, (account) => {
    previous = account.features;
    account.features = { ...account.features, ...features };
  });
  return async () => {
    // The suite's own `after` may have closed the database by now, so open it again.
    const restoreDb = await server.getDatabase();
    try {
      await restoreDb.updateBillingAccount(restoreDb.getPreviewerUserId(), orgId, (account) => {
        account.features = previous;
      });
    } finally {
      await server.closeDatabase();
    }
  };
}

/** Opens the Raw data page of a new document, as a new user who owns it. */
export async function openRawData(cleanup: Cleanup) {
  const session = await gu.session().user("user3").login({
    freshAccount: true, showGristTour: false, showTips: true,
  });
  await loadRawData(session, await session.tempNewDoc(cleanup, "TableSyncInfo", { load: false }));
}

export async function loadRawData(session: gu.Session, docId: string) {
  await session.loadDoc(`/doc/${docId}/p/data`, { wait: false });
  await driver.findWait(".test-raw-data-list", 2000);
  await gu.waitForServer();
  await gu.dismissBehavioralPrompts();
}

/** A part of the line's text, and what the button opens. Null when there is no line or no button. */
export type WhoSeesWhat = [who: "admin" | BasicRole, line: string | null, popup: string | null];

export function testWhoSeesWhat(cleanup: Cleanup, cases: WhoSeesWhat[]) {
  const admin = gu.session().teamSite;
  const other = admin.user("user2");
  let docId: string;

  before(async function() {
    // With options, so that it logs in again after a server restart.
    await admin.login({ showTips: true });
    docId = await admin.tempNewDoc(cleanup, "TableSyncWhoSeesWhat", { load: false });
  });

  for (const [who, line, popup] of cases) {
    it(`shows the right line and popup to ${who}`, async function() {
      if (who !== "admin") {
        await admin.createHomeApi().updateDocPermissions(docId, { users: { [other.email]: who } });
      }
      await loadRawData(await (who === "admin" ? admin : other).login({ showTips: true }), docId);
      const lineSelector = "[class*=test-raw-data-sync-info-]";
      if (line === null) {
        assert.isFalse(await driver.find(lineSelector).isPresent());
      } else {
        assert.include(await driver.findWait(lineSelector, 2000).getText(), line);
      }
      assert.equal(await openPopup(), popup);
    });
  }
}

async function openPopup() {
  const button = driver.find(".test-raw-data-sync-tables");
  if (!await button.isPresent()) { return null; }
  await button.click();
  await driver.findWait(".test-raw-data-sync-tables-card, .test-raw-data-sync-tables-new", 2000);
  const card = driver.find(".test-raw-data-sync-tables-card");
  if (await card.isPresent()) {
    const actions = await card.findAll(
      ".test-raw-data-sync-card-edition, .test-notifications-ask, " +
      ".test-raw-data-sync-card-upgrade, .test-raw-data-sync-card-allow",
      el => el.getText(),
    );
    return actions.join(", ") || "card only";
  }
  const isEnabled = await driver.find('.grist-floating-menu li:not([aria-disabled="true"])').isPresent();
  return isEnabled ? "menu" : "disabled menu";
}
