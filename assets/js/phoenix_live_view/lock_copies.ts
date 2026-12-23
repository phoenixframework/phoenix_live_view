import {
  PHX_COMPONENT,
  PHX_MAGIC_ID,
  PHX_PORTAL,
  PHX_REF_LOCK,
  PHX_SESSION,
  PHX_STICKY,
  PHX_STREAM_REF,
  PHX_TELEPORTED_REF,
  PHX_TELEPORTED_SRC,
  PHX_VIEW_REF,
} from "./constants";
import DOM from "./dom";
import ElementRef from "./element_ref";
import type View from "./view";

/** Whether the node belongs to a copy, see LockCopies. */
export const isCopy = (node: Node): boolean =>
  node.ownerDocument === copyDocument;

// Nothing runs or loads in this document.
let copyDocument: Document | undefined;

/**
 * A locked element shows its content unchanged until the server replies to the event.
 * Meanwhile, patches change a detached copy of it, and the reply applies the copy.
 *
 * Terms:
 *
 * - The *server page* is the page as if nothing was locked: the DOM outside of locked
 *   elements, and the copies.
 * - An element is *outdated* if a locked element with a copy contains it. It only shows
 *   the old state. Its current version is in the copy. The same applies to the content of
 *   a portal if its source was removed from a copy.
 *
 * Only the outermost locked element has a copy. There is one exception: if a locked
 * element moves into a copy, it keeps its own one.
 *
 * Typical diff while an element is locked (`View.update` -> `DOMPatch.perform`):
 *
 * 1. `prepare()` creates a copy for each outermost locked element that doesn't have one
 *    yet (merging any inner copies into it and stripping temporary lock/loading state).
 *    For component-only diffs, `findParentCIDs()` and `findComponent()` locate targets on
 *    the server page (inside copies if outdated).
 * 2. `startPatch()` clears per-patch state (`kept`, `shownAs`, `outdated` index). Stream
 *    resets/deletes run on the server page via `find()` / `isOutdated()`.
 * 3. `morphdom` runs with `indexInstead` (`locked -> copy`, `portalTemplate -> content`)
 *    so keyed lookups see the server page instead of outdated locked subtrees:
 *    - `onBeforeElUpdated` skips locked roots and queues `[copy, toEl]` in `copyPatches`.
 *    - `onBeforeNodeMoved` handles border crossings: `live -> copy` tears down hooks and
 *      nested views (`moveToCopy` + `adopt()`); `copy -> live` calls `show()` to discard
 *      outdated visible nodes (or keep live locked elements / nested views in place).
 *    - Mutations inside a copy call `touch()` to record `touched` / `aroundTouched`.
 * 4. `onBeforeCleanup` drains `copyPatches`, `portalTemplates`, `shown` elements, and
 *    `waitingSources()` in a fixed-point loop while sharing `morphdom`'s keyed index,
 *    before unclaimed nodes are discarded.
 * 5. After `morphdom`, unused portals are removed and `updateOutdatedPortals()` marks any
 *    visible portal content whose source disappeared from a copy (queuing its component
 *    CIDs for `takeRemovedCIDs()`). `View.performPatch` reports destroyed CIDs filtered
 *    through `missingCIDs()`.
 *
 * Unlock (`View.releaseRefs` -> `View.applyCopies` -> `DOMPatch` with `fromCopy: true`):
 *
 * 1. `ElementRef.undo()` clears `data-phx-ref-lock` (collecting `phx:undo-*` events to
 *    dispatch after the DOM is up to date) and `liveSocket.applyCopies()` runs.
 * 2. `applyCopies()` calls `startPatch()`, then processes unlocked `inner` copies first
 *    (replacing locked elements that moved into another copy with their own latest copy),
 *    followed by unlocked `outer` copies:
 *    - If a new outer lock wraps the element, `create(outermost)` absorbs this copy.
 *    - Otherwise, if the copy was `touched` or `aroundTouched`, a `fromCopy` `DOMPatch`
 *      morphs the copy onto the live element: `onBeforeElUpdated` stops at still-locked
 *      descendants (`keepLocked()`), skips untouched subtrees and jumps to
 *      `touchedChildren()`, and `morphdom` reconciles touched stream containers in full.
 * 3. Once no copies remain, `clear()` resets the remaining state. If the reply also had a
 *    diff, `View.pushWithReply` waits for any `phx-remove` transition started by the
 *    unlock, applies the reply diff, and finally dispatches the `phx:undo-*` events.
 */
