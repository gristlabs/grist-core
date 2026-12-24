import { makeTestId } from "app/client/lib/domUtils";
import { lockFocusUntilRemoved } from "app/client/lib/focusUtils";
import { makeT } from "app/client/lib/localization";
import { basicButton } from "app/client/ui2018/buttons";
import { theme, vars } from "app/client/ui2018/cssVars";
import { icon } from "app/client/ui2018/icons";
import { cssLink } from "app/client/ui2018/links";
import { cssMenuElem } from "app/client/ui2018/menus";
import { unstyledButton } from "app/client/ui2018/unstyled";
import { commonUrls } from "app/common/gristUrls";
import { isOwnerOrEditor } from "app/common/roles";

import { dom, DomContents, DomElementArg, styled } from "grainjs";
import { defaultMenuOptions, IOpenController, setPopupToCreateDom } from "popweasel";

import type { GristDoc } from "app/client/components/GristDoc";
import type { DocInfo } from "app/client/models/DocPageModel";

const t = makeT("TableSyncParts");

const testId = makeTestId("test-raw-data-");

export function tableSyncButton(...args: DomElementArg[]) {
  return cssButton(
    t("Cross-document tables"),
    cssDropdownIcon("Dropdown"),
    testId("sync-tables"),
    ...args,
  );
}

/** `availability` says who has syncing, e.g. "Available in full Grist." */
export function tableSyncCardButton(
  availability: string,
  buildActions: (ctl: IOpenController) => DomContents,
  ...args: DomElementArg[]
) {
  return tableSyncButton(
    (elem) => {
      setPopupToCreateDom(elem, ctl => buildCard(ctl, availability, buildActions(ctl)),
        { ...defaultMenuOptions, placement: "bottom-end" });
    },
    ...args,
  );
}

export function tableSyncLine({ appModel }: GristDoc, buildContent: () => DomContents, ...args: DomElementArg[]) {
  return dom.maybe(use => !use(appModel.dismissedPopups).includes("tableSyncInfo"), () =>
    cssLine(
      cssLineText(buildContent()),
      cssCloseButton(
        icon("CrossSmall"),
        { "aria-label": t("Close") },
        dom.on("click", () => appModel.dismissPopup("tableSyncInfo")),
        testId("sync-info-close"),
      ),
      ...args,
    ),
  );
}

export function tableSyncNewBadge() {
  return cssNewBadge(t("New"));
}

/** False for viewers of a template, who can only edit their own copy. */
export function canEditDoc(doc: DocInfo | null): boolean {
  return isOwnerOrEditor(doc) && !doc.isReadonly;
}

function buildCard(ctl: IOpenController, availability: string, actions: DomContents) {
  return cssCard(
    lockFocusUntilRemoved(ctl),
    buildPicture(),
    cssCardText(
      cssCardTitle(cssCardTitleIcon("Sparks"), t("Keep tables in sync across documents")),
      dom("div", t("Keep a table in one document and use it in many others. Each copy is read-only and updates \
when the source changes, so everyone works from the same list.")),
      cssCardAvailability(
        availability,
        " ",
        cssLink(t("Learn more"), " ", cssLinkIcon("FieldLink"),
          { href: commonUrls.helpSyncedTables, target: "_blank" },
          testId("sync-card-learn-more")),
      ),
    ),
    actions,
    dom.onKeyDown({ Escape: () => ctl.close() }),
    testId("sync-tables-card"),
  );
}

// One table, used in two other documents.
function buildPicture() {
  return cssPicture(
    { "aria-hidden": "true" },
    cssPictureDoc(cssPictureTitle(t("HR Directory")), cssPictureTable(t("Employees")), buildPictureRows()),
    cssPictureIcon("ArrowRight"),
    cssPictureDocs(
      cssPictureDoc(
        cssPictureTitle(t("Payroll")),
        cssPictureTable(cssPictureIcon("Import"), t("Employees")),
        buildPictureRows(),
      ),
      cssPictureDoc(
        cssPictureTitle(t("Expense Tracker")),
        cssPictureTable(cssPictureIcon("Import"), t("Employees")),
      ),
    ),
  );
}

function buildPictureRows() {
  const cells = [t("Name"), t("Team"), "Ana Ruiz", t("Sales"), "Ben Ito", t("Ops"), "Cy Moss", t("HR")];
  return cssPictureGrid(cells.map(cell => cssPictureCell(cell)));
}

const cssButton = styled(basicButton, `
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
`);

const cssDropdownIcon = styled(icon, `
  flex: none;
  --icon-color: currentColor;
`);

const cssLine = styled("div", `
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 750px;
  margin-bottom: 16px;
  padding: 8px 16px;
  border: 1px solid ${theme.selectionOpaqueDarkBg};
  border-radius: 4px;
  color: ${theme.text};
  background-color: ${theme.selectionOpaqueBg};
`);

const cssLineText = styled("div", `
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
`);

const cssNewBadge = styled("span", `
  flex: none;
  padding: 0 8px;
  border-radius: 3px;
  font-size: ${vars.xsmallFontSize};
  font-weight: 600;
  line-height: 16px;
  text-transform: uppercase;
  color: ${theme.controlPrimaryFg};
  background-color: ${theme.controlPrimaryBg};
`);

const cssCloseButton = styled(unstyledButton, `
  flex: none;
  margin-left: auto;
  padding: 4px;
  border-radius: 4px;
  cursor: pointer;
  --icon-color: ${theme.lightText};

  &:hover {
    background-color: ${theme.hover};
  }
`);

const cssCard = styled(cssMenuElem, `
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 400px;
  max-width: calc(100vw - 16px);
  padding: 16px 24px 24px;
  line-height: 20px;
  color: ${theme.text};
  outline: none;
`);

const cssCardText = styled("div", `
  display: flex;
  flex-direction: column;
  gap: 8px;
`);

const cssCardTitle = styled("div", `
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
`);

const cssCardTitleIcon = styled(icon, `
  flex: none;
  --icon-color: ${theme.controlFg};
`);

const cssCardAvailability = styled("div", `
  color: ${theme.lightText};
`);

const cssLinkIcon = styled(icon, `
  width: 12px;
  height: 12px;
`);

const cssPicture = styled("div", `
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 16px;
  border-radius: 4px;
  background-color: ${theme.selectionOpaqueBg};
`);

const cssPictureDocs = styled("div", `
  display: flex;
  flex-direction: column;
  gap: 8px;
`);

const cssPictureDoc = styled("div", `
  width: 128px;
  padding: 4px 8px 8px;
  border: 1px solid ${theme.tableBodyBorder};
  border-radius: 3px;
  font-size: 10px;
  line-height: 16px;
  background-color: ${theme.mainPanelBg};
`);

const cssPictureTitle = styled("div", `
  font-weight: 600;
`);

const cssPictureTable = styled("div", `
  display: flex;
  align-items: center;
  gap: 4px;
  color: ${theme.lightText};
`);

const cssPictureIcon = styled(icon, `
  flex: none;
  --icon-color: ${theme.controlFg};
`);

const cssPictureGrid = styled("div", `
  display: grid;
  grid-template-columns: 1fr 1fr;
  border-top: 1px solid ${theme.tableBodyBorder};
  border-left: 1px solid ${theme.tableBodyBorder};
`);

const cssPictureCell = styled("div", `
  padding: 0 4px;
  border-right: 1px solid ${theme.tableBodyBorder};
  border-bottom: 1px solid ${theme.tableBodyBorder};
  font-size: 8px;
  line-height: 12px;
`);
