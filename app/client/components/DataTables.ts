import * as commands from "app/client/components/commands";
import { GristDoc } from "app/client/components/GristDoc";
import { copyToClipboard } from "app/client/lib/clipboardUtils";
import { ariaDisabled, makeTestId } from "app/client/lib/domUtils";
import { makeT } from "app/client/lib/localization";
import { setTestState } from "app/client/lib/testState";
import { TableRec } from "app/client/models/DocModel";
import { docListHeader, docMenuTrigger } from "app/client/ui/DocMenuCss";
import { duplicateTable, DuplicateTableResponse } from "app/client/ui/DuplicateTable";
import { isGristImportAvailable } from "app/client/ui/FeatureStatus";
import { cssAllowed, cssAllowedIcon, cssSyncCell, cssSyncLabel, cssSyncText } from "app/client/ui/TableSyncCss";
import { buildSyncTablesButton, buildSyncTargetBadge, buildSyncTargetMenuItems } from "app/client/ui/TableSyncDest";
import { showTransientTooltip } from "app/client/ui/tooltips";
import { buildLockedTableIcon, buildTableName } from "app/client/ui/WidgetTitle";
import { clarifyingLabel, iconLabel } from "app/client/ui2018/a11yLabels";
import * as css from "app/client/ui2018/cssVars";
import { icon } from "app/client/ui2018/icons";
import { loadingDots } from "app/client/ui2018/loaders";
import { menu, menuDivider, menuIcon, menuItem, menuItemAsync, menuText } from "app/client/ui2018/menus";
import { confirmModal } from "app/client/ui2018/modals";
import { unstyledButton, unstyledUl } from "app/client/ui2018/unstyled";
import { visuallyHiddenStyles } from "app/client/ui2018/visuallyHidden";

import { Computed, Disposable, dom, fromKo, observable, Observable, styled } from "grainjs";
import * as weasel from "popweasel";

const testId = makeTestId("test-raw-data-");

const t = makeT("DataTables");

export class DataTables extends Disposable {
  private _tables: Observable<TableRec[]>;

  private readonly _rowCount = Computed.create(
    this, this._gristDoc.docPageModel.currentDocUsage, (_use, usage) => {
      return usage?.rowCount;
    },
  );

  // TODO: Update this whenever the rest of the UI is internationalized.
  private readonly _rowCountFormatter = new Intl.NumberFormat("en-US");

  // The sync column is only shown when some table allows syncing or is synced.
  private _hasSyncColumn = Computed.create(this, use =>
    use(this._gristDoc.docModel.rawDataTables.getObservable()).some(table =>
      Boolean(use(table.allowSyncing) || use(table.isSynced)),
    ),
  );

  constructor(private _gristDoc: GristDoc) {
    super();
    this._tables = Computed.create(this, (use) => {
      const dataTables = use(_gristDoc.docModel.rawDataTables.getObservable());
      const summaryTables = use(_gristDoc.docModel.rawSummaryTables.getObservable());
      // Remove tables that we don't have access to. ACL will remove tableId from those tables.
      return [...dataTables, ...summaryTables].filter(table => Boolean(use(table.tableId)));
    });
  }