export default class LockCopies {
  /** The copies by their locked element: LockedEl -> Copy */
  readonly copies = new Map<Element, Element>();
  /**
   * Portal content that is not on the page yet, because its source or target is in a copy:
   * PortalRootId -> CopyPortalRoot (e.g. "modal" -> <div id="modal">)
   */
  readonly portals = new Map<string, Element>();
  /**
   * The live element (locked element or nested LiveView) that the current patch shows
   * instead of an element from a copy: CopyEl -> LiveEl
   */
  private shownAs = new WeakMap<Element, Element>();
  /**
   * Elements that a patch changed in a copy, and their ancestors inside the copy.
   * Unlocking only patches `touched` elements and walks through `aroundTouched` to reach
   * them, skipping untouched subtrees so client state (e.g. inputs, custom DOM) survives.
   */
  private touched = new WeakSet<Element>();
  private aroundTouched = new WeakSet<Element>();
  /**
   * Maps each element in a copy to the element on the page it was cloned from, so an
   * unlock can jump directly to touched children without morphing untouched ancestors:
   * CopyEl -> LiveEl
   */
  private originals = new WeakMap<Element, Element>();

  /**
   * Outdated live elements (locked elements or nested LiveViews) kept on the page by the
   * current patch instead of showing their copy.
   */
  private kept = new Set<Element>();
  /** Visible teleported portal roots whose source was removed from the server page. */
  private outdatedPortals = new Set<Element>();
  /** Component CIDs in waiting or outdated portals removed from the server page. */
  private removedCIDs = new Set<number>();
  /**
   * Outdated live elements during a patch, indexed by key (see `keysOf`):
   * Key -> OutdatedLiveEl (e.g. "#id", "component 1", "magic 2" -> <div id="id">)
   * We prefix the keys to keep namespaces disjoint, e.g. id="1" vs data-phx-component="1".
   */
  private outdated: Map<string, Element> | null = null;

  constructor(private view: View) {}

  // Lifecycle & copies

  get isEmpty(): boolean {
    return this.copies.size === 0 && this.portals.size === 0;
  }

  /**
   * Must be called before each patch. Several copies can be applied one after another. This
   * doesn't make other elements outdated, so the index can stay, see `outdatedVersion`.
   */
  startPatch(fromCopy = false) {
    this.kept.clear();
    this.shownAs = new WeakMap();
    if (!fromCopy) this.outdated = null;
  }

  clear() {
    this.copies.clear();
    this.portals.clear();
    this.outdatedPortals.clear();
    this.removedCIDs.clear();
    this.startPatch();
  }

  /** Copies all locked elements of the view. Must run before each patch. */
  prepare() {
    DOM.all(document, `[${PHX_REF_LOCK}]`).forEach((el) => {
      if (el.hasAttribute(PHX_SESSION) || !this.view.ownsElement(el)) return;
      const outermost = this.outermostLock(el) || el;
      if (!this.copies.has(outermost)) this.create(outermost);
    });
  }

  /**
   * Creates the copy. Copies of locked elements inside of it become a part of it.
   *
   * Example: `#inner` was locked first and received diffs into its own copy; later `#outer`
   * around it is locked. Creating `#outer`'s copy merges `#inner`'s copy into it so there
   * is still only one copy for the outermost lock.
   */
  create(el: Element) {
    copyDocument ||= document.implementation.createHTMLDocument("");
    const merged: Element[] = [];
    const copy = this.clone(el, merged) as Element;
    this.copies.set(el, copy);
    // Mark ancestors of merged inner copies as aroundTouched so unlocking this outer
    // element still walks down to them even if no further diff touches them.
    merged.forEach((inner) => {
      if (this.touched.has(inner) || this.aroundTouched.has(inner)) {
        this.touchAround(inner);
      }
    });
  }

