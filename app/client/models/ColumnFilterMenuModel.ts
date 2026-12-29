import { GristDoc } from "app/client/components/GristDoc";
import { normalizeText } from "app/client/lib/ACIndex";
import { ColumnFilter } from "app/client/models/ColumnFilter";
import { FilterInfo } from "app/client/models/entities/ViewSectionRec";
import { nativeCompare } from "app/common/gutil";
import { CellValue } from "app/plugin/GristData";

import { Computed, Disposable, Observable } from "grainjs";
import escapeRegExp from "lodash/escapeRegExp";
import isNull from "lodash/isNull";

const MAXIMUM_SHOWN_FILTER_ITEMS = 500;

export interface IFilterCount {

  // label is the formatted value
  label: string;

  // number of occurences in the table
  count: number;

  // displayValue is the underlying value (from the display column, if any), useful to perform
  // comparison
  displayValue: any;
}

type ICompare<T> = (a: T, b: T) => number;

const localeCompare = new Intl.Collator("en-US", { numeric: true }).compare;

interface ColumnFilterMenuModelParams {
  columnFilter: ColumnFilter;
  filterInfo: FilterInfo;
  valueCount: [CellValue, IFilterCount][];
  gristDoc: GristDoc;
  limitShow?: number;
}

export class ColumnFilterMenuModel extends Disposable {
  public readonly columnFilter = this._params.columnFilter;

  public readonly filterInfo = this._params.filterInfo;

  public readonly gristDoc = this._params.gristDoc;

  public readonly initialPinned = this.filterInfo.isPinned.peek();

  public readonly limitShown = this._params.limitShow ?? MAXIMUM_SHOWN_FILTER_ITEMS;

  public readonly searchValue = Observable.create(this, "");

  public readonly isSortedByCount = Observable.create(this, false);

  // computes a set of all keys that matches the search text.
  public readonly filterSet = Computed.create(this, this.searchValue, (_use, searchValue) => {
    const searchRegex = new RegExp(escapeRegExp(normalizeText(searchValue)), "i");
    const showAllOptions = ["Bool", "Choice", "ChoiceList"].includes(this.columnFilter.columnType);
    return new Set(
      this._params.valueCount
        .filter(([_, { label, count }]) => (showAllOptions ? true : count) && searchRegex.test(normalizeText(label)))
        .map(([key]) => key),
    );
  });

  // computes the sorted array of all values (ie: pair of key and IFilterCount) that matches the search text.
  public readonly filteredValues = Computed.create(
    this, this.filterSet, this.isSortedByCount,
    (_use, filter, isSortedByCount) => {
      // Decide which property to sort the labels by.
      // - For columns of type text use the label property (which is what we are showing)
      // - For other types use the displayValue property (which is the underlying value)
      // For text we need labels - which we assume are the same as values, because we for markdown widget
      // the label is actually different (it doesn't have links, so the order can be different).
      // TODO: The comparator below is not comparing labels (strings) but actual values (like boolean or numbers),
      // as this is the value of the `displayValue` column (though it uses localeCompare for strings).
      // For anyone reading this here is the context https://phab.getgrist.com/D3441 (sorry for the private repo).
      const displayValue = this.columnFilter.visibleColumnType === "Text" ? "label" : "displayValue";
      const prop: keyof IFilterCount = isSortedByCount ? "count" : displayValue;
      let isShownFirst: (val: any) => boolean = isNull;
      if (["Date", "DateTime", "Numeric", "Int"].includes(this.columnFilter.visibleColumnType)) {
        isShownFirst = val => isNull(val) || isNaN(val);
      }

      const comparator: ICompare<any> = (a, b) => {
        if (isShownFirst(a)) { return -1; }
        if (isShownFirst(b)) { return 1; }
        // The collator would compare numbers as text, misordering negatives, decimals and pre-1970 dates.
        if (typeof a === "number" && typeof b === "number") { return nativeCompare(a, b); }
        return localeCompare(a,  b);
      };

      return this._params.valueCount
        .filter(([key]) => filter.has(key))
        .sort((a, b) => comparator(a[1][prop], b[1][prop]));
    },
  );

  // computes the array of all values that does NOT matches the search text
  public readonly otherValues = Computed.create(this, this.filterSet, (_use, filter) => {
    return this._params.valueCount.filter(([key]) => !filter.has(key));
  });

  // computes the array of keys that matches the search text
  public readonly filteredKeys = Computed.create(this, this.filterSet, (_use, filter) => {
    return this._params.valueCount
      .filter(([key]) => filter.has(key))
      .map(([key]) => key);
  });

  public readonly valuesBeyondLimit = Computed.create(this, this.filteredValues, (_use, filteredValues) => {
    return filteredValues.slice(this.limitShown);
  });

  constructor(private _params: ColumnFilterMenuModelParams) {
    super();
  }
}