  public buildDom() {
    return container(
      cssTableList(
        /** *************  List section **********/
        testId("list"),
        cssHeaderRow(
          cssHeader(t("Raw Data Tables")),
          buildSyncTablesButton(this._gristDoc),
        ),
        cssList(
          dom.forEach(this._tables, (tableRec) => {
            const isEditingName = observable(false);
            return cssTable(
              dom.autoDispose(isEditingName),
              testId("table"),
              cssTableIcon(
                dom.domComputed(use => cssTableTypeIcon(
                  use(tableRec.summarySourceTable) !== 0 ? "PivotLight" : "TypeTable",
                  testId(`table-id-${use(tableRec.tableId)}`),
                )),
              ),
              cssTableNameAndId(
                cssTitleRow(cssTableTitle(this._tableTitle(tableRec, isEditingName), testId("table-title"))),
                cssDetailsRow(
                  cssTableIdWrapper(cssHoverWrapper(
                    cssUpperCase("Table ID: "),
                    cssTableId(
                      testId("table-id"),
                      dom.text(tableRec.tableId),
                    ),
                    clarifyingLabel(t("Click to copy"), { instantTooltip: true }),
                    dom.on("click", async (e, d) => {
                      e.stopImmediatePropagation();
                      e.preventDefault();
                      showTransientTooltip(d, t("Table ID copied to clipboard"), {
                        key: "copy-table-id",
                      });
                      await copyToClipboard(tableRec.tableId.peek());
                      setTestState({ clipboard: tableRec.tableId.peek() });
                    }),
                  )),
                ),
              ),
              dom.maybe(this._hasSyncColumn, () => this._syncCell(tableRec)),
              this._tableRows(tableRec),
              cssTableButtons(
                cssRecordCardButton(
                  { type: "button" },
                  icon("TypeCard"),
                  dom.on("click", (ev) => {
                    ev.stopPropagation();
                    ev.preventDefault();
                    if (!tableRec.recordCardViewSection().disabled()) {
                      this._editRecordCard(tableRec);
                    }
                  }),
                  iconLabel(
                    use => use(use(tableRec.recordCardViewSection).disabled) ?
                      t("Record Card Disabled") :
                      t("Edit record card - {{- tableName }}", { tableName: use(tableRec.tableNameDef) }),
                    { tooltipText: use => use(use(tableRec.recordCardViewSection).disabled) ?
                      t("Record Card Disabled") :
                      t("Edit record card") },
                  ),
                  dom.hide(this._gristDoc.isReadonly),
                  // Make the button invisible to maintain consistent alignment with non-summary tables.
                  dom.style("visibility", u => u(tableRec.summarySourceTable) === 0 ? "visible" : "hidden"),
                  cssRecordCardButton.cls("-disabled", use => use(use(tableRec.recordCardViewSection).disabled)),
                  testId("table-record-card"),
                ),
                cssDotsButton(
                  testId("table-menu"),
                  testId(use => `table-menu-${use(tableRec.tableId)}`),
                  icon("Dots"),
                  iconLabel((use) => {
                    const name = [
                      use(tableRec.tableNameDef), use(tableRec.summarySourceTable) !== 0 ? use(tableRec.groupDesc) : "",
                    ].filter(p => Boolean(p?.trim())).join(" ");
                    return t("Context menu - {{- tableName }}", { tableName: `"${name}"` });
                  }, { tooltipText: t("Context menu") }),
                  menu(() => this._menuItems(tableRec, isEditingName), { placement: "bottom-start" }),
                  dom.on("click", (ev) => { ev.stopPropagation(); ev.preventDefault(); }),
                  { type: "button" },
                ),
              ),
              dom.on("click", () => {
                const sectionId = tableRec.rawViewSection.peek().getRowId();
                if (!sectionId) {
                  throw new Error(`Table ${tableRec.tableId.peek()} doesn't have a raw view section.`);
                }
                this._gristDoc.viewModel.activeSectionId(sectionId);
              }),
              cssTable.cls("-readonly", this._gristDoc.isReadonly),
              cssTable.cls("-sync", this._hasSyncColumn),
            );
          }),
        ),
      ),
    );
  }

  private _tableTitle(table: TableRec, isEditing: Observable<boolean>) {
    return dom.domComputed((use) => {
      const rawViewSectionRef = use(fromKo(table.rawViewSectionRef));
      const isSummaryTable = use(table.summarySourceTable) !== 0;
      const isReadonly = use(this._gristDoc.isReadonly);
      const isRenameDisabled = use(table.disableRenameTable);
      // Some very old documents might not have a rawViewSection, and neither raw summary tables
      // nor locked tables can be renamed.
      if (!rawViewSectionRef || isReadonly || isRenameDisabled) {
        const tableName = [
          use(table.tableNameDef), isSummaryTable ? use(table.groupDesc) : "",
        ].filter(p => Boolean(p?.trim())).join(" ");
        return [
          cssTableName(tableName),
          use(table.locked) ? buildLockedTableIcon(testId("lock")) : null,
        ];
      } else {
        return cssFlexRow(
          dom.domComputed(fromKo(table.rawViewSection), vs =>
            buildTableName(vs, { isEditing }, cssRenamableTableName.cls(""), testId("widget-title")),
          ),
          cssRenameTableButton(icon("Pencil"),
            dom.on("click", (ev) => {
              ev.stopPropagation();
              ev.preventDefault();
              isEditing.set(true);
            }),
            cssRenameTableButton.cls("-active", isEditing),
            { type: "button" },
            iconLabel(t("Rename table")),
          ),
        );
      }
    });
  }

