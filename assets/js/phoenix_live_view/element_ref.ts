import {
  PHX_REF_LOADING,
  PHX_REF_LOCK,
  PHX_REF_SRC,
  PHX_PENDING_REFS,
  PHX_EVENT_CLASSES,
  PHX_PENDING_ATTRS,
  PHX_DISABLED,
  PHX_READONLY,
  PHX_DISABLE_WITH_RESTORE,
} from "./constants";

import DOM from "./dom";

export default class ElementRef {
  static onUnlock(el, callback) {
    const closestLock = el.closest(`[${PHX_REF_LOCK}]`);
    if (!closestLock) {
      return callback();
    }
    const ref = closestLock.getAttribute(PHX_REF_LOCK);
    const event = `phx:undo-lock:${ref}`;
    const onUnlock = (e) => {
      // Undo events bubble, so only react when this particular lock is undone.
      // Once it is gone, check again in case the element is nested in another
      // locked tree.
      if (e.target !== closestLock) return;
      closestLock.removeEventListener(event, onUnlock);
      ElementRef.onUnlock(el, callback);
    };
    closestLock.addEventListener(event, onUnlock);
  }

  private el: Element;
  private loadingRef: number | null;
  private lockRef: number | null;

  constructor(el: Element) {
    this.el = el;
    this.loadingRef = el.hasAttribute(PHX_REF_LOADING)
      ? parseInt(el.getAttribute(PHX_REF_LOADING)!, 10)
      : null;
    this.lockRef = el.hasAttribute(PHX_REF_LOCK)
      ? parseInt(el.getAttribute(PHX_REF_LOCK)!, 10)
      : null;
  }

  // public

  /**
   * Undoes the lock and the loading state. Returns the events to dispatch, which should
   * happen once the element is up to date.
   */
  undo(ref, phxEvent): CustomEvent[] {
    const events: CustomEvent[] = [];
    const undone = (kind: "lock" | "loading", undoneRef: number) => {
      const undoEvent = (undoneRef: number, ref: number) =>
        events.push(
          new CustomEvent(`phx:undo-${kind}:${undoneRef}`, {
            detail: { ref, event: phxEvent },
            bubbles: true,
            cancelable: false,
          }),
        );
      undoEvent(undoneRef, ref);
      // Listeners (e.g. phx:push promises or onUnlock) can still wait for refs that a
      // newer push or a cross-view takeover replaced. Each kind is tracked separately
      // because lock and loading can be replaced independently (e.g. change vs. submit).
      DOM.updatePrivate(this.el, PHX_PENDING_REFS, [], (pendingRefs) =>
        pendingRefs.filter(([pendingKind, pendingRef]) => {
          if (pendingKind !== kind) return true;
          undoEvent(pendingRef, pendingRef);
          return false;
        }),
      );
    };

    if (this.isLockUndoneBy(ref)) {
      this.el.removeAttribute(PHX_REF_LOCK);
      undone("lock", this.lockRef!);
    }
    this.undoLoading(ref, () => undone("loading", this.loadingRef!));

    // clean up if fully resolved
    if (this.isFullyResolvedBy(ref)) {
      this.el.removeAttribute(PHX_REF_SRC);
    }
    return events;
  }

  /** Sets the ref of a lock or loading state. A newer ref replaces an older one. */
  static setRef(el: Element, kind: "lock" | "loading", ref: number) {
    const attr = kind === "lock" ? PHX_REF_LOCK : PHX_REF_LOADING;
    const previous = el.getAttribute(attr);
    if (previous !== null && previous !== ref.toString()) {
      DOM.updatePrivate(el, PHX_PENDING_REFS, [], (pendingRefs) => [
        ...pendingRefs,
        [kind, parseInt(previous, 10)],
      ]);
    }
    el.setAttribute(attr, ref.toString());
  }

  /** Removes all locks and loading states without any events. */
  static clear(el: Element) {
    if (!el.hasAttribute(PHX_REF_SRC)) return;
    new ElementRef(el).undoLoading(Infinity, () => {});
    PHX_PENDING_ATTRS.forEach((attr) => el.removeAttribute(attr));
    DOM.deletePrivate(el, PHX_PENDING_REFS);
  }

  // private

  private undoLoading(ref, onUndone: () => void) {
    if (!this.isLoadingUndoneBy(ref)) {
      if (
        this.canUndoLoading(ref) &&
        this.el.classList.contains("phx-submit-loading")
      ) {
        this.el.classList.remove("phx-change-loading");
      }
      return;
    }

    if (this.canUndoLoading(ref)) {
      this.el.removeAttribute(PHX_REF_LOADING);
      const disabledVal = this.el.getAttribute(PHX_DISABLED);
      const readOnlyVal = this.el.getAttribute(PHX_READONLY);
      // restore inputs
      if (readOnlyVal !== null && "readOnly" in this.el) {
        this.el.readOnly = readOnlyVal === "true" ? true : false;
        this.el.removeAttribute(PHX_READONLY);
      }
      if (disabledVal !== null && "disabled" in this.el) {
        this.el.disabled = disabledVal === "true" ? true : false;
        this.el.removeAttribute(PHX_DISABLED);
      }
      // restore disables
      const disableRestore = this.el.getAttribute(PHX_DISABLE_WITH_RESTORE);
      if (disableRestore !== null) {
        this.el.textContent = disableRestore;
        this.el.removeAttribute(PHX_DISABLE_WITH_RESTORE);
      }

      onUndone();
    }

    // remove classes
    PHX_EVENT_CLASSES.forEach((name) => {
      if (name !== "phx-submit-loading" || this.canUndoLoading(ref)) {
        DOM.removeClass(this.el, name);
      }
    });
  }

  private isLoadingUndoneBy(ref) {
    return this.loadingRef === null ? false : this.loadingRef <= ref;
  }

  private isLockUndoneBy(ref) {
    return this.lockRef === null ? false : this.lockRef <= ref;
  }

  private isFullyResolvedBy(ref) {
    return (
      (this.loadingRef === null || this.loadingRef <= ref) &&
      (this.lockRef === null || this.lockRef <= ref)
    );
  }

  // only remove the phx-submit-loading class if we are not locked
  private canUndoLoading(ref) {
    return this.lockRef === null || this.lockRef <= ref;
  }
}
