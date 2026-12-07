// Parts of the Raw data page about syncing tables, which a build can replace with its own.

import type { GristDoc } from "app/client/components/GristDoc";
import type { TableRec } from "app/client/models/DocModel";
import type { DomContents } from "grainjs";

export { buildSyncTablesButton, buildTableSyncInfo } from "app/client/ui/TableSyncCore";

/** Sync status of a table that is synced from another document, shown in the list of tables. */
export function buildSyncTargetBadge(gristDoc: GristDoc, table: TableRec): DomContents {
  return null;
}

/** Menu items of a table that is synced from another document. */
export function buildSyncTargetMenuItems(gristDoc: GristDoc, table: TableRec): DomContents[] {
  return [];
}

/** Menu items of a table that other documents may sync. */
export function buildSyncSourceMenuItems(gristDoc: GristDoc, table: TableRec): DomContents[] {
  return [];
}
