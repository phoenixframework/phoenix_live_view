import {
  COMPONENTS,
  TEMPLATES,
  EVENTS,
  PHX_COMPONENT,
  PHX_VIEW_REF,
  PHX_SKIP,
  PHX_MAGIC_ID,
  REPLY,
  STATIC,
  TITLE,
  STREAM,
  ROOT,
  KEYED,
  KEYED_COUNT,
  KEYED_MOVED,
} from "./constants";

import { isObject, isCid, deepClone } from "./utils";
import { RenderingBuffer } from "./rendered/buffer";
import { modifyRoot } from "./rendered/modify_root";
import { logError } from "./diagnostics";

// # The rendered tree
//
// The server sends a full template once, then sends diffs. Rendered merges each
// diff into a tree and generates the HTML that DOMPatch applies to the page.
//
// For example, the server splits <p class={@class}>{@text}</p> into static
// fragments (`s`) and dynamic values (numeric keys).
//
//     {s: ['<p class="', '">', "</p>"], 0: "info", 1: "Hello"}
//
// A later diff of {1: "Bye"} changes only the text. Inserting the dynamic values
// between the static fragments produces <p class="info">Bye</p>.
//
// A dynamic value can take several forms.
//
// - A string contains text or HTML.
// - A nested template has its own static fragments. A diff with `s` replaces
//   the template. A diff without `s` updates it in place.
// - A comprehension shares static fragments across items, for example
//   {k: {0: {...}, 1: {...}, kc: 2}, s: [...]}. The count `kc` gives the number
//   of items. Each numeric key in `k` holds one item's dynamic values.
//   In a diff, an object updates the item at the same index, a number gives
//   its previous index, and [index, changes] moves and updates the item.
// - A number identifies a LiveComponent by its component ID (CID). The tree
//   stores component templates by CID at the top level, as in {c: {1: {...}}}.
//
// Templates can share static fragments through `p`, with `s` as an index into `p`.
// The flag `r: 1` marks a template or component with a single root element. The
// `stream` key marks a streamed comprehension.
//
// At the top level of a diff, `t`, `e` and `r` carry the page title, events and
// event reply. The method extract() removes them before the merge.
//
// # Skipping unchanged roots
//
// We call a template with a single root element a root. This includes most
// function components and all LiveComponents. On the first render, Rendered
// assigns each root a "magic ID".
//
//     <p data-phx-id="m2-phx-F1">...</p>
//     <div data-phx-id="c1-phx-F1" data-phx-component="1" data-phx-view="phx-F1">...</div>
//
// When the DOM already contains the latest content, Rendered can emit an empty
// element with the same magic ID.
//
//     <p data-phx-id="m2-phx-F1" data-phx-skip></p>
//
// DOMPatch uses the magic ID to find the existing element. The data-phx-skip
// attribute tells it to leave the element and its children unchanged.
//
// # Locks
//
// When an element pushes an event, the view locks it until the server replies
// to that event. A click on this button adds the lock and the loading class.
//
//     <button phx-click="save" class="phx-click-loading" data-phx-ref-lock="4">
//
// Other patches can arrive before the reply, for example from handle_info or
// from the reply to an earlier event. The server rendered them before it handled
// the click. They must not replace the loading state of the button, or the text
// that the user typed into a locked form. DOMPatch therefore leaves a locked
// element and its children unchanged. It defers the update until the lock
// clears.
//
// # Applied and deferred roots
//
// Because of locks, rendering a root does not guarantee that the patch applied
// it. We track the two steps separately so we do not lose updates.
//
// 1. mergeDiff() removes changed roots from `applied`.
// 2. toString() or componentToString() skips a root only if its magic ID is in
//    `applied` and all its descendants can be skipped. It records the magic IDs
//    of roots rendered in full in `emitted`.
// 3. DOMPatch applies the HTML and reports which updates it deferred.
// 4. acknowledge() adds the IDs in `emitted` to `applied`, excluding deferred
//    roots.
//
// For example, root m1 contains a counter and a button. The user clicked the
// button, so the button is locked.
//
//     <div data-phx-id="m1-phx-F1">
//       <p>1</p>
//       <button class="idle phx-click-loading" data-phx-ref-lock="4">
//         Save
//       </button>
//     </div>
//
// Before the server replies to the click, a diff from handle_info changes the
// counter to 2 and the class to "busy".
//
// 1. mergeDiff() removes m1 from `applied`.
// 2. toString() renders m1 in full and adds it to `emitted`.
//
//        <div data-phx-id="m1-phx-F1">
//          <p>2</p>
//          <button class="busy">Save</button>
//        </div>
//
// 3. DOMPatch updates the counter. It leaves the locked button unchanged and
//    reports m1 as deferred. The page now contains:
//
//        <div data-phx-id="m1-phx-F1">
//          <p>2</p>
//          <button class="idle phx-click-loading" data-phx-ref-lock="4">
//            Save
//          </button>
//        </div>
//
// 4. acknowledge() leaves m1 out of `applied`.
//
// The reply to the click contains no changes to m1. The view removes the lock
// and patches again. Since m1 is not in `applied`, toString() renders it in
// full again, and DOMPatch sets the class to "busy". The patch defers nothing,
// so acknowledge() adds m1 to `applied`. Later renders can emit the empty
// element:
//
//     <div data-phx-id="m1-phx-F1" data-phx-skip></div>
//
// If step 4 had added m1 to `applied`, the render after the reply would already
// emit the empty element, and the button would keep the class "idle".
//
// A root counts as applied unless DOMPatch reports it as deferred. We do not
// use the opposite rule and acknowledge only the roots that morphdom visits.
// Morphdom also stops without a lock, for example at phx-update="ignore" and at
// a <template>. The roots inside would never be acknowledged, and a root that
// is not in `applied` renders in full on every patch, together with all its
// enclosing roots.
//
// When a root leaves the DOM, revoke() removes its ID from `applied`.
//
// # Streams
//
// The DOM holds the current stream items. The rendered tree only needs pending
// changes. A diff includes `stream: [ref, inserts, deleteIds, reset]` and the
// inserted items as comprehension entries.
//
// Rendering moves the operation and its entries into a queue keyed by stream ref.
// Each patch tries the first operation in each queue. If a lock blocks an
// operation, the next render retries it. Once DOMPatch confirms the update,
// acknowledgeStream() removes the operation from the queue.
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
//    toString() queues the operation and renders its item.
//
//        queue: [insert B]
//        <ul id="items" phx-update="stream"><li id="b">B</li></ul>
//
//    DOMPatch leaves the locked list unchanged and does not confirm the
//    operation, so the operation stays in the queue.
//
// 2. The second diff inserts C. One patch can apply both inserts, so
//    mergeStream() adds C to the queued operation.
//
//        queue: [insert B and C]
//        <ul id="items" phx-update="stream"><li id="b">B</li><li id="c">C</li></ul>
//
// 3. The third diff deletes A. A patch runs deletions before inserts, so merging
//    would change the order. The deletion becomes a second operation. toString()
//    renders the first operation again.
//
//        queue: [insert B and C], [delete A]
//        <ul id="items" phx-update="stream"><li id="b">B</li><li id="c">C</li></ul>
//
// The page still shows only A. When the reply clears the lock, the view patches
// twice.
//
// 4. toString() renders the first operation again.
//
//        <ul id="items" phx-update="stream"><li id="b">B</li><li id="c">C</li></ul>
//
//    DOMPatch inserts B and C and confirms the operation. acknowledgeStream()
//    removes it and reports that the queue holds another operation.
//
//        queue: [delete A]
//
//    The page now contains:
//
//        <ul id="items" phx-update="stream">
//          <li id="a">A</li>
//          <li id="b">B</li>
//          <li id="c">C</li>
//        </ul>
//
// 5. The view patches again. toString() renders the list without items and
//    passes on the deletion.
//
//        <ul id="items" phx-update="stream"></ul>
//
//    DOMPatch removes A and confirms the operation.
//
//        queue: empty
//
//    The page now contains:
//
//        <ul id="items" phx-update="stream">
//          <li id="b">B</li>
//          <li id="c">C</li>
//        </ul>