  private _menuItems(table: TableRec, isEditingName: Observable<boolean>) {
    const { isReadonly, docModel } = this._gristDoc;
    return [
      menuItem(
        () => { isEditingName.set(true); },
        t("Rename table"),
        ariaDisabled(use => use(isReadonly) || use(table.disableRenameTable)),
        testId("menu-rename-table"),
      ),
      menuItem(
        () => this._duplicateTable(table),
        t("Duplicate table"),
        ariaDisabled(use => use(isReadonly) || use(table.isHidden) || use(table.summarySourceTable) !== 0),
        testId("menu-duplicate-table"),
      ),
      menuItem(
        () => this._removeTable(table),
        t("Remove table"),
        ariaDisabled(use => use(isReadonly) || use(table.disableRemoveTable) || (
          // Can't delete last visible table, unless it is a hidden table.
          use(docModel.visibleTables.getObservable()).length <= 1 && !use(table.isHidden)
        )),
        testId("menu-remove-table"),
      ),
      dom.maybe(use => use(table.summarySourceTable) === 0, () => [
        menuDivider(),
        menuItem(
          () => this._editRecordCard(table),
          cssMenuItemIcon("TypeCard"),
          t("Edit record card"),
          ariaDisabled(isReadonly),
          testId("menu-edit-record-card"),
        ),
        dom.domComputed(use => use(use(table.recordCardViewSection).disabled), (isDisabled) => {
          return menuItemAsync(
            async () => {
              if (isDisabled) {
                await this._enableRecordCard(table);
              } else {
                await this._disableRecordCard(table);
              }
            },
            t("{{action}} Record Card", { action: isDisabled ? "Enable" : "Disable" }),
            ariaDisabled(isReadonly),
            testId(`menu-${isDisabled ? "enable" : "disable"}-record-card`),
          );
        }),
      ]),
      ...this._syncMenuItems(table),
      dom.maybe(isReadonly, () => menuText(t("You do not have edit access to this document"))),
    ];
  }

  private _duplicateTable(r: TableRec) {
    duplicateTable(this._gristDoc, r.tableId(), {
      onSuccess: ({ raw_section_id }: DuplicateTableResponse) =>
        this._gristDoc.viewModel.activeSectionId(raw_section_id),
    });
  }

  private _removeTable(r: TableRec) {
    const { docModel } = this._gristDoc;
    function doRemove() {
      return docModel.docData.sendAction(["RemoveTable", r.tableId()]);
    }
    confirmModal(t(
      "Delete {{formattedTableName}} data, and remove it from all pages?",
      { formattedTableName: r.formattedTableName() },
    ), "Delete", doRemove);
  }

  private _syncCell(table: TableRec) {
    return cssSyncCell(
      buildSyncTargetBadge(this._gristDoc, table),
      dom.maybe(use => Boolean(use(table.allowSyncing)) && !use(table.isSynced), () => [
        cssSyncLabel(t("Syncing")),
        cssAllowed(cssAllowedIcon("Share"), cssSyncText(t("Allowed")), testId("table-allowed")),
      ]),
      testId("table-sync"),
    );
  }

  /**
   * Sync items for the table's menu on the Raw data page:
   * - a synced table (a copy): "Disconnect…", only for owners;
   * - a table that allows syncing: "Disable syncing…", for anyone who can edit;
   * - any other table: "Allow syncing…", for anyone with schema access.
   * No items for summary or locked tables, or on plans without table syncing. No "Allow syncing…"
   * in a document that has synced tables.
   */
  private _syncMenuItems(table: TableRec) {
    // Synced tables are also locked. Check them before the `locked` check below, or they lose "Disconnect…".
    if (table.isSynced.peek()) {
      return buildSyncTargetMenuItems(this._gristDoc, table);
    }
    if (table.summarySourceTable.peek() !== 0 || table.locked.peek() ||
      !isGristImportAvailable(this._gristDoc.appModel)) {
      return [];
    }
    const { isReadonly, docModel } = this._gristDoc;
    if (table.allowSyncing.peek()) {
      return [
        menuDivider(),
        menuItem(
          () => this._disableSyncing(table),
          t("Disable syncing") + "…",
          ariaDisabled(isReadonly),
          testId("menu-disable-syncing"),
        ),
      ];
    }
    // A document either shares tables or syncs them in, never both.
    if (docModel.rawDataTables.all().some(tbl => tbl.isSynced.peek())) {
      return [];
    }
    return [
      menuDivider(),
      menuItem(
        () => this._allowSyncing(table),
        t("Allow syncing") + "…",
        ariaDisabled(isReadonly),
        testId("menu-allow-syncing"),
      ),
    ];
  }

