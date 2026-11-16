/**
 * This files contains helpers to add alternative texts and tooltips to elements so that people
 * using assistive technologies, i.e. screen readers, and people using keyboard or voice commands,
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
import { hoverTooltip, type ITipOptions } from "app/client/ui/tooltips";
import { visuallyHidden } from "app/client/ui2018/visuallyHidden";

import { BindableValue, ComputedCallback, dom, DomArg, DomElementMethod, DomMethod, Observable,
  subscribeElem, UseCBOwner } from "grainjs";

type AltTooltipContent = BindableValue<string> | Exclude<DomArg, DomMethod>;

interface TooltipOptions {
  /** When false, set the accessible name and never open a tooltip. Defaults to true. */
  showTooltip?: boolean;
  /**
   * Text shown in the tooltip instead of the alt.
   *
   * When the tooltip text is a substring of the alt, the tip is
   * hidden from assistive technologies. Otherwise it is tied with aria-describedby.
   */
  tooltipText?: AltTooltipContent;
  /** Show the tooltip immediately on hover instead of waiting for a delay. Defaults to false. */
  instantTooltip?: boolean;
  /** Where to place the tooltip relative to the trigger. Defaults to "bottom". */
  tooltipPlacement?: ITipOptions["placement"];
  /**
   * When true, always set aria-hidden on the tooltip.
   * This is a sort of escape-hatch when you are sure the tooltip content should be ignored
   * by screen readers and the alt is sufficient, but the automatic internal system is wrong.
   * This can happen when using markup in the tooltip content.
   */
  forceAriaHiddenTooltip?: boolean;
}

interface LabelledByOptions {
  /**
   * When true, add the given id(s) to any existing aria-labelledby value instead of replacing it.
   * Defaults to false.
   */
  append?: boolean;
}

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

const COLD_TOOLTIP_DELAY_MS = 1200;
const INSTANT_TOOLTIP_DELAY_MS = 200;
const TOOLTIP_CLOSE_DELAY_MS = 500;

let nextTipId = 0;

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

/** Same as `regionLabel`, but names the region via aria-labelledby id(s), without tooltip handling. */
export function regionLabelledBy(
  ids: BindableValue<string | undefined> | undefined,
  options: LabelledByOptions = {},
) {
  if (ids === undefined) {
    return undefined;
  }
  return nameableHost("region", (elem) => {
    applyLabelledBy(elem, ids, options);
  });
}

/**
 * Add a hidden label, that also appears as a tooltip, to an input-like element.
 */
export function inputLabel(text: BindableValue<string>, options: TooltipOptions = {}) {
  return nameableHost("input", (elem) => {
    subscribeElem(elem, text, (value) => {
      elem.setAttribute("aria-label", value);
    });
    attachLabelTooltip(elem, text, options);
  });
}

/** Same as `inputLabel`, but names the control via aria-labelledby id(s), without tooltip handling. */
export function inputLabelledBy(
  ids: BindableValue<string>,
  options: LabelledByOptions = {},
) {
  return nameableHost("input", (elem) => {
    applyLabelledBy(elem, ids, options);
  });
}

/**
 * Add a hidden label, that also appears as a tooltip, to an icon-only interactive element (like an icon button).
 *
 * This is meant to be used as the only alt text on the element, so it should have no visible text.
 *
 * If you want to add alt text/tooltip to an information-only icon,
 * you should still use a button (or role="button" + tabindex="0") that the tooltip can be opened with the keyboard.
 */
export function iconLabel(text: BindableValue<string>, options: TooltipOptions = {}) {
  return nameableHost("icon", (elem) => {
    const hiddenLabelEl = visuallyHidden(dom.text(text));
    elem.appendChild(hiddenLabelEl);
    onceAttached(elem, () => assertNoVisibleText(elem, hiddenLabelEl));
    attachLabelTooltip(elem, text, options);
  });
}

/** Same as `iconLabel`, but names the control via aria-labelledby id(s), without tooltip handling. */
export function iconLabelledBy(
  ids: BindableValue<string>,
  options: LabelledByOptions = {},
) {
  return nameableHost("icon", (elem) => {
    applyLabelledBy(elem, ids, options);
    onceAttached(elem, () => assertNoVisibleText(elem));
  });
}