// Avoid scanning the DOM to prune small sets.
const MIN_PRUNE_SIZE = 1000;

/** @internal */
export default class Rendered {
  static extract(diff) {
    const { [REPLY]: reply, [EVENTS]: events, [TITLE]: title } = diff;
    delete diff[REPLY];
    delete diff[EVENTS];
    delete diff[TITLE];
    return { diff, title, reply: reply || null, events: events || [] };
  }

  // The buffer class is read afresh on every merge and every render rather
  // than held, so one installed after this tree mounted still takes effect —
  // for the parts of the page the next patch renders, and no sooner.
  constructor(viewId, rendered, bufferClass = () => RenderingBuffer) {
    this.viewId = viewId;
    this.rendered = {};
    this.magicId = 0;
    // Magic IDs of roots whose latest content has been applied.
    this.applied = new Set();
    // Prune when the number of applied IDs exceeds this threshold.
    this.pruneAt = MIN_PRUNE_SIZE;
    // Magic IDs of roots rendered in full during this render.
    this.emitted = new Set();
    // Pending operations grouped by stream ref. A lock can delay several
    // operations.
    this.streams = new Map();
    // Count full root renders and stream operations. Each root compares the count
    // before and after rendering its children. If it changed, skipping the root
    // would drop a descendant's update, even across component boundaries.
    this.emitCount = 0;
    this.bufferClass = bufferClass;
    // The first merge is the join: everything is new, nothing is a change.
    this.initialMerge = true;
    this.mergeDiff(rendered);
    this.initialMerge = false;
  }

