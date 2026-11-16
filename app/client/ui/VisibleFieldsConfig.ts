import DetailView from "app/client/components/DetailView";
import { GristDoc } from "app/client/components/GristDoc";
import { fixOutlineOverflow } from "app/client/components/KeyboardFocusHighlighter";
import { kbJumperAnchor } from "app/client/components/RegionFocusSwitcher";
import { normalizeText } from "app/client/lib/ACIndex";
import { getBrowserGlobals } from "app/client/lib/browserGlobals";
import { focusFallbackOnDispose, kbFallbackGroup } from "app/client/lib/focusUtils";
import { KoArray, syncedKoArray } from "app/client/lib/koArray";
import * as kf from "app/client/lib/koForm";
import { makeT } from "app/client/lib/localization";
import * as tableUtil from "app/client/lib/tableUtil";
import { ColumnRec, ViewFieldRec, ViewSectionRec } from "app/client/models/DocModel";
import { getFieldType } from "app/client/ui/RightPanelUtils";
import { iconLabel, inputLabel, regionLabelledBy } from "app/client/ui2018/a11yLabels";
import { basicButton, primaryButton, textButton } from "app/client/ui2018/buttons";
import * as checkbox from "app/client/ui2018/checkbox";
import { theme, vars } from "app/client/ui2018/cssVars";
import { cssDragger } from "app/client/ui2018/draggableList";
import { icon } from "app/client/ui2018/icons";
import { unstyledButton } from "app/client/ui2018/unstyled";
import { visuallyHiddenStyles } from "app/client/ui2018/visuallyHidden";
import * as gutil from "app/common/gutil";
import { IWidgetType } from "app/common/widgetTypes";

import {
  Computed,
  Disposable,
  dom,
  IDomArgs,
  makeTestId,
  Observable,
  onKeyDown,
  styled,
  subscribe,
  UseCB,
} from "grainjs";
import ko from "knockout";
import difference from "lodash/difference";
import isEqual from "lodash/isEqual";

const testId = makeTestId("test-vfc-");
const t = makeT("VisibleFieldsConfig");
const G = getBrowserGlobals("document", "window", "$");

/** Show a filter input once a list has more than this many columns. */
const FILTER_INPUT_MIN_COUNT = 10;

export type IField = ViewFieldRec | ColumnRec;

interface DraggableFieldsOption<T extends IField = IField> {
  // an object holding options for the draggable list, see koForm.js for more detail on the accepted
  // options.
  draggableOptions: any;

  // Allows to skip first n items. This feature is useful to separate the series from the x-axis and
  // the group-by-column in the chart type widget.
  skipFirst?: Observable<number>;

  // Allows to filter view fields.
  filterFunc?: (field: T, index: number) => boolean;

  // Observable that triggers re-filtering when it changes (e.g. search text).
  filterTrigger?: Observable<unknown>;

  // Allows to prevent updates of the list. This option is to be used when skipFirst option is used
  // and it is useful to prevent the list to update during changes that only affect the skipped
  // fields.
  freeze?: Observable<boolean>;

  // the itemCreateFunc callback passed to kf.draggableList for the visible fields.
  itemCreateFunc(field: T): Element | undefined;
}

/**
 * VisibleFieldsConfig builds dom for the visible/hidden fields configuration component. Usage is:
 *
 *   dom.create(VisibleFieldsConfig, gristDoc, section);
 *
 * Can also be used to build the two draggable list only:
 *
 *   const config = VisibleFieldsConfig.create(null, gristDoc, section);
 *   const [visibleFieldsDraggable, hiddenFieldsDraggable] =
 *     config.buildSectionFieldsConfigHelper({visibleFields: {itemCreateFunc: getLabelFunc},
 *                                            hiddenFields: {itemCreateFunc: getLabelFunc}});
 *
 * The later for is useful to support old ui, refer to function's doc for more detail on the
 * available options.
 */
export class VisibleFieldsConfig extends Disposable {
  private _hiddenFields: KoArray<ColumnRec> = this.autoDispose(syncedKoArray(this._section.hiddenColumns));