  private _allowSyncing(table: TableRec) {
    const docName = this._gristDoc.docPageModel.currentDocTitle.get();
    const tableName = table.formattedTableName.peek();
    confirmModal(
      t("Allow syncing {{tableName}}?", { tableName }),
      t("Allow syncing"),
      () => table.allowSyncing.saveOnly(true),
      {
        explanation: dom("div",
          dom("p", t("Anyone who can view {{docName}} will be able to sync {{tableName}} into their own documents, \
as a read-only copy that stays up to date.",
          { docName: dom("b", docName), tableName: dom("b", tableName) },
          )),
          dom("p", t("A table that others can sync:")),
          dom("ul",
            dom("li", t("Can't be renamed")),
            dom("li", t("Can't hide data with access rules")),
          ),
        ),
      },
    );
  }

  private _disableSyncing(table: TableRec) {
    const tableName = table.formattedTableName.peek();
    confirmModal(
      t("Disable {{tableName}} syncing?", { tableName }),
      t("Disable syncing"),
      () => table.allowSyncing.saveOnly(undefined),
      {
        explanation: dom("p", t(
          "Documents that sync {{tableName}} will stop getting updates from it. They keep the rows they already have.",
          { tableName: dom("b", tableName) },
        )),
      },
    );
  }

  private _editRecordCard(r: TableRec) {
    const sectionId = r.recordCardViewSection.peek().getRowId();
    if (!sectionId) {
      throw new Error(`Table ${r.tableId.peek()} doesn't have a record card view section.`);
    }

    this._gristDoc.viewModel.activeSectionId(sectionId);
    commands.allCommands.editLayout.run();
  }

  private async _enableRecordCard(r: TableRec) {
    await r.recordCardViewSection().disabled.setAndSave(false);
  }

  private async _disableRecordCard(r: TableRec) {
    await r.recordCardViewSection().disabled.setAndSave(true);
  }

  private _tableRows(table: TableRec) {
    return dom.maybe(this._rowCount, (rowCounts) => {
      if (rowCounts === "hidden") { return null; }

      return cssTableRowsWrapper(
        cssUpperCase("Rows: "),
        rowCounts === "pending" ? cssLoadingDots() : cssTableRows(
          rowCounts[table.getRowId()] !== undefined ?
            this._rowCountFormatter.format(rowCounts[table.getRowId()]) :
            "",
          testId("table-rows"),
        ),
      );
    });
  }
}

const cssMenuItemIcon = styled(menuIcon, `
  --icon-color: ${css.theme.menuItemFg};

  .${weasel.cssMenuItem.className}-sel & {
    --icon-color: ${css.theme.menuItemSelectedFg};
  }

  .${weasel.cssMenuItem.className}[aria-disabled="true"] & {
    --icon-color: ${css.theme.menuItemDisabledFg};
  }
`);

const container = styled("div", `
  overflow-y: auto;
  position: relative;
`);

const cssHeaderRow = styled("div", `
  display: flex;
  align-items: center;
  max-width: 750px;
  margin-bottom: 24px;
`);

const cssHeader = styled(docListHeader, `
  display: inline-block;
  margin-bottom: 0px;
`);

const cssList = styled(unstyledUl, `
  display: flex;
  flex-direction: column;
  gap: 12px;
`);

