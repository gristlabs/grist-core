// A dropdown with a search input to better navigate long list with
// keyboard. Dropdown features a search input and reoders the list of
// items to bring best matches at the top.

import { ACIndexImpl, ACIndexOptions, ACItem, buildHighlightedDom, HighlightFunc,
  normalizeText } from "app/client/lib/ACIndex";
import { makeT } from "app/client/lib/localization";
import { getOptionFull, SimpleList } from "app/client/lib/simpleList";
import { theme, vars } from "app/client/ui2018/cssVars";
import { icon } from "app/client/ui2018/icons";
import { menuDivider } from "app/client/ui2018/menus";

import { Disposable, dom, DomContents, DomElementArg, DomElementMethod, IOptionFull, makeTestId,
  Observable, styled } from "grainjs";
import mergeWith from "lodash/mergeWith";
import { cssMenuItem, defaultMenuOptions, IOpenController, IPopupOptions, setPopupToFunc } from "popweasel";
import { uniqueId } from "underscore";

const t = makeT("searchDropdown");

const testId = makeTestId("test-sd-");

export type { HighlightFunc } from "app/client/lib/ACIndex";

export type IOption<T> = (T & string) | IOptionFull<T>;

/** A titled section of dropdown options, shown while the search is empty. */
export interface IDropdownGroup<T> {
  heading: string;
  options: IOption<T>[];
}

export type IDropdownOptions<T> = IOption<T>[] | IDropdownGroup<T>[];

function isDropdownGroupList<T>(options: IDropdownOptions<T>): options is IDropdownGroup<T>[] {
  return options.length > 0 && typeof options[0] === "object" && options[0] !== null &&
    "heading" in options[0] && "options" in options[0];
}

export interface IDropdownWithSearchOptions<T> {

  // the callback to trigger on selection
  action: (value: T) => void;

  // list of options. If an Observable is given, the dropdown re-reads it when it changes.
  // Grouped options show headings while the search is empty. While filtering, groups are
  // ignored and matches are ranked across the whole list.
  options: (() => IDropdownOptions<T>) | Observable<IDropdownOptions<T>>;

  /** Called when the dropdown menu is created (opened). */
  onOpen?: () => void;

  /** Called when the dropdown menu is disposed. */
  onClose?: () => void;

  // place holder for the search input. Default to 'Search'
  placeholder?: string;

  /** Label for the search input, vocalized by screen readers, but not shown. */
  ariaLabelInput?: string;

  /** Label for the options list, vocalized by screen readers, but not shown. */
  ariaLabelList?: string;

  // popup options
  popupOptions?: IPopupOptions;

  /** ACIndexOptions to use for indexing and searching items. */
  acOptions?: ACIndexOptions;

  /**
   * If set, the width of the dropdown menu will be equal to that of
   * the trigger element.
   */
  matchTriggerElemWidth?: boolean;

  /**
   * Optional custom rendering for an option. Receives the option and the default
   * highlighted label, so callers can wrap items in links or add extra content.
   */
  renderItem?: (item: IOptionFull<T>, content: DomContents, highlightFunc: HighlightFunc) => DomElementArg;

  /** Extra CSS class for the floating menu element. */
  menuClass?: string;

  /** Optional heading for the list, shown below the search input. */
  heading?: string;
}

export class OptionItem<T> implements ACItem, IOptionFull<T> {
  public label = this._params.label;
  public value = this._params.value;
  public disabled = this._params.disabled;
  public cleanText = normalizeText(this.label);
  public groupHeading?: string;
  public header?: boolean;

  constructor(private _params: IOptionFull<T>) {

  }
}

class TruncatedListItem<T> extends OptionItem<T> {
  constructor(label: string) {
    super({
      label,
      value: "" as unknown as T,
      disabled: true,
    });
  }
}

class GroupHeaderItem<T> extends OptionItem<T> {
  public header = true;

  constructor(label: string) {
    super({
      label,
      value: "" as unknown as T,
      disabled: true,
    });
  }
}

export function dropdownWithSearch<T>(options: IDropdownWithSearchOptions<T>): DomElementMethod {
  return (elem) => {
    const popupOptions = mergeWith(
      {}, defaultMenuOptions, options.popupOptions,
      (_objValue: any, srcValue: any) => Array.isArray(srcValue) ? srcValue : undefined,
    );
    setPopupToFunc(
      elem,
      ctl => (DropdownWithSearch<T>).create(null, ctl, options),
      popupOptions,
    );
  };
}

