import { ariaDisabled } from "app/client/lib/domUtils";
import { lockFocusUntilRemoved } from "app/client/lib/focusUtils";
import { makeT } from "app/client/lib/localization";
import { ViewSectionRec } from "app/client/models/entities/ViewSectionRec";
import { autoGrow } from "app/client/ui/forms";
import { cssInput, cssLabel, cssRenamePopup, cssTextArea } from "app/client/ui/RenamePopupStyles";
import { descriptionInfoTooltip } from "app/client/ui/tooltips";
import { iconLabel } from "app/client/ui2018/a11yLabels";
import { basicButton, cssButton, primaryButton } from "app/client/ui2018/buttons";
import { theme } from "app/client/ui2018/cssVars";
import { icon } from "app/client/ui2018/icons";
import { menuCssClass } from "app/client/ui2018/menus";
import { ModalControl } from "app/client/ui2018/modals";
import { unstyledButton } from "app/client/ui2018/unstyled";
import { visuallyHidden } from "app/client/ui2018/visuallyHidden";

import { Computed, dom, DomElementArg, makeTestId, Observable, styled } from "grainjs";
import { IOpenController, IPopupOptions, PopupControl, setPopupToCreateDom } from "popweasel";

const testId = makeTestId("test-widget-title-");
const t = makeT("WidgetTitle");

interface WidgetTitleOptions {
  tableNameHidden?: boolean,
  widgetNameHidden?: boolean,
  disabled?: boolean,
}

export function buildWidgetTitle(vs: ViewSectionRec, options: WidgetTitleOptions, ...args: DomElementArg[]) {
  const title = Computed.create(null, use => use(vs.titleDef));
  const description = Computed.create(null, use => use(vs.description));
  return buildRenamableTitle(vs, title, description, options, dom.autoDispose(title), ...args);
}

interface TableNameOptions {
  isEditing: Observable<boolean>,
  disabled?: boolean,
}

export function buildTableName(vs: ViewSectionRec, options: TableNameOptions, ...args: DomElementArg[]) {
  const title = Computed.create(null, use => use(use(vs.table).tableNameDef));
  const description = Computed.create(null, use => use(vs.description));
  return buildRenamableTitle(
    vs,
    title,
    description,
    {
      openOnClick: false,
      widgetNameHidden: true,
      ...options,
    },
    dom.autoDispose(title),
    ...args,
  );
}

interface RenamableTitleOptions {
  tableNameHidden?: boolean,
  widgetNameHidden?: boolean,
  /** Defaults to true. */
  openOnClick?: boolean,
  isEditing?: Observable<boolean>,
  disabled?: boolean,
}

function buildRenamableTitle(
  vs: ViewSectionRec,
  title: Observable<string>,
  description: Observable<string>,
  options: RenamableTitleOptions,
  ...args: DomElementArg[]
) {
  const { openOnClick = true, disabled = false, isEditing, ...renameTitleOptions } = options;
  let popupControl: PopupControl | undefined;
  return cssTitleContainer(
    cssTitle(
      testId("text"),
      dom("span", dom.text(title), testId("visible-text")),
      openOnClick ? visuallyHidden(t("Edit widget title")) : null,
      dom.on("click", () => {
        // The popup doesn't close if `openOnClick` is false and the title is
        // clicked. Make sure that it does.
        if (!openOnClick) { popupControl?.close(); }
      }),
      // In case titleDef is all blank space, make it visible on hover.
      cssTitle.cls("-empty", use => !use(title)?.trim()),
      cssTitle.cls("-open-on-click", openOnClick),
      cssTitle.cls("-disabled", disabled),
      (elem) => {
        if (disabled) { return; }

        // The widget title popup can be configured to open in up to two ways:
        //   1. When the title is clicked - done by setting `openOnClick` to `true`.
        //   2. When `isEditing` is set to true - done by setting `isEditing` to `true`.
        //
        // Typically, the former should be set. The latter is useful for triggering the
        // popup from a different part of the UI, like a menu item.
        const trigger: IPopupOptions["trigger"] = [];
        if (openOnClick) { trigger.push("click"); }
        if (isEditing) {
          trigger.push((_: Element, ctl: PopupControl) => {
            popupControl = ctl;
            ctl.autoDispose(isEditing.addListener((editing) => {
              if (editing) {
                ctl.open();
              } else if (!ctl.isDisposed()) {
                ctl.close();
              }
            }));
          });
        }
        setPopupToCreateDom(elem, (ctl) => {
          if (isEditing) {
            ctl.onDispose(() => isEditing.set(false));
          }

          return buildRenameTitlePopup(ctl, vs, renameTitleOptions);
        }, {
          placement: "bottom-start",
          trigger,
          attach: "body",
          boundaries: "viewport",
        });
      },
      openOnClick ? dom.on("click", (ev) => { ev.stopPropagation(); ev.preventDefault(); }) : null,
    ),
    dom.maybe(use => use(use(vs.table).locked), () => buildLockedTableIcon(testId("lock"))),
    dom.maybe(description, () => [
      descriptionInfoTooltip(description.get(), "widget"),
    ]),
    ...args,
  );
}