const cssTable = styled("li", `
  display: grid;
  grid-template-columns: 16px minmax(32px, auto) minmax(0, 100px) minmax(0, 56px);
  grid-template-rows: 1fr;
  grid-column-gap: 8px;
  cursor: pointer;
  border-radius: 3px;
  width: 100%;
  height: calc(1em * 56/13); /* 56px for 13px font */
  max-width: 750px;
  padding: 0px 12px 0px 12px;
  border: 1px solid ${css.theme.rawDataTableBorder};
  &:hover {
    border-color: ${css.theme.rawDataTableBorderHover};
  }
  &-readonly {
    /* Row count column is hidden when document is read-only. */
    grid-template-columns: 16px auto 56px;
  }
  &-sync {
    grid-template-columns: 16px minmax(80px, 1fr) minmax(16px, 260px) minmax(0, 100px) minmax(0, 56px);
  }
  &-sync&-readonly {
    grid-template-columns: 16px minmax(80px, 1fr) minmax(16px, 260px) 56px;
  }
`);

const cssTableIcon = styled("div", `
  padding-top: 11px;
  display: flex;
`);

const cssTableNameAndId = styled("div", `
  min-width: 0px;
  display: flex;
  flex-direction: column;
  margin-top: 8px;
`);

const cssTitleRow = styled("div", `
  min-width: 100%;
`);

const cssDetailsRow = styled("div", `
  min-width: 100%;
  display: flex;
  gap: 8px;
`);

// Holds dots menu (which is 24px x 24px)
const cssTableButtons = styled("div", `
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  column-gap: 8px;
`);

const cssTableTypeIcon = styled(icon, `
  --icon-color: ${css.theme.accentIcon};
`);

const cssLine = styled("span", `
  white-space: nowrap;
  text-overflow: ellipsis;
  overflow: hidden;
`);

const cssTableIdWrapper = styled("div", `
  display: flex;
  flex-grow: 1;
  min-width: 0;
`);

const cssTableRowsWrapper = styled("div", `
  display: flex;
  overflow: hidden;
  align-items: center;
  color: ${css.theme.lightText};
  line-height: 18px;
`);

const cssHoverWrapper = styled(unstyledButton, `
  display: flex;
  overflow: hidden;
  cursor: default;
  align-items: baseline;
  color: ${css.theme.lightText};
  transition: background 0.05s;
  padding: 0px 2px;
  line-height: 18px;
  &:hover {
    background: ${css.theme.lightHover};
  }
`);

const cssTableId = styled(cssLine, `
  font-size: ${css.vars.smallFontSize};
`);

const cssTableRows = cssTableId;

const cssTableTitle = styled("div", `
  color: ${css.theme.text};
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
`);

const cssUpperCase = styled("span", `
  text-transform: uppercase;
  letter-spacing: 0.81px;
  font-weight: 500;
  font-size: 9px; /* xxsmallFontSize is to small */
  margin-right: 2px;
  flex: 0;
  white-space: nowrap;
`);

const cssTableList = styled("div", `
  overflow-y: auto;
  position: relative;
  margin-bottom: 56px;
`);

const cssLoadingDots = styled(loadingDots, `
  --dot-size: 6px;
`);

const cssTableName = styled("span", `
  color: ${css.theme.text};
`);

const cssRecordCardButton = styled(unstyledButton, `
  display: flex;
  align-items: center;
  justify-content: center;
  height: 24px;
  width: 24px;
  cursor: default;
  padding: 4px;
  border-radius: 3px;
  --icon-color: ${css.theme.lightText};

  &:hover {
    background-color: ${css.theme.hover};
    --icon-color: ${css.theme.controlFg};
  }

  &-disabled {
    --icon-color: ${css.theme.lightText};
    padding: 0px;
    opacity: 0.4;
  }

  &-disabled:hover {
    background: none;
    --icon-color: ${css.theme.lightText};
  }
`);

const cssDotsButton = styled(docMenuTrigger, `
  margin: 0px;

  &:hover, &.weasel-popup-open {
    background-color: ${css.theme.hover};
  }
`);

const cssRenameTableButton = styled(unstyledButton, `
  flex-shrink: 0;
  width: 16px;
  cursor: default;
  --icon-color: ${css.theme.lightText};
  &:hover  {
    --icon-color: ${css.theme.controlFg};
  }
  &-active,
  &:not(:focus, :focus-within, .${cssTableTitle.className}:hover &) {
    ${visuallyHiddenStyles}
  }
`);

const cssFlexRow = styled("div", `
  display: flex;
  align-items: center;
  column-gap: 8px;
`);

const cssRenamableTableName = styled("div", `
  align-items: center;
  flex: initial;
`);
