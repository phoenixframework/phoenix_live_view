import { PHX_STREAM_REF, PHX_STREAM_ID } from "./constants";
import DOM from "./dom";
import type View from "./view";

// # Streams
//
// The DOM holds the list of stream items. The rendered tree cannot hold it, because stream
// limits and client code change the list too. A diff therefore describes changes
// to the list, as in `stream: [ref, inserts, deleteIds, reset]`, and contains the
// inserted items as comprehension entries. Entries and inserts match one to one.
//
// A lock can delay these changes, so we store them by stream ref until the page
// shows them. We split them into two parts.
//
// - `operations` change the list: which items to insert, where, and which ones to
//   remove. StreamPatch runs all of them once morphdom reaches the container.
// - `items` holds the latest content of each inserted item by DOM ID. Every render
//   includes it until the page shows it, like the content of a deferred root.
//
// For example, a list shows item A. The list pushed an event, for example with
// phx-viewport-bottom, so it is locked.
//
//     <ul id="items" phx-update="stream" data-phx-ref-lock="4">
//       <li id="a">A</li>
//     </ul>
//
// Three diffs arrive before the server replies to the event.
//
// 1. The first diff inserts B with `stream: ["0", [["b", -1, null, false]], []]`.
//    The stream has the ref "0". Each insert is [id, at, limit, updateOnly].
//    This one adds the item with the ID "b" at the end (-1), without a limit,
//    and also if the item is not on the page yet (updateOnly is false). The
//    list of deleted IDs is empty. There is no fourth element, so the diff does
//    not reset the stream.
//
//        operations: [insert B]
//        items:      B
//        HTML:       <ul id="items" phx-update="stream"><li id="b">B</li></ul>
//
//    DOMPatch leaves the locked list unchanged, so we keep both parts.
//
// 2. The second diff inserts C.
//
//        operations: [insert B], [insert C]
//        items:      B, C
//
// 3. The third diff deletes B, so we drop its content.
//
//        operations: [insert B], [insert C], [delete B]
//        items:      C
//        HTML:       <ul id="items" phx-update="stream"><li id="c">C</li></ul>
//
// The reply clears the lock, and the view patches again. DOMPatch reaches the list
// and runs the operations on the IDs of its children.
//
//     a  ->  a, b  ->  a, b, c  ->  a, c
//
// It then updates the list once. C is new and has content, so it is added after A.
// B never appears on the page. acknowledge() removes the operations and the
// content.
//
// A lock on or inside an item only blocks the content of this item. In this case,
// DOMPatch still reaches the list and runs the operations. acknowledge() then
// only keeps the content of the blocked items, and the next render includes it
// again.

type Insert = [
  id: string,
  at: number,
  limit: number | null,
  updateOnly: boolean | null,
];
// Inserts list the oldest item first.
type Operation = {
  ref: string;
  order: number;
  inserts: Insert[];
  deleteIds: string[];
  reset: boolean;
};
// `el` is missing if the item is not on the page yet.
type StreamChild = { id: string; ref: string | null; el?: Element };

/** The pending changes of one stream. */
export class Stream {
  readonly ref: string;
  // The component that renders the stream, or null for the LiveView itself.
  readonly cid: number | null;
  operations: Operation[] = [];
  // The last patch could not reach the container. A lock on an individual
  // item doesn't block operations on the list.
  blocked = false;
  // The latest content of the inserted items by DOM ID.
  readonly items = new Map<string, any>();

  // Client code can move an item into a locked container. In that case only
  // its deletion needs to wait, even if the original list was patched.
  deferredDeletes: string[] = [];

  constructor(ref: string, cid: number | null) {
    this.ref = ref;
    this.cid = cid;
  }

  /** Store the changes of a diff. There is one entry for each insert. */
  add(
    inserts: Insert[],
    entries,
    deleteIds: string[],
    reset: boolean,
    order = 0,
  ) {
    if (reset) {
      this.items.clear();
      // A reset supersedes earlier content. Keep the operations if an
      // update-only insert needs the previous IDs, or a limit could have
      // affected another stream sharing this container. A gap in the order
      // means another stream ran in between and may also have applied a limit.
      if (
        this.operations[0]?.order === order - this.operations.length &&
        !inserts.some(([, , , updateOnly]) => updateOnly) &&
        !this.operations.some((op) =>
          op.inserts.some(([, , limit]) => limit !== null),
        )
      ) {
        this.operations = [];
      }
    }
    this.operations.push({ ref: this.ref, order, inserts, deleteIds, reset });
    deleteIds.forEach((id) => this.items.delete(id));
    inserts.forEach(([id], i) => {
      // Delete the ID first to move it to the end of the map.
      this.items.delete(id);
      this.items.set(id, entries[i]);
    });
  }