  private _fieldLabel = Computed.create(this, (use) => {
    const widgetType = use(this._section.parentKey) as IWidgetType;
    return getFieldType(widgetType).pluralLabel;
  });

  private _collapseHiddenFields = Observable.create(this, false);

  private _visibleFilter = Observable.create(this, "");
  private _hiddenFilter = Observable.create(this, "");

  /**
   * Set if and only if the corresponding selection is empty, ie: respectively
   * visibleFieldsSelection and hiddenFieldsSelection.
   */
  private _showVisibleBatchButtons = Observable.create(this, false);
  private _showHiddenBatchButtons = Observable.create(this, false);

  private _visibleFieldsSelection = new Set<number>();
  private _hiddenFieldsSelection = new Set<number>();

  private _disabled = this.autoDispose(ko.computed(() => {
    const view = this._section.viewInstance();
    if (!view || !("recordLayout" in view)) {
      return false;
    }

    return Boolean((view as DetailView).recordLayout.layoutEditor());
  }));

  constructor(private _gristDoc: GristDoc,
    private _section: ViewSectionRec) {
    super();

    // Unselects visible fields that are hidden.
    this.autoDispose(this._section.viewFields.peek().subscribe((ev) => {
      unselectDeletedFields(this._visibleFieldsSelection, ev);
      this._showVisibleBatchButtons.set(Boolean(this._visibleFieldsSelection.size));
    }, null, "spliceChange"));

    // Unselectes hidden fields that are shown.
    this.autoDispose(this._hiddenFields.subscribe((ev) => {
      unselectDeletedFields(this._hiddenFieldsSelection, ev);
      this._showHiddenBatchButtons.set(Boolean(this._hiddenFieldsSelection.size));
    }, null, "spliceChange"));
  }

  /**
   * Build the draggable list components to show the visible fields of a section.
   */
  public buildVisibleFieldsConfigHelper(options: DraggableFieldsOption<ViewFieldRec>) {
    let fields = this._section.viewFields.peek();

    if (options.skipFirst || options.filterFunc || options.filterTrigger) {
      const skipFirst = options.skipFirst || Observable.create(this, -1);
      const filterFunc = options.filterFunc || (() => true);

      const freeze = options.freeze;
      const allFields = this._section.viewFields.peek();
      const newArray = new KoArray<ViewFieldRec>();

      function update() {
        if (freeze?.get()) { return; }
        const newValues = allFields.peek()
          .filter((_v, i) => i + 1 > skipFirst.get())
          .filter(filterFunc)
        ;
        if (isEqual(newArray.all(), newValues)) { return; }
        newArray.assign(newValues);
      }
      update();
      this.autoDispose(allFields.subscribe(update));
      this.autoDispose(subscribe(skipFirst, update));
      if (options.freeze) {
        this.autoDispose(subscribe(options.freeze, update));
      }
      if (options.filterTrigger) {
        this.autoDispose(subscribe(options.filterTrigger, update));
      }
      fields = newArray;
    }

    return kf.draggableList(
      fields,
      options.itemCreateFunc,
      {
        itemClass: cssDragRow.className,
        reorder: this.changeFieldPosition.bind(this),
        remove: this.removeField.bind(this),
        receive: this.addField.bind(this),
        ...options.draggableOptions,
      },
    );
  }