/**
 * Add an extra hidden label, that also appears as a tooltip, to an interactive element.
 *
 * This is meant to be used on elements already having visible text and that need:
 *   - extra hidden text for screen readers to fully understand
 *   - extra tooltip text for sighted users to fully understand
 *
 * Example:
 *   An ACL pill that shows "R" and a green background, needs a clarifying label to explain the visual cue:
 *     `pill("R", clarifyingLabel("Allow Read"))`
 *   - R appears as the button visible text, and is not ignored from assistive tools. (2)
 *   - on hover/focus, "Allow Read" appears as a tooltip
 *   - "Allow Read" is also already set as hidden text inside the pill div for SR users. (1)
 *
 *   1) Contrary to only relying on the tooltip aria-describedby link, including the hidden text allows screen
 *   reader users to always get the meaning of the button. They can use specific SR shortcuts to directly navigate
 *   a list of buttons by name, without having to focus it first.
 *
 *   2) It is intended to keep "R" as a visible, non-"aria-hidden" text, even if it seems counter-intuitive.
 *   This is to allow people using voice commands to activate the button with their voice by saying what they see.
 */
export function clarifyingLabel(text: BindableValue<string>, options: TooltipOptions = {}) {
  return nameableHost("icon", (elem) => {
    const hiddenEl = visuallyHidden(dom.text(text));
    elem.appendChild(hiddenEl);
    onceAttached(elem, () => assertHasVisibleText(elem, hiddenEl));
    const tipOptions = options.tooltipText === undefined ?
      { ...options, tooltipText: text } :
      options;
    attachLabelTooltip(elem, text, tipOptions);
  });
}