  private clone(node: Node, merged: Element[], isRoot = true): Node | null {
    const doc = copyDocument!;
    if (!(node instanceof Element)) return doc.importNode(node, true);
    if (!isRoot) {
      // Reuse an inner locked element's existing copy in place so its pending diffs are
      // preserved and there remains only one copy for the outermost locked element.
      const own = this.copies.get(node);
      if (own) {
        this.copies.delete(node);
        merged.push(own);
        this.originals.set(own, node);
        return own;
      }
      // the server already removed it
      if (DOM.private(node, "removing")) return null;
      // content of a portal belongs to its source
      if (node.hasAttribute(PHX_TELEPORTED_REF)) return null;
    }
    const isTemplate = node instanceof HTMLTemplateElement;
    const copy = doc.importNode(node, isTemplate);
    this.originals.set(copy, node);
    // importNode does not copy DOM.private; recreate the sticky op so later morphs of
    // this copy keep data-phx-stream on stream items.
    if (node.hasAttribute(PHX_STREAM_REF)) {
      const ref = node.getAttribute(PHX_STREAM_REF)!;
      DOM.putSticky(copy, PHX_STREAM_REF, (el) =>
        el.setAttribute(PHX_STREAM_REF, ref),
      );
    }
    if (DOM.private(node, "clientsideIdAttribute")) {
      DOM.putPrivate(copy, "clientsideIdAttribute", true);
    }
    // a nested LiveView updates itself, so the copy only contains its container
    if (!isTemplate && (isRoot || !isNestedView(node))) {
      node.childNodes.forEach((child) => {
        const childCopy = this.clone(child, merged, false);
        if (childCopy) copy.appendChild(childCopy);
      });
    }
    // this can restore the text, so it must run after the content was copied
    ElementRef.clear(copy);
    return copy;
  }

  /** The outermost locked element around the element, without the element itself. */
  outermostLock(el: Element): Element | null {
    let outermost: Element | null = null;
    for (const parent of parents(el)) {
      if (DOM.isLocked(parent)) outermost = parent;
    }
    return outermost;
  }

  /** The locked elements with a copy in the element, including itself. */
  lockedIn(root: Element): Element[] {
    if (this.copies.size === 0) return [];
    return [root, ...DOM.all(root, `[${PHX_REF_LOCK}]`)].filter((el) =>
      this.copies.has(el),
    );
  }

  /** Drops the copies of all locked elements in an element that was removed. */
  removeCopiesIn(root: Element): Element[] {
    return this.lockedIn(root).flatMap((locked) => {
      const copy = this.copies.get(locked);
      if (!copy) return [];
      this.copies.delete(locked);
      return [copy, ...this.removeCopiesIn(copy)];
    });
  }

  // Lookups on the server page

  /**
   * Whether `el` is inside a locked tree with a copy (or inside an outdated portal).
   * The locked element itself is not outdated: it stands for the root of its copy on
   * the server page, while its descendants are superseded by the copy's descendants.
   */
  isOutdated(el: Element): boolean {
    let root = el;
    for (const parent of parents(el)) {
      if (this.copies.has(parent)) return true;
      root = parent;
    }
    return this.outdatedPortals.has(root);
  }

  /** Finds elements on the server page. */
  find(selector: string): Element[] {
    if (this.isEmpty) return DOM.all(document, selector);
    return this.findAll(selector).filter((el) => !this.isOutdated(el));
  }

  private findAll(selector: string): Element[] {
    // the locked element itself stands for the root of its copy
    const found = DOM.all(document, selector);
    this.copies.forEach((copy) => found.push(...DOM.all(copy, selector)));
    this.portals.forEach((root) => {
      if (root.matches(selector)) found.push(root);
      found.push(...DOM.all(root, selector));
    });
    return found;
  }

  findComponent(cid: number | string): Element | null {
    if (this.isEmpty) return DOM.findComponent(this.view.id, cid);
    const el = DOM.findComponent(this.view.id, cid);
    if (el && !this.isOutdated(el)) return el;
    return this.find(componentSelector(this.view.id, cid))[0] || null;
  }

  /**
   * The given components that exist and that are not inside of another given one. Calls
   * `onMissing` for the ones that don't exist.
   */
  findParentCIDs(
    cids: number[],
    onMissing: (cid: number) => void,
  ): Set<number> {
    if (this.isEmpty) {
      return DOM.findExistingParentCIDs(
        this.view.id,
        cids,
        onMissing,
      ) as Set<number>;
    }
    const elements = new Map<Element, number>();
    const missing = new Set(cids);
    const wanted = new Set(cids);
    this.findComponents().forEach((el) => {
      const cid = cidOf(el);
      if (wanted.has(cid)) elements.set(el, cid);
      missing.delete(cid);
    });
    missing.forEach(onMissing);
    const found = new Set<number>();
    elements.forEach((cid, el) => {
      for (let p = this.serverParent(el); p; p = this.serverParent(p)) {
        if (elements.has(p)) return;
      }
      found.add(cid);
    });
    // patch them in the order of the diff
    return new Set(cids.filter((cid) => found.has(cid)));
  }