  /**
   * Build the two draggable list components to show both the visible and the hidden fields of a
   * section. Each draggable list can be parametrized using both `options.visibleFields` and
   * `options.hiddenFields` options.
   *
   * @param {DraggableFieldsOption} options.hiddenFields options for the list of hidden fields.
   * @param {DraggableFieldsOption} options.visibleFields options for the list of visible fields.
   * @return {[Element, Element]} the two draggable elements (ie: koForm.draggableList) showing
   *                              respectivelly the list of visible fields and the list of hidden
   *                              fields of section.
   */
  public buildSectionFieldsConfigHelper(
    options: {
      visibleFields: DraggableFieldsOption<ViewFieldRec>,
      hiddenFields: DraggableFieldsOption<ColumnRec>,
    }): [HTMLElement, HTMLElement] {
    const fieldsDraggable = this.buildVisibleFieldsConfigHelper(options.visibleFields);
    const hiddenFields = this._buildFilteredHiddenFields(options.hiddenFields);
    const hiddenFieldsDraggable = kf.draggableList(
      hiddenFields,
      options.hiddenFields.itemCreateFunc,
      {
        itemClass: cssDragRow.className,
        reorder() { throw new Error(t("Hidden Fields cannot be reordered")); },
        receive() { throw new Error(t("Cannot drop items into Hidden Fields")); },
        remove(item: ColumnRec) {
          // Return the column object. This value is passed to the viewFields
          // receive function as its respective item parameter
          return item;
        },
        removeButton: false,
        ...options.hiddenFields.draggableOptions,
      },
    );
    fieldsDraggable.classList.add(cssDraggableList.className);
    hiddenFieldsDraggable.classList.add(cssDraggableList.className);

    kf.connectDraggableOneWay(hiddenFieldsDraggable, fieldsDraggable);

    this.autoDispose(this._disabled.subscribe(() => {
      this._setVisibleCheckboxes(fieldsDraggable, false);
      this._setHiddenCheckboxes(hiddenFieldsDraggable, false);
    }));

    return [fieldsDraggable, hiddenFieldsDraggable];
  }

