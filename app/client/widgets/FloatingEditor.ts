import * as commands from "app/client/components/commands";
import { GristDoc } from "app/client/components/GristDoc";
import { detachNode } from "app/client/lib/dom";
import { FocusLayer } from "app/client/lib/FocusLayer";
import { makeT } from "app/client/lib/localization";
import { FloatingPopup, PopupPosition } from "app/client/ui/FloatingPopup";
import { theme } from "app/client/ui2018/cssVars";
import { icon } from "app/client/ui2018/icons";
import { unstyledButton } from "app/client/ui2018/unstyled";

import { Disposable, dom, Holder, IDisposableOwner, IDomArgs,
  makeTestId, MultiHolder, Observable, styled } from "grainjs";

const t = makeT("FloatingEditor");

const testId = makeTestId("test-floating-editor-");

const FLOATING_POPUP_WIDTH_PX = 436;

export interface IFloatingOwner extends IDisposableOwner {
  detach(): HTMLElement;
  attach(content: HTMLElement): Promise<void> | void;
}

/**
 * Controller that moves the editor DOM between the inline placement and the floating popup.
 */
export function createFloatingEditorOwner(options: {
  editor: IDisposableOwner & {
    attach(refElem: Element): void;
    detach(): HTMLElement;
    dispose(): void;
  },
  refElem: Element,
  onOrphaned?: () => void | Promise<void>,
}): IFloatingOwner {
  const { editor, refElem, onOrphaned } = options;
  return {
    attach: async (content: HTMLElement) => {
      // If we haven't changed page and the element is still in the DOM, move the editor
      // back to where it was rendered. It still has its content, so no need to dispose it.
      if (refElem.isConnected) {
        editor.attach(refElem);
      } else {
        // Else, dispose the editor and content, then restore context if needed.
        editor.dispose();
        dom.domDispose(content);
        await onOrphaned?.();
      }
    },
    detach() {
      return editor.detach();
    },
    autoDispose(obj: Disposable) {
      return editor.autoDispose(obj);
    },
  };
}

export interface FloatingEditorOptions {
  gristDoc: GristDoc;
  /**
   * The element that `placement` should be relative to.
   */
  refElem?: Element;
  /**
   * How to position the editor.
   *
   * If "overlapping", the editor will be positioned on top of `refElem`, anchored
   * to its top-left corner.
   *
   * If "adjacent", the editor will be positioned to the left or right of `refElem`,
   * depending on available space.
   *
   * If "fixed", the editor will be positioned in the bottom-right corner of the
   * viewport.
   *
   * Defaults to "fixed".
   */
  placement?: "overlapping" | "adjacent" | "fixed";
  /**
   * Optional popup title. When omitted, uses the cursor field as `table.fieldLabel`.
   */
  title?: string | (() => string);
}

export class FloatingEditor extends Disposable {
  public active = Observable.create<boolean>(this, false);

  private _gristDoc = this._options.gristDoc;
  private _placement = this._options.placement ?? "fixed";
  private _refElem = this._options.refElem;

  constructor(
    private _fieldEditor: IFloatingOwner,
    private _options: FloatingEditorOptions,
  ) {
    super();
    this.autoDispose(commands.createGroup({
      detachEditor: this.createPopup.bind(this),
    }, this, true));
  }

  public createPopup() {
    const editor = this._fieldEditor;

    const popupOwner = Holder.create(editor);
    const tempOwner = new MultiHolder();
    try {
      // Create a layer to grab the focus, when we will move the editor to the popup. Otherwise the focus
      // will be moved to the clipboard which can destroy us (as it will be treated as a clickaway). So here
      // we are kind of simulating always focused editor (even if it is not in the dom for a brief moment).
      FocusLayer.create(tempOwner, { defaultFocusElem: document.activeElement as any });

      const title = this._resolveTitle();

      let content: HTMLElement;
      // Now create the popup. It will be owned by the editor itself.
      const popup = FloatingPopup.create(popupOwner, {
        width: FLOATING_POPUP_WIDTH_PX,
        height: 711,
        content: () => (content = editor.detach()), // this will be called immediately, and will move some dom between
        // existing editor and the popup. We need to save it, so we can
        // detach it on close.
        title: () => title, // We are not reactive yet
        closeButton: true,  // Show the close button with a hover
        closeButtonIcon: "Minimize",
        closeButtonHover: () => t("Collapse Editor"),
        onClose: async () => {
          const layer = FocusLayer.create(null, { defaultFocusElem: document.activeElement as any });
          try {
            detachNode(content);
            popupOwner.dispose();
            await editor.attach(content);
          } finally {
            layer.dispose();
          }
        },
        minWidth: 328,
        minHeight: 400,
        position: this._getPopupPosition(),
        testId,
      });
      // Set a public flag that we are active.
      this.active.set(true);
      popup.onDispose(() => {
        this.active.set(false);
      });

      // Show the popup with the editor.
      popup.showPopup();
    } finally {
      // Dispose the focus layer, we only needed it for the time when the dom was moved between parents.
      tempOwner.dispose();
    }
  }

  private _resolveTitle() {
    if (typeof this._options.title === "function") {
      return this._options.title();
    }
    if (this._options.title !== undefined) {
      return this._options.title;
    }
    const cursor = this._gristDoc.cursorPosition.get()!;
    const vs = this._gristDoc.docModel.viewSections.getRowModel(cursor.sectionId!);
    const field = vs.viewFields.peek().at(cursor.fieldIndex!)!;
    return `${vs.tableId.peek()}.${field.label.peek()}`;
  }

  private _getPopupPosition(): PopupPosition | undefined {
    if (!this._refElem || this._placement === "fixed") {
      return undefined;
    }

    const refElem = this._refElem as HTMLElement;
    const rect = refElem.getBoundingClientRect();
    const { right, top } = rect;
    let left: number;
    if (this._placement === "overlapping") {
      // Anchor the floating editor to the top-left corner of the refElement.
      left = rect.left;
    } else if (window.innerWidth - right >= FLOATING_POPUP_WIDTH_PX) {
      // If there's enough space to the right of refElement, position the
      // floating editor there.
      left = right;
    } else {
      // Otherwise position it to the left of refElement; note that it may still
      // overlap if there isn't enough space on this side either.
      left = rect.left - FLOATING_POPUP_WIDTH_PX;
    }
    return {
      left,
      top,
    };
  }
}

export function createDetachedIcon(...args: IDomArgs<HTMLButtonElement>) {
  return cssResizeIconWrapper(
    cssSmallIcon("Maximize"),
    dom.on("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      commands.allCommands.detachEditor.run();
    }),
    dom.on("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    }),
    testId("detach-button"),
    ...args,
  );
}

const cssSmallIcon = styled(icon, `
  width: 14px;
  height: 14px;
`);

const cssResizeIconWrapper = styled(unstyledButton, `
  position: absolute;
  right: -2px;
  top: -20px;
  line-height: 0px;
  cursor: pointer;
  z-index: 10;
  --icon-color: ${theme.cellBg};
  background: var(--grist-theme-control-primary-bg, var(--grist-primary-fg));
  height: 20px;
  width: 21px;
  --icon-color: white;
  display: flex;
  align-items: center;
  justify-content: center;
  line-height: 0px;
  border-top-left-radius: 4px;
  border-top-right-radius: 4px;
  &:hover {
    background: var(--grist-theme-control-primary-hover-bg, var(--grist-primary-fg-hover))
  }
  & > div {
    transition: background .05s ease-in-out;
  }
`);
