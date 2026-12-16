import {
  COMPONENTS,
  TEMPLATES,
  EVENTS,
  PHX_COMPONENT,
  PHX_VIEW_REF,
  PHX_SKIP,
  PHX_MAGIC_ID,
  PHX_STREAM_ID,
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
import { Stream } from "./stream";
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
// 1. mergeDiff() clears the applied flag on changed roots.
// 2. A render skips a root only if its flag is set and all its descendants
//    can be skipped. It records roots rendered in full in `emitted`.
// 3. DOMPatch applies the HTML and reports which updates it deferred.
// 4. acknowledge() sets the flag on each emitted root unless it was deferred.
//
// The flag belongs to the rendered root. Replacing a subtree or releasing a
// stream entry drops its flags with it, even when morphdom reuses the element.
// DOMPatch keeps a portal's content while its target is absent so unchanged
// roots can still be skipped when the target returns.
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
// 1. mergeDiff() clears the applied flag on m1.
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
// 4. acknowledge() leaves the flag on m1 cleared.
//
// The reply to the click contains no changes to m1. The view removes the lock
// and patches again. With the flag cleared, toString() renders it in
// full again, and DOMPatch sets the class to "busy". The patch defers nothing,
// so acknowledge() marks m1 as applied. Later renders can emit the empty
// element:
//
//     <div data-phx-id="m1-phx-F1" data-phx-skip></div>
//
// If step 4 had marked m1 as applied, the render after the reply would already
// emit the empty element, and the button would keep the class "idle".
//
// A root counts as applied unless DOMPatch reports it as deferred. We do not
// use the opposite rule and acknowledge only the roots that morphdom visits.
// Morphdom also stops without a lock, for example at phx-update="ignore" and at
// a <template>. The roots inside would never be acknowledged, and a root that
// has its flag cleared renders in full on every patch, together with all its
// enclosing roots.
//
// When a component leaves the DOM, resetRender() clears its flags in case
// the server reuses the component before it is pruned.
//
// A patch may not find the element of a skipped root. For example, a component
// moves to another parent component, and the new parent updates first. The patch
// of the new parent only looks for the element inside of the new parent. DOMPatch
// reports these roots, resetMissing() clears their flags, and the view patches
// again.
//
// A full render does not reach a component inside a stream item that is already
// on the page, because the tree no longer contains the item. After a lock clears,
// the view therefore also patches every component on the page that is not applied.
//
// Pending changes of streams are not part of the tree, see stream.ts.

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
    // Roots rendered in full during the current patch.
    this.emitted = [];
    // Pending changes by local stream ref, see reserveStreamRef().
    this.streams = new Map();
    // Preserve the order of deferred operations across streams in the same container.
    this.streamOrder = 0;
    // The templates visited by the current render: CIDs, and null for the
    // LiveView's own template.
    this.visited = new Set();
    // The number of merged diffs. Stream items remember it, as only the items of
    // the latest diff have an entry in it.
    this.mergeCount = 0;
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
    this.visited = new Set([null]);
    const result = this.recursiveToString(this.rendered, {}, null);
    this.dropRemovedStreams(result.streams);
    return result;
  }

  /**
   * A render visits all streams in the templates it renders, even inside
   * skippable roots. Drop the changes of streams that the server removed from
   * these templates.
   *
   * Keep the changes of components that the render did not visit. A full render
   * does not reach a component inside a stream item that is already on the page.
   */
  dropRemovedStreams(streams) {
    const refs = new Set([...streams].map(({ ref }) => ref));
    this.streams.forEach(({ cid }, ref) => {
      if (!refs.has(ref) && this.visited.has(cid)) this.streams.delete(ref);
    });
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
    const output = { buffer, streams: new Set(), cid };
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
    this.emitted.forEach((root) => {
      root.applied = !deferred.has(root.magicId);
    });
    this.emitted.length = 0;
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

  /**
   * Whether the page shows the latest content of the component. The view uses
   * this to find components that a full render did not reach.
   */
  isApplied(cid) {
    if (!this.rendered[COMPONENTS][cid]?.applied) return false;
    for (const stream of this.streams.values()) {
      if (stream.cid === cid) return false;
    }
    return true;
  }

  /**
   * Keep any changes that a lock blocked when the page patched the stream.
   */
  acknowledgeStream(ref, deferredItems) {
    const isDone = this.streams.get(ref).acknowledge(deferredItems);
    if (isDone) this.streams.delete(ref);
  }

  /**
   * Must be called for HTML that is not applied to the page. It forgets the roots
   * that the render recorded in `emitted`. Otherwise the next acknowledge() would
   * mark them as applied, and later renders would skip them although the page
   * never received their content.
   *
   * (The only caller is View.deferComponent(). It renders a component in a locked
   * element only to store its stream changes.)
   */
  discard() {
    this.emitted.length = 0;
  }

  // A component can return before the server confirms its destruction.
  // Its root and nested function components must then render in full.
  resetRender(cid) {
    const component = this.rendered[COMPONENTS][cid];
    if (component) this.resetRoots(component, false);
  }

  /**
   * Render the roots with the given magic IDs in full, together with everything
   * inside of them.
   */
  resetMissing(magicIds) {
    const cids = new Set();
    const visit = (rendered) => {
      if (!isObject(rendered)) return;
      if (magicIds.has(rendered.magicId)) {
        this.resetRoots(rendered, false);
        this.collectCIDs(rendered, cids);
      } else {
        for (const key in rendered) visit(rendered[key]);
      }
    };
    visit(this.rendered);
    this.streams.forEach(({ items }) =>
      items.forEach(({ item }) => visit(item)),
    );
    cids.forEach((cid) => this.resetRender(cid));
  }

  /**
   * Return component IDs reachable from the tree or pending stream items. A
   * deferred component can still appear in a later patch, so the view must check
   * reachability before reporting it as removed.
   *
   * Check the DOM first. Components in stream items already on the page may no
   * longer appear in the tree.
   */
  reachableCIDs(shown) {
    const cids = new Set();
    this.collectCIDs(this.rendered, cids);
    // A component in an acknowledged stream item is no longer reachable
    // from the LiveView template, but it can still render deferred children.
    shown.forEach((cid) => this.collectCIDs(cid, cids));
    this.streams.forEach(({ items }) =>
      items.forEach(({ item }) => this.collectCIDs(item, cids)),
    );
    return cids;
  }

  // Add the IDs of all components inside of a dynamic value to `cids`.
  collectCIDs(rendered, cids) {
    if (typeof rendered === "number") {
      if (cids.has(rendered)) return;
      cids.add(rendered);
      this.collectCIDs(this.rendered[COMPONENTS][rendered], cids);
    } else if (isObject(rendered)) {
      // Follow numeric keys for dynamic values and KEYED for comprehension
      // entries.
      for (const key in rendered) {
        if (key === KEYED || /^\d+$/.test(key)) {
          this.collectCIDs(rendered[key], cids);
        }
      }
    }
  }

  mergeDiff(diff) {
    // Anything the buffer class wants to keep of this diff it has to copy now,
    // before the merge below adopts diff subtrees into the tree and mutates
    // them. What it keeps is tagged with the class that kept it, so a class
    // installed afterwards is never handed the previous one's data. The join
    // is skipped: there is no previous render to compare against.
    this.mergeCount++;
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
    if (target.applied) target.applied = false;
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

  // A component update clears the applied flag on changed roots. Untouched
  // subtrees keep their flags. When borrowing statics from another component,
  // copy the entire tree and clear both the flags and the original magic IDs.
  cloneMerge(target, source, pruneMagicId) {
    let merged;
    if (source[KEYED]) {
      merged = this.clone(target);
      this.mergeKeyed(merged, source);
      // The keyed clone needs a separate walk. The non-keyed branch below
      // resets each root as it recurses.
      if (pruneMagicId) {
        this.resetRoots(merged, true);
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
      delete merged.streamRef;
    }
    if (merged.applied) merged.applied = false;
    return merged;
  }

  // Only a copy for a different component needs new magic IDs.
  resetRoots(rendered, pruneMagicId) {
    for (const key in rendered) {
      if (isObject(rendered[key])) {
        this.resetRoots(rendered[key], pruneMagicId);
      }
    }
    if (pruneMagicId) {
      delete rendered.magicId;
      delete rendered.streamRef;
    }
    if (rendered.applied) rendered.applied = false;
  }

  componentToString(cid) {
    this.visited = new Set();
    const { buffer: str, streams } = this.recursiveCIDToString(cid);
    this.dropRemovedStreams(streams);
    const [strippedHTML, _before, _after] = modifyRoot(str, {});
    return { buffer: strippedHTML, streams: streams };
  }

  pruneCIDs(cids) {
    cids.forEach((cid) => delete this.rendered[COMPONENTS][cid]);
    this.streams.forEach(({ cid }, ref) => {
      if (cids.includes(cid)) this.streams.delete(ref);
    });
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

    // For example, an unchanged component can contain a stream with a pending
    // insert. Rendering that stream increments the counter. Replacing the
    // component with an empty skip tag here would throw away the inserted row.
    if (isRoot) {
      const { magicId } = rendered;
      const skip = rendered.applied && this.emitCount === emitCountBefore;
      const attrs = { [PHX_MAGIC_ID]: magicId, ...rootAttrs };
      if (skip) {
        attrs[PHX_SKIP] = true;
      } else {
        rendered.applied = false;
        this.emitted.push(rendered);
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

  // Separate comprehensions can filter the same stream. Give each its own
  // queue and row ownership, keeping the server ref for the first one.
  // Reserve existing refs before allocating a new one, as keyed entries can
  // change order. A list moving to a new template can reuse its previous ref.
  reserveStreamRef(ref, output) {
    if (!output.refs) {
      const refs = (output.refs = new Set());
      const visit = (node) => {
        if (!isObject(node)) return;
        if (node.streamRef) refs.add(node.streamRef);
        for (const key in node) {
          if (key === KEYED || /^\d+$/.test(key)) visit(node[key]);
        }
      };
      if (this.mergeCount > 1) {
        visit(
          output.cid === null
            ? this.rendered
            : this.rendered[COMPONENTS][output.cid],
        );
      }
    }
    let local = ref;
    for (let i = 1; output.refs.has(local); i++) local = `${ref}:${i}`;
    output.refs.add(local);
    return local;
  }

  // A diff that only inserts plain rows in a still blocked list cannot
  // change any visible content. Store its operations without rendering all
  // the previous inserts again. Structural changes, nested templates and
  // debug buffers still take the regular patch path.
  queueBlockedInserts(diff) {
    if (!this.streams.size || this.bufferClass() !== RenderingBuffer)
      return false;
    let node = this.rendered;
    while (isObject(diff) && !diff[STREAM]) {
      const keys = Object.keys(diff);
      if (keys.length !== 1 || !/^\d+$/.test(keys[0])) return false;
      node = node[keys[0]];
      diff = diff[keys[0]];
    }
    if (!diff?.[STREAM] || !diff[KEYED] || Object.keys(diff).length !== 2)
      return false;
    const [ref, inserts, deletes, reset] = diff[STREAM];
    if (
      node.sourceRef !== ref ||
      !this.streams.get(node.streamRef)?.blocked ||
      deletes.length ||
      reset ||
      !inserts.length ||
      inserts.length !== node[KEYED][KEYED_COUNT]
    )
      return false;
    for (let i = 0; i < inserts.length; i++) {
      if (
        Object.values(node[KEYED][i]).some((value) => typeof value !== "string")
      )
        return false;
    }
    this.takeEntries(node, null, { cid: null });
    return true;
  }

  takeEntries(rendered, templates, output) {
    const keyedTemplates = templates || rendered[TEMPLATES];
    const statics = this.templateStatic(rendered[STATIC], templates);
    rendered[STATIC] = statics;
    delete rendered[TEMPLATES];

    const entries = Array.from(
      { length: rendered[KEYED][KEYED_COUNT] },
      (_, i) => ({
        item: rendered[KEYED][i],
        statics,
        templates: keyedTemplates,
        index: i,
        mergeCount: this.mergeCount,
      }),
    );

    // Store the changes to a stream until the page shows them, see stream.ts.
    if (rendered[STREAM]) {
      const [sourceRef, inserts, deleteIds, reset] = rendered[STREAM];
      if (!rendered.streamRef || rendered.sourceRef !== sourceRef) {
        rendered.sourceRef = sourceRef;
        rendered.streamRef = this.reserveStreamRef(sourceRef, output);
      }
      const ref = rendered.streamRef;
      if (entries.length > 0 || deleteIds.length > 0 || reset) {
        if (!this.streams.has(ref)) {
          this.streams.set(ref, new Stream(ref, output.cid));
        }
        const ordered =
          inserts.length === entries.length
            ? [...inserts].reverse()
            : this.legacyStreamInserts(inserts, entries);
        this.streams
          .get(ref)
          .add(ordered, entries, deleteIds, !!reset, this.streamOrder++);
        // Clear the entries so the next diff cannot merge unrelated items into
        // them.
        rendered[KEYED] = { [KEYED_COUNT]: 0 };
      }
      delete rendered[STREAM];
    }
    return entries;
  }

  comprehensionToBuffer(rendered, templates, output) {
    let entries = this.takeEntries(rendered, templates, output);
    const stream = this.streams.get(rendered.streamRef);
    if (stream) {
      // Increment emitCount so enclosing roots include this update.
      output.streams.add(stream);
      // Even if all inserts were deleted, limits may still affect the
      // list. Identify the destination until StreamPatch consumes the marker.
      if (!stream.items.size) {
        output.buffer.write(
          `<template ${PHX_STREAM_ID}="${encodeURIComponent(stream.ref)}"></template>`,
        );
      }
      entries = [...stream.items.values()];
      this.emitCount++;
    }

    // Entries have no enter/exit calls. Open each entry explicitly so the buffer
    // descends into the correct part of the diff. A pending stream item of an
    // earlier diff has no entry in the latest one.
    entries.forEach(({ item, statics, templates, index, mergeCount }) => {
      output.buffer.beginKeyedEntry(
        mergeCount === this.mergeCount ? index : null,
      );
      this.dynamicsToBuffer(item, statics, templates, output);
      output.buffer.endKeyedEntry();
    });
  }

  // TODO: remove in LiveView 1.4
  //
  // Servers before LiveView 1.3 also send inserts that have no entry: items that
  // the template filters, and all but the last insert of an item that one render
  // inserts multiple times. We then cannot match inserts to entries by position,
  // so we read the IDs from the HTML. Return one insert for each entry, oldest
  // first. If there are multiple inserts for an item, the first one decides where
  // to add it, as later ones update the item in place.
  legacyStreamInserts(inserts, entries) {
    // Inserts list the newest item first, so the first insert wins.
    const byId = new Map(inserts.map((insert) => [insert[0], insert]));
    const template = document.createElement("template");
    return entries.map(({ item, statics, templates }) => {
      const buffer = new RenderingBuffer(undefined, null);
      const output = { buffer, streams: new Set(), cid: null };
      this.dynamicsToBuffer(item, statics, templates, output);
      template.innerHTML = buffer.toString();
      const id = template.content.firstElementChild?.id;
      return byId.get(id) || [id, -1, null, false];
    });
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
      this.visited.add(cid);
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