  public buildDom() {
    const [fieldsDraggable, hiddenFieldsDraggable] = this.buildSectionFieldsConfigHelper({
      visibleFields: {
        itemCreateFunc: field => this._buildVisibleFieldItem(field),
        filterFunc: field => fieldMatchesFilterOrSelection(
          field,
          this._visibleFilter.get(),
          this._visibleFieldsSelection,
        ),
        filterTrigger: this._visibleFilter,
        draggableOptions: {
          removeButton: false,
          drag_indicator: cssDragger,
        },
      },
      hiddenFields: {
        itemCreateFunc: field => this._buildHiddenFieldItem(field),
        filterFunc: field => fieldMatchesFilterOrSelection(
          field,
          this._hiddenFilter.get(),
          this._hiddenFieldsSelection,
        ),
        filterTrigger: this._hiddenFilter,
        draggableOptions: {
          removeButton: false,
          drag_indicator: cssDragger,
        },
      },
    });

    // Disable sorting while a filter is active so a partial list cannot be reordered.
    this.autoDispose(subscribe(this._visibleFilter, (_use, filter) => {
      // @ts-expect-error sortable is a jQuery UI method
      G.$(fieldsDraggable).sortable("option", "disabled", Boolean(filter));
    }));
    this.autoDispose(subscribe(this._hiddenFilter, (_use, filter) => {
      // @ts-expect-error sortable is a jQuery UI method
      G.$(hiddenFieldsDraggable).sortable("option", "disabled", Boolean(filter));
    }));

    return [
      dom("div", { role: "group" }, regionLabelledBy("visible-fields-label"),
        kbJumperAnchor,
        kbFallbackGroup(true),
        fixOutlineOverflow,
        cssHeader(
          cssFieldListHeader(
            dom.text(use => t("Visible {{label}}", { label: use(this._fieldLabel) })),
            { id: "visible-fields-label" },
          ),
          dom.maybe(
            use => Boolean(use(use(this._section.viewFields).getObservable()).length),
            () => (
              cssIconButton(
                icon("Tick"),
                t("Select all"),
                { "aria-describedby": "visible-fields-label" },
                dom.on("click", () => this._setVisibleCheckboxes(fieldsDraggable, true)),
                dom.prop("disabled", this._disabled),
                testId("visible-fields-select-all"),
              )
            ),
          ),
        ),
        this._buildFilterInput(
          this._visibleFilter,
          use => use(use(this._section.viewFields).getObservable()).length,
          "visible",
        ),
        cssFieldsDraggable(
          cssFieldsDraggable.cls("-disabled", this._disabled),
          dom.update(fieldsDraggable, testId("visible-fields")),
        ),
        dom.maybe(this._showVisibleBatchButtons, () =>
          cssRow(
            primaryButton(
              dom.text(use => t("Hide {{label}}", { label: use(this._fieldLabel) })),
              focusFallbackOnDispose(),
              dom.on("click", () => this._removeSelectedFields()),
              testId("visible-hide"),
            ),
            basicButton(
              t("Clear"),
              focusFallbackOnDispose(),
              dom.on("click", () => this._setVisibleCheckboxes(fieldsDraggable, false)),
              testId("visible-clear"),
            ),
            testId("visible-batch-buttons"),
          ),
        ),
      ),
      dom("div", { role: "group" }, regionLabelledBy("hidden-fields-label"),
        kbJumperAnchor,
        kbFallbackGroup(true),
        fixOutlineOverflow,
        cssHeader(
          cssHeaderButton(
            icon(
              "Dropdown",
              dom.style("transform", use => use(this._collapseHiddenFields) ? "rotate(-90deg)" : ""),
            ),
            dom.boolAttr("disabled", this._disabled),
            dom.on("click", () => this._collapseHiddenFields.set(!this._collapseHiddenFields.get())),
            testId("collapse-hidden"),
            // TODO: show `hidden column` only when some fields are hidden
            cssFieldListHeader(dom.text(use => t("Hidden {{label}}", { label: use(this._fieldLabel) }))),
            {
              "id": "hidden-fields-label",
              "aria-controls": "hidden-fields-list",
            },
            dom.attr("aria-expanded", use => use(this._collapseHiddenFields) ? "false" : "true"),
          ),
          dom.maybe(
            use => Boolean(use(this._hiddenFields.getObservable()).length && !use(this._collapseHiddenFields)),
            () => (
              cssIconButton(
                icon("Tick"),
                t("Select all"),
                { "aria-describedby": "hidden-fields-label" },
                dom.on("click", () => this._setHiddenCheckboxes(hiddenFieldsDraggable, true)),
                dom.prop("disabled", this._disabled),
                testId("hidden-fields-select-all"),
              )
            ),
          ),
        ),
        dom(
          "div",
          dom.hide(this._collapseHiddenFields),
          { id: "hidden-fields-list" },
          this._buildFilterInput(
            this._hiddenFilter,
            use => use(this._hiddenFields.getObservable()).length,
            "hidden",
          ),
          cssFieldsDraggable(
            cssFieldsDraggable.cls("-disabled", this._disabled),
            dom.update(
              hiddenFieldsDraggable,
              testId("hidden-fields"),
            ),
          ),
          dom.maybe(this._showHiddenBatchButtons, () =>
            cssRow(
              primaryButton(
                dom.text(use => t("Show {{label}}", { label: use(this._fieldLabel) })),
                focusFallbackOnDispose(),
                dom.on("click", () => this._addSelectedFields()),
                testId("hidden-show"),
              ),
              basicButton(
                t("Clear"),
                focusFallbackOnDispose(),
                dom.on("click", () => this._setHiddenCheckboxes(hiddenFieldsDraggable, false)),
                testId("hidden-clear"),
              ),
              testId("hidden-batch-buttons"),
            ),
          ),
        ),
      ),
    ];
  }

  public async removeField(field: IField) {
    await this._section.removeField(field.getRowId());
  }

  public async addField(column: IField, nextField: ViewFieldRec | null = null) {
    const exists = this._section.viewFields.peek().peek()
      .findIndex(f => f.column.peek().getRowId() === column.id.peek());
    if (exists !== -1) {
      return;
    }
    const parentPos = getFieldNewPosition(this._section.viewFields.peek(), column, nextField);
    const colInfo = {
      parentId: this._section.id.peek(),
      colRef: column.id.peek(),
      parentPos,
    };
    const action = ["AddRecord", null, colInfo];
    await this._gristDoc.docModel.viewFields.sendTableAction(action);
  }