  /**
   * Walks up the server page: when reaching the detached root of a copy, hops back to
   * the locked element it represents so outer components recognize descendants in copies.
   */
  private serverParent(el: Element): Element | null {
    if (el.parentElement) return el.parentElement;
    for (const [locked, copy] of this.copies) {
      if (copy === el) return locked;
    }
    return null;
  }

  /** The given components that don't exist. */
  missingCIDs(cids: number[]): number[] {
    if (cids.length === 0) return [];
    const existing = new Set(this.findComponents().map(cidOf));
    return cids.filter((cid) => !existing.has(cid));
  }

  private findComponents(): Element[] {
    return this.find(`[${PHX_VIEW_REF}="${this.view.id}"][${PHX_COMPONENT}]`);
  }

  /**
   * Returns a function that finds the source of a portal on the server page. It searches
   * the page only once, so it must not be used after the page changed.
   */
  sourceFinder(): (id: string) => Element | null | undefined {
    if (this.isEmpty) return (id) => DOM.findPortalTemplate(id);
    let sources: Map<string, Element> | undefined;
    return (id) => {
      sources ||= new Map(
        this.find(`template[${PHX_PORTAL}]`).map((el) => [el.id, el]),
      );
      return sources.get(id);
    };
  }

  // Changes

  /** Must be called for every element that a patch changes in a copy. */
  touch(el: Element | null) {
    if (!el) return;
    this.touched.add(el);
    this.touchAround(el);
  }

  private touchAround(el: Element) {
    for (
      let parent = el.parentElement;
      parent && !this.aroundTouched.has(parent);
      parent = parent.parentElement
    ) {
      this.aroundTouched.add(parent);
    }
  }

  isTouched(el: Element): boolean {
    return this.touched.has(el);
  }

  isAroundTouched(el: Element): boolean {
    return this.aroundTouched.has(el);
  }

  /**
   * The children that a patch changed, or that contain such an element. Returns them with
   * their element on the page.
   */
  touchedChildren(el: Element): Array<[Element, Element]> {
    return Array.from(el.children)
      .filter((child) => this.isTouched(child) || this.isAroundTouched(child))
      .flatMap((child) => {
        const original = this.originals.get(child);
        // user code can have removed it
        return original?.isConnected ? [[original, child]] : [];
      });
  }

  // Elements that cross the border of a locked element

  /** Makes the element a part of the copies. */
  adopt(el: Element) {
    copyDocument!.adoptNode(el);
  }

  /** Returns a new container for the nested LiveView, which can join again. */
  emptyView(el: Element): Element {
    const copy = el.cloneNode(false) as Element;
    ElementRef.clear(copy);
    return copy;
  }

  /**
   * Prepares an element from a copy to be shown on the page. Locked elements and nested
   * LiveViews are still in use, so their live versions are swapped in instead of their
   * copies. Returns the element to show.
   */
  show(el: Element): Element {
    if (this.isEmpty) return el;

    // An "outdated version" is the older visible node with the same key (ID, CID, or
    // magic ID) still sitting on the page inside a locked tree or outdated portal.
    // Regular elements use the copy's latest node (`el`), but two cases (`isKept`) keep
    // the live node instead:
    // - A still-locked element moving out of a locked parent must stay frozen until its
    //   own reply arrives (`keepLocked` splits `el` out as its own copy).
    // - A nested LiveView is only an empty placeholder in a copy, so we move the live
    //   connected LiveView instead of rejoining it.
    const version = this.outdatedVersion(el);
    if (version && isKept(version)) {
      this.showInstead(version, el);
      return version;
    }
    DOM.all(el, "*").forEach((child) => {
      const version = el.contains(child) && this.outdatedVersion(child);
      if (version && isKept(version)) {
        child.replaceWith(version);
        this.showInstead(version, child);
      }
    });
    return el;
  }

  /**
   * Like `show`, and also removes any outdated visible versions of `el` and its
   * descendants from the page before `el` is inserted.
   *
   * Example: a card moves out of a locked column into an unlocked column. Any still-locked
   * element or nested LiveView inside it is kept from the live DOM, and the card's
   * outdated visible node in the locked column is discarded (avoiding duplicate IDs).
   */
  showAndDiscard(el: Element, onDiscarded: (el: Element) => void): Element {
    const shown = this.show(el);
    if (this.isEmpty || shown !== el) return shown;
    // Discard only after `show()` has rescued any kept elements that lived inside these
    // outdated subtrees.
    //
    // This works as intended: an outdated version can still contain a locked element that
    // the server already moved to another place in the same copy. It can't be shown there
    // yet, so it leaves the page and its lock ends. The copy has its latest state.
    [el, ...DOM.all(el, "*")].forEach((child) =>
      this.discardOutdated(child, onDiscarded),
    );
    return el;
  }