  /**
   * Keep only item content and deletions blocked by a lock. Return whether
   * nothing is left.
   */
  acknowledge(deferredItems: Set<string>): boolean {
    this.operations = [];
    this.items.forEach((_entry, id) => {
      if (!deferredItems.has(id)) this.items.delete(id);
    });
    if (this.deferredDeletes.length) {
      this.add([], [], this.deferredDeletes, false);
      this.deferredDeletes = [];
    }
    return this.items.size === 0 && this.operations.length === 0;
  }

  /**
   * Run the operations on a list of children and return the new list. Positions and
   * limits count all children of the container, not only stream items.
   */
  static run(children: StreamChild[], streams: Stream[]): StreamChild[] {
    // Operations for streams sharing a container may have arrived in different
    // diffs under a lock. Apply them in the order they were rendered.
    const operations =
      streams.length === 1
        ? streams[0].operations
        : streams
            .flatMap((stream) => stream.operations)
            .sort((a, b) => a.order - b.order);
    const byId = new Map(children.map((child) => [child.id, child]));
    const forget = (removed: StreamChild[]) =>
      removed.forEach(({ id }) => byId.delete(id));

    operations.forEach(({ ref, inserts, deleteIds, reset }) => {
      const previousIDs = inserts.some(([, , , updateOnly]) => updateOnly)
        ? new Set(byId.keys())
        : null;
      if (reset || deleteIds.length) {
        const deleted = new Set(deleteIds);
        children = children.filter((child) => {
          if (child.ref !== ref || (!reset && !deleted.has(child.id))) {
            return true;
          }
          byId.delete(child.id);
          return false;
        });
      }
      inserts.forEach(([id, at, limit, updateOnly]) => {
        // An existing item keeps its position.
        const existing = byId.get(id);
        if (existing) {
          existing.ref = ref;
          return;
        }
        if (updateOnly && !previousIDs?.has(id)) return;
        const child = { id, ref };
        byId.set(id, child);
        let index = at;
        if (at === -1) {
          // Stream items come before other children at the end of the container.
          index =
            children.length > 0 && children[children.length - 1].ref === null
              ? children.findIndex(({ ref }) => ref === null)
              : children.length;
        }
        children.splice(index, 0, child);
        if (limit === null) return;
        if (limit < 0 && children.length > -limit) {
          forget(children.splice(0, children.length + limit));
        } else if (limit >= 0 && children.length > limit) {
          forget(children.splice(limit));
        }
      });
    });
    return children;
  }

  /**
   * Whether the stream removes an element that is in another container. Client code
   * can move items between lists, and the element then keeps the ref of its stream.
   * If the server moved the item, the element has the ref of the new stream. A
   * pending deletion for the old one must not remove it.
   */
  removes(el: Element): boolean {
    return (
      el.getAttribute(PHX_STREAM_REF) === this.ref &&
      this.operations.some(
        ({ deleteIds, reset }) => reset || deleteIds.includes(el.id),
      )
    );
  }
}

type Callbacks = {
  removeItem: (el: Element) => void;
  discardItem: (el: Element) => void;
  // Keep an item that moves into a locked element. Return false if it does not.
  parkItem: (el: Element) => boolean;
  // Whether a lock blocked the element with this ID.
  isDeferred: (id: string) => boolean;
};

/** Applies the pending changes of all streams during one DOMPatch. */
export class StreamPatch {
  // The stream inserting or updating each item in this patch.
  readonly streamById = new Map<string, Stream>();
  // IDs of the items that this patch reached, but whose content a lock on or
  // inside the item blocked.
  readonly deferredItems = new Set<string>();
  private view: View;
  private streams: Set<Stream>;
  private callbacks: Callbacks;
  // Streams whose container this patch reached.
  private patched = new Set<Stream>();
  private deferred = new Set<Stream>();
  // The new children of each patched container.
  private containers = new Map<
    Element,
    { children: StreamChild[]; positions: Map<string, number> }
  >();
  // Items that one stream removes and another one inserts.
  private movedItems = new Set<Element>();

  constructor(view: View, streams: Set<Stream>, callbacks: Callbacks) {
    this.view = view;
    this.streams = streams;
    this.callbacks = callbacks;
    streams.forEach((stream) =>
      stream.items.forEach((_entry, id) => this.streamById.set(id, stream)),
    );
  }

