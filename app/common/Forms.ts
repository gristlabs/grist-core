import { DocData } from "app/common/DocData";
import { isRealFormulaColumn } from "app/common/gristTypes";
import { safeJsonParse } from "app/common/gutil";

import sortBy from "lodash/sortBy";
import { v4 as uuidv4 } from "uuid";

/**
 * Number of fields a reset form starts with.
 */
export const INITIAL_FIELDS_COUNT = 9;

/**
 * A node in a recursive, tree-like hierarchy comprising the layout of a form.
 */
export interface FormLayoutNode {
  /** Unique ID of the node. Used by FormView. */
  id: string;
  type: FormLayoutNodeType;
  children?: FormLayoutNode[];
  // Used by Layout.
  submitText?: string;
  successURL?: string;
  successText?: string;
  anotherResponse?: boolean;
  // Used by Field.
  formRequired?: boolean;
  leaf?: number;
  // Used by Label and Paragraph.
  text?: string;
  // Used by Paragraph.
  alignment?: string;
}

export type FormLayoutNodeType =
  | "Paragraph" |
  "Section" |
  "Columns" |
  "Submit" |
  "Placeholder" |
  "Layout" |
  "Field" |
  "Label" |
  "Separator" |
  "Header";

/**
 * Whether a saved layout is a form layout. A widget changed to a form may keep the layout of its
 * old type.
 */
export function isFormLayout(layoutSpec: unknown): layoutSpec is FormLayoutNode {
  return (layoutSpec as FormLayoutNode | null)?.type === "Layout";
}

/**
 * Parses a saved form layout. An empty one is no layout (so getFormLayout will build all fields),
 * and one that doesn't parse is a malformed form layout, with no fields.
 */
export function parseFormLayoutSpec(layoutSpec: string | undefined): unknown {
  return safeJsonParse(layoutSpec || "null", { type: "Layout" });
}

/**
 * A plain layout with all the given fields.
 */
function buildPlainFormLayout(fieldIds: number[]): FormLayoutNode {
  return {
    id: uuidv4(),
    type: "Layout",
    children: [
      {
        id: uuidv4(),
        type: "Section",
        children: fieldIds.map(leaf => ({ id: uuidv4(), type: "Field", leaf })),
      },
      { id: uuidv4(), type: "Submit" },
    ],
  };
}

/**
 * Returns the layout a form shows, which decides the fields it shows, edits and accepts: the saved
 * form layout, without malformed nodes or fields not in `fieldIds`, or if none is saved, a plain
 * one with all `fieldIds`.
 */
export function getFormLayout(layoutSpec: unknown, fieldIds: number[]): FormLayoutNode {
  if (!isFormLayout(layoutSpec)) { return buildPlainFormLayout(fieldIds); }
  // Only a field has a leaf.
  return { ...layoutSpec, leaf: undefined, children: cleanChildren(layoutSpec.children, new Set(fieldIds)) };
}

/**
 * Returns the layout of a form section, as getFormLayout does, and its fields in layout order.
 */
export function getFormSectionLayout(docData: Pick<DocData, "getMetaTable">, sectionId: number) {
  const section = docData.getMetaTable("_grist_Views_section").getRecord(sectionId);
  const columns = docData.getMetaTable("_grist_Tables_column");
  const fieldsTable = docData.getMetaTable("_grist_Views_section_field");
  const fields = sortBy(fieldsTable.filterRecords({ parentId: sectionId }), "parentPos");
  const formFieldIds = fields
    .filter((field) => {
      const col = columns.getRecord(field.colRef);
      return col && !isRealFormulaColumn(col);
    })
    .map(field => field.id);
  const layout = getFormLayout(parseFormLayoutSpec(section?.layoutSpec), formFieldIds);
  return { layout, fields: getFormLayoutFieldIds(layout).map(id => fieldsTable.getRecord(id)!) };
}

/**
 * Lists the field ids in a form layout.
 */
function getFormLayoutFieldIds(layout: FormLayoutNode): number[] {
  const fieldIds: number[] = [];
  const visit = (node: FormLayoutNode) => {
    if (node.type === "Field" && node.leaf) { fieldIds.push(node.leaf); }
    node.children?.forEach(visit);
  };
  visit(layout);
  return fieldIds;
}

/**
 * Returns a copy of `layoutSpec` with any fields that don't exist
 * in `fieldIds` removed. Optionally if the fieldIds is a map of old to new
 * field ids, the fields will be updated to the new field ids.
 * Malformed nodes are removed too, with everything in them.
 */
export function cleanFormLayoutSpec(
  layoutSpec: FormLayoutNode,
  fieldIds: Set<number> | Record<number, number>,
): FormLayoutNode | null {
  if (typeof layoutSpec?.type !== "string") { return null; }
  if (layoutSpec.type === "Field" || layoutSpec.leaf) {
    // Only a field has a leaf, and it has no children.
    const oldLeaf = layoutSpec.type === "Field" ? layoutSpec.leaf : undefined;
    const leaf = oldLeaf && (fieldIds instanceof Set ? fieldIds.has(oldLeaf) && oldLeaf : fieldIds[oldLeaf]);
    return leaf ? { ...layoutSpec, leaf, children: undefined } : null;
  }
  // Only these nodes show their children.
  const isContainer = ["Layout", "Section", "Columns"].includes(layoutSpec.type);
  return { ...layoutSpec, children: isContainer ? cleanChildren(layoutSpec.children, fieldIds) : undefined };
}

function cleanChildren(children: unknown, fieldIds: Set<number> | Record<number, number>) {
  if (!Array.isArray(children)) { return undefined; }
  return children
    .map(child => cleanFormLayoutSpec(child, fieldIds))
    .filter((child): child is FormLayoutNode => child !== null);
}