  /**
   * Keeps the live `version` on the page instead of showing `el` from a copy:
   * - Marks `version` in `kept` so `onShown` does not re-mount its hooks or views.
   * - If `version` is a still-locked element (not a LiveView root), splits `el` out as
   *   `version`'s own copy via `keepLocked`.
   * - Otherwise `version` is a nested LiveView (`el` is just an empty placeholder in the
   *   copy), so drop `el` and record `shownAs` in case morphdom later tries to move `el`.
   */
  private showInstead(version: Element, el: Element) {
    this.kept.add(version);
    if (DOM.isLocked(version) && !version.hasAttribute(PHX_SESSION)) {
      this.keepLocked(version, el);
    } else {
      el.remove();
      this.shownAs.set(el, version);
    }
  }

  /**
   * Keeps showing the locked element on the page and splits `el` (from a copy) out as
   * its own copy. `shownAs` lets morphdom's `onBeforeNodeMoved` substitute `locked` if
   * the same patch later tries to move `el`.
   *
   * Example: `#outer` unlocks while `#inner` inside it is still locked, or `#inner` moves
   * out of `#outer` while `#inner` is still locked — `#inner` stays frozen on the page
   * and its copy node becomes `#inner`'s own copy.
   */
  keepLocked(locked: Element, el: Element) {
    // it can be on the page already, as a part of a new element
    copyDocument!.adoptNode(el);
    this.copies.set(locked, el);
    this.shownAs.set(el, locked);
  }

  /** Returns what the element of a copy was replaced with when it was shown. */
  replacementOf(el: Element): Element | undefined {
    return this.shownAs.get(el);
  }

  /** Whether `show` kept the element, or an element around it. */
  isKept(el: Element): boolean {
    return [...this.kept].some((version) => version.contains(el));
  }

  /**
   * Removes the outdated version of an element that is on the page now.
   *
   * Example: an element is rendered in unlocked DOM (e.g. with a new tag, or after its
   * old portal became outdated) while an older visible node with the same ID or CID still
   * sits inside a locked tree. Removing it ensures IDs are never on the page twice.
   */
  discardOutdated(el: Element, onDiscarded: (el: Element) => void) {
    let version: Element | null;
    while ((version = this.outdatedVersion(el))) {
      version.remove();
      onDiscarded(version);
    }
  }

  private outdatedVersion(el: Element): Element | null {
    if (this.isEmpty) return null;
    for (const key of keysOf(el)) {
      this.outdated ||= this.outdatedElements();
      const version = this.outdated.get(key);
      // it can have moved or left the page since
      if (version?.parentNode && version !== el && this.isOutdated(version)) {
        return version;
      }
    }
    return null;
  }

  private outdatedElements(): Map<string, Element> {
    const elements = new Map<string, Element>();
    [...this.copies.keys(), ...this.outdatedPortals].forEach((root) => {
      [root, ...DOM.all(root, "*")].forEach((el) => {
        if (!this.isOutdated(el)) return;
        keysOf(el).forEach((key) => elements.set(key, el));
      });
    });
    return elements;
  }

  // Portals

  /** Creates the root for portal content that is not on the page yet. */
  createPortal(root: Element): Element {
    const el = copyDocument!.adoptNode(createElementLike(root));
    this.portals.set(root.id, el);
    return el;
  }

  /**
   * The sources of portals that only wait for their target.
   *
   * Example: `<template data-phx-portal="#slot">` is in unlocked DOM, but `#slot` only
   * existed inside a locked copy when the portal was added. Once `#slot` appears on the
   * page (from a diff or unlock), this returns the `<template>` so it can be teleported.
   *
   * Without this, a portal into a locked section would throw.
   */
  waitingSources(): HTMLTemplateElement[] {
    if (this.portals.size === 0) return [];
    const findSource = this.sourceFinder();
    return [...this.portals.values()].flatMap((el) => {
      const source = findSource(el.getAttribute(PHX_TELEPORTED_SRC)!);
      return source && !isCopy(source) ? [source as HTMLTemplateElement] : [];
    });
  }

