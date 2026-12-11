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

// `applied` is not pruned below this size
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
    // A render can reach a locked subtree even though the DOM patch will leave
    // it alone. Only magic IDs confirmed by a patch are eligible for data-phx-skip.
    // Merging a change or removing its DOM node revokes that confirmation.
    this.applied = new Set();
    // the size of `applied` at which it is pruned the next time, see needsPrune()
    this.pruneAt = MIN_PRUNE_SIZE;
    // Roots emitted in full by this render. After the patch, acknowledge() adds
    // the ones that reached the DOM to applied. A discarded render confirms none.
    this.emitted = new Set();
    // stream operations that are not on the page yet, by stream ref; there is more than
    // one if the stream is in a locked element
    this.streams = new Map();
    // Running count of roots emitted in full and pending stream operations emitted.
    // Each ancestor compares two readings taken during its own render, so the
    // counter can keep increasing across siblings, components and later renders.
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
    // A full traversal visits every reachable stream, even under a skippable
    // root. A queued ref absent here belongs to a stream the server removed.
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
   * Must be called after the HTML was applied to the page. Everything in `deferred` is
   * rendered again the next time, because it is part of a locked element.
   */
  acknowledge(deferred) {
    this.emitted.forEach((id) => {
      if (!deferred.has(id)) this.applied.add(id);
    });
    this.emitted.clear();
  }

  allCIDs() {
    return Object.keys(this.rendered[COMPONENTS]).map(Number);
  }

  // Whether we told the server that the component was removed.
  isReported(cid) {
    return !!this.rendered[COMPONENTS][cid]?.reported;
  }

  markReported(cid) {
    // we are racing a component destroy, it could not exist
    if (this.rendered[COMPONENTS][cid]) {
      this.rendered[COMPONENTS][cid].reported = true;
    }
  }

  /** Returns whether there is another operation, which needs another patch. */
  acknowledgeStream(ref) {
    const [_applied, ...rest] = this.streams.get(ref) || [];
    if (rest.length > 0) {
      this.streams.set(ref, rest);
    } else {
      this.streams.delete(ref);
    }
    return rest.length > 0;
  }

  /** Must be called for HTML that is not applied to the page. */
  discard() {
    this.emitted.clear();
  }

  /** Must be called when an element is removed from the page. */
  revoke(magicId) {
    this.applied.delete(magicId);
  }

  /**
   * `applied` can keep magic IDs that no root has any more. If the server replaces a root,
   * the new root gets a new magic ID. The old one is only revoked if its element is
   * removed, but an element with an ID is updated in place. The same is true for content
   * that never reached the page, as in `phx-update="ignore"`.
   *
   * Returns true if the set has doubled since it was pruned the last time.
   */
  needsPrune() {
    return this.applied.size > this.pruneAt;
  }

  /**
   * Forgets the magic IDs that are not in `onPage`. It is safe to forget one that is still
   * in use: its root is rendered in full the next time, instead of being skipped.
   */
  prune(onPage) {
    this.applied.forEach((id) => onPage.has(id) || this.applied.delete(id));
    this.pruneAt = Math.max(MIN_PRUNE_SIZE, this.applied.size * 2);
  }

  /**
   * All components in the tree and in pending stream items. The tree doesn't contain
   * stream items that are on the page.
   */
  reachableCIDs() {
    const cids = new Set();
    const visit = (rendered) => {
      if (typeof rendered === "number") {
        if (cids.has(rendered)) return;
        cids.add(rendered);
        visit(this.rendered[COMPONENTS][rendered]);
      } else if (isObject(rendered)) {
        // dynamics have numeric keys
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
  // to force the new version to be rendered instead of skipped.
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
        } else if (val === undefined && isObject(targetVal)) {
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

    if (rendered[STREAM]) {
      const stream = rendered[STREAM];
      const [ref, _inserts, deleteIds, reset] = stream;
      rendered.streamRef = ref;
      if (entries.length > 0 || deleteIds.length > 0 || reset) {
        // a reset replaces everything before it
        const operations = (!reset && this.streams.get(ref)) || [];
        const last = operations[operations.length - 1];
        if (!last || !this.mergeStream(last, stream, entries)) {
          operations.push({ stream, entries });
        }
        this.streams.set(ref, operations);
        // A stream diff supplies rows for this operation. The DOM holds the
        // earlier rows. Keep this operation's entries and templates in the
        // queue so the next diff can replace the comprehension's entries.
        rendered[KEYED] = { [KEYED_COUNT]: 0 };
      }
      delete rendered[STREAM];
    }
    if (this.streams.has(rendered.streamRef)) {
      // Emit only the head. DOMPatch acknowledges it once applied. A lock
      // leaves it at the head so a later render can emit the same operation.
      const [next] = this.streams.get(rendered.streamRef);
      output.streams.add(next.stream);
      entries = next.entries;
      this.emitCount++;
    }

    // Entries are not bracketed by enter/exit, so they are opened explicitly
    // for the buffer to descend into the right part of the diff.
    entries.forEach(({ item, statics, templates }, i) => {
      output.buffer.beginKeyedEntry(i);
      this.dynamicsToBuffer(item, statics, templates, output);
      output.buffer.endKeyedEntry();
    });
  }

  // Adds a stream operation to the previous one, so both need only one patch. Returns false
  // if they can't be merged. We only handle the two most common cases.
  mergeStream(last, [_ref, inserts, deleteIds], entries) {
    const [ref, lastInserts, ...rest] = last.stream;
    // a patch deletes items before it inserts others
    if (deleteIds.length > 0) return false;

    // 1. all items are different
    const lastIds = lastInserts.map(([id]) => id);
    if (!inserts.some(([id]) => lastIds.includes(id))) {
      // the latest insert is first, but the entries are in insert order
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
      // the template can filter items, then we don't know the entry of an insert
      lastInserts.length === last.entries.length &&
      // a limit could have removed the item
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