  parentViewId() {
    return this.viewId;
  }

  toString() {
    const result = this.recursiveToString(this.rendered, {}, null);
    // A full render visits all reachable streams, even inside skippable roots.
    // Drop queues for streams the server removed.
    const refs = new Set([...result.streams].map(([ref]) => ref));
    this.streams.forEach((_, ref) => refs.has(ref) || this.streams.delete(ref));
    return result;
  }

  // cid identifies the subtree being rendered to the buffer: null for the root
  // tree, a component id otherwise.
  recursiveToString(rendered, rootAttrs, cid) {
    const bufferClass = this.bufferClass();
    // Only what the class installed right now kept for itself: a class
    // installed since the last merge has nothing of that diff to be handed.
    const [mergedBy, preMerge] = this.bufferPreMerge;
    const buffer = new bufferClass(
      mergedBy === bufferClass ? preMerge : undefined,
      cid,
    );
    const output = { buffer, streams: new Set() };
    this.toOutputBuffer(rendered, null, output, rootAttrs);
    return { buffer: buffer.toString(), streams: output.streams };
  }

  componentCIDs(diff) {
    return Object.keys(diff[COMPONENTS] || {}).map((i) => parseInt(i));
  }

  isComponentOnlyDiff(diff) {
    if (!diff[COMPONENTS]) {
      return false;
    }
    return Object.keys(diff).length === 1;
  }

  getComponent(diff, cid) {
    return diff[COMPONENTS][cid];
  }

  /**
   * After DOMPatch applies the HTML, mark fully rendered roots as applied. Leave
   * deferred roots out so the next render retries them.
   */
  acknowledge(deferred) {
    this.emitted.forEach((id) => {
      if (!deferred.has(id)) this.applied.add(id);
    });
    this.emitted.clear();
  }

  /**
   * Return all known component IDs. The server can remove a deferred component
   * before it reaches the DOM, so the view cannot rely on DOM removal callbacks
   * alone.
   */
  allCIDs() {
    return Object.keys(this.rendered[COMPONENTS]).map(Number);
  }

  // Avoid sending cids_will_destroy twice for the same component. The server can
  // still restore it before pruneCIDs() runs.
  isReported(cid) {
    return !!this.rendered[COMPONENTS][cid]?.reported;
  }

  // `report` identifies the cids_will_destroy message.
  markReported(cid, report) {
    // The component may already have been destroyed.
    if (this.rendered[COMPONENTS][cid]) {
      this.rendered[COMPONENTS][cid].reported = report;
    }
  }

  // Whether `report` is the last cids_will_destroy message for the component, and
  // the component has not rendered since.
  isLatestReport(cid, report) {
    return this.rendered[COMPONENTS][cid]?.reported === report;
  }

  /** Remove the applied operation and return whether another patch is needed. */
  acknowledgeStream(ref) {
    const [_applied, ...rest] = this.streams.get(ref) || [];
    if (rest.length > 0) {
      this.streams.set(ref, rest);
    } else {
      this.streams.delete(ref);
    }
    return rest.length > 0;
  }

  /**
   * Must be called for HTML that is not applied to the page. It forgets the roots
   * that the render recorded in `emitted`. Otherwise the next acknowledge() would
   * add them to `applied`, and later renders would skip them although the page
   * never received their content.
   *
   * (The only caller is View.deferComponent(). It renders a component in a locked
   * element only to move its stream operations into the queue.)
   */
  discard() {
    this.emitted.clear();
  }