  /**
   * Run the pending operations of a stream on its container, before morphdom
   * patches the items. `toEl` is the container in the new HTML. It holds the
   * content of new and changed items. If the container is new, `fromEl` and `toEl`
   * are the same element.
   *
   * Return whether items from somewhere else on the page moved into the container.
   */
  patchContainer(
    fromEl: Element,
    toEl: Element,
    isJoinPatch: boolean,
  ): boolean {
    if (this.streams.size === 0 && !isJoinPatch) return false;
    const isNew = fromEl === toEl;
    const incoming = this.elementChildren(toEl);
    const matching = new Set<Stream>();
    for (const el of incoming) {
      const stream = this.streamById.get(el.id) ?? this.marker(el);
      if (stream) matching.add(stream);
    }
    if (!matching.size && !isJoinPatch) return false;
    matching.forEach((stream) => this.patched.add(stream));

    if (!isNew && !isJoinPatch && this.onlyUpdates(fromEl)) return false;

    // 1. Compute the new list of children.
    const current = this.elementChildren(fromEl).filter(
      (el) => el !== this.view.parked && !DOM.isPhxDestroyed(el),
    );
    const newIDs = new Set(incoming.map((el) => el.id));
    const others = [...this.streams].filter((stream) => !matching.has(stream));
    const start = current.filter((el) => {
      // The join sends all items, so drop the ones from the dead render.
      if (isNew || isJoinPatch) {
        return newIDs.has(el.id) && !this.streamById.has(el.id);
      }
      return !others.some((other) => other.removes(el));
    });
    const children = Stream.run(
      start.map((el) => ({
        id: el.id,
        ref: el.getAttribute(PHX_STREAM_REF),
        el,
      })),
      [...matching],
    );
    const positions = new Map(children.map(({ id }, i) => [id, i]));
    this.containers.set(fromEl, { children, positions });

    // 2. Find the elements of items that are already on the page.
    const elements = new Map(current.map((el) => [el.id, el]));
    children.forEach((child) => {
      child.el ??= elements.get(child.id) ?? this.findItem(fromEl, child.id);
      const stream = this.streamById.get(child.id);
      if (child.el && stream && matching.has(stream)) {
        this.setRef(child.el, stream.ref);
      }
    });

    // 3. Remove all other items, also from the new HTML. A limit can exclude
    // a non-stream child like the empty state. Keep it if the template still
    // renders it, since its unchanged children may be skip markers.
    current.forEach((el) => {
      if (isNew || positions.has(el.id)) return;
      if (this.streamById.has(el.id)) {
        // Another stream may insert the item. Keep the element until then.
        this.movedItems.add(el);
      } else if (!newIDs.has(el.id)) {
        this.callbacks.removeItem(el);
      }
    });
    incoming.forEach((el) => {
      if (this.streamById.has(el.id) && !positions.has(el.id)) {
        el.remove();
        this.callbacks.discardItem(el);
      }
    });

    // 4. Reorder the elements. Morphdom adds the new ones, see addItem().
    let next = fromEl.firstElementChild;
    let hasNewItems = false;
    children.forEach(({ el }) => {
      if (!el) return;
      if (el.parentElement !== fromEl) hasNewItems = true;
      // Skip elements that are not part of the list, for example removed items
      // with a phx-remove transition.
      while (next && (!positions.has(next.id) || DOM.isPhxDestroyed(next))) {
        next = next.nextElementSibling;
      }
      if (el === next) next = next.nextElementSibling;
      else this.moveOrInsertBefore(fromEl, el, next);
    });
    return hasNewItems;
  }

  /**
   * Add a new item after the closest previous item that is on the page. Return
   * false if the element is not a stream item.
   */
  addItem(parent: Element, el: Element): boolean {
    const { children, positions } = this.containers.get(parent) ?? {};
    const index = positions?.get(el.id);
    if (!children || index === undefined) return false;
    const stream = this.streamById.get(el.id);
    if (stream) this.setRef(el, stream.ref);
    let i = index - 1;
    while (i >= 0 && children[i].el?.parentElement !== parent) i--;
    const previous = children[i]?.el;
    parent.insertBefore(
      el,
      previous ? previous.nextSibling : parent.firstChild,
    );
    children[index].el = el;
    return true;
  }

  // When morphdom adds a whole container it may replace an incoming child
  // with the keyed node from another list. Transfer ownership to that node.
  reuseItem(fromEl: Element, toEl: Element) {
    const ref = toEl.getAttribute(PHX_STREAM_REF);
    if (ref !== null) this.setRef(fromEl, ref);
  }

  private marker(el: Element) {
    if (!(el instanceof HTMLTemplateElement)) return;
    const ref = el.getAttribute(PHX_STREAM_ID);
    if (ref === null) return;
    el.remove();
    for (const stream of this.streams) {
      if (encodeURIComponent(stream.ref) === ref) return stream;
    }
  }

