/**
 * This module implements low-level tooltips:
 * - to be shown on hover (or focus), similar to the native "title" attribute
 * - to be shown briefly, as a transient notification next to some action element
 *
 * You should probably use infoTooltips.ts and a11yLabels.ts instead of this module.
 * They implement higher-level abstractions for tooltips that work for most use cases.
 */

import { prepareForTransition } from "app/client/ui/transitions";
import { testId, theme, vars } from "app/client/ui2018/cssVars";
import { icon } from "app/client/ui2018/icons";
import { unstyledButton } from "app/client/ui2018/unstyled";
import { tokens } from "app/common/ThemePrefs";

import { dom, DomContents, DomElementMethod, Observable, styled } from "grainjs";
import merge from "lodash/merge";
import Popper from "popper.js";
import { uniqueId } from "underscore";

export interface ITipOptions {
  /**
   * Where to place the tooltip relative to the reference element.
   *
   * Defaults to 'top'.
   *
   * See https://popper.js.org/docs/v1/#popperplacements--codeenumcode.
   */
  placement?: Popper.Placement;

  /**
   * @deprecated Not used anymore, all tooltips share one global "warmup". Kept for easier migration.
   */
  key?: string;

  /**
   * Optionally, popper modifiers (e.g. {offset: {offset: 8}}),
   * See https://popper.js.org/docs/v1/#modifiers.
   */
  modifiers?: Popper.Modifiers;

  /** Optional CSS class to add to the tooltip element, to override its default appearance. */
  cssClass?: string;

  /**
   * Show the tooltip at full opacity instead of fading it in.
   * Replacing a tooltip that is already open does this too.
   */
  skipFade?: boolean;
}

export interface ITransientTipOptions extends ITipOptions {
  /** When to remove the transient tooltip. Defaults to 2000ms. */
  timeoutMs?: number;
}

export interface IHoverTipOptions extends ITransientTipOptions {
  /** How soon after pointerenter to show it. Defaults to 200 ms. */
  openDelay?: number;

  /** If set and non-zero, remove the tip automatically after this time. */
  timeoutMs?: number;

  /**
   * How soon after mouseleave to hide it.
   *
   * Defaults to 100 ms.
   *
   * A non-zero delay gives the pointer some time to be outside of the trigger
   * and the tooltip content if the user moves the pointer from one to the other.
   */
  closeDelay?: number;

  /**
   * Also show the tip on clicking the element it's attached to.
   *
   * Defaults to false.
   *
   * Should only be set to true if `closeOnClick` is false.
   */
  openOnClick?: boolean;

  /**
   * Also show the tip when the element receives keyboard focus.
   *
   * Defaults to false. The trigger must be focusable (e.g. tabindex="0").
   * Pointer-originated focus is ignored so hover/click behavior is unchanged.
   */
  openOnFocus?: boolean;

  /**
   * Hide the tip on clicking the element it's attached to.
   *
   * Defaults to true.
   *
   * Should only be set to true if `openOnClick` is false.
   */
  closeOnClick?: boolean;

  /** Whether to show the tooltip only when the ref element overflows horizontally. */
  overflowOnly?: boolean;

  /**
   * If set tooltip won't be shown on hover. Default to false.
   */
  hidden?: Observable<boolean>;

  /** Called with the tooltip element each time it is shown. */
  onOpen?: (tipDom: HTMLElement) => void;

  /**
   * Tie the tooltip to its trigger element through `aria-describedby`. True by default.
   */
  useAriaDescribedBy?: boolean;
}

export type ITooltipContent = ITooltipContentFunc | DomContents;

export type ITooltipContentFunc = (ctl: ITooltipControl) => DomContents;

export interface ITooltipControl {
  close(): void;
  getDom(): HTMLElement;       // The tooltip DOM.
}

/**
 * The tooltip currently on screen. While one is open, the next show replaces it and skips the
 * fade. Hover tooltips treat that as the warm session and open immediately.
 */
let openTip: ITooltipControl | null = null;

/**
 * Show tipContent briefly (2s by default), in a tooltip next to refElem (on top of it, by default).
 * Tooltip content is directly announced to screen reader users.
 * See also ITipOptions.
 */
export function showTransientTooltip(
  refElem: Element,
  tipContent: ITooltipContent,
  options: ITransientTipOptions = {}) {
  const ctl = showTooltip(refElem, tipCtl =>
    dom("div", { role: "status" },
      typeof tipContent == "function" ? tipContent(tipCtl) : tipContent,
    ), options);
  const origClose = ctl.close;
  ctl.close = () => { clearTimeout(timer); origClose(); };

  const timer = setTimeout(ctl.close, options.timeoutMs || 2000);
  return ctl;
}