  /**
   * Force a full render next time. Call this when a diff changes a root or when
   * its element leaves the DOM. If the root returns, a skip marker alone cannot
   * restore its content.
   */
  revoke(magicId) {
    this.applied.delete(magicId);
  }

  /**
   * A replacement root gets a new magic ID. If morphdom reuses the element by DOM
   * ID, no removal callback revokes the old magic ID. Ignored content can also
   * leave stale IDs in `applied`.
   *
   * Prune once the set exceeds both the minimum size and twice its size after the
   * last pruning.
   */
  needsPrune() {
    return this.applied.size > this.pruneAt;
  }

  /**
   * Drop IDs absent from `onPage`. Dropping an ID still in use only costs an extra
   * full render of that root.
   */
  prune(onPage) {
    this.applied.forEach((id) => onPage.has(id) || this.applied.delete(id));
    this.pruneAt = Math.max(MIN_PRUNE_SIZE, this.applied.size * 2);
  }

  /**
   * Return component IDs reachable from the tree or queued stream entries. A
   * deferred component can still appear in a later patch, so the view must check
   * reachability before reporting it as removed.
   *
   * Check the DOM first. Components in stream items already on the page may no
   * longer appear in the tree.
   */
  reachableCIDs() {
    const cids = new Set();
    const visit = (rendered) => {
      if (typeof rendered === "number") {
        if (cids.has(rendered)) return;
        cids.add(rendered);
        visit(this.rendered[COMPONENTS][rendered]);
      } else if (isObject(rendered)) {
        // Follow numeric keys for dynamic values and KEYED for comprehension
        // entries.
        for (const key in rendered) {
          if (key === KEYED || /^\d+$/.test(key)) visit(rendered[key]);
        }
      }
    };
    visit(this.rendered);
    this.streams.forEach((operations) =>
      operations.forEach(({ entries }) =>
        entries.forEach(({ item }) => visit(item)),
      ),
    );
    return cids;
  }

  mergeDiff(diff) {
    // Anything the buffer class wants to keep of this diff it has to copy now,
    // before the merge below adopts diff subtrees into the tree and mutates
    // them. What it keeps is tagged with the class that kept it, so a class
    // installed afterwards is never handed the previous one's data. The join
    // is skipped: there is no previous render to compare against.
    const bufferClass = this.bufferClass();
    this.bufferPreMerge = [
      bufferClass,
      !this.initialMerge && bufferClass.preMerge
        ? bufferClass.preMerge(diff)
        : undefined,
    ];
    const newc = diff[COMPONENTS];
    const cache = {};
    delete diff[COMPONENTS];
    this.rendered = this.mutableMerge(this.rendered, diff);
    this.rendered[COMPONENTS] = this.rendered[COMPONENTS] || {};

    if (newc) {
      const oldc = this.rendered[COMPONENTS];

      for (const cid in newc) {
        newc[cid] = this.cachedFindComponent(cid, newc[cid], oldc, newc, cache);
      }

      for (const cid in newc) {
        // Keep the cids_will_destroy mark, also if the server sends a full
        // render. If the render arrives before the reply, the server marked the
        // component after it rendered it, and waits for cids_destroyed. Only a
        // render on the client clears the mark. A component with shared statics
        // must not take over the mark of the component it was cloned from.
        const reported = oldc[cid]?.reported;
        if (reported) {
          newc[cid].reported = reported;
        } else {
          delete newc[cid].reported;
        }
        oldc[cid] = newc[cid];
        this.revoke(this.componentMagicID(cid));
      }
      diff[COMPONENTS] = newc;
    }
  }

  cachedFindComponent(cid, cdiff, oldc, newc, cache) {
    if (cache[cid]) {
      return cache[cid];
    } else {
      let ndiff,
        stat,
        scid = cdiff[STATIC];

      if (isCid(scid)) {
        let tdiff;

        // @ts-expect-error: isCid also allows strings, but the diff always uses numbers
        // TODO: revisit isCid and consider differentiating cid strings from DOM and cid numbers from diffs / internal usage
        if (scid > 0) {
          tdiff = this.cachedFindComponent(scid, newc[scid], oldc, newc, cache);
        } else {
          tdiff = oldc[-scid];
        }

        stat = tdiff[STATIC];
        ndiff = this.cloneMerge(tdiff, cdiff, true);
        ndiff[STATIC] = stat;
      } else {
        ndiff =
          cdiff[STATIC] !== undefined || oldc[cid] === undefined
            ? cdiff
            : this.cloneMerge(oldc[cid], cdiff, false);
      }

      cache[cid] = ndiff;
      return ndiff;
    }
  }