  deferMarker(el: HTMLTemplateElement) {
    const stream = this.marker(el);
    if (stream) this.deferred.add(stream);
  }

  /** Record that a lock blocked content of the item. */
  deferItem(el: Element) {
    this.deferredItems.add(el.id);
  }

  /**
   * Remove leftover items after morphdom is done. Return the streams whose
   * operations are applied.
   */
  finish(): Stream[] {
    const applied = [...this.streams].filter((stream) => {
      stream.blocked = !this.isApplied(stream);
      return !stream.blocked;
    });
    // No stream took over these items. Keep them if a lock delays the other
    // stream.
    this.movedItems.forEach((el) => {
      if (el.isConnected && !this.callbacks.parkItem(el)) {
        this.callbacks.removeItem(el);
      }
    });
    return applied;
  }

  // Updating an existing item doesn't move it or apply a limit. Morphdom
  // can patch it by ID without rebuilding the list of positions.
  private onlyUpdates(container: Element): boolean {
    if (this.streams.size !== 1) return false;
    const [stream] = this.streams;
    if (stream.operations.some((op) => op.reset || op.deleteIds.length))
      return false;
    for (const id of stream.items.keys()) {
      const item = document.getElementById(id);
      if (
        item?.parentElement !== container ||
        item.getAttribute(PHX_STREAM_REF) !== stream.ref ||
        DOM.isPhxDestroyed(item)
      )
        return false;
    }
    return true;
  }

  // Return whether the patch applied the operations of the stream.
  private isApplied(stream: Stream): boolean {
    if (this.deferred.has(stream)) return false;
    const { parked } = this.view;
    const { ref, operations, items } = stream;
    const isPatched = this.patched.has(stream);
    const deleteIds: string[] = operations.flatMap((op) => op.deleteIds);
    // Only search the whole page if we cannot look up the items by ID.
    const shown: Element[] =
      isPatched && !operations.some(({ reset }) => reset)
        ? deleteIds.map((id) => document.getElementById(id)!).filter(Boolean)
        : [document, parked].flatMap((root) =>
            DOM.all(root, `[${PHX_STREAM_REF}="${ref}"]`),
          );
    const owned = shown.filter(
      (el) => parked.contains(el) || this.view.ownsElement(el),
    );
    if (!isPatched) {
      // A lock blocked the container, or the container moved into a locked element.
      const isBlocked =
        [...items.keys()].some((id) => this.callbacks.isDeferred(id)) ||
        owned.some((el) => this.view.deferIfFrozen(el.parentElement ?? el));
      if (isBlocked) return false;
    }
    // Remove items that are not in the container of the stream.
    owned
      .filter((el) => !this.containers.has(el.parentElement!))
      .filter((el) => stream.removes(el))
      .forEach((el) => {
        if (this.view.deferIfFrozen(el.parentElement ?? el)) {
          stream.deferredDeletes.push(el.id);
        } else {
          this.callbacks.removeItem(el);
        }
      });
    return true;
  }

  private setRef(el: Element, ref: string) {
    this.movedItems.delete(el);
    DOM.putSticky(el, PHX_STREAM_REF, (el) =>
      el.setAttribute(PHX_STREAM_REF, ref),
    );
  }

  // Find an inserted item that is somewhere else on the page, for example because
  // it moves from one stream to another. Morphdom would update it in place.
  private findItem(container: Element, id: string): Element | undefined {
    const el = document.getElementById(id);
    if (!el || el.contains(container)) return;
    if (!this.view.parked.contains(el) && !this.view.ownsElement(el)) return;
    return el;
  }

  // Element.children is slow for long lists in some environments, such as jsdom.
  private elementChildren(parent: Element): Element[] {
    const children: Element[] = [];
    let el = parent.firstElementChild;
    for (; el; el = el.nextElementSibling) children.push(el);
    return children;
  }

  // Reorder a child within its parent. When supported, use the atomic
  // moveBefore (https://developer.mozilla.org/en-US/docs/Web/API/Node/moveBefore)
  // so connected custom elements (and other state-bearing nodes like iframes)
  // are not disconnected and reconnected by the move. Falls back to
  // insertBefore otherwise. Passing `ref === null` moves to the end.
  // See also https://github.com/phoenixframework/phoenix_live_view/issues/4212.
  private moveOrInsertBefore(parent, child, ref) {
    if (typeof parent.moveBefore === "function") {
      try {
        parent.moveBefore(child, ref);
        return;
      } catch {
        // moveBefore can throw (e.g. HierarchyRequestError) in cases where
        // an atomic move is not possible; fall back to insertBefore.
      }
    }
    parent.insertBefore(child, ref);
  }
}