/**
 * Show the return value of tipContent(ctl) in a tooltip next to refElem (on top of it, by default).
 * Returns ctl. In both places, ctl is an object with a close() method, which closes the tooltip.
 * See also ITipOptions.
 */
export function showTooltip(
  refElem: Element, tipContent: ITooltipContentFunc, options: ITipOptions = {},
): ITooltipControl {
  const placement: Popper.Placement = options.placement ?? "top";
  // Replacing a tooltip that is still open, or an explicit skip, shows the new one at full opacity.
  const previous = openTip;
  const snap = Boolean(previous) || Boolean(options.skipFade);
  let closed = false;

  // Cleanup involves destroying the Popper instance, removing the element, etc.
  function close() {
    if (closed) { return; }
    closed = true;
    if (openTip === ctl) { openTip = null; }
    popper.destroy();
    dom.domDispose(content);
    content.remove();
  }
  const ctl: ITooltipControl = { close, getDom: () => content };

  // Add the content element.
  const content = cssTooltip({ role: "tooltip" },
    options.cssClass ? dom.cls(options.cssClass) : null,
    tipContent(ctl),
    testId(`tooltip`));
  // Prepending instead of appending allows better text selection, as this element is on top.
  document.body.prepend(content);

  // Create a popper for positioning the tooltip content relative to refElem.
  const popperOptions: Popper.PopperOptions = {
    modifiers: merge(
      { preventOverflow: { boundariesElement: "viewport" } },
      options.modifiers,
    ),
    placement,
  };

  const popper = new Popper(refElem, content, popperOptions);

  // If refElem is disposed we close the tooltip.
  dom.onDisposeElem(refElem, close);

  if (snap) {
    // Freeze the outgoing tip too, so it does not finish a fade as it is removed.
    if (previous) { previous.getDom().style.transition = "none"; }
    content.style.transition = "none";
    content.style.opacity = "1";
  } else {
    prepareForTransition(content, () => { content.style.opacity = "0"; });
    content.style.opacity = "";
  }

  openTip = ctl;
  previous?.close();
  return ctl;
}

/**
 * Render a tooltip on hover and optionally on focus.
 * Suitable for use during dom construction, e.g. dom('div', 'Trigger', hoverTooltip('Hello!')
 *
 * ⚠ For most use-cases, using a11yLabels.ts helpers is preferable, so that tooltips are set as alternative texts,
 * and so that they open on keyboard focus by default, to better support screen readers and keyboard navigation.
 *
 * hoverTooltip is useful to:
 *   - create specific tooltip behaviors,
 *   - create tooltips having content that is truly additional description (not alt text). In that case,
 *     don't forget to set openOnFocus to true to support keyboard navigation.
 */
export function hoverTooltip(tipContent: ITooltipContent, options?: IHoverTipOptions): DomElementMethod {
  const defaultOptions: IHoverTipOptions = { placement: "bottom" };
  return elem => setHoverTooltip(elem, tipContent, { ...defaultOptions, ...options });
}

/**
 * On hover, show the full text of this element when it overflows horizontally. It is intended
 * mainly for styled with "text-overflow: ellipsis".
 * E.g. dom('label', 'Long text...', overflowTooltip()).
 */
export function overflowTooltip(options?: IHoverTipOptions): DomElementMethod {
  const defaultOptions: IHoverTipOptions = {
    placement: "bottom-start",
    overflowOnly: true,
    useAriaDescribedBy: false,
    modifiers: { offset: { offset: "40, 0" } },
  };
  return elem => setHoverTooltip(elem, () => elem.textContent,  { ...defaultOptions, ...options });
}

export function applyTooltipAriaAttrs(trigger: Element, tipDom: HTMLElement) {
  if (!tipDom.id) {
    tipDom.id = uniqueId("hover-tip-");
  }
  trigger.setAttribute("aria-describedby", tipDom.id);
}

export function removeTooltipAriaAttrs(trigger: Element, tipDom: HTMLElement) {
  if (trigger.getAttribute("aria-describedby") === tipDom.id) {
    trigger.removeAttribute("aria-describedby");
  }
}

/**
 * Attach a tooltip to the given element, to be rendered on hover.
 */