  mutableMerge(target, source) {
    if (source[STATIC] !== undefined) {
      return source;
    } else {
      this.doMutableMerge(target, source);
      return target;
    }
  }

  doMutableMerge(target, source) {
    if (source[KEYED]) {
      this.mergeKeyed(target, source);
    } else {
      for (const key in source) {
        const val = source[key];
        const targetVal = target[key];
        const isObjVal = isObject(val);
        if (isObjVal && val[STATIC] === undefined && isObject(targetVal)) {
          this.doMutableMerge(targetVal, val);
        } else {
          target[key] = val;
        }
      }
    }
    this.revoke(target.magicId);
  }

  clone(diff) {
    return deepClone(diff);
  }

  // keyed comprehensions
  mergeKeyed(target, source) {
    // Moves read entries from their old positions. Clone before applying any
    // entries so an earlier mutation cannot overwrite a position needed later.
    // Stable-position updates never read from another position.
    const clonedTarget = source[KEYED][KEYED_MOVED] && this.clone(target);
    Object.entries(source[KEYED]).forEach(([i, entry]) => {
      if (i === KEYED_COUNT || i === KEYED_MOVED) {
        return;
      }
      if (Array.isArray(entry)) {
        // [old_idx, diff]
        // moved with diff
        const [old_idx, diff] = entry;
        target[KEYED][i] = clonedTarget[KEYED][old_idx];
        this.doMutableMerge(target[KEYED][i], diff);
      } else if (typeof entry === "number") {
        // moved without diff
        const old_idx = entry;
        target[KEYED][i] = clonedTarget[KEYED][old_idx];
      } else if (typeof entry === "object") {
        // diff, same position
        if (!target[KEYED][i]) {
          target[KEYED][i] = {};
        }
        this.doMutableMerge(target[KEYED][i], entry);
      }
    });
    // drop extra entries
    if (source[KEYED][KEYED_COUNT] < target[KEYED][KEYED_COUNT]) {
      for (
        let i = source[KEYED][KEYED_COUNT];
        i < target[KEYED][KEYED_COUNT];
        i++
      ) {
        delete target[KEYED][i];
      }
    }
    target[KEYED][KEYED_COUNT] = source[KEYED][KEYED_COUNT];
    if (source[STREAM]) {
      target[STREAM] = source[STREAM];
    }
    if (source[TEMPLATES]) {
      target[TEMPLATES] = source[TEMPLATES];
    }
  }

  // Merges cid trees together, copying statics from source tree.
  //
  // The `pruneMagicId` is passed to control pruning the magicId of the
  // target. We must always prune the magicId when we are sharing statics
  // from another component. If not pruning, we revoke it like mutableMerge,
  // to force the new version to be rendered instead of skipped. Subtrees that
  // the diff does not touch are then reused, so their roots can still be
  // skipped.
  //
  cloneMerge(target, source, pruneMagicId) {
    let merged;
    if (source[KEYED]) {
      merged = this.clone(target);
      this.mergeKeyed(merged, source);
      // The non-keyed branch below prunes as it recurses; the keyed clone has
      // to be walked separately.
      if (pruneMagicId) {
        this.pruneInternalIds(merged);
      }
    } else {
      merged = { ...target, ...source };
      for (const key in merged) {
        const val = source[key];
        const targetVal = target[key];
        if (isObject(val) && val[STATIC] === undefined && isObject(targetVal)) {
          merged[key] = this.cloneMerge(targetVal, val, pruneMagicId);
        } else if (pruneMagicId && val === undefined && isObject(targetVal)) {
          merged[key] = this.cloneMerge(targetVal, {}, pruneMagicId);
        }
      }
    }
    if (pruneMagicId) {
      delete merged.magicId;
    } else {
      this.revoke(target.magicId);
    }
    return merged;
  }

