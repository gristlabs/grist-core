import { TableDataAction } from "app/common/DocActions";
import { ActiveDocSource } from "app/server/lib/Export";
import { doMakeXLSXFromOptions, getWorksheetName } from "app/server/lib/workerExporter";

import { PassThrough } from "stream";
import { buffer } from "stream/consumers";

import { assert } from "chai";
import { Workbook } from "exceljs";

describe("workerExporter", function() {
  // Returns worksheet names for a series of tables exported to the same workbook.
  function getNames(...tableNames: string[]) {
    const usedNames = new Set<string>();
    return tableNames.map(name => getWorksheetName(name, usedNames));
  }

  it("should truncate only long worksheet names", function() {
    const names = ["Table1", "Table1 2", "x".repeat(31), "", ""];
    assert.deepEqual(getNames(...names), names);
    assert.deepEqual(getNames("x".repeat(50)), ["x".repeat(31)]);
    // The new end of the name should be valid too.
    assert.deepEqual(getNames("x".repeat(29) + " 'yyy"), ["x".repeat(29)]);
    assert.deepEqual(getNames("x".repeat(30) + "\u{1F600}"), ["x".repeat(30)]);
  });

  it("should number worksheet names that are the same for Excel", function() {
    assert.deepEqual(getNames("People", "PEOPLE", "People 2", "people?"),
      ["People", "PEOPLE 2", "People 2 2", "people 3"]);
    const names = getNames(...Array(12).fill("x".repeat(50)));
    assert.deepEqual([names[1], names[11]], ["x".repeat(29) + " 2", "x".repeat(28) + " 12"]);
  });

  it("should export a document with long table names", async function() {
    const tableIds = ["Demarche_128651_repetable_informations_1", "Demarche_128651_repetable_informations_2"];
    const source: ActiveDocSource = {
      getDocName: async () => "Doc",
      fetchMetaTables: async () => ({
        _grist_DocInfo: ["TableData", "_grist_DocInfo", [1], { documentSettings: ["{}"] }],
        _grist_Tables: ["TableData", "_grist_Tables", [1, 2],
          { tableId: tableIds, primaryViewId: [0, 0], summarySourceTable: [0, 0] }],
        _grist_Tables_column: ["TableData", "_grist_Tables_column", [], {}],
      }),
      fetchTable: async (tableId): Promise<TableDataAction> => ["TableData", tableId, [], {}],
    };
    const stream = new PassThrough();
    const [content] = await Promise.all([buffer(stream), doMakeXLSXFromOptions(source, false, stream, {})]);
    const workbook = new Workbook();
    await workbook.xlsx.load(content as any);
    assert.deepEqual(workbook.worksheets.map(ws => ws.name),
      ["Demarche_128651_repetable_infor", "Demarche_128651_repetable_inf 2"]);
  });
});