class DropdownWithSearch<T> extends Disposable {
  private _items: Observable<OptionItem<T>[]>;
  private _acIndex: ACIndexImpl<OptionItem<T>>;
  private _inputElem: HTMLInputElement;
  private _simpleList: SimpleList<T>;
  private _highlightFunc: HighlightFunc;
  private _ariaLabelListObs: Observable<string | undefined> | undefined;
  private _groups: IDropdownGroup<T>[] | null = null;
  private _acOptions: ACIndexOptions;
  private _headingId: string | undefined;

  constructor(private _ctl: IOpenController, private _options: IDropdownWithSearchOptions<T>) {
    super();
    this._options.onOpen?.();
    const acItems = this._buildAcItems();
    this._acOptions = this._buildAcOptions();
    this._acIndex = new ACIndexImpl<OptionItem<T>>(acItems, this._acOptions);
    this._items = Observable.create<OptionItem<T>[]>(this, acItems);
    this._highlightFunc = () => [];
    this._ariaLabelListObs = _options.ariaLabelList ? Observable.create(this, _options.ariaLabelList) : undefined;
    this._headingId = _options.heading ? uniqueId("sd-list-heading-") : undefined;
    this._simpleList = this._buildSimpleList();
    this._simpleList.listenKeys(this._inputElem);
    this._inputElem.setAttribute("aria-controls", this._simpleList.listboxId);
    this._update();
    // auto-focus the search input
    setTimeout(() => this._inputElem.focus(), 1);
    if (this._options.options instanceof Observable) {
      this.autoDispose(this._options.options.addListener(() => this._rebuildIndex()));
    }
    this._ctl.onDispose(() => _options.onClose?.());
  }

  public get content(): HTMLElement {
    return this._simpleList.content;
  }

  private _buildSimpleList() {
    const action = this._action.bind(this);
    const headerDom = this._buildHeader.bind(this);
    const renderItem = this._buildItem.bind(this);
    return (SimpleList<T>).create(this, this._ctl, this._items, action, {
      matchTriggerElemWidth: this._options.matchTriggerElemWidth,
      headerDom,
      renderItem,
      menuClass: this._options.menuClass,
      ariaLabel: this._ariaLabelListObs,
      ariaLabelledBy: this._headingId,
      onSelectedChange: (selectedItem) => {
        if (selectedItem?.id) {
          this._inputElem.setAttribute("aria-activedescendant", selectedItem.id);
        } else {
          this._inputElem.removeAttribute("aria-activedescendant");
        }
      },
    });
  }

  private _buildHeader() {
    return [
      cssMenuHeader(
        cssSearchIcon("Search"),
        this._inputElem = cssSearch(
          {
            "placeholder": this._options.placeholder || t("Search"),
            "role": "combobox",
            "aria-autocomplete": "list",
            "aria-expanded": "true",
            "aria-label": this._options.ariaLabelInput ||
              this._options.placeholder || t("Search"),
          },
          dom.on("input", () => { this._update(); }),
          dom.on("blur", () => setTimeout(() => this._inputElem.focus(), 0)),
        ),

        // Prevents click on header to close menu
        dom.on("click", ev => ev.stopPropagation()),
        testId("search"),
      ),
      cssMenuDivider(),
      this._options.heading ? cssMenuHeading(this._options.heading, {
        id: this._headingId,
        role: "presentation",
      }) : null,
    ];
  }

  private _getRawOptions(): IDropdownOptions<T> {
    const { options } = this._options;
    return options instanceof Observable ? options.get() : options();
  }

  private _buildAcOptions(): ACIndexOptions {
    if (!this._groups) {
      return this._options.acOptions || {};
    }
    return {
      keepOrder: false,
      showNonMatchingItems: false,
      maxResults: 1000,
      ...this._options.acOptions,
    };
  }

  private _buildAcItems(): OptionItem<T>[] {
    const raw = this._getRawOptions();
    if (isDropdownGroupList(raw)) {
      this._groups = raw;
      const items: OptionItem<T>[] = [];
      for (const group of raw) {
        for (const option of group.options) {
          const item = new OptionItem(getOptionFull(option));
          item.groupHeading = group.heading;
          items.push(item);
        }
      }
      return items;
    }
    this._groups = null;
    return raw.map(getOptionFull).map(params => new OptionItem(params));
  }

  private _rebuildIndex() {
    const acItems = this._buildAcItems();
    this._acOptions = this._buildAcOptions();
    this._acIndex = new ACIndexImpl<OptionItem<T>>(acItems, this._acOptions);
    this._update();
  }