  // A component sharing statics with another cid is cloned from that cid's
  // tree, which would otherwise carry that cid's magic IDs along. They identify
  // the node they came from, so a duplicate would be wrong for as long as the
  // clone lives.
  pruneInternalIds(rendered) {
    for (const key in rendered) {
      if (isObject(rendered[key])) {
        this.pruneInternalIds(rendered[key]);
      }
    }
    delete rendered.magicId;
  }

  componentToString(cid) {
    const { buffer: str, streams } = this.recursiveCIDToString(cid);
    const [strippedHTML, _before, _after] = modifyRoot(str, {});
    return { buffer: strippedHTML, streams: streams };
  }

  pruneCIDs(cids) {
    cids.forEach((cid) => delete this.rendered[COMPONENTS][cid]);
  }

  // private

  get() {
    return this.rendered;
  }

  isNewFingerprint(diff = {}) {
    return !!diff[STATIC];
  }

  templateStatic(part, templates) {
    if (typeof part === "number") {
      return templates[part];
    } else {
      return part;
    }
  }

  nextMagicID() {
    this.magicId++;
    return `m${this.magicId}-${this.parentViewId()}`;
  }

  componentMagicID(cid) {
    return `c${cid}-${this.parentViewId()}`;
  }

  // Converts rendered tree to output buffer.
  toOutputBuffer(rendered, templates, output, rootAttrs = {}) {
    if (rendered[KEYED]) {
      return this.comprehensionToBuffer(rendered, templates, output);
    }

    // Templates are a way of sharing statics between multiple rendered structs.
    // Since LiveView 1.1, those can also appear at the root - for example if one renders
    // two comprehensions that can share statics.
    // Whenever we find templates, we need to use them recursively. Also, templates can
    // be sent for each diff, not only for the initial one. We don't want to merge them
    // though, so we always resolve them and remove them from the rendered object.
    if (rendered[TEMPLATES]) {
      templates = rendered[TEMPLATES];
      delete rendered[TEMPLATES];
    }

    let { [STATIC]: statics } = rendered;
    statics = this.templateStatic(statics, templates);
    rendered[STATIC] = statics;
    const isRoot = rendered[ROOT];
    if (isRoot) {
      output.buffer.beginRoot();
    }

    if (isRoot && !rendered.magicId) {
      rendered.magicId = this.nextMagicID();
    }

    const emitCountBefore = this.emitCount;
    this.dynamicsToBuffer(rendered, statics, templates, output);

    // For example, an unchanged component can contain a stream with a queued
    // insert. Rendering that stream increments the counter. Replacing the
    // component with an empty skip tag here would throw away the inserted row.
    if (isRoot) {
      const { magicId } = rendered;
      const skip =
        this.applied.has(magicId) && this.emitCount === emitCountBefore;
      const attrs = { [PHX_MAGIC_ID]: magicId, ...rootAttrs };
      if (skip) {
        attrs[PHX_SKIP] = true;
      } else {
        this.applied.delete(magicId);
        this.emitted.add(magicId);
        this.emitCount++;
      }
      output.buffer.endRoot(attrs, skip);
    }
  }

  // Emits `statics` interleaved with the dynamics held on `node`, which is
  // either a rendered struct or a single entry of a keyed comprehension.
  //
  // Every dynamic is opened and closed on the buffer, whether or not the buffer
  // does anything with it. Skipping that for buffers that do not care was worth
  // ~4-6% of render on component-heavy trees and nothing on any other shape,
  // which is under 1% of a patch once the DOM work around it is counted — not
  // worth a capability flag a buffer can forget to set.
  dynamicsToBuffer(node, statics, templates, output) {
    const buffer = output.buffer;
    for (let i = 0; i < statics.length - 1; i++) {
      buffer.write(statics[i]);
      buffer.enter(node, i, statics);
      this.dynamicToBuffer(node[i], templates, output);
      buffer.exit();
    }
    buffer.write(statics[statics.length - 1]);
  }

