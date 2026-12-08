/**
 * This files contains helpers to add alternative texts to elements so that people
 * using assistive technologies, i.e. screen readers,
 * can understand all non-textual content, and all textual content relying on visual cues to be fully understandable.
 *
 * Those helpers create useful constraints to prevent creating inaccessible content
 * by mistake. aria-label and aria-labelledby can be easy to misuse as their behavior
 * can noticeably change depending on the usage context.
 *
 * You should stick to using those helpers and the `visuallyHidden` helper to create alt texts
 * instead of directly setting aria-label and aria-labelledby in the code.
 *
 * See https://ericwbailey.website/published/aria-label-is-a-code-smell/
 */
import { onceAttached } from "app/client/lib/domUtils";
import { visuallyHidden } from "app/client/ui2018/visuallyHidden";

import { BindableValue, dom, DomElementMethod, subscribeElem } from "grainjs";

type NameableKind = "region" | "input" | "icon";

type AttrRoleValues = { default?: string } & Record<string, string | undefined>;
type TagRoleMapping = Record<string, string | Record<string, AttrRoleValues>>;

const REGION_TAGS_ROLE_MAPPING: TagRoleMapping = {
  MAIN: "main",
  NAV: "navigation",
  HEADER: "banner",
  FOOTER: "contentinfo",
  ASIDE: "complementary",
  SECTION: "region",
  FORM: "form",
  DIALOG: "dialog",
  UL: "list",
  OL: "list",
  FIELDSET: "group",
};

const REGION_ROLES = new Set([
  "main", "navigation", "banner", "contentinfo", "complementary", "region", "form", "search",
  "dialog", "alertdialog", "group", "radiogroup", "toolbar", "menu", "menubar", "tablist",
  "tabpanel", "list", "listbox", "grid", "tree", "article",
]);

const INPUT_TAGS_ROLE_MAPPING: TagRoleMapping = {
  INPUT: {
    type: {
      default: "textbox",
      text: "textbox",
      number: "spinbutton",
      search: "searchbox",
      checkbox: "checkbox",
      radio: "radio",
      range: "slider",
    },
  },
  SELECT: "listbox",
  TEXTAREA: "textbox",
};

const INPUT_ROLES = new Set([
  "textbox", "searchbox", "spinbutton", "combobox", "listbox", "checkbox", "radio", "switch",
  "slider",
]);

const ACTION_TAGS_ROLE_MAPPING: TagRoleMapping = {
  BUTTON: "button",
  A: "link",
  SUMMARY: "button",
  INPUT: {
    type: {
      button: "button",
      submit: "button",
      reset: "button",
    },
  },
  SELECT: "listbox",
  TEXTAREA: "textbox",
};

const ACTION_ROLES = new Set([
  "button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "option", "treeitem",
]);

/**
 * Add a hidden label to a "region" element, to add context to the region, mostly for screen reader users.
 *
 * Regions are non-interactive elements that can have an aria-label, like header, nav, dialog, ul, etc,
 * where the label doesn't override the visible text, but adds context to the region content.
 */
export function regionLabel(text: BindableValue<string | undefined> | undefined) {
  if (text === undefined) {
    return undefined;
  }
  return nameableHost("region", (elem) => {
    subscribeElem(elem, text, (value) => {
      if (value !== undefined) {
        elem.setAttribute("aria-label", value);
      }
    });
  });
}

/** Same as `regionLabel`, but names the region via aria-labelledby id. */
export function regionLabelledBy(id: BindableValue<string | undefined> | undefined) {
  if (id === undefined) {
    return undefined;
  }
  return nameableHost("region", (elem) => {
    applyLabelledBy(elem, id);
  });
}

/**
 * Add a hidden label to an input-like element.
 */
export function inputLabel(text: BindableValue<string>) {
  return nameableHost("input", (elem) => {
    subscribeElem(elem, text, (value) => {
      elem.setAttribute("aria-label", value);
    });
  });
}

