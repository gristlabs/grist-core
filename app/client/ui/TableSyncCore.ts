import { makeTestId } from "app/client/lib/domUtils";
import { makeT } from "app/client/lib/localization";
import { getHomeUrl } from "app/client/models/AppModel";
import { urlState } from "app/client/models/gristUrlState";
import { buildAskTheAdmin } from "app/client/ui/AskTheAdmin";
import { getGristImportStatus } from "app/client/ui/FeatureStatus";
import { cssPill } from "app/client/ui/LeftPanelCommon";
import { computeSetupSteps, SetupStep } from "app/client/ui/SetupSteps";
import { tableSyncCardButton, tableSyncLine } from "app/client/ui/TableSyncParts";
import { primaryButtonLink } from "app/client/ui2018/buttons";
import { cssLink } from "app/client/ui2018/links";
import { commonUrls } from "app/common/gristUrls";
import { isOwnerOrEditor } from "app/common/roles";
import { SetupRequestsSummary } from "app/common/SetupRequests";
import { SetupRequestsAPIImpl } from "app/common/SetupRequestsAPI";

import { dom, DomContents, IDisposableOwner, Observable, styled } from "grainjs";

import type { GristDoc } from "app/client/components/GristDoc";

const t = makeT("TableSyncCore");

const testId = makeTestId("test-raw-data-");

export function buildSyncTablesButton(gristDoc: GristDoc): DomContents {
  if (getGristImportStatus() === "hidden") { return null; }
  return tableSyncCardButton(t("Available in full Grist."), () => buildCardAction(gristDoc),
    testId("sync-button-community"));
}

export function buildTableSyncInfo(gristDoc: GristDoc): DomContents {
  if (getGristImportStatus() === "hidden") { return null; }
  return tableSyncLine(gristDoc, () => [
    cssEnterprisePill(t("Enterprise")),
    dom("span", t("Sync tables between documents with full Grist.")),
    buildNextStep(gristDoc),
  ], testId("sync-info-community"));
}

function buildNextStep(gristDoc: GristDoc): DomContents {
  const fullGrist = getFullGristStep(gristDoc);
  if (gristDoc.appModel.isInstallAdmin()) {
    return cssLink(fullGrist.label, { href: getEditionUrl(fullGrist), target: "_blank" }, testId("sync-info-edition"));
  }
  if (canAskTheAdmin(gristDoc)) {
    return cssAsk(dom.create(buildAskTheAdminForTableSync, fullGrist));
  }
  return cssLink(t("Learn more"), { href: commonUrls.helpSyncedTables, target: "_blank" },
    testId("sync-info-learn-more"));
}

function buildCardAction(gristDoc: GristDoc): DomContents {
  const fullGrist = getFullGristStep(gristDoc);
  if (gristDoc.appModel.isInstallAdmin()) {
    return cssCardButton(fullGrist.label, { href: getEditionUrl(fullGrist), target: "_blank" },
      testId("sync-card-edition"));
  }
  if (canAskTheAdmin(gristDoc)) {
    return dom.create(buildAskTheAdminForTableSync, fullGrist);
  }
  return null;
}

function getFullGristStep({ appModel }: GristDoc): SetupStep {
  return computeSetupSteps(appModel).find(step => step.id === "full-grist")!;
}

function getEditionUrl(fullGrist: SetupStep) {
  return urlState().makeUrl({ adminPanel: "admin" }) + "#" + fullGrist.adminItem;
}

function canAskTheAdmin({ appModel, docPageModel }: GristDoc) {
  return Boolean(appModel.currentValidUser) && isOwnerOrEditor(docPageModel.currentDoc.get());
}

// Shared by the line and the card, so that asking in one updates the other.
const summary = Observable.create<SetupRequestsSummary | null>(null, null);

function buildAskTheAdminForTableSync(owner: IDisposableOwner, step: SetupStep) {
  const requestsApi = new SetupRequestsAPIImpl(getHomeUrl());
  requestsApi.getSummary()
    .then(s => summary.set(s))
    .catch(() => {});
  return buildAskTheAdmin(owner, step, ["tableSync"], summary, requestsApi);
}

const cssEnterprisePill = styled(cssPill, `
  margin: 0;
`);

const cssAsk = styled("div", `
  margin-top: -4px;
`);

const cssCardButton = styled(primaryButtonLink, `
  align-self: flex-start;
`);