export function setHoverTooltip(
  refElem: Element,
  tipContent: ITooltipContent,
  options: IHoverTipOptions = {},
) {
  const { openDelay = 200, timeoutMs, closeDelay = 100, openOnClick, openOnFocus,
    closeOnClick = true, overflowOnly = false } = options;

  const tipContentFunc = typeof tipContent === "function" ? tipContent : () => tipContent;

  // Controller for closing the tooltip, if one is open.
  let tipControl: ITooltipControl | undefined;

  // A marker, that the tooltip should be closed, but we are waiting for the mouseup event.
  const POSTPONED = Symbol();

  // Timer to open or close the tooltip, depending on whether tipControl is set.
  let timer: ReturnType<typeof setTimeout> | undefined | typeof POSTPONED;

  // True while the trigger is focused via keyboard (openOnFocus). Keeps pointerleave from
  // dismissing a tip that the user is still looking at through focus.
  let keyboardFocused = false;
  // After a dismiss, ignore hover until the pointer leaves, and ignore focus until blur.
  let pointerInside = false;
  let blockHover = false;
  let blockFocus = false;

  // To allow user select text, we will monitor if the selection has started in the tooltip (by listening
  // to the mousedown event). If it has and mouse goes outside, we will mark that the tooltip should be closed.
  // When the selection is over (by listening to mouseup on window), a new close is scheduled with 1.4s, to allow
  // user to press Ctrl+C (but only if the marker - POSTPONED - is still set).
  let mouseGrabbed = false;
  function grabMouse(tip: Element) {
    mouseGrabbed = true;
    const listener = dom.onElem(window, "mouseup", () => {
      mouseGrabbed = false;
      if (timer === POSTPONED) {
        scheduleCloseIfOpen(1400);
      }
    });
    dom.autoDisposeElem(tip, listener);

    // Disable text selection in any other element except this one. This class sets user-select: none to all
    // elements except the tooltip. This helps to avoid accidental selection of text in other elements, once
    // the mouse leaves the tooltip.
    document.body.classList.add(cssDisableSelectOnAll.className);
    dom.onDisposeElem(tip, () => document.body.classList.remove(cssDisableSelectOnAll.className));
  }

  function isPopupOpen() {
    return refElem.getAttribute("aria-expanded") === "true" ||
      Boolean(refElem.closest(".weasel-popup-open"));
  }
  function clearTimer() {
    if (timer !== POSTPONED) { clearTimeout(timer); }
    timer = undefined;
  }
  function resetTimer(func: () => void, delay: number | typeof POSTPONED) {
    clearTimer();
    timer = delay === POSTPONED ? POSTPONED : setTimeout(func, delay);
  }
  function scheduleCloseIfOpen(timeout = closeDelay) {
    clearTimer();
    if (keyboardFocused) { return; }
    if (tipControl) {
      resetTimer(close, mouseGrabbed ? POSTPONED : timeout);
    }
  }
  function open(fromKeyboard = false) {
    if (options.hidden?.get() || tipControl) { return; }
    clearTimer();
    if (isPopupOpen()) { return; }
    tipControl = showTooltip(refElem, ctl => tipContentFunc({ ...ctl, close }), {
      ...options,
      // Keyboard opens at full opacity even when no other tip is warming the session.
      skipFade: fromKeyboard || options.skipFade,
    });
    const tipDom = tipControl.getDom();
    if (options.useAriaDescribedBy !== false) {
      applyTooltipAriaAttrs(refElem, tipDom);
      dom.onDisposeElem(tipDom, () => removeTooltipAriaAttrs(refElem, tipDom));
    }
    options.onOpen?.(tipDom);
    dom.onElem(tipDom, "pointerenter", clearTimer);
    dom.onElem(tipDom, "pointerleave", () => scheduleCloseIfOpen());
    dom.onElem(tipDom, "mousedown", grabMouse.bind(null, tipDom));
    dom.onDisposeElem(tipDom, () => close());
    // Escape must work while hovering even if the trigger is not focused.
    const onEscape = dom.onElem(document, "keydown", (ev) => {
      if (ev.key !== "Escape" || !tipControl) { return; }
      ev.preventDefault();
      ev.stopPropagation();
      dismiss();
    }, { useCapture: true });
    dom.autoDisposeElem(tipDom, onEscape);
    if (timeoutMs) { resetTimer(close, timeoutMs); }
  }
  function close() {
    if (options.hidden?.get()) { return; }
    clearTimer();
    tipControl?.close();
    tipControl = undefined;
  }
  function dismiss() {
    blockFocus = true;
    if (pointerInside) { blockHover = true; }
    close();
  }

  // We simulate hover effect by handling pointerenter/pointerleave.
  dom.onElem(refElem, "pointerenter", () => {
    pointerInside = true;
    if (options.hidden?.get()) { return; }

    if (overflowOnly && (refElem as HTMLElement).offsetWidth >= refElem.scrollWidth) {
      return;
    }
    if (blockHover || isPopupOpen()) { return; }
    if (tipControl) {
      // Already shown, reset to newly-shown state.
      clearTimer();
      if (timeoutMs) { resetTimer(close, timeoutMs); }
    } else if (openTip) {
      // Another tooltip is up: the session is warm, so swap immediately.
      open();
    } else if (!timer) {
      resetTimer(open, openDelay);
    }
  });

  dom.onElem(refElem, "pointerleave", () => {
    pointerInside = false;
    blockHover = false;
    scheduleCloseIfOpen();
  });

  if (openOnClick) {
    // Open on click. If already open (e.g. from hover), keep it; do not close+reopen,
    // which races with focus/blur and dispose handlers and can leave no tip visible.
    dom.onElem(refElem, "click", () => {
      clearTimer();
      if (!tipControl) { open(); }
    });
  } else if (closeOnClick) {
    // If requested, close on click and stay closed until the pointer leaves.
    dom.onElem(refElem, "click", () => { dismiss(); });
  }

  // Enter/Space dismiss a tip that is already open. They still activate the trigger.
  dom.onElem(refElem, "keydown", (ev) => {
    if ((ev.key === "Enter" || ev.key === " ") && tipControl) { dismiss(); }
  });

  if (openOnFocus) {
    let focusFromPointer = false;
    dom.onElem(refElem, "pointerdown", () => { focusFromPointer = true; });
    dom.onElem(refElem, "pointerup", () => {
      if (document.activeElement !== refElem) { focusFromPointer = false; }
    });
    dom.onElem(refElem, "focus", () => {
      const fromPointer = focusFromPointer;
      focusFromPointer = false;
      if (fromPointer) {
        keyboardFocused = false;
        return;
      }
      keyboardFocused = true;
      if (blockFocus || isPopupOpen()) { return; }
      clearTimer();
      if (!tipControl) { open(true); }
    });
    dom.onElem(refElem, "focusout", (ev: FocusEvent) => {
      keyboardFocused = false;
      blockFocus = false;
      clearTimer();
      if (!tipControl) { return; }
      // Keep the tip if the pointer is still on the trigger: click/hover opened it, and
      // something else (e.g. Clipboard FocusLayer reclaiming focus from a <button>) stole
      // focus. Closing here made click-to-open tips vanish immediately in the grid.
      // Also keep it while the user is selecting text in the tip (mousedown may not focus
      // the tip in all drivers, but grabMouse already ran).
      if (pointerInside || mouseGrabbed) { return; }
      const next = ev.relatedTarget as Node | null;
      // Focus still inside the trigger, or moved into the tip itself.
      if (next && (refElem.contains(next) || tipControl.getDom().contains(next))) { return; }
      if (next) {
        // Keyboard opens use skipFade, so Tab can replace this tip without a fade flash.
        close();
        return;
      }
      // relatedTarget can be null in some drivers / cross-document cases — re-check once
      // focus has settled (same deferral style as FocusLayer).
      setTimeout(() => {
        if (!tipControl) { return; }
        if (pointerInside || mouseGrabbed || tipControl.getDom().contains(document.activeElement)) {
          return;
        }
        close();
      }, 0);
    });
  }

  // Close tooltip if refElem is disposed.
  dom.onDisposeElem(refElem, close);
}

