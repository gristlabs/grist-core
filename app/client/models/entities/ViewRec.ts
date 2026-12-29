import { KoArray } from "app/client/lib/koArray";
import * as koUtil from "app/client/lib/koUtil";
import { DocModel, IRowModel, PageRec, recordSet, refRecord } from "app/client/models/DocModel";
import { TabBarRec, TableRec, ViewSectionRec } from "app/client/models/DocModel";
import * as modelUtil from "app/client/models/modelUtil";
import { BoxSpec } from "app/common/BoxSpec";

import * as ko from "knockout";

// Represents a view (now also referred to as a "page") containing one or more view sections.
export interface ViewRec extends IRowModel<"_grist_Views"> {
  viewSections: ko.Computed<KoArray<ViewSectionRec>>;
  tabBarItem: ko.Computed<KoArray<TabBarRec>>;

  layoutSpecObj: modelUtil.SaveableObjObservable<BoxSpec>;

  // An observable for the ref of the section last selected by the user.
  activeSectionId: ko.Computed<number>;

  // This is active collapsed section id. Set when the widget is clicked.
  activeCollapsedSectionId: ko.Observable<number>;

  // RegionFocusSwitcher updates this so that the view knows the current state of focused regions:
  // - 'out' means the view region is not focused
  // - 'in' means the view region is focused
  // - 'related' means the currently focused region is not the view but something related to it (e.g. the creator panel)
  focusedRegionState: ko.Observable<"out" | "in" | "related">;

  // Saved collapsed sections.
  collapsedSections: ko.Computed<number[]>;

  // Active collapsed sections, changed by the user, can be different from the
  // saved collapsed sections, for a brief moment (editor is buffering changes).
  activeCollapsedSections: ko.Observable<number[]>;

  activeSection: ko.Computed<ViewSectionRec>;

  // If the active section is removed, set the next active section to be the default.
  _isActiveSectionGone: ko.Computed<boolean>;

  page: ko.Computed<PageRec | null>;

  // The name to show for this page. A page created along with an unnamed table is stored under
  // that table's identifier (e.g. "Table1"); it is shown under the table's default name instead,
  // which is in the user's language.
  nameDef: ko.Computed<string>;

  // The table this page was created with, if any.
  ownTable: ko.Computed<TableRec | null>;
  // True when this page was created with a table and has since been given a name of its own.
  hasOwnName: ko.Computed<boolean>;
  // Takes the page's own name away: it is named after its table again, and renamed with it.
  clearName: () => Promise<void>;
}

export function createViewRec(this: ViewRec, docModel: DocModel): void {
  this.nameDef = this.autoDispose(ko.pureComputed(() => {
    const name = this.name();
    const table = docModel.allTables.all().find(tb => tb.tableId() === name);
    return table && !table.tableName() ? table.tableNameDef() : name;
  }));

  this.ownTable = this.autoDispose(ko.pureComputed(() =>
    docModel.allTables.all().find(tb => tb.primaryViewId() === this.id()) || null));
  this.hasOwnName = this.autoDispose(ko.pureComputed(() => {
    const table = this.ownTable();
    return Boolean(table) && this.name() !== (table!.tableName() || table!.tableId());
  }));
  this.clearName = async () => {
    const table = this.ownTable.peek();
    if (table) {
      // A page stored under its table's name (or identifier, when the table has no name) follows it.
      await this.name.saveOnly(table.tableName.peek() || table.tableId.peek());
    }
  };

  this.viewSections = recordSet(this, docModel.viewSections, "parentId");
  this.tabBarItem = recordSet(this, docModel.tabBar, "viewRef");

  this.layoutSpecObj = modelUtil.jsonObservable(this.layoutSpec);

  this.activeCollapsedSectionId = ko.observable(0);
  this.focusedRegionState = ko.observable<"out" | "in" | "related">("in");

  this.collapsedSections = this.autoDispose(ko.pureComputed(() => {
    const allSections = new Set(this.viewSections().all().map(x => x.id()));
    const collapsed: number[] = (this.layoutSpecObj().collapsed || []).map(x => x.leaf as number);
    return collapsed.filter(x => allSections.has(x));
  }));
  this.activeCollapsedSections = ko.observable(this.collapsedSections.peek());

  // An observable for the ref of the section last selected by the user.
  this.activeSectionId = koUtil.observableWithDefault(ko.observable(), () => {
    // The default function which is used when the conditional case is true.
    // Read may occur for recently disposed sections, must check condition first.
    // `!this.getRowId()` implies that this is an empty (non-existent) view record
    // which happens when viewing the raw data tables, in which case the default is no active view section.

    if (this.isDisposed() || !this.getRowId()) { return 0; }
    const all = this.viewSections().all();
    const collapsed = new Set(this.collapsedSections());
    const visible = all.filter(x => !collapsed.has(x.id()));

    // Default to the first leaf from layoutSpec (which corresponds to the top-left section), or
    // fall back to the first item in the list if anything goes wrong (previous behavior).
    const firstLeaf = getFirstLeaf(this.layoutSpecObj.peek());
    const result = visible.find(s => s.id() === firstLeaf) ? firstLeaf as number :
      (visible[0]?.id() || 0);
    return result;
  });

  this.activeSection = refRecord(docModel.viewSections, this.activeSectionId);

  // If the active section is removed, set the next active section to be the default.
  this._isActiveSectionGone = this.autoDispose(ko.computed(() => this.activeSection()._isDeleted()));
  this.autoDispose(this._isActiveSectionGone.subscribe((gone) => {
    if (gone) {
      this.activeSectionId(0);
    }
  }));

  this.page = this.autoDispose(ko.pureComputed(() => {
    const viewRef = this.id();
    return docModel.allPages().find(p => p.viewRef() === viewRef) ?? null;
  }));
}

function getFirstLeaf(layoutSpec: BoxSpec | undefined): BoxSpec["leaf"] {
  while (layoutSpec?.children?.length) {
    layoutSpec = layoutSpec.children[0];
  }
  return layoutSpec?.leaf;
}
