import { copyToClipboard } from "app/client/lib/clipboardUtils";
import { ariaDisabled } from "app/client/lib/domUtils";
import { lockFocusUntilRemoved } from "app/client/lib/focusUtils";
import { makeT } from "app/client/lib/localization";
import { setTestState } from "app/client/lib/testState";
import { ViewFieldRec } from "app/client/models/DocModel";
import { LIMITED_COLUMN_OPTIONS } from "app/client/ui/FieldConfig";
import { autoGrow } from "app/client/ui/forms";
import { cssInput, cssLabel, cssRenamePopup, cssTextArea } from "app/client/ui/RenamePopupStyles";
import { descriptionInfoTooltip, showTransientTooltip } from "app/client/ui/tooltips";
import { basicButton, primaryButton, textButton } from "app/client/ui2018/buttons";
import { theme, vars } from "app/client/ui2018/cssVars";
import { icon } from "app/client/ui2018/icons";
import { menuCssClass } from "app/client/ui2018/menus";

import { Computed, dom, IKnockoutReadObservable, makeTestId, Observable, styled } from "grainjs";
import * as ko from "knockout";
import { IOpenController, PopupControl, setPopupToCreateDom } from "popweasel";

const testId = makeTestId("test-column-title-");
const t = makeT("ColumnTitle");

interface IColumnTitleOptions {
  /**
   * The field to rename.
   */
  field: ViewFieldRec;
  /**
   * An observable that triggers the popup to open when set to true.
   */
  isEditing: ko.Computed<boolean>;
  /**
   * Optional computed or boolean to determine if the column can be renamed. Defaults to true.
   */
  canRename?: ko.Computed<boolean> | boolean;
  /**
   * Optional computed or boolean to determine if the description can be changed. Defaults to true.
   */
  canChangeDesc?: ko.Computed<boolean> | boolean;
}

export function buildRenameColumn(options: IColumnTitleOptions) {
  return (elem: Element) => {
    // To open the popup we will listen to the isEditing observable, and open the popup when it
    // it is changed. This can be changed either by us, but also by an external source.
    const trigger = (triggerElem: Element, ctl: PopupControl) => {
      ctl.autoDispose(options.isEditing.subscribe((editing) => {
        if (editing) {
          ctl.open();
        } else if (!ctl.isDisposed()) {
          ctl.close();
        }
      }));
    };
    setPopupToCreateDom(elem, ctl => buildColumnRenamePopup(ctl, options), {
      placement: "bottom-start",
      trigger: [trigger],
      attach: "body",
      boundaries: "viewport",
    });
  };
}

/**
 * Renders the 'label' observable as the column title. When tooltipContent is non-empty, also
 * renders a tooltip icon just on the left of the title, taking care to keep the icon + title
 * centered when it fits, with appropriate overflow when it doesn't.
 */
export function columnHeaderWithInfo(
  label: IKnockoutReadObservable<string> | string,
  tooltipContent: IKnockoutReadObservable<string> | string,
  tooltipTestPrefix: string,
) {
  return [
    dom.maybe(tooltipContent, content => [
      descriptionInfoTooltip(content, tooltipTestPrefix),
      cssColumnHeaderInfoPadding(),
    ]),
    cssColumnHeaderLabel(dom.text(label), testId("text")),
  ];
}