  public changeFieldPosition(field: ViewFieldRec, nextField: ViewFieldRec | null) {
    const parentPos = getFieldNewPosition(this._section.viewFields.peek(), field, nextField);
    const vsfAction = ["UpdateRecord", field.id.peek(), { parentPos }];
    return this._gristDoc.docModel.viewFields.sendTableAction(vsfAction);
  }

  // Set all checkboxes for the visible fields.
  private _setVisibleCheckboxes(visibleFieldsDraggable: Element, checked: boolean) {
    const count = this._setCheckboxesHelper(visibleFieldsDraggable, this._visibleFieldsSelection, checked);
    this._showVisibleBatchButtons.set(checked && count > 0);
  }

  // Set all checkboxes for the hidden fields.
  private _setHiddenCheckboxes(hiddenFieldsDraggable: Element, checked: boolean) {
    const count = this._setCheckboxesHelper(hiddenFieldsDraggable, this._hiddenFieldsSelection, checked);
    this._showHiddenBatchButtons.set(checked && count > 0);
  }

  // A helper to set all checkboxes. Takes care of setting all checkboxes in the dom and updating
  // the selection.
  // This reads the checkboxes from the dom and updates the internal selection based on it,
  // to prevent syncing issues when filtering columns to show.
  private _setCheckboxesHelper(draggable: Element, selection: Set<number>, checked: boolean): number {
    const checkboxes = findCheckboxes(draggable);
    selection.clear();
    checkboxes.forEach((el) => {
      el.checked = checked;
      if (checked) {
        selection.add(Number(el.getAttribute("data-id")));
      }
    });
    return checkboxes.length;
  }

  private _buildFilteredHiddenFields(options: DraggableFieldsOption<ColumnRec>): KoArray<ColumnRec> {
    if (!options.filterFunc && !options.filterTrigger) {
      return this._hiddenFields;
    }

    const filterFunc = options.filterFunc || (() => true);
    const newArray = new KoArray<ColumnRec>();

    const update = () => {
      const newValues = this._hiddenFields.peek().filter(filterFunc);
      if (isEqual(newArray.all(), newValues)) { return; }
      newArray.assign(newValues);
    };
    update();
    this.autoDispose(this._hiddenFields.subscribe(update));
    if (options.filterTrigger) {
      this.autoDispose(subscribe(options.filterTrigger, update));
    }
    return newArray;
  }

  private _buildFilterInput(
    filterObs: Observable<string>,
    getCount: (use: UseCB) => number,
    state: "visible" | "hidden",
  ) {
    // Show when the unfiltered list is long enough, or when a filter is already active so the
    // user can clear it after the list shrinks.
    return dom.maybe(
      use => getCount(use) > FILTER_INPUT_MIN_COUNT || Boolean(use(filterObs)),
      () => {
        let filterInput: HTMLInputElement;
        return cssFilterRow(
          cssFilterIcon("Search"),
          filterInput = cssFilterInput(
            { type: "search", placeholder: t("Filter") },
            inputLabel(
              state === "visible" ? t("Filter visible columns") : t("Filter hidden columns"),
              { showTooltip: false },
            ),
            dom.prop("value", filterObs),
            dom.on("input", (_ev, elem) => filterObs.set(elem.value)),
            onKeyDown({
              // Let input[search] browser behavior happen thanks to "$", so that Esc key clears the input first.
              Escape$: (_ev, elem) => {
                if (!elem.value) {
                  elem.blur();
                }
              },
            }),
            testId(`${state}-filter`),
          ),
          dom.maybe(filterObs, () => cssClearFilterButton(
            icon("CrossSmall"),
            iconLabel(
              state === "visible" ? t("Clear visible columns filter") : t("Clear hidden columns filter"),
              { tooltipText: "Clear" },
            ),
            testId(`${state}-filter-clear`),
            dom.on("click", () => {
              filterObs.set("");
              filterInput.focus();
            }),
          )),
        );
      },
    );
  }