/** Marks a title as belonging to a locked table, and explains on hover what that means. */
export function buildLockedTableIcon(...domArgs: DomElementArg[]) {
  return cssLockIcon(
    "Lock",
    { role: "button", tabindex: "0" },
    iconLabel(t("This table is managed by Grist and cannot be modified"), { instantTooltip: true }),
    ...domArgs,
  );
}

function buildRenameTitlePopup(ctrl: IOpenController, vs: ViewSectionRec, options: RenamableTitleOptions) {
  const tableRec = vs.table.peek();
  // If the table is a summary table.
  const isSummary = Boolean(tableRec.summarySourceTable.peek());
  const disableRename = tableRec.disableRenameTable.peek();
  // The engine turns a raw view section's title save into a table rename, so disable if renames are blocked.
  const isTitleLocked = disableRename && vs.isRaw.peek();
  // Table name, for summary table it contains also a grouping description, but it is not editable.
  // Example: Table1 or Table1 [by B, C]
  const tableName = [tableRec.tableNameDef.peek(), tableRec.groupDesc.peek()]
    .filter(p => Boolean(p?.trim())).join(" ");
  // User input for table name.
  const inputTableName = Observable.create(ctrl, tableName);
  // User input for widget title.
  const inputWidgetTitle = Observable.create(ctrl, vs.title.peek() ?? "");
  // Placeholder for widget title:
  // - when widget title is empty shows a default widget title (what would be shown when title is empty)
  // - when widget title is set, shows just a text to override it.
  const inputWidgetPlaceholder = !vs.title.peek() ? t("Override widget title") : vs.defaultWidgetTitle.peek();

  // User input for widget description
  const inputWidgetDesc = Observable.create(ctrl, vs.description.peek() ?? "");

  const disableSave = Computed.create(ctrl, (use) => {
    const newTableName = use(inputTableName)?.trim() ?? "";
    const newWidgetTitle = use(inputWidgetTitle)?.trim() ?? "";
    const newWidgetDesc = use(inputWidgetDesc)?.trim() ?? "";
    // Can't save when table name is empty or there wasn't any change.
    return !newTableName || (
      newTableName === tableName &&
      newWidgetTitle === use(vs.title) &&
      newWidgetDesc === use(vs.description)
    );
  });

  const modalCtl = ModalControl.create(ctrl, () => ctrl.close());

  const saveTableName = async () => {
    // For summary table ignore - though we could rename primary table.
    if (disableRename) { return; }
    // Can't save an empty name - there are actually no good reasons why we can't have empty table name,
    // unfortunately there are some use cases that really on the empty name:
    // - For ACL we sometimes may check if tableId is empty (and sometimes if table name).
    // - Pages with empty name are not visible by default (and pages are renamed with a table - if their name match).
    if (!inputTableName.get().trim()) { return; }
    // If value was changed.
    if (inputTableName.get() !== tableRec.tableNameDef.peek()) {
      await tableRec.tableNameDef.saveOnly(inputTableName.get());
    }
  };

  const saveWidgetTitle = async () => {
    if (isTitleLocked) { return; }
    const newTitle = inputWidgetTitle.get()?.trim() ?? "";
    // If value was changed.
    if (newTitle !== vs.title.peek()) {
      await vs.title.saveOnly(newTitle);
    }
  };

  const saveWidgetDesc = async () => {
    const newWidgetDesc = inputWidgetDesc.get().trim() ?? "";
    // If value was changed.
    if (newWidgetDesc !== vs.description.peek()) {
      await vs.description.saveOnly(newWidgetDesc);
    }
  };

  const save = () => Promise.all([
    saveTableName(),
    saveWidgetTitle(),
    saveWidgetDesc(),
  ]);

  function focusPreferredField(): boolean {
    if (ctrl.isDisposed()) { return false; }
    const isRawView = !widgetInput;
    const isWidgetTitleEmpty = !vs.title.peek();
    function focus(inputEl?: HTMLInputElement | HTMLTextAreaElement) {
      if (!inputEl || inputEl.disabled) { return false; }
      inputEl.focus();
      inputEl.select();
      return true;
    }
    if (isSummary) {
      return focus(widgetInput) || focus(descInput);
    } else if (isRawView) {
      return focus(tableInput) || focus(descInput);
    } else if (isWidgetTitleEmpty) {
      return focus(tableInput) || focus(widgetInput) || focus(descInput);
    }
    return focus(widgetInput) || focus(tableInput) || focus(descInput);
  }

  // When the popup is closing we will save everything, unless the user has pressed the cancel button.
  let cancelled = false;

  // Function to close the popup with saving.
  const close = () => ctrl.close();

  // Function to close the popup without saving.
  const cancel = () => { cancelled = true; close(); };

  // Function that is called when popup is closed.
  const onClose = () => {
    if (!cancelled) {
      save().catch(reportError);
    }
  };

  let tableInput: HTMLInputElement | undefined;
  let widgetInput: HTMLInputElement | undefined;
  let descInput: HTMLTextAreaElement | undefined;
  return cssRenamePopup(
    // Keep focus in this popup, pause Grist shortcuts (so Tab can move between fields),
    // trap Tab inside the popup, and focus a specific field on open
    lockFocusUntilRemoved(ctrl, { onActivate: focusPreferredField }),
    dom.onDispose(onClose),
    testId("popup"),
    dom.cls(menuCssClass),
    dom.maybe(!options.tableNameHidden, () => [
      cssLabel(t("DATA TABLE NAME"), { for: "widget-title-table-name-input" }),
      // Update tableName on key stroke - this will show the default widget name as we type.
      tableInput = cssInput(
        inputTableName,
        updateOnKey,
        { disabled: disableRename, placeholder: t("Provide a table name"), id: "widget-title-table-name-input" },
        testId("table-name-input"),
      ),
    ]),
    dom.maybe(!options.widgetNameHidden, () => [
      cssLabel(t("WIDGET TITLE"), { for: "widget-title-widget-title-input" }),
      widgetInput = cssInput(
        inputWidgetTitle,
        updateOnKey,
        { disabled: isTitleLocked, placeholder: inputWidgetPlaceholder },
        testId("section-name-input"),
        { id: "widget-title-widget-title-input" },
      ),
    ]),
    cssLabel(t("WIDGET DESCRIPTION"), { for: "widget-title-widget-description-input" }),
    descInput = cssTextArea(inputWidgetDesc, updateOnKey,
      testId("section-description-input"),
      { id: "widget-title-widget-description-input" },
      autoGrow(inputWidgetDesc),
    ),
    cssButtons(
      primaryButton(t("Save"),
        dom.on("click", () => {
          if (disableSave.get() || modalCtl.workInProgress.get()) { return; }
          close();
        }),
        ariaDisabled(use => use(disableSave) || use(modalCtl.workInProgress)),
        testId("save"),
      ),
      basicButton(t("Cancel"),
        testId("cancel"),
        dom.on("click", cancel),
      ),
    ),
    // Mousetrap is paused (via lockFocusUntilRemoved), so handle Enter/Escape here.
    // Previously these were the `accept` / `cancel` Grist commands; Up/Down field
    // navigation is replaced by normal Tab.
    dom.onKeyDown({
      Enter$: (e) => {
        if (e.ctrlKey || e.metaKey) {
          close();
          return false;
        }
        // Native newline in the description; native button activation for Save/Cancel.
        if (document.activeElement === descInput) { return; }
        if (document.activeElement instanceof HTMLButtonElement) { return; }
        close();
        return false;
      },
      Escape$: () => {
        cancel();
        return false;
      },
    }),
  );
}

const updateOnKey = { onInput: true };

// Leave class for tests.
const cssTitleContainer = styled("div", `
  flex: 1 1 0px;
  min-width: 0px;
  display: flex;
  & .info_toggle_icon {
    width: 13px;
    height: 13px;
  }
`);

const cssLockIcon = styled(icon, `
  flex: none;
  align-self: center;
  width: 11px;
  height: 11px;
  margin-left: 4px;
  cursor: default;
  --icon-color: ${theme.lightText};
`);

const cssTitle = styled(unstyledButton, `
  overflow: hidden;
  border-radius: 3px;
  outline-offset: -2px;
  margin: -4px;
  padding: 4px;
  text-overflow: ellipsis;
  align-self: start;
  &-open-on-click:not(&-disabled) {
    cursor: pointer;
  }
  &-open-on-click:not(&-disabled):hover {
    background-color: ${theme.hover};
  }
  &-empty {
    min-width: 48px;
    min-height: 23px;
  }
`);

const cssButtons = styled("div", `
  display: flex;
  margin-top: 16px;
  & > .${cssButton.className}:not(:first-child) {
    margin-left: 8px;
  }
`);