/**
 * Build a handy button for closing a tooltip.
 */
export function tooltipCloseButton(ctl: ITooltipControl): HTMLElement {
  return cssTooltipCloseButton(icon("CrossSmall"),
    dom.on("mousedown", (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      ctl.close();
    }),
    testId("tooltip-close"),
  );
}

const cssTooltip = styled("div", `
  position: absolute;
  z-index: ${vars.tooltipZIndex};      /* should be higher than a modal */
  background-color: ${theme.tooltipBg};
  border-radius: 3px;
  box-shadow: 0 0 2px rgba(0, 0, 0, 0.5);
  text-align: center;
  color: ${theme.tooltipFg};
  width: auto;
  font-family: sans-serif;
  font-size: ${tokens.mediumFontSize};
  padding: 4px 8px;
  margin: 4px;
  transition: opacity 0.2s;
  user-select: auto;
`);

const cssDisableSelectOnAll = styled("div", `
  & *:not(.${cssTooltip.className}, .${cssTooltip.className} *) {
    user-select: none;
  }
`);

const cssTooltipCloseButton = styled(unstyledButton, `
  cursor: pointer;
  user-select: none;
  width: 16px;
  height: 16px;
  line-height: 16px;
  text-align: center;
  margin: -4px -4px -4px 8px;
  --icon-color: ${theme.tooltipCloseButtonFg};
  border-radius: 16px;

  &:hover {
    background-color: ${theme.tooltipCloseButtonHoverBg};
    --icon-color: ${theme.tooltipCloseButtonHoverFg};
  }
`);