  private _buildHiddenFieldItem(column: IField) {
    const id = column.id.peek();
    const selection = this._hiddenFieldsSelection;

    return cssFieldEntry(
      testId("hidden-field"),
      cssFieldLabel(dom.text(column.label)),
      cssHideIconButton(
        icon("EyeShow"),
        dom.on("click", () => this.addField(column)),
        focusFallbackOnDispose(),
        testId("hide"),
        dom.boolAttr("disabled", this._disabled),
        iconLabel(
          use => t("Show {{label}}", { label: use(column.label) }),
          { tooltipText: t("Show"), tooltipPlacement: "left" },
        ),
      ),
      buildCheckbox(
        { "data-id": String(id) },
        dom.prop("checked", selection.has(id)),
        dom.boolAttr("disabled", this._disabled),
        inputLabel(use => t("Show {{label}} (batch mode)", { label: use(column.label) })),
        dom.on("change", (ev, el) => {
          if (el.checked) {
            selection.add(id);
          } else {
            selection.delete(id);
          }
          this._showHiddenBatchButtons.set(Boolean(selection.size));
        }),
      ),
    );
  }

  private _buildVisibleFieldItem(field: IField) {
    const id = field.id.peek();
    const selection = this._visibleFieldsSelection;

    return cssFieldEntry(
      testId("visible-field"),
      cssFieldLabel(dom.text(field.label)),
      cssHideIconButton(
        icon("EyeHide"),
        dom.on("click", () => this.removeField(field)),
        focusFallbackOnDispose(),
        testId("hide"),
        dom.boolAttr("disabled", this._disabled),
        iconLabel(
          use => t("Hide {{label}}", { label: use(field.label) }),
          { tooltipText: t("Hide"), tooltipPlacement: "left" },
        ),
      ),
      buildCheckbox(
        { "data-id": String(id) },
        dom.prop("checked", selection.has(id)),
        dom.boolAttr("disabled", this._disabled),
        inputLabel(use => t("Hide {{label}} (batch mode)", { label: use(field.label) })),
        dom.on("change", (ev, el) => {
          if (el.checked) {
            selection.add(id);
          } else {
            selection.delete(id);
          }
          this._showVisibleBatchButtons.set(Boolean(selection.size));
        }),
      ),
    );
  }

  private async _removeSelectedFields() {
    const toRemove = Array.from(this._visibleFieldsSelection).sort(gutil.nativeCompare);
    const action = ["BulkRemoveRecord", toRemove];
    await this._gristDoc.docModel.viewFields.sendTableAction(action);
  }

  private async _addSelectedFields() {
    const toAdd = Array.from(this._hiddenFieldsSelection);
    const rowIds = gutil.arrayRepeat(toAdd.length, null);
    const colInfo = {
      parentId: gutil.arrayRepeat(toAdd.length, this._section.id.peek()),
      colRef: toAdd,
    };
    const action = ["BulkAddRecord", rowIds, colInfo];
    await this._gristDoc.docModel.viewFields.sendTableAction(action);
  }
}

function fieldMatchesFilterOrSelection(field: IField, filter: string, selection: Set<number>): boolean {
  const query = normalizeText(filter);
  if (!query) { return true; }
  return normalizeText(field.label.peek()).includes(query) || selection.has(field.id.peek());
}

function getFieldNewPosition(fields: KoArray<ViewFieldRec>, item: IField,
  nextField: ViewFieldRec | null): number | null {
  const index = getItemIndex(fields, nextField);
  return tableUtil.fieldInsertPositions(fields, index, 1)[0];
}

function getItemIndex(collection: KoArray<ViewFieldRec>, item: ViewFieldRec | null): number {
  if (item !== null) {
    return collection.peek().indexOf(item);
  }
  return collection.peek().length;
}

function buildCheckbox(...args: IDomArgs<HTMLInputElement>) {
  return checkbox.cssLabel(
    { style: "flex-shrink: 0;" },
    checkbox.cssCheckboxSquare(
      { type: "checkbox" },
      dom.onKeyDown({ Escape$: (_ev, elem) => { elem.blur(); } }),
      ...args,
    ),
  );
}

// helper to find checkboxes within a draggable list. This assumes that checkboxes are the only
// <input> element in draggableElement.
function findCheckboxes(draggableElement: Element): NodeListOf<HTMLInputElement> {
  return draggableElement.querySelectorAll<HTMLInputElement>("input");
}