function buildColumnRenamePopup(ctrl: IOpenController, options: IColumnTitleOptions) {
  const { field, isEditing } = options;
  // Store temporary values for the label and description.
  const editedLabel = Observable.create(ctrl, field.displayLabel.peek());
  const editedDesc = Observable.create(ctrl, field.description.peek());
  // Col id is static, as we can't forsee if it will change and what it will
  // change to (it may overlap with another column)
  const colId = "$" + field.colId.peek();

  const hasChange = Computed.create(ctrl, (use) => {
    return use(editedLabel)?.trim() !== field.displayLabel.peek() ||
      use(editedDesc)?.trim() !== field.description.peek();
  });

  const cantSave = Computed.create(ctrl, (use) => {
    const filledLabel = Boolean(use(editedLabel)?.trim());
    return !filledLabel;
  });

  // Function to change a column name.
  const saveColumnLabel = async () => {
    // Trim new label and make sure it is a string (not null).
    const newLabel = editedLabel.get()?.trim() ?? "";
    // Save only when it is not empty and different from the current value.
    if (newLabel && newLabel !== field.displayLabel.peek()) {
      await field.displayLabel.setAndSaveOrRevert(newLabel);
    }
  };

  // Function to change a column description.
  const saveColumnDesc = async () => {
    const newDesc = editedDesc.get()?.trim() ?? "";
    if (newDesc !== field.description.peek()) {
      await field.description.setAndSaveOrRevert(newDesc);
    }
  };

  // Function save column name and description and close the popup.
  const save = () => Promise.all([
    saveColumnLabel(),
    saveColumnDesc(),
  ]);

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
    // Reset the isEditing flag. It will set the editIndex in GridView to -1 if this is active column.
    // It can happen that we will be open even if the column is not active (as the isEditing flag is asynchronous).
    isEditing(false);
  };

  const showDesc = Observable.create(ctrl, Boolean(field.description.peek() !== ""));

  const defaultTrue = (val: boolean | ko.Computed<boolean> | undefined) => {
    return val === undefined ? true : val;
  };
  const toComputed = (val: boolean | ko.Computed<boolean>) =>
    typeof val === "boolean" ? Computed.create(ctrl, () => val) : Computed.create(ctrl, use => use(val));

  const not = (val: Observable<boolean>) => Computed.create(ctrl, use => !use(val));

  const canRename = toComputed(defaultTrue(options.canRename));
  const canChangeDesc = toComputed(defaultTrue(options.canChangeDesc));

  let labelInput: HTMLInputElement | undefined;
  let descInput: HTMLTextAreaElement | undefined;
  function focusPreferredField(): boolean {
    if (ctrl.isDisposed()) { return false; }
    if (canRename.get() && labelInput) {
      labelInput.focus();
      labelInput.select();
      return true;
    }
    if (canChangeDesc.get() && descInput) {
      descInput.focus();
      descInput.select();
      return true;
    }
    return false;
  }

  return cssRenamePopup(
    lockFocusUntilRemoved(ctrl, { onActivate: focusPreferredField }),
    dom.onDispose(onClose),
    testId("popup"),
    dom.cls(menuCssClass),
    cssLabel(t("Column label"), { for: "column-title-label-input" }),
    cssColLabelBlock(
      labelInput = cssInput(
        editedLabel,
        updateOnKey,
        { placeholder: t("Provide a column label"), id: "column-title-label-input" },
        testId("label"),
        dom.boolAttr("disabled", not(canRename)),
        dom.style("pointer-events", "all"),
      ),
      dom.maybe(not(canRename), () => [
        cssColId(LIMITED_COLUMN_OPTIONS),
      ]),
      cssColId(
        t("COLUMN ID: "),
        colId,
        dom.on("click", async (e, d) => {
          e.stopImmediatePropagation();
          e.preventDefault();
          showTransientTooltip(d, t("Column ID copied to clipboard"), {
            key: "copy-column-id",
          });
          await copyToClipboard(colId);
          setTestState({ clipboard: colId });
        }),
        testId("colid"),
      ),
    ),
    dom.maybe(use => !use(showDesc), () => cssAddDescription(
      textButton(
        icon("Plus"),
        t("Add description"),
        dom.on("click", () => {
          showDesc.set(true);
          setTimeout(() => { descInput?.focus(); descInput?.select(); }, 0);
        }),
        testId("add-description"),
      ),
    )),
    dom.maybe(showDesc, () => [
      cssLabel(t("Column description"), { for: "column-title-description-input" }),
      descInput = cssTextArea(editedDesc, updateOnKey,
        testId("description"),
        { id: "column-title-description-input" },
        autoGrow(editedDesc),
        dom.boolAttr("disabled", not(canChangeDesc)),
      ),
    ]),
    cssButtons(
      primaryButton(
        dom.on("click", cancel),
        testId("close"),
        dom.hide(hasChange),
        t("Close"),
      ),
      primaryButton(t("Save"),
        dom.on("click", () => {
          if (cantSave.get()) { return; }
          close();
        }),
        testId("save"),
        dom.show(hasChange),
        ariaDisabled(cantSave),
      ),
      basicButton(t("Cancel"),
        testId("cancel"),
        dom.on("click", cancel),
        dom.show(hasChange),
      ),
    ),
    // Mousetrap is paused (via lockFocusUntilRemoved), so handle Enter/Escape here.
    dom.onKeyDown({
      Enter$: (e) => {
        if (e.ctrlKey || e.metaKey) {
          close();
          return false;
        }
        // Native newline in the description; native button activation for Save/Cancel/Add.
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

const cssAddDescription = styled("div", `
  display: flex;
  padding-top: 14px;
  padding-bottom: 4px;
  & button {
    display: flex;
    align-items: center;
    gap: 8px;
  }
`);

const cssColLabelBlock = styled("div", `
  display: flex;
  flex-direction: column;
  flex: auto;
  min-width: 80px;
`);

const cssColId = styled("div", `
  font-size: ${vars.xsmallFontSize};
  font-weight: ${vars.bigControlTextWeight};
  margin-top: 8px;
  color: ${theme.lightText};
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
  align-self: start;
`);

const cssButtons = styled("div", `
  display: flex;
  margin-top: 16px;
  gap: 8px;
  & button {
    min-width: calc(50 / 13 * 1em); /* Min 50px for 13px font size, to make Save and Close buttons equal width */
  }
`);

const cssColumnHeaderLabel = styled("div", `
  padding-left: 1px;
  padding-right: 1px;
  z-index: 1;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`);

// The padding is added when there is an icon, and goes on the right (thanks to the 'order'
// property) to balance out the icon and keep things centered. But it shrinks very aggressively.
const cssColumnHeaderInfoPadding = styled("div", `
  width: 21px;
  order: 100;
  flex-shrink: 1e12;
`);
