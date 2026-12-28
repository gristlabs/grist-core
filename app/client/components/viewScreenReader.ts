import { spell } from "app/client/components/ScreenReaderAnnouncer";
import { formatContextForScreenReader, formatValueForScreenReader } from "app/client/ui/ScreenReaderFormatters";

import { Computed } from "grainjs";

import type BaseView from "app/client/components/BaseView";
import type { ViewFieldRec } from "app/client/models/entities/ViewFieldRec";

export function contextAnnouncementCommands(view: BaseView) {
  return {
    announceRowHeader: function() {
      view.gristDoc.appModel.screenReaderAnnouncer.announce(() => {
        const rowNum = getCurrentRowNum(view);
        return rowNum === null ? [] : String(rowNum);
      }, "view-row-header");
    },
    announceColumnHeader: function() {
      view.gristDoc.appModel.screenReaderAnnouncer.announce(() => {
        return getCurrentFieldLabel(view) ?? [];
      }, "view-column-header");
    },
    announceCurrentCell: function() { announceCurrentItem(view); },
    announceCurrentValue: function() { announceCurrentItem(view, true); },
    announceCurrentValueSpelled: function() {
      view.gristDoc.appModel.screenReaderAnnouncer.announce(() => {
        return spell(getCurrentItemText(view, true));
      }, "view-current-item");
    },
  };
}

/**
 * Announce the current cell/field when the cursor moves or an editor closes, while the view has
 * region focus.
 */
export function announceCursorMovements(view: BaseView): void {
  const currentPosition = Computed.create(view, use => ({
    rowIndex: use(view.cursor.rowIndex),
    fieldIndex: use(view.cursor.fieldIndex),
  }));
  view.autoDispose(currentPosition.addListener((cur, prev) => {
    if (cur.rowIndex !== prev.rowIndex || cur.fieldIndex !== prev.fieldIndex) {
      if (view.viewSection.hasRegionFocus()) {
        view.announceCurrentItem();
      }
    }
  }));
  view.autoDispose(view.gristDoc.activeEditor.addListener((editor, prevEditor) => {
    if (editor === null && prevEditor !== null && view.viewSection.hasRegionFocus()) {
      view.announceCurrentItem();
    }
  }));
}

function getCurrentRowNum(view: BaseView): number | null {
  if (view.isDisposed()) {
    return null;
  }
  const rowIndex = view.cursor.rowIndex();
  return rowIndex === null ? null : rowIndex + 1;
}

function getCurrentField(view: BaseView): ViewFieldRec | null {
  if (view.isDisposed()) {
    return null;
  }
  return view.viewSection.viewFields().at(view.cursor.fieldIndex()) ?? null;
}

function getCurrentFieldLabel(view: BaseView): string | null {
  const field = getCurrentField(view);
  return field ? field.label() : null;
}

function getCurrentItemText(view: BaseView, contentOnly = false): string | string[] {
  const rowNum = getCurrentRowNum(view);
  const field = getCurrentField(view);
  if (rowNum === null || !field) {
    return [];
  }
  const rowIndex = rowNum - 1;
  const rowId = view.viewData.getRowId(rowIndex);
  const fieldLabel = field.label();
  const terminology = view.viewSection.parentKey.peek() === "record" ? "rows" : "records";
  if (rowId === "new") {
    return formatContextForScreenReader(terminology, rowNum, fieldLabel, true);
  }
  const value = view.tableModel.tableData.getValue(rowId, field.displayColModel().colId());

  if (contentOnly) {
    return formatValueForScreenReader(field, value, { transformMarkdown: true });
  }
  return [
    formatValueForScreenReader(field, value, {
      transformMarkdown: view.gristDoc.appModel.screenReaderMode.get(),
    }),
    formatContextForScreenReader(terminology, rowNum, fieldLabel, false),
  ];
}

/**
 * Announces the currently focused cell/field.
 */
export function announceCurrentItem(view: BaseView, contentOnly = false): void {
  view.gristDoc.appModel.screenReaderAnnouncer.announce(() => {
    return getCurrentItemText(view, contentOnly);
  }, "view-current-item");
}
