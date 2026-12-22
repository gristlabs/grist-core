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

const t = makeT("searchDropdown");

const testId = makeTestId("test-sd-");

export type { HighlightFunc } from "app/client/lib/ACIndex";

export type IOption<T> = (T & string) | IOptionFull<T>;

export interface IDropdownWithSearchOptions<T> {

  // the callback to trigger on selection
  action: (value: T) => void;

  // list of options. If an Observable is given, the dropdown re-reads it when it changes.
  options: (() => IOption<T>[]) | Observable<IOption<T>[]>;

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
  renderItem?: (item: IOptionFull<T>, content: DomContents) => DomElementArg;
}

export class OptionItem<T> implements ACItem, IOptionFull<T> {
  public label = this._params.label;
  public value = this._params.value;
  public disabled = this._params.disabled;
  public cleanText = normalizeText(this.label);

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

  constructor(private _ctl: IOpenController, private _options: IDropdownWithSearchOptions<T>) {
    super();
    this._options.onOpen?.();
    const acItems = this._buildAcItems();
    this._acIndex = new ACIndexImpl<OptionItem<T>>(acItems, this._options.acOptions);
    this._items = Observable.create<OptionItem<T>[]>(this, acItems);
    this._highlightFunc = () => [];
    this._ariaLabelListObs = _options.ariaLabelList ? Observable.create(this, _options.ariaLabelList) : undefined;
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
      ariaLabel: this._ariaLabelListObs,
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
    ];
  }

  private _getOptions(): IOption<T>[] {
    const { options } = this._options;
    return options instanceof Observable ? options.get() : options();
  }

  private _buildAcItems(): OptionItem<T>[] {
    return this._getOptions().map(getOptionFull).map(params => new OptionItem(params));
  }

  private _rebuildIndex() {
    const acItems = this._buildAcItems();
    this._acIndex = new ACIndexImpl<OptionItem<T>>(acItems, this._options.acOptions);
    this._update();
  }

  private _buildItem(item: OptionItem<T>) {
    if (item instanceof TruncatedListItem) {
      return [this._buildTruncatedMsgItem(item), testId("truncated-message")];
    }
    const content = buildHighlightedDom(item.label, this._highlightFunc, cssMatchText);
    return this._options.renderItem ?
      this._options.renderItem(item, content) :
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
    const acResults = this._acIndex.search(this._inputElem.value || "");
    this._highlightFunc = acResults.highlightFunc;
    let items = acResults.items;
    if (items.length < this._acIndex.totalItems) {
      const truncatedLabel = t("Showing {{displayedCount}} of {{totalCount}} items. Search for more.", {
        displayedCount: items.length,
        totalCount: this._acIndex.totalItems,
      });
      items = items.concat(new TruncatedListItem(truncatedLabel) as OptionItem<T>);
      this._ariaLabelListObs?.set(
        this._options.ariaLabelList ?
          `${this._options.ariaLabelList} - ${truncatedLabel}` :
          truncatedLabel,
      );
    } else {
      this._ariaLabelListObs?.set(this._options.ariaLabelList);
    }
    this._items.set(items);
    this._simpleList.setSelected(acResults.selectIndex);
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