/** Same as `inputLabel`, but names the control via aria-labelledby id. */
export function inputLabelledBy(id: BindableValue<string>) {
  return nameableHost("input", (elem) => {
    applyLabelledBy(elem, id);
  });
}

/**
 * Add a hidden label to an icon-only interactive element (like an icon button).
 *
 * This is meant to be used as the only alt text on the element, so it should have no visible text.
 *
 * If you want to add alt text/tooltip to an information-only icon,
 * you should still use a button (or role="button" + tabindex="0") that the tooltip can be opened with the keyboard.
 */
export function iconLabel(text: BindableValue<string>) {
  return nameableHost("icon", (elem) => {
    const hiddenLabelEl = visuallyHidden(dom.text(text));
    elem.appendChild(hiddenLabelEl);
  });
}

/** Same as `iconLabel`, but names the control via aria-labelledby id. */
export function iconLabelledBy(id: BindableValue<string>) {
  return nameableHost("icon", (elem) => {
    applyLabelledBy(elem, id);
  });
}

/**
 * Add an extra hidden label to an interactive element.
 *
 * This is meant to be used on elements already having visible text and that need:
 *   - extra hidden text for screen readers to fully understand
 *
 * Example:
 *   An ACL pill that shows "R" and a green background, needs a clarifying label to explain the visual cue:
 *     `pill("R", clarifyingLabel("Allow Read"))`
 */
export function clarifyingLabel(text: BindableValue<string>) {
  return nameableHost("icon", (elem) => {
    const hiddenEl = visuallyHidden(dom.text(text));
    elem.appendChild(hiddenEl);
  });
}

/** Same as `clarifyingLabel`, but adds SR context via aria-labelledby id. */
export function clarifyingLabelledBy(id: BindableValue<string>) {
  return nameableHost("icon", (elem) => {
    applyLabelledBy(elem, id);
  });
}

/**
 * DomElementMethod that asserts the host is nameable for `kind` once attached, then runs `setup`.
 */
function nameableHost(kind: NameableKind, setup: (elem: Element) => void): DomElementMethod {
  return (elem) => {
    onceAttached(elem, () => assertIsNameable(elem, kind));
    setup(elem);
  };
}

/** Keep aria-labelledby in sync with `id`. */
function applyLabelledBy(elem: Element, id: BindableValue<string | undefined>) {
  subscribeElem(elem, id, (value) => {
    if (value) {
      elem.setAttribute("aria-labelledby", value);
    } else {
      elem.removeAttribute("aria-labelledby");
    }
  });
}

/**
 * Returns the element's ARIA role, implied from the element if no role attribute is found.
 */
function getRole(elem: Element, tagMapping: TagRoleMapping): string | null {
  return elem.getAttribute("role") || guessRoleFromTag(elem, tagMapping);
}

function guessRoleFromTag(elem: Element, tagMapping: TagRoleMapping): string | null {
  const entry = tagMapping[elem.tagName];
  if (entry === undefined) {
    return null;
  }
  if (typeof entry === "string") {
    return entry;
  }
  for (const [attrName, values] of Object.entries(entry)) {
    const attrValue = (elem.getAttribute(attrName) || "").toLowerCase();
    if (attrValue && values[attrValue]) {
      return values[attrValue];
    }
    if (values.default) {
      return values.default;
    }
  }
  return null;
}

function assertIsNameable(elem: Element, type: NameableKind): void {
  const role = getRole(
    elem,
    (type === "input" ? INPUT_TAGS_ROLE_MAPPING :
      type === "icon" ? ACTION_TAGS_ROLE_MAPPING :
        REGION_TAGS_ROLE_MAPPING),
  );
  if (role && (
    (type === "input" && INPUT_ROLES.has(role)) ||
    (type === "icon" && ACTION_ROLES.has(role)) ||
    (type === "region" && REGION_ROLES.has(role))
  )) {
    return;
  }
  const tag = elem.tagName.toLowerCase();
  throw new Error(
    `${type}Label: <${tag}${role ? ` role="${role}"` : ""}> is not nameable`,
  );
}