/** Same as `clarifyingLabel`, but adds SR context via aria-labelledby id(s), without tooltip handling. */
export function clarifyingLabelledBy(ids: BindableValue<string>, options: LabelledByOptions = {}) {
  return nameableHost("icon", (elem) => {
    applyLabelledBy(elem, ids, options);
    onceAttached(elem, () => assertHasVisibleText(elem));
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

/**
 * Keep aria-labelledby in sync with `ids`. When `append` is true, merge into the existing
 * value and replace only this helper's previous contribution on updates.
 */
function applyLabelledBy(
  elem: Element,
  ids: BindableValue<string | undefined>,
  options: LabelledByOptions,
) {
  const append = options.append === true;
  let contributed = "";
  subscribeElem(elem, ids, (value) => {
    const next = normalizeIdList(value);
    if (!append) {
      contributed = next;
      if (next) {
        elem.setAttribute("aria-labelledby", next);
      } else {
        elem.removeAttribute("aria-labelledby");
      }
    } else {
      const withoutPrev = removeIdTokens(elem.getAttribute("aria-labelledby") || "", contributed);
      contributed = next;
      const merged = mergeIdTokens(withoutPrev, next);
      if (merged) {
        elem.setAttribute("aria-labelledby", merged);
      } else {
        elem.removeAttribute("aria-labelledby");
      }
    }
  });
}

function normalizeIdList(value: string | undefined) {
  if (!value) { return ""; }
  return value.trim().split(/\s+/).filter(Boolean).join(" ");
}

function splitIdTokens(value: string) {
  return value.trim() ? value.trim().split(/\s+/) : [];
}

function removeIdTokens(current: string, remove: string) {
  if (!remove) { return normalizeIdList(current); }
  const drop = new Set(splitIdTokens(remove));
  return splitIdTokens(current).filter(id => !drop.has(id)).join(" ");
}

function mergeIdTokens(current: string, add: string) {
  const seen = new Set(splitIdTokens(current));
  const out = splitIdTokens(current);
  for (const id of splitIdTokens(add)) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.join(" ");
}

function attachLabelTooltip(elem: Element, text: BindableValue<string>, options: TooltipOptions) {
  if (options.showTooltip === false) { return; }

  const tooltipText = options.tooltipText;
  const forceAriaHiddenTooltip = options.forceAriaHiddenTooltip === true;

  hoverTooltip(() => renderTip(text, tooltipText), {
    placement: options.tooltipPlacement ?? "bottom",
    openDelay: options.instantTooltip ? INSTANT_TOOLTIP_DELAY_MS : COLD_TOOLTIP_DELAY_MS,
    closeDelay: TOOLTIP_CLOSE_DELAY_MS,
    openOnFocus: true,
    closeOnPopup: true,
    onOpen: (tipDom) => {
      // The tip only restates the trigger, so the pointer should stay with the trigger.
      tipDom.style.pointerEvents = "none";
      syncTipAria(elem, tipDom, text, tooltipText, forceAriaHiddenTooltip);
      dom.onDisposeElem(tipDom, () => {
        if (elem.getAttribute("aria-describedby") === tipDom.id) {
          elem.removeAttribute("aria-describedby");
        }
      });
    },
  })(elem as HTMLElement);
}

/**
 * Returns the element's ARIA role, implied from the element if no role attribute is found.
 */
function getRole(elem: Element, tagMapping: TagRoleMapping): string | null {
  const explicit = elem.getAttribute("role");
  if (explicit) {
    return explicit;
  }
  return roleFromTag(elem, tagMapping);
}

function roleFromTag(elem: Element, tagMapping: TagRoleMapping): string | null {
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

/** Throws if `elem` has any text outside optional `exclude` (e.g. an iconLabel visually-hidden node). */
function assertNoVisibleText(elem: Element, exclude?: Element): void {
  const visible = normalizeText(textContentExcluding(elem, exclude));
  if (!visible) { return; }
  throw new Error(
    `iconLabel: expected no visible text, found "${visible}"`,
  );
}

/** Throws if `elem` has no text outside optional `exclude` (e.g. a clarifyingLabel visually-hidden node). */
function assertHasVisibleText(elem: Element, exclude?: Element): void {
  const visible = normalizeText(textContentExcluding(elem, exclude));
  if (visible) { return; }
  throw new Error(
    "clarifyingLabel: expected visible text; use iconLabel for icon-only controls",
  );
}

function textContentExcluding(root: Element, exclude?: Element): string {
  if (!exclude) {
    return root.textContent || "";
  }
  let result = "";
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null = walker.nextNode();
  while (node) {
    if (!exclude.contains(node)) {
      result += node.textContent || "";
    }
    node = walker.nextNode();
  }
  return result;
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function renderTip(text: BindableValue<string>, tooltipText: AltTooltipContent | undefined) {
  if (tooltipText === undefined) {
    return dom("span", dom.text(text));
  }
  if (isLiveText(tooltipText)) {
    return dom("span", dom.text(tooltipText));
  }
  return dom("span", tooltipText);
}

function syncTipAria(
  trigger: Element,
  tipDom: HTMLElement,
  text: BindableValue<string>,
  tooltipText: AltTooltipContent | undefined,
  forceAriaHiddenTooltip: boolean,
) {
  if (forceAriaHiddenTooltip || tooltipText === undefined) {
    tipDom.setAttribute("aria-hidden", "true");
    return;
  }
  if (!isLiveText(tooltipText)) {
    describeWithTip(trigger, tipDom);
    return;
  }
  // Hide when the tip is a prefix of the name; otherwise point aria-describedby at it.
  subscribeElem(tipDom, (use) => {
    const alt = readBindable(use, text);
    const tip = readBindable(use, tooltipText);
    return alt.startsWith(tip);
  }, (isPrefix) => {
    if (isPrefix) {
      tipDom.setAttribute("aria-hidden", "true");
      if (trigger.getAttribute("aria-describedby") === tipDom.id) {
        trigger.removeAttribute("aria-describedby");
      }
      return;
    }
    tipDom.removeAttribute("aria-hidden");
    describeWithTip(trigger, tipDom);
  });
}

function describeWithTip(trigger: Element, tipDom: HTMLElement) {
  if (!tipDom.id) {
    tipDom.id = `a11y-label-tip-${++nextTipId}`;
  }
  trigger.setAttribute("aria-describedby", tipDom.id);
}

function readBindable(use: UseCBOwner, value: BindableValue<string>) {
  if (typeof value === "function") {
    // Knockout observables are functions with peek; computed callbacks take use.
    const maybeKo = value as { peek?: () => string };
    if (typeof maybeKo.peek === "function") { return use(value as never); }
    return (value as ComputedCallback<string>)(use);
  }
  if (isObservable(value)) { return use(value) as string; }
  return value as string;
}

function isLiveText(value: AltTooltipContent): value is BindableValue<string> {
  return typeof value === "string" || typeof value === "function" || isObservable(value);
}

function isObservable(value: unknown): value is Observable<unknown> {
  if (!value || typeof value !== "object") { return false; }
  const obs = value as Partial<Observable<unknown>>;
  return typeof obs.get === "function" && typeof obs.addListener === "function";
}