  private _buildItem(item: OptionItem<T>) {
    if (item instanceof TruncatedListItem) {
      return [this._buildTruncatedMsgItem(item), testId("truncated-message")];
    }
    const content = buildHighlightedDom(item.label, this._highlightFunc, cssMatchText);
    return this._options.renderItem ?
      this._options.renderItem(item, content, this._highlightFunc) :
      [content, testId("searchable-list-item")];
  }

  private _buildTruncatedMsgItem(item: TruncatedListItem<T>) {
    return cssTruncatedMessageItem(
      item.label,
      // Prevents click to close menu
      dom.on("click", ev => ev.stopPropagation()),
    );
  }

  private _update() {
    const searchText = this._inputElem.value || "";
    const acResults = this._acIndex.search(searchText);
    this._highlightFunc = acResults.highlightFunc;
    const matchedItems = acResults.items;
    // Keep groups only for the unfiltered list. Once the user types, rank matches across groups.
    let items = this._groups && !normalizeText(searchText) ?
      this._buildGroupedItems(matchedItems) : matchedItems;
    const matchCount = acResults.matchCount ?? this._acIndex.totalItems;
    const showOnlyMatching = Boolean(searchText && this._acOptions.showNonMatchingItems === false);
    const shownCount = matchedItems.length;
    const totalCount = showOnlyMatching ? matchCount : this._acIndex.totalItems;
    if (shownCount < totalCount) {
      const truncatedLabel = t("Showing {{displayedCount}} of {{totalCount}} items. Search for more.", {
        displayedCount: shownCount,
        totalCount,
      });
      items = items.concat(new TruncatedListItem(truncatedLabel) as OptionItem<T>);
      this._ariaLabelListObs?.set(
        this._options.ariaLabelList ?
          `${this._options.ariaLabelList} - ${truncatedLabel}` :
          truncatedLabel,
      );
    } else if (showOnlyMatching && shownCount === 0) {
      const emptyLabel = t("No matching items");
      items = [new TruncatedListItem(emptyLabel) as OptionItem<T>];
      this._ariaLabelListObs?.set(
        this._options.ariaLabelList ?
          `${this._options.ariaLabelList} - ${emptyLabel}` :
          emptyLabel,
      );
    } else {
      this._ariaLabelListObs?.set(this._options.ariaLabelList);
    }
    this._items.set(items);
    const selectedItem = acResults.selectIndex >= 0 ? matchedItems[acResults.selectIndex] : null;
    this._simpleList.setSelected(selectedItem ? items.indexOf(selectedItem) : -1);
  }

  private _buildGroupedItems(matchedItems: OptionItem<T>[]): OptionItem<T>[] {
    const matched = new Set(matchedItems);
    const items: OptionItem<T>[] = [];
    for (const group of this._groups || []) {
      const groupItems = matchedItems.filter(item => matched.has(item) && item.groupHeading === group.heading);
      if (groupItems.length === 0) { continue; }
      items.push(new GroupHeaderItem(group.heading));
      items.push(...groupItems);
    }
    return items;
  }

  private _action(value: T | null) {
    // If value is null, simply close the menu. This happens when pressing enter with no element
    // selected.
    if (value !== null) {
      this._options.action(value);
    }
    this._ctl.close();
  }
}

const cssMatchText = styled("span", `
  color: ${theme.autocompleteMatchText};
  .${cssMenuItem.className}-sel & {
    color: ${theme.autocompleteSelectedMatchText};
  }
`);
const cssMenuHeading = styled("div", `
  margin: 8px 24px;
  margin-bottom: 4px;
  font-weight: 700;
  text-transform: uppercase;
  font-size: ${vars.xsmallFontSize};
  color: ${theme.darkText};
`);
const cssMenuHeader = styled("div", `
  display: flex;
  padding: 13px 17px 15px 17px;
`);
const cssSearchIcon = styled(icon, `
  --icon-color: ${theme.lightText};
  flex-shrink: 0;
  margin-left: auto;
  margin-right: 4px;
`);
const cssSearch = styled("input", `
  color: ${theme.inputFg};
  background-color: ${theme.inputBg};
  flex-grow: 1;
  min-width: 1px;
  -webkit-appearance: none;
  -moz-appearance: none;

  font-size: ${vars.mediumFontSize};

  margin: 0px 16px 0px 8px;
  padding: 0px;
  border: none;
  outline: none;
  outline-offset: 3px;

  &::placeholder {
    color: ${theme.inputPlaceholderFg};
  }
`);
const cssMenuDivider = styled(menuDivider, `
  flex-shrink: 0;
  margin: 0;
`);
const cssTruncatedMessageItem = styled("div", `
  color: ${theme.inputPlaceholderFg};
`);