  /**
   * Must be called after each patch. Returns whether there is new outdated content of
   * portals. The server already removed it, see takeRemovedCIDs.
   *
   * Example: a portal `<template>` inside a locked element is removed (or replaced by a
   * new portal with the same ID) by a diff. Its teleported content stays visible until
   * unlock, but is no longer on the server page — so it is added to `outdatedPortals`,
   * its component CIDs are queued for `takeRemovedCIDs()`, and any newly added element
   * with the same ID can discard it.
   */
  updateOutdatedPortals(): boolean {
    // these can contain the source of visible content
    this.collectRemovedCIDs(this.removeUnusedPortals());
    const previous = this.outdatedPortals;
    this.outdatedPortals = new Set();
    if (this.isEmpty || this.view.portalElementIds.size === 0) return false;
    // outdated content can contain the source of other content, so repeat until fixed point
    let count: number;
    do {
      count = this.outdatedPortals.size;
      const findSource = this.sourceFinder();
      this.view.portalElementIds.forEach((id) => {
        const el = DOM.findTeleported(id);
        if (!el) return;
        const source = el.getAttribute(PHX_TELEPORTED_SRC)!;
        const isReplaced = this.portals.has(id);
        if (isReplaced || !findSource(source)) {
          this.outdatedPortals.add(el);
        }
      });
    } while (this.outdatedPortals.size > count);
    // rebuild the outdated-element index on next lookup with the new outdated portals
    this.outdated = null;
    const added = [...this.outdatedPortals].filter((el) => !previous.has(el));
    this.collectRemovedCIDs(added);
    return added.length > 0;
  }

  /**
   * Drops content that waits for a source which was removed again. Returns the removed
   * roots (and any copies inside them) that have no other place on the server page.
   *
   * Example: a portal `<template>` was added inside a locked element (so its content
   * waited in `this.portals`), and a later diff removed that `<template>` before unlock.
   */
  removeUnusedPortals(): Element[] {
    const removed: Element[] = [];
    // content that was removed can contain the source of other content
    let size: number;
    do {
      size = this.portals.size;
      if (size === 0) break;
      const findSource = this.sourceFinder();
      this.portals.forEach((root, id) => {
        const source = root.getAttribute(PHX_TELEPORTED_SRC)!;
        if (findSource(source)) return;
        this.portals.delete(id);
        removed.push(root, ...this.removeCopiesIn(root));
      });
    } while (this.portals.size < size);
    return removed;
  }

  /** The component CIDs in portals that became outdated since the last call. */
  takeRemovedCIDs(): number[] {
    const cids = [...this.removedCIDs];
    this.removedCIDs.clear();
    return cids;
  }

  private collectRemovedCIDs(roots: Element[]) {
    if (roots.length === 0) return;
    const selector = `[${PHX_VIEW_REF}="${this.view.id}"][${PHX_COMPONENT}]`;
    roots.forEach((root) => {
      if (root.matches(selector)) this.removedCIDs.add(cidOf(root));
      DOM.all(root, selector).forEach((el) => this.removedCIDs.add(cidOf(el)));
    });
  }
}

export const createElementLike = (el: Element): Element =>
  document.createElementNS(el.namespaceURI, el.localName);

const isNestedView = (el: Element): boolean =>
  DOM.isPhxChild(el) || el.hasAttribute(PHX_STICKY);

const isKept = (el: Element): boolean => DOM.isLocked(el) || isNestedView(el);

// A component stays the same if the ID of its root changes, so it has two keys.
const keysOf = (el: Element): string[] => {
  const cid = el.getAttribute(PHX_COMPONENT);
  const magicId = el.getAttribute(PHX_MAGIC_ID);
  const keys = cid ? [`component ${cid}`] : [];
  if (el.id && !DOM.private(el, "clientsideIdAttribute")) {
    keys.push(`#${el.id}`);
  }
  return keys.length === 0 && magicId ? [`magic ${magicId}`] : keys;
};

const cidOf = (el: Element): number =>
  parseInt(el.getAttribute(PHX_COMPONENT)!);

const componentSelector = (viewId: string, cid: number | string) =>
  `[${PHX_VIEW_REF}="${viewId}"][${PHX_COMPONENT}="${cid}"]`;

// The elements around the element in the same LiveView. Content of a portal is a tree of
// its own.
function* parents(el: Element): Generator<Element> {
  while (
    el.parentElement &&
    !el.hasAttribute(PHX_TELEPORTED_REF) &&
    !el.parentElement.hasAttribute(PHX_SESSION)
  ) {
    el = el.parentElement;
    yield el;
  }
}