// Removes from selection the ids of the fields that appear as deleted in the splice event. Note
// that it can happen that a field appears as deleted and yet belongs to the new array (as a result
// of an `assign` call for instance). In which case the field is to be considered as not deleted.
function unselectDeletedFields(selection: Set<number>, event: { deleted: IField[], array: IField[] }) {
  // go though the difference between deleted fields and the new array.
  const removed: IField[] = difference(event.deleted, event.array);
  for (const field of removed) {
    selection.delete(field.id.peek());
  }
}

// This is only used to apply the class manually on the draggable list elements.
const cssDraggableList = styled("ul", `
  &.ui-sortable-disabled .test-dragger {
    visibility: hidden !important;
    pointer-events: none !important;
    cursor: default !important;
  }
`);

export const cssDragRow = styled("div", `
  display: flex;
  align-items: center;
  margin: 0 16px 0px 0px;
  & > .kf_draggable_content {
    margin: 2px 0;
    flex: 1 1 0px;
    min-width: 0px;
  }
`);

export const cssFieldEntry = styled("div", `
  display: flex;
  background-color: ${theme.hover};
  width: 100%;
  border-radius: 2px;
  margin: 0 8px 0 0;
  padding: 4px 8px;
  cursor: default;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  --icon-color: ${theme.lightText};
`);

// Note: the show/hide icons are actually always displayed,
// just visually hidden when not focused/hovered.
// This is done like that instead of `display: none` to easily support kb nav.
const cssHideIconButton = styled(unstyledButton, `
  flex: none;
  margin-right: 8px;
  line-height: 1;
  --icon-color: ${theme.lightText};
  cursor: pointer;
  border-radius: 2px;
  &:not(:focus, :focus-within, .kf_draggable:hover &) {
    ${visuallyHiddenStyles}
  }
`);

export const cssFieldLabel = styled("span", `
  color: ${theme.text};
  flex: 1 1 auto;
  text-overflow: ellipsis;
  overflow: hidden;
`);

const cssFieldListHeader = styled("span", `
  color: ${theme.text};
  flex: 1 1 0px;
  font-size: ${vars.xsmallFontSize};
  text-transform: uppercase;
`);

const cssRow = styled("div", `
  display: flex;
  margin: 16px;
  gap: 8px;
  --icon-color: ${theme.lightText};
`);

const cssHeader = styled(cssRow, `
  align-items: center;
  justify-content: space-between;
  margin-bottom: 12px;
`);

const cssIconButton = styled(textButton, `
  &:disabled {
    --icon-color: ${theme.controlPrimaryBg};
  };
`);

const cssFieldsDraggable = styled("div", `
  &-disabled {
    pointer-events: none;
    opacity: 0.5;
  }
`);

const cssHeaderButton = styled(unstyledButton, `
  display: flex;
  align-items: center;
`);

const cssFilterRow = styled("div", `
  display: flex;
  align-items: center;
  margin: 0 16px 8px 16px;
  padding: 4px 8px;
  border: 1px solid ${theme.inputBorder};
  border-radius: 3px;
  background-color: ${theme.inputBg};
`);

const cssFilterIcon = styled(icon, `
  flex-shrink: 0;
  margin-right: 6px;
  --icon-color: ${theme.lightText};
`);

const cssFilterInput = styled("input", `
  flex: 1 1 auto;
  min-width: 0;
  border: none;
  outline: none;
  background-color: transparent;
  color: ${theme.inputFg};
  font-size: ${vars.mediumFontSize};
  padding: 0;

  &::placeholder {
    color: ${theme.inputPlaceholderFg};
  }

  /* Hide the native clear button; we render our own. */
  &::-webkit-search-cancel-button {
    -webkit-appearance: none;
  }
`);

const cssClearFilterButton = styled(unstyledButton, `
  flex-shrink: 0;
  margin-left: 4px;
  line-height: 1;
  --icon-color: ${theme.lightText};
  cursor: pointer;
`);
