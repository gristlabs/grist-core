import { GristDoc } from "app/client/components/GristDoc";
import { ColumnFilter } from "app/client/models/ColumnFilter";
import { ColumnFilterMenuModel, IFilterCount } from "app/client/models/ColumnFilterMenuModel";
import { FilterInfo } from "app/client/models/entities/ViewSectionRec";
import { CellValue } from "app/plugin/GristData";

import { assert } from "chai";

describe("ColumnFilterMenuModel", function() {
  // Builds a model for a column of the given type, with one entry per value (each shown once),
  // and returns the displayed labels in the order the filter menu lists them.
  function listedLabels(columnType: string, values: any[]): string[] {
    const valueCount: [CellValue, IFilterCount][] =
      values.map(v => [v, { label: String(v), count: 1, displayValue: v }]);
    const columnFilter = new ColumnFilter("", columnType, columnType, values);
    const model = new ColumnFilterMenuModel({
      columnFilter,
      filterInfo: { isPinned: { peek: () => false } } as unknown as FilterInfo,
      valueCount,
      gristDoc: {} as GristDoc,
    });
    try {
      return model.filteredValues.get().map(([, { label }]) => label);
    } finally {
      model.dispose();
      columnFilter.dispose();
    }
  }

  it("should list negative numbers in ascending order", function() {
    assert.deepEqual(listedLabels("Numeric", [5, -2, 0, -100, -10]), ["-100", "-10", "-2", "0", "5"]);
    assert.deepEqual(listedLabels("Int", [5, -2, 0, -100, -10]), ["-100", "-10", "-2", "0", "5"]);
  });

  it("should list decimals in ascending order", function() {
    assert.deepEqual(listedLabels("Numeric", [1.5, 1.12, 5, 1.05, 1.125]), ["1.05", "1.12", "1.125", "1.5", "5"]);
  });

  it("should list dates before 1970 in chronological order", function() {
    const day = 24 * 60 * 60;
    // 1950-01-01, 1960-06-15, 1969-12-31, 1970-01-01, 1985-05-01.
    const dates = [-631152000, -304732800, -day, 0, 483580800];
    assert.deepEqual(listedLabels("Date", [dates[3], dates[1], dates[4], dates[2], dates[0]]), dates.map(String));
    assert.deepEqual(listedLabels("DateTime", [dates[3], dates[1], dates[4], dates[2], dates[0]]), dates.map(String));
  });

  it("should still show empty and non-numeric values first", function() {
    assert.deepEqual(listedLabels("Numeric", [3, null, -1]), ["null", "-1", "3"]);
    assert.deepEqual(listedLabels("Numeric", [3, "n/a", -1]), ["n/a", "-1", "3"]);
  });

  it("should still use natural ordering for text values", function() {
    assert.deepEqual(listedLabels("Text", ["item10", "item2", "Item1"]), ["Item1", "item2", "item10"]);
  });
});