  comprehensionToBuffer(rendered, templates, output) {
    const keyedTemplates = templates || rendered[TEMPLATES];
    const statics = this.templateStatic(rendered[STATIC], templates);
    rendered[STATIC] = statics;
    delete rendered[TEMPLATES];

    let entries = Array.from(
      { length: rendered[KEYED][KEYED_COUNT] },
      (_, i) => ({
        item: rendered[KEYED][i],
        statics,
        templates: keyedTemplates,
      }),
    );

    // A stream operation reaches the page in two steps.
    //
    // 1. Queue: move a new operation from the tree into `this.streams`, together
    //    with the items it inserts. The tree only keeps `streamRef`, which
    //    later renders use to find the queue.
    // 2. Emit: put the first queued operation into the output. It can be the new
    //    operation or an older one that a patch could not apply. It stays in
    //    the queue until acknowledgeStream() removes it.
    //
    // Every operation takes both steps, also when no lock is involved.
    if (rendered[STREAM]) {
      const stream = rendered[STREAM];
      const [ref, _inserts, deleteIds, reset] = stream;
      rendered.streamRef = ref;
      // Queue the new operation with the items it inserts.
      if (entries.length > 0 || deleteIds.length > 0 || reset) {
        // a reset replaces everything before it
        const operations = (!reset && this.streams.get(ref)) || [];
        const last = operations[operations.length - 1];
        // Merge consecutive operations when one patch can apply both.
        if (!last || !this.mergeStream(last, stream, entries)) {
          operations.push({ stream, entries });
        }
        this.streams.set(ref, operations);
        // Clear the entries so the next diff cannot merge unrelated items into
        // them.
        rendered[KEYED] = { [KEYED_COUNT]: 0 };
      }
      delete rendered[STREAM];
    }
    if (this.streams.has(rendered.streamRef)) {
      // Emit the first queued operation: pass it on to DOMPatch and render its
      // items in place of the entries from the tree, which step 1 cleared.
      // Later operations wait for the next patch. Increment emitCount so
      // enclosing roots include this update.
      const [next] = this.streams.get(rendered.streamRef);
      output.streams.add(next.stream);
      entries = next.entries;
      this.emitCount++;
    }

    // Entries have no enter/exit calls. Open each entry explicitly so the buffer
    // writes to the correct index in the diff.
    entries.forEach(({ item, statics, templates }, i) => {
      output.buffer.beginKeyedEntry(i);
      this.dynamicsToBuffer(item, statics, templates, output);
      output.buffer.endKeyedEntry();
    });
  }

  // Try to combine two stream operations into one patch. Return false if they need
  // separate patches.
  mergeStream(last, [_ref, inserts, deleteIds], entries) {
    const [ref, lastInserts, ...rest] = last.stream;
    // Merging would run these deletions before the previous inserts.
    if (deleteIds.length > 0) return false;

    // 1. all items are different
    const lastIds = lastInserts.map(([id]) => id);
    if (!inserts.some(([id]) => lastIds.includes(id))) {
      // Insert metadata lists the newest item first. Entries follow insertion
      // order.
      last.stream = [ref, [...inserts, ...lastInserts], ...rest];
      last.entries = [...last.entries, ...entries];
      return true;
    }

    // 2. a single item is updated again; it keeps its position
    const [[id, _at, _limit, updateOnly]] = inserts;
    const index = lastIds.indexOf(id);
    const canReplace =
      inserts.length === 1 &&
      entries.length === 1 &&
      // If the template filtered items, we cannot match inserts to entries by
      // index.
      lastInserts.length === last.entries.length &&
      // a limit could have removed the earlier item
      [...inserts, ...lastInserts].every(([, , limit]) => limit === null) &&
      lastInserts[index][3] === updateOnly;
    if (canReplace) last.entries[lastIds.length - 1 - index] = entries[0];
    return canReplace;
  }

  dynamicToBuffer(rendered, templates, output) {
    if (typeof rendered === "number") {
      const { buffer: str, streams } = this.recursiveCIDToString(rendered);
      output.buffer.write(str);
      for (const s of streams) {
        output.streams.add(s);
      }
    } else if (isObject(rendered)) {
      this.toOutputBuffer(rendered, templates, output);
    } else {
      output.buffer.write(rendered);
    }
  }

  recursiveCIDToString(cid) {
    const components = this.rendered[COMPONENTS];
    if (components[cid]) {
      const component = components[cid];
      const attrs = { [PHX_COMPONENT]: cid, [PHX_VIEW_REF]: this.viewId };
      component.magicId = this.componentMagicID(cid);
      delete component.reported;
      return this.recursiveToString(component, attrs, cid);
    } else {
      logError(
        "render.missing-component",
        `no component for CID ${cid}`,
        {
          cid,
          components,
        },
        { viewId: this.viewId, attribution: "internal" },
      );
      throw new Error(
        "Cannot continue render due to missing component: " + cid,
      );
    }
  }
}
