import {
  PHX_COMPONENT,
  PHX_PRUNE,
  PHX_ROOT_ID,
  PHX_SESSION,
  PHX_SKIP,
  PHX_MAGIC_ID,
  PHX_STATIC,
  PHX_TRIGGER_ACTION,
  PHX_UPDATE,
  PHX_PATCH_FOCUSED,
  PHX_STREAM,
  PHX_STREAM_REF,
  PHX_VIEWPORT_TOP,
  PHX_VIEWPORT_BOTTOM,
  PHX_PORTAL,
  PHX_TELEPORTED_REF,
  PHX_TELEPORTED_SRC,
  PHX_RUNTIME_HOOK,
} from "./constants";

import { detectDuplicateIds, detectInvalidStreamInserts } from "./utils";
import type LockCopies from "./lock_copies";
import { createElementLike, isCopy } from "./lock_copies";
import DOM from "./dom";
import DOMPostMorphRestorer from "./dom_post_morph_restorer";
import morphdom from "morphdom";
import View from "./view";
import LiveSocket from "./live_socket";

type Stream = Set<any>;
type Morph = (fromNode: Node, toNode: Node) => Node;
type GetPendingRemoval = (node: Node) => Node | null;
type MorphdomOptions = Parameters<typeof morphdom>[2] & {
  // morphdom's types are outdated
  onBeforeElUpdated: (fromEl: Element, toEl: Element) => boolean | Element;
  onBeforeNodeAdded: (node: Node, parent?: Node) => false | Node;
  indexInstead?: Map<Node, Node>;
  onBeforeNodeMoved?: (node: Node, newParent: Node) => Node;
  onBeforeCleanup?: (
    morph: Morph,
    getPendingRemoval: GetPendingRemoval,
  ) => void;
};
type BeforeUpdatedCallback = (fromEl: Element, toEl: Element) => void;
type AfterAddedCallback = (el: Node) => void;
type AfterUpdatedCallback = (el: Element) => void;
type AfterPhxChildAddedCallback = (el: Element) => void;
type AfterDiscardedCallback = (el: Node) => void;
type AfterTransitionsDiscardedCallback = (els: Element[]) => void;

export default class DOMPatch {
  private view: View;
  private liveSocket: LiveSocket;
  private container: Element;
  private rootID: string;
  private html: string | Node;
  private streams: Stream;
  private streamInserts: Record<string, any>;
  private streamComponentRestore = new Map<string, Element>();
  private targetCID: number | null;
  private pendingRemoves: any[];
  private phxRemove: string;
  private targetContainer: Element;
  private beforeUpdatedCallbacks: BeforeUpdatedCallback[];
  private afterAddedCallbacks: AfterAddedCallback[];
  private afterUpdatedCallbacks: AfterUpdatedCallback[];
  private afterPhxChildAddedCallbacks: AfterPhxChildAddedCallback[];
  private afterDiscardedCallbacks: AfterDiscardedCallback[];
  private afterTransitionsDiscardedCallbacks: AfterTransitionsDiscardedCallback[];
  private withChildren: boolean;
  // whether the patch applies the copy of an element that is not locked any more
  private fromCopy: boolean;
  private copies: LockCopies;
  private discarded = new Set<Node>();
  // Whether this patch added or removed a portal <template>. Unlocking many copies in a
  // row skips full-page portal scans unless portal sources actually changed.
  private hasOtherPortals = false;

  constructor(
    view: View,
    container: Element,
    html: string | Node,
    streams: Set<Stream>,
    targetCID: number | null,
    opts: { withChildren?: boolean; fromCopy?: boolean } = {},
  ) {
    this.view = view;
    this.liveSocket = view.liveSocket;
    this.container = container;
    this.rootID = view.root.id;
    this.html = html;
    this.streams = streams;
    this.streamInserts = {};
    this.targetCID = targetCID;
    this.pendingRemoves = [];
    this.phxRemove = this.liveSocket.binding("remove");
    // If we patch a component, we always pass a string
    this.targetContainer = targetCID
      ? view.copies.findComponent(targetCID)!
      : container;
    this.beforeUpdatedCallbacks = [];
    this.afterAddedCallbacks = [];
    this.afterUpdatedCallbacks = [];
    this.afterPhxChildAddedCallbacks = [];
    this.afterDiscardedCallbacks = [];
    this.afterTransitionsDiscardedCallbacks = [];
    this.fromCopy = opts.fromCopy || false;
    // a copy is morphed into the element itself, not only into its children
    this.withChildren = opts.withChildren || this.fromCopy;
    this.copies = view.copies;
  }

  beforeUpdated(callback: BeforeUpdatedCallback) {
    this.beforeUpdatedCallbacks.push(callback);
  }

  afterAdded(callback: AfterAddedCallback) {
    this.afterAddedCallbacks.push(callback);
  }

  afterUpdated(callback: AfterUpdatedCallback) {
    this.afterUpdatedCallbacks.push(callback);
  }

  afterPhxChildAdded(callback: AfterPhxChildAddedCallback) {
    this.afterPhxChildAddedCallbacks.push(callback);
  }

  afterDiscarded(callback: AfterDiscardedCallback) {
    this.afterDiscardedCallbacks.push(callback);
  }

  afterTransitionsDiscarded(callback: AfterTransitionsDiscardedCallback) {
    this.afterTransitionsDiscardedCallbacks.push(callback);
  }

  markPrunableContentForRemoval() {
    const phxUpdate = this.liveSocket.binding(PHX_UPDATE);
    DOM.all(
      this.container,
      `[${phxUpdate}=append] > *, [${phxUpdate}=prepend] > *`,
      (el) => {
        el.setAttribute(PHX_PRUNE, "");
      },
    );
  }

  perform(isJoinPatch) {
    const { view, liveSocket, html, container } = this;
    const reportError = (code, message, metadata, context?) =>
      view.logError(code, message, metadata, context);
    const targetContainer = this.targetContainer;
    this.copies.startPatch(this.fromCopy);

    const focused = liveSocket.getActiveElement();
    const { selectionStart, selectionEnd } =
      focused && DOM.hasSelectionRange(focused) ? focused : {};
    const phxUpdate = liveSocket.binding(PHX_UPDATE);
    const phxViewportTop = liveSocket.binding(PHX_VIEWPORT_TOP);
    const phxViewportBottom = liveSocket.binding(PHX_VIEWPORT_BOTTOM);
    const phxTriggerExternal = liveSocket.binding(PHX_TRIGGER_ACTION);
    const phxPatchFocused = liveSocket.binding(PHX_PATCH_FOCUSED);
    const added: Array<Node> = [];
    const updates: Array<Element> = [];
    const appendPrependUpdates: Array<DOMPostMorphRestorer> = [];

    // Teleports run in onBeforeCleanup (after the rest of the DOM is morphed, so targets
    // exist and morphdom's keyed-node index is shared). `isInCopy` records whether the
    // portal's source lives in a copy, since onBeforeElUpdated queues `toEl` whose
    // ownerDocument reflects where the incoming node came from, not `fromEl`.
    let portalTemplates: Array<[HTMLTemplateElement, isInCopy: boolean]> = [];
    // the copies are patched after the rest of the page, for the same reason
    let copyPatches: Array<[Element, Element]> = [];
    // elements that moved out of a copy
    let shown: Array<Element> = [];
    const copies = this.copies;

    let externalFormTriggered: Element | null = null;

    // Must be called for each new element on the page
    const onShown = (el) => {
      // it did not leave the page
      if (copies.isKept(el)) return;
      copies.discardOutdated(el, (el) => this.discard(el));
      // phx-portal handling
      if (DOM.isPortalTemplate(el)) {
        portalTemplates.push([el, false]);
        this.hasOtherPortals = true;
      }

      // hack to fix Safari handling of img srcset and video tags
      if (el instanceof HTMLImageElement && el.srcset) {
        // eslint-disable-next-line no-self-assign
        el.srcset = el.srcset;
      } else if (el instanceof HTMLVideoElement && el.autoplay) {
        el.play();
      }
      if (DOM.isNowTriggerFormExternal(el, phxTriggerExternal)) {
        externalFormTriggered = el;
      }

      // nested view handling
      if (
        (DOM.isPhxChild(el) && view.ownsElement(el)) ||
        (DOM.isPhxSticky(el) && view.ownsElement(el.parentNode))
      ) {
        this.trackAfterPhxChildAdded(el);
      }

      // data-phx-runtime-hook
      if (el.nodeName === "SCRIPT" && el.hasAttribute(PHX_RUNTIME_HOOK)) {
        el = this.handleRuntimeHook(el as HTMLScriptElement, html);
      }

      added.push(el);
    };

    const indexInstead = this.indexInstead();
    const morph = (
      targetContainer,
      source,
      withChildren = this.withChildren,
      options: Partial<MorphdomOptions> = {},
    ) => {
      const morphCallbacks: MorphdomOptions = {
        // normally, we are running with childrenOnly, as the patch HTML for a LV
        // does not include the LV attrs (data-phx-session, etc.)
        // when we are patching a live component, we do want to patch the root element as well;
        // another case is the recursive patch of a stream item that was kept on reset (-> onBeforeNodeAdded)
        childrenOnly:
          targetContainer.getAttribute(PHX_COMPONENT) === null && !withChildren,
        keyedRoot: targetContainer.getAttribute(PHX_COMPONENT) != null,
        getNodeKey: (node) => {
          if (!(node instanceof Element)) return null;
          if (DOM.isPhxDestroyed(node)) {
            return null;
          }
          // If we have a join patch, then by definition there was no PHX_MAGIC_ID.
          // This is important to reduce the amount of elements morphdom discards.
          if (isJoinPatch) {
            return node.id;
          }

          // If ID was touched by JavaScript hook, use PHX_MAGIC_ID for matching.
          // This ensures morphdom can match elements even when JS modifies their IDs.
          if (DOM.private(node, "clientsideIdAttribute")) {
            return node.getAttribute(PHX_MAGIC_ID);
          }

          return node.id || node.getAttribute(PHX_MAGIC_ID);
        },
        // Skip indexing stream children on normal diffs (which only send deltas).
        // When applying a copy (`fromCopy`), the copy holds the full list and order, so
        // morphdom must index existing rows to reorder and prune them in place.
        skipFromChildren: (from) => {
          return !this.fromCopy && from.getAttribute(phxUpdate) === PHX_STREAM;
        },
        onBeforeNodeMoved: (node, newParent) => {
          if (!(node instanceof Element)) return node;
          // `show()` or `keepLocked()` already substituted this copy node with a live
          // locked element or nested LiveView; move that live element instead.
          const replacement = copies.replacementOf(node);
          if (replacement) return replacement;
          // Live DOM -> copy: tear down hooks and nested LiveViews until unlock.
          if (!isCopy(node) && isCopy(newParent)) return this.moveToCopy(node);
          // Copy -> live DOM: discard the outdated visible version (or keep a live
          // locked element / nested LiveView instead). Only queue `shown` when the copy
          // node itself is shown — a kept live element never left the page.
          if (isCopy(node) && !isCopy(newParent)) {
            const el = copies.showAndDiscard(node, (el) => this.discard(el));
            if (el === node) shown.push(el, ...DOM.all(el, "*"));
            return el;
          }
          // Same side of the border (live -> live or copy -> copy): move as-is.
          return node;
        },
        // tell morphdom how to add a child
        addChild: (parent: Element, child: Element) => {
          if (isCopy(parent)) copies.touch(parent);
          const { ref, streamAt } = this.getStreamInsert(child);
          if (ref === undefined) {
            return parent.appendChild(child);
          }

          this.setStreamRef(child, ref);

          // streaming
          if (streamAt === 0) {
            parent.insertAdjacentElement("afterbegin", child);
          } else if (streamAt === -1) {
            const lastChild = parent.lastElementChild;
            if (lastChild && !lastChild.hasAttribute(PHX_STREAM_REF)) {
              const nonStreamChild = parent.querySelector(
                `:scope > :not([${PHX_STREAM_REF}])`,
              );
              parent.insertBefore(child, nonStreamChild);
            } else {
              parent.appendChild(child);
            }
          } else if (streamAt > 0) {
            const sibling = parent.children[streamAt] ?? null;
            parent.insertBefore(child, sibling);
          }
        },
        onBeforeNodeAdded: (el, parent?: Node) => {
          if (!(el instanceof Element)) {
            return el;
          }

          // don't add update_only nodes if they did not already exist
          if (
            this.getStreamInsert(el)?.updateOnly &&
            !this.streamComponentRestore.has(el.id)
          ) {
            return false;
          }

          DOM.maintainPrivateHooks(el, el, phxViewportTop, phxViewportBottom);
          if (this.fromCopy) {
            // morphdom moves the outdated versions, or onShown discards them
            return copies.show(el);
          }

          // Recursively morph stream items that were kept on reset/delete, handling
          // border crossings when an item moves between unlocked DOM and a locked copy.
          const restore = (el: Element): Element => {
            let kept = this.streamComponentRestore.get(el.id);
            if (!kept) return el;
            this.streamComponentRestore.delete(el.id);
            if (isCopy(parent!) && !isCopy(kept)) {
              kept = this.moveToCopy(kept);
            } else if (isCopy(kept) && !isCopy(parent!)) {
              kept = copies.showAndDiscard(kept, (el) => this.discard(el));
            }
            return morph(kept, el, true) as Element;
          };
          // An item can also move into a newly added stream container in the same diff.
          if (this.streamComponentRestore.size && el.firstElementChild) {
            el.querySelectorAll("[id]").forEach((item) => {
              if (
                this.streamComponentRestore.has(item.id) &&
                el.contains(item)
              ) {
                item.replaceWith(restore(item));
              }
            });
          }
          return restore(el);
        },
        onNodeAdded: (el) => {
          if (!(el instanceof Element)) {
            if (!isCopy(el)) added.push(el);
            return;
          }

          this.maybeReOrderStream(el, true);

          if (isCopy(el)) {
            if (DOM.isPortalTemplate(el)) portalTemplates.push([el, true]);
            copies.touch(el);
          } else {
            onShown(el);
          }
        },
        onNodeDiscarded: (el) => this.onNodeDiscarded(el),
        onBeforeNodeDiscarded: (el) => {
          // Non-element nodes can always be discarded
          if (!(el instanceof Element)) {
            return true;
          }

          if (el.getAttribute(PHX_PRUNE) !== null) {
            return true;
          }
          // a copy contains all stream items
          if (
            !this.fromCopy &&
            el.parentElement !== null &&
            el.id &&
            DOM.isPhxUpdate(el.parentElement, phxUpdate, [
              PHX_STREAM,
              "append",
              "prepend",
            ])
          ) {
            return false;
          }
          // don't remove teleported elements
          if (el.getAttribute(PHX_TELEPORTED_REF)) {
            return false;
          }
          if (this.maybePendingRemove(el)) {
            return false;
          }
          if (this.skipCIDSibling(el)) {
            return false;
          }

          if (isCopy(el)) {
            // the page still shows its version, so nothing else happens now
            return true;
          }

          // With copies, the source can also be in another place, so only check that
          // after morphdom is finished.
          if (DOM.isPortalTemplate(el) && copies.isEmpty) {
            // if the portal template itself is removed, remove the teleported element as well;
            // we also perform a check after morphdom is finished to catch parent removals
            const teleportedEl = DOM.findTeleported(
              el.content.firstElementChild?.id || "",
            );
            // another element can have its ID by now
            if (teleportedEl?.getAttribute(PHX_TELEPORTED_SRC) === el.id) {
              teleportedEl.remove();
              this.discard(teleportedEl);
              this.view.dropPortalElementId(teleportedEl.id);
            }
          }

          return true;
        },
        onElUpdated: (el) => {
          if (DOM.isNowTriggerFormExternal(el, phxTriggerExternal)) {
            externalFormTriggered = el;
          }
          if (!isCopy(el)) updates.push(el);
          this.maybeReOrderStream(el, false);
        },
        onBeforeElUpdated: (fromEl, toEl) => {
          if (this.fromCopy) {
            // A stream item can have moved to another stream while locked; update its
            // sticky stream ref before DOM.copyPrivates copies fromEl's old one to toEl.
            const ref = toEl.getAttribute(PHX_STREAM_REF);
            if (ref && ref !== fromEl.getAttribute(PHX_STREAM_REF)) {
              this.setStreamRef(fromEl, ref);
            }
            // Stop at a nested element that is still locked and keep its part of the
            // copy as its own copy for when its own reply arrives.
            if (DOM.isLocked(fromEl) && !fromEl.hasAttribute(PHX_SESSION)) {
              copies.keepLocked(fromEl, toEl);
              return false;
            }
            if (!copies.isTouched(toEl)) {
              // No patch changed this element, so leave it (and its client state) alone
              // and only jump down to descendants that were touched.
              copyPatches.push(...copies.touchedChildren(toEl));
              return false;
            }
          }
          const copy = copies.copies.get(fromEl);
          if (copy) {
            copyPatches.push([copy, toEl]);
            this.maybeReOrderStream(fromEl);
            return false;
          }
          DOM.syncPendingAttrs(fromEl, toEl);
          DOM.maintainPrivateHooks(
            fromEl,
            toEl,
            phxViewportTop,
            phxViewportBottom,
          );
          DOM.cleanChildNodes(toEl, phxUpdate, reportError);
          const isFocusedFormEl =
            focused &&
            fromEl.isSameNode(focused) &&
            DOM.isEditableInput(fromEl);
          const focusedSelectChanged =
            isFocusedFormEl && this.isChangedSelect(fromEl, toEl);
          if (this.skipCIDSibling(toEl)) {
            // if this is a live component used in a stream, we may need to reorder it
            this.maybeReOrderStream(fromEl);
            return false;
          }
          if (isCopy(fromEl)) copies.touch(fromEl);
          if (DOM.isPhxSticky(fromEl)) {
            [PHX_SESSION, PHX_STATIC, PHX_ROOT_ID]
              .map((attr) => [
                attr,
                fromEl.getAttribute(attr),
                toEl.getAttribute(attr),
              ])
              .forEach(([attr, fromVal, toVal]) => {
                if (toVal && fromVal !== toVal) {
                  fromEl.setAttribute(attr, toVal);
                }
              });

            return false;
          }
          if (
            DOM.isIgnored(fromEl, phxUpdate) ||
            (fromEl.form && fromEl.form.isSameNode(externalFormTriggered))
          ) {
            this.trackBeforeUpdated(fromEl, toEl);
            DOM.mergeAttrs(fromEl, toEl, {
              isIgnored: DOM.isIgnored(fromEl, phxUpdate),
            });
            if (!isCopy(fromEl)) updates.push(fromEl);
            DOM.applyStickyOperations(fromEl);
            return false;
          }
          if (
            fromEl.type === "number" &&
            fromEl.validity &&
            fromEl.validity.badInput
          ) {
            return false;
          }
          // nested view handling
          if (DOM.isPhxChild(toEl)) {
            const prevSession = fromEl.getAttribute(PHX_SESSION);
            DOM.mergeAttrs(fromEl, toEl, { exclude: [PHX_STATIC] });
            if (prevSession !== "") {
              fromEl.setAttribute(PHX_SESSION, prevSession);
            }
            fromEl.setAttribute(PHX_ROOT_ID, this.rootID);
            DOM.applyStickyOperations(fromEl);
            return false;
          }

          // now copy regular DOM.private data
          DOM.copyPrivates(toEl, fromEl);

          // phx-portal handling
          if (DOM.isPortalTemplate(toEl)) {
            // Queue `toEl` with `isCopy(fromEl)` so onBeforeCleanup knows whether the
            // portal's source lives in a copy or on the live page.
            portalTemplates.push([toEl, isCopy(fromEl)]);
            // for the magicId optimization we need to ensure that the template contents
            // are properly updated as they are used when restoring a cloned tree
            // Note: we can't write fromEl.innerHTML = toEl.innerHTML because in Chrome
            // the HTML parser would drop nested forms, even when it should not.
            // https://issues.chromium.org/issues/490290430
            fromEl.content.replaceChildren(toEl.content.cloneNode(true));
            fromEl.setAttribute(PHX_PORTAL, toEl.getAttribute(PHX_PORTAL));
            return false;
          }

          // skip patching focused inputs unless explicitly opted in or focus is
          // a select that has changed options
          if (
            isFocusedFormEl &&
            fromEl.type !== "hidden" &&
            !focusedSelectChanged &&
            !toEl.hasAttribute(phxPatchFocused)
          ) {
            this.trackBeforeUpdated(fromEl, toEl);
            DOM.mergeFocusedInput(fromEl, toEl);
            DOM.syncAttrsToProps(fromEl);
            updates.push(fromEl);
            DOM.applyStickyOperations(fromEl);
            return false;
          } else {
            // blur focused select if it changed so native UI is updated (ie safari won't update visible options)
            if (focusedSelectChanged) {
              fromEl.blur();
            }
            if (
              !this.fromCopy &&
              DOM.isPhxUpdate(toEl, phxUpdate, ["append", "prepend"])
            ) {
              appendPrependUpdates.push(
                new DOMPostMorphRestorer(
                  fromEl,
                  toEl,
                  toEl.getAttribute(phxUpdate),
                ),
              );
            }

            DOM.syncAttrsToProps(toEl);
            DOM.applyStickyOperations(toEl);
            this.trackBeforeUpdated(fromEl, toEl);
            return true;
          }
        },
      };

      const parent = targetContainer.parentElement;
      const root = morphdom(targetContainer, source, {
        ...morphCallbacks,
        indexInstead,
        ...options,
      });
      // If a component-only diff replaced the root tag inside a copy, targetContainer
      // was detached from parent; touch parent so the unlock replaces the old node too.
      if (isCopy(targetContainer) && targetContainer.parentElement !== parent) {
        copies.touch(parent);
      }
      return root;
    };

    if (!isCopy(targetContainer)) {
      this.trackBeforeUpdated(container, container);
    }

    liveSocket.time("morphdom", () => {
      this.streams.forEach(([ref, inserts, , reset]) => {
        inserts.forEach(([key, streamAt, limit, updateOnly]) => {
          this.streamInserts[key] = { ref, streamAt, limit, reset, updateOnly };
        });
      });
      // an item can move to a stream that comes later
      this.streams.forEach(([ref, , deleteIds, reset]) => {
        if (reset !== undefined) {
          copies
            .find(`[${PHX_STREAM_REF}="${ref}"]`)
            .forEach((child) => this.removeStreamChildElement(child));
        }
        let itemsInCopies: Map<string, Element> | undefined;
        deleteIds.forEach((id) => {
          let child: Element | null | undefined = document.getElementById(id);
          if (!copies.isEmpty && (!child || copies.isOutdated(child))) {
            itemsInCopies ||= new Map(
              copies
                .find(`[${PHX_STREAM_REF}="${ref}"]`)
                .map((el) => [el.id, el]),
            );
            child = itemsInCopies.get(id);
          }
          if (child) {
            this.removeStreamChildElement(child);
          }
        });
      });

      // clear stream items from the dead render if they are not inserted again
      if (isJoinPatch) {
        copies
          .find(`[${phxUpdate}=${PHX_STREAM}]`)
          // it is important to filter the element before removing them, as
          // it may happen that streams are nested and the owner check fails if
          // a parent is removed before a child
          .filter(
            (el) =>
              isCopy(el) ||
              (this.container.contains(el) && this.view.ownsElement(el)),
          )
          // a locked container still shows the old items
          .map((el) => copies.copies.get(el) || el)
          .forEach((el) => {
            Array.from(el.children).forEach((child) => {
              // we already performed the owner check, each child is guaranteed to be owned
              // by the view. To prevent the nested owner check from failing in case of nested
              // streams where the parent is removed before the child, we force the removal
              this.removeStreamChildElement(child, true);
            });
          });
      }

      morph(targetContainer, html, this.withChildren, {
        onBeforeCleanup: (morph, getPendingRemoval) => {
          // Run copy patches, portal teleports, and newly-shown elements before morphdom
          // discards unclaimed keyed nodes. All of them share morphdom's keyed index so
          // elements can move freely between unlocked DOM, copies, and portals; loop to
          // a fixed point because each step can reveal nested copies, portals, or targets.
          const isHandled = new Set<Node>(added);
          const teleport = (el, isInCopy: boolean, isCurrent?: boolean) => {
            // morphdom also moves a source out of a copy if only its ID matches
            if (!isInCopy && getPendingRemoval(el)) return;
            const teleported = this.teleport(
              el,
              isInCopy,
              morph,
              getPendingRemoval,
              isCurrent,
            );
            if (teleported) {
              shown.push(teleported, ...DOM.all(teleported, "*"));
            }
          };
          const hasWork = () =>
            copyPatches.length + portalTemplates.length + shown.length > 0;
          let waiting: number;
          do {
            while (hasWork()) {
              const patches = copyPatches;
              const templates = portalTemplates;
              [copyPatches, portalTemplates] = [[], []];
              patches.forEach(([copy, toEl]) => morph(copy, toEl));
              templates.forEach(([el, isInCopy]) => teleport(el, isInCopy));
              const elements = shown;
              shown = [];
              elements.forEach((el) => {
                // it can have moved again
                if (!el.isConnected || isHandled.has(el)) return;
                isHandled.add(el);
                onShown(el);
              });
            }
            // the target of these can be on the page now
            waiting = copies.portals.size;
            copies.waitingSources().forEach((el) => teleport(el, false, true));
          } while (hasWork() || copies.portals.size < waiting);
        },
      });

      // the server did not render these items again
      this.streamComponentRestore.forEach((el) => this.discard(el));
      // Many copies can be applied one after another; skip the full-page portal scans
      // unless this unlock actually added/removed a portal source or portals are waiting.
      if (this.fromCopy && !this.hasOtherPortals && copies.portals.size === 0) {
        return;
      }
      this.removeUnusedPortals().forEach((el) => this.discard(el));
      // If a portal's source was removed from a copy in this same diff, its visible
      // content was not marked outdated yet when `onShown` ran for `added` elements.
      // Re-check `added` now so any outdated node with a reused ID/CID is removed
      // before hooks mount.
      if (copies.updateOutdatedPortals()) {
        added.forEach((el) => {
          if (el instanceof Element && el.isConnected) {
            copies.discardOutdated(el, (el) => this.discard(el));
          }
        });
      }
    });

    if (liveSocket.isDebugEnabled()) {
      detectDuplicateIds(reportError);
      detectInvalidStreamInserts(this.streamInserts, reportError);
      // warn if there are any inputs named "id"
      Array.from(document.querySelectorAll("input[name=id]")).forEach(
        (node) => {
          if (node instanceof HTMLInputElement && node.form) {
            reportError(
              "dom.form-input-name-id",
              'Detected an input with name="id" inside a form! This will cause problems when patching the DOM.\n',
              { el: node },
              { attribution: "app" },
            );
          }
        },
      );
    }

    if (appendPrependUpdates.length > 0) {
      liveSocket.time("post-morph append/prepend restoration", () => {
        appendPrependUpdates.forEach((update) => update.perform());
      });
    }

    liveSocket.silenceEvents(() =>
      DOM.restoreFocus(focused, selectionStart, selectionEnd),
    );
    DOM.dispatchEvent(document, "phx:update");
    added.forEach((el) => isCopy(el) || this.trackAfterAdded(el));
    updates.forEach((el) => this.trackAfterUpdated(el));

    this.transitionPendingRemoves();

    if (externalFormTriggered) {
      liveSocket.unload();
      // check for submitter and inject it as hidden input for external submit;
      // In theory, it could happen that the stored submitter is outdated and doesn't
      // exist in the DOM any more, but this is unlikely, so we just accept it for now.
      const submitter = DOM.private(externalFormTriggered, "submitter");
      if (submitter && submitter.name && targetContainer.contains(submitter)) {
        const input = document.createElement("input");
        input.type = "hidden";
        const formId = submitter.getAttribute("form");
        if (formId) {
          input.setAttribute("form", formId);
        }
        input.name = submitter.name;
        input.value = submitter.value;
        submitter.parentElement.insertBefore(input, submitter);
      }
      // use prototype's submit in case there's a form control with name or id of "submit"
      // https://developer.mozilla.org/en-US/docs/Web/API/HTMLFormElement/submit
      Object.getPrototypeOf(externalFormTriggered).submit.call(
        externalFormTriggered,
      );
    }
    return true;
  }

  private trackBeforeUpdated(fromEl: Element, toEl: Element) {
    if (isCopy(fromEl)) return;
    this.beforeUpdatedCallbacks.forEach((cb) => cb(fromEl, toEl));
  }

  private trackAfterAdded(el: Node) {
    this.afterAddedCallbacks.forEach((cb) => cb(el));
  }

  private trackAfterUpdated(el: Element) {
    this.afterUpdatedCallbacks.forEach((cb) => cb(el));
  }

  private trackAfterPhxChildAdded(el: Element) {
    this.afterPhxChildAddedCallbacks.forEach((cb) => cb(el));
  }

  private trackAfterDiscarded(el: Node) {
    this.afterDiscardedCallbacks.forEach((cb) => cb(el));
  }

  private trackAfterTransitionsDiscarded(els: Element[]) {
    this.afterTransitionsDiscardedCallbacks.forEach((cb) => cb(els));
  }

  private onNodeDiscarded(el) {
    if (this.discarded.has(el)) return;
    this.discarded.add(el);
    if (DOM.isPortalTemplate(el)) this.hasOtherPortals = true;
    // the copy of a locked element goes with it
    const copy = this.copies.copies.get(el);
    if (copy) {
      this.copies.copies.delete(el);
      this.discard(el);
      this.discard(copy);
    }
    // nested view handling
    if (!isCopy(el) && (DOM.isPhxChild(el) || DOM.isPhxSticky(el))) {
      this.liveSocket.destroyViewByEl(el);
    }
    this.trackAfterDiscarded(el);
  }

  // Discards an element with everything in it, as morphdom only reports its own nodes.
  private discard(el: Element) {
    if (el.querySelector(`template[${PHX_PORTAL}]`))
      this.hasOtherPortals = true;
    this.copies
      .lockedIn(el)
      .filter((locked) => locked !== el)
      .forEach((locked) => this.onNodeDiscarded(locked));
    if (!isCopy(el)) {
      this.nestedViews(el).forEach((child) => this.onNodeDiscarded(child));
    }
    this.onNodeDiscarded(el);
    // it can be known already, see above
    this.trackAfterDiscarded(el);
  }

  private nestedViews(el: Element): Element[] {
    return DOM.all(el, `[${PHX_SESSION}]`).filter(
      (child) =>
        this.view.ownsElement(child) ||
        (DOM.isPhxSticky(child) && this.view.ownsElement(child.parentNode)),
    );
  }

  // The element leaves the page until the lock is released. Its hooks and nested
  // LiveViews end now and start again when it is shown.
  private moveToCopy(el: Element): Element {
    const leave = (view: Element) => {
      const empty = this.copies.emptyView(view);
      view.replaceWith(empty);
      this.onNodeDiscarded(view);
      return empty;
    };
    if (DOM.isPhxChild(el) || DOM.isPhxSticky(el)) return leave(el);
    this.nestedViews(el).forEach(leave);
    [el, ...DOM.all(el, "*")].forEach((child) => {
      const hook = this.view.getHook(child);
      if (hook) this.view.destroyHook(hook);
      // createHook in connectedCallback must return a new hook
      DOM.deletePrivate(child, "custom-el-hook");
      DOM.deletePrivate(child, "mounted");
    });
    this.copies.adopt(el);
    return el;
  }

  private maybePendingRemove(node) {
    if (isCopy(node)) return false;
    // an earlier patch already started the removal
    if (DOM.private(node, "removing")) return true;
    if (node.getAttribute && node.getAttribute(this.phxRemove) !== null) {
      this.pendingRemoves.push(node);
      DOM.putPrivate(node, "removing", true);
      return true;
    } else {
      return false;
    }
  }

  private removeStreamChildElement(child, force = false) {
    // make sure to only remove elements owned by the current view
    // see https://github.com/phoenixframework/phoenix_live_view/issues/3047
    // and https://github.com/phoenixframework/phoenix_live_view/issues/3681
    if (isCopy(child)) {
      this.copies.touch(child.parentElement);
    } else if (!force && !this.view.ownsElement(child)) {
      return;
    }

    // we need to store the node if it is actually re-added in the same patch
    // we do NOT want to execute phx-remove, we do NOT want to call onNodeDiscarded
    if (this.streamInserts[child.id]) {
      this.streamComponentRestore.set(child.id, child);
      child.remove();
    } else {
      // only remove the element now if it has no phx-remove binding
      if (!this.maybePendingRemove(child)) {
        // sticky LiveViews in it only have an owner while it is on the page
        this.discard(child);
        child.remove();
      }
    }
  }

  private getStreamInsert(el) {
    const insert = el.id ? this.streamInserts[el.id] : {};
    return insert || {};
  }

  private setStreamRef(el, ref) {
    DOM.putSticky(el, PHX_STREAM_REF, (el) =>
      el.setAttribute(PHX_STREAM_REF, ref),
    );
  }

  private maybeReOrderStream(el: Element, isNew = false) {
    const { ref, streamAt, reset } = this.getStreamInsert(el);
    if (streamAt === undefined) {
      return;
    }

    // we need to set the PHX_STREAM_REF here as well as addChild is invoked only for parents
    this.setStreamRef(el, ref);

    if (!reset && !isNew) {
      // we only reorder if the element is new or it's a stream reset
      return;
    }

    // check if the element has a parent element;
    // it doesn't if we are currently recursively morphing (restoring a saved stream child)
    // because the element is not yet added to the real dom;
    // reordering does not make sense in that case anyway
    if (!el.parentElement) {
      return;
    }

    if (streamAt === 0) {
      this.moveOrInsertBefore(
        el.parentElement,
        el,
        el.parentElement.firstElementChild,
      );
    } else if (streamAt > 0) {
      const children = Array.from(el.parentElement.children);
      const oldIndex = children.indexOf(el);
      if (streamAt >= children.length - 1) {
        this.moveOrInsertBefore(el.parentElement, el, null);
      } else {
        const sibling = children[streamAt];
        if (oldIndex > streamAt) {
          this.moveOrInsertBefore(el.parentElement, el, sibling);
        } else {
          this.moveOrInsertBefore(
            el.parentElement,
            el,
            sibling.nextElementSibling,
          );
        }
      }
    }

    this.maybeLimitStream(el);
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

  private maybeLimitStream(el) {
    const { limit } = this.getStreamInsert(el);
    if (limit !== null) {
      const children = Array.from(el.parentElement.children);
      if (limit < 0 && children.length > limit * -1) {
        children
          .slice(0, children.length + limit)
          .forEach((child) => this.removeStreamChildElement(child));
      } else if (limit >= 0 && children.length > limit) {
        children
          .slice(limit)
          .forEach((child) => this.removeStreamChildElement(child));
      }
    }
  }

  // Removes teleported elements whose source is not in the view any more. They can
  // contain the source of others. Returns them and the copies in them.
  private removeUnusedPortals(): Element[] {
    const { copies, view } = this;
    const removed: Element[] = [];
    if (view.portalElementIds.size === 0) return removed;
    let count: number;
    do {
      count = removed.length;
      const findSource = copies.sourceFinder();
      view.portalElementIds.forEach((id) => {
        const el = DOM.findTeleported(id);
        const srcId = el?.getAttribute(PHX_TELEPORTED_SRC);
        if (!el || !srcId) return;
        // the page can still show the source, although a copy does not contain it
        if (DOM.findPortalTemplate(srcId) || findSource(srcId)) return;
        el.remove();
        view.dropPortalElementId(id);
        removed.push(el, ...copies.removeCopiesIn(el));
      });
    } while (removed.length > count);
    return removed;
  }

  private transitionPendingRemoves() {
    const { pendingRemoves, liveSocket } = this;
    if (pendingRemoves.length > 0) {
      liveSocket.transitionRemoves(pendingRemoves, this.view, () => {
        pendingRemoves.forEach((el) => {
          const views =
            DOM.isPhxChild(el) || DOM.isPhxSticky(el)
              ? [el]
              : this.nestedViews(el);
          views.forEach((view) => liveSocket.destroyViewByEl(view));
          el.remove();
        });
        const removed = pendingRemoves.concat(
          pendingRemoves.flatMap((el) => this.copies.removeCopiesIn(el)),
        );
        // the elements or their copies can contain the source of portals
        const portals = this.removeUnusedPortals();
        removed.push(...portals);
        portals.forEach((el) => this.discard(el));
        removed.push(...this.copies.removeUnusedPortals());
        this.trackAfterTransitionsDiscarded(removed);
      });
    }
  }

  private isChangedSelect(fromEl, toEl) {
    if (!(fromEl instanceof HTMLSelectElement) || fromEl.multiple) {
      return false;
    }
    if (fromEl.options.length !== toEl.options.length) {
      return true;
    }

    // keep the current value
    toEl.value = fromEl.value;

    // in general we have to be very careful with using isEqualNode as it does not a reliable
    // DOM tree equality check, but for selection attributes and options it works fine
    return !fromEl.isEqualNode(toEl);
  }

  private skipCIDSibling(el) {
    return el.nodeType === Node.ELEMENT_NODE && el.hasAttribute(PHX_SKIP);
  }

  // Teleported elements belong to the same tree as their source, and copies replace the
  // content of locked elements. Elements can move between all of them.
  private indexInstead(): Map<Node, Node> | undefined {
    const { copies, view } = this;
    // content of portals does not wait for the unlock
    if (this.fromCopy) return;
    if (copies.isEmpty && view.portalElementIds.size === 0) return;
    const trees = new Map<Node, Node>(copies.copies);
    const findSource = copies.sourceFinder();
    view.portalElementIds.forEach((id) => {
      const el = DOM.findTeleported(id);
      const srcId = el?.getAttribute(PHX_TELEPORTED_SRC);
      if (!el || !srcId) return;
      const template = findSource(srcId);
      if (template) trees.set(template, el);
    });
    copies.portals.forEach((el) => {
      const srcId = el.getAttribute(PHX_TELEPORTED_SRC)!;
      const template = findSource(srcId);
      if (template) trees.set(template, el);
    });
    return trees;
  }

  /**
   * Teleports a `<template data-phx-portal>`'s content into its target container, or
   * holds it in `copies.portals` while its source or target is locked.
   * Returns the newly shown element if it was waiting in `copies.portals` (for `onShown`).
   */
  private teleport(
    el: HTMLTemplateElement,
    isInCopy: boolean,
    morph: Morph,
    getPendingRemoval: GetPendingRemoval,
    isCurrent = this.fromCopy,
  ): Element | undefined {
    const { copies } = this;
    // phx-portal templates must have a single root element
    const toTeleport = el.content.firstElementChild;
    const waiting = toTeleport ? copies.portals.get(toTeleport.id) : undefined;
    let teleported = toTeleport?.id
      ? DOM.findTeleported(toTeleport.id) ||
        document.getElementById(toTeleport.id)
      : null;
    // If the live element belongs to an older source that was removed (or a new waiting
    // portal already replaced it), treat it as outdated so the new portal replaces it.
    let outdated: Element | null = null;
    if (teleported && (waiting || copies.isOutdated(teleported))) {
      outdated = teleported;
      teleported = null;
    }

    const targetSelector = el.getAttribute(PHX_PORTAL)!;
    const portalContainer = this.findPortalTarget(
      targetSelector,
      getPendingRemoval,
    );

    // If the source is in a copy, or the target only exists in a copy so far, update
    // existing live content immediately and keep new content waiting in `copies.portals`.
    if (
      isInCopy ||
      (!portalContainer && copies.find(targetSelector).some(isCopy))
    ) {
      if (!isCurrent && toTeleport?.id && !this.skipCIDSibling(toTeleport)) {
        this.teleportDeferred(
          el,
          toTeleport,
          teleported,
          waiting,
          portalContainer,
          morph,
        );
      }
      return;
    }

    if (!portalContainer) {
      throw new Error(
        "portal target with selector " + targetSelector + " not found",
      );
    }
    // the PHX_SKIP optimization can also apply inside of the <template> elements
    if (this.skipCIDSibling(toTeleport)) {
      return;
    }
    if (!toTeleport?.id) {
      throw new Error(
        "phx-portal template must have a single root element with ID!",
      );
    }
    if (outdated) {
      outdated.remove();
      this.discard(outdated);
    }

    let portalTarget: Element;
    if (teleported) {
      // Already teleported in a previous patch; move if the target selector changed.
      moveTo(portalContainer, teleported);
      portalTarget = teleported;
    } else if (waiting && this.fromCopy) {
      // Unlocking a copy: morph `waiting` into an empty root via onBeforeCleanup's shared
      // `morph` (which has already indexed the unlocking tree's live nodes).
      // Example: while `#box` was locked, a keyed `#card` with a hook moved from `#box`
      // into a new portal inside `#box`. Using `morph` moves the live `#card` directly
      // from `#box` into the portal (keeping its DOM node and hook) instead of discarding
      // and remounting it.
      copies.portals.delete(toTeleport.id);
      portalTarget = createElementLike(toTeleport);
      portalContainer.appendChild(portalTarget);
      morph(portalTarget, waiting);
    } else if (waiting) {
      // Source or target just appeared in a normal diff: show the waiting portal root.
      copies.portals.delete(toTeleport.id);
      portalTarget = copies.showAndDiscard(waiting, (el) => this.discard(el));
      portalContainer.appendChild(portalTarget);
    } else {
      // First time this portal is shown: create an empty root and morph into it below.
      portalTarget = createElementLike(toTeleport);
      portalContainer.appendChild(portalTarget);
    }

    // Skip morphing if `fromCopy` / `waitingSources` already brought up-to-date content.
    if (!isCurrent || (!teleported && !waiting)) {
      this.morphTeleported(portalTarget, toTeleport, el, morph);
    }
    // Track the teleported ID so the view cleans it up on destroy even if the target is
    // outside the view's own DOM.
    this.view.pushPortalElementId(toTeleport.id);
    return waiting && !this.fromCopy ? portalTarget : undefined;
  }

  /**
   * Finds the live portal target matching `selector`, ignoring elements that this patch
   * is removing (unless they are fading out with `phx-remove`) and preferring an
   * unlocked, non-outdated target over one inside a locked tree.
   */
  private findPortalTarget(
    selector: string,
    getPendingRemoval: GetPendingRemoval,
  ): Element | null {
    const isStaying = (target: Element) => {
      const removedEl = getPendingRemoval(target) as Element | null;
      return !removedEl || removedEl.hasAttribute(this.phxRemove);
    };
    const isCurrentTarget = (target: Element) =>
      isStaying(target) && !this.copies.isOutdated(target);

    const first = document.querySelector(selector);
    if (!first || isCurrentTarget(first)) return first;
    const targets = DOM.all(document, selector);
    return targets.find(isCurrentTarget) || targets.find(isStaying) || null;
  }

  /**
   * Handles a portal whose source or target is currently locked:
   * - If its content is already teleported on the page, updates it immediately.
   * - If a regular live element is becoming the portal content, moves it into `copies.portals`.
   * - Otherwise creates or updates the detached waiting root in `copies.portals`.
   */
  private teleportDeferred(
    template: HTMLTemplateElement,
    toTeleport: Element,
    teleported: Element | null,
    waiting: Element | undefined,
    portalContainer: Element | null,
    morph: Morph,
  ) {
    const { copies } = this;
    if (teleported && !teleported.hasAttribute(PHX_TELEPORTED_REF)) {
      // A regular live element is becoming this portal's content, so move it into a copy
      // to wait alongside the locked source/target (or discard it if its tag changed).
      if (teleported.nodeName === toTeleport.nodeName) {
        waiting = this.moveToCopy(teleported);
        copies.portals.set(toTeleport.id, waiting);
      } else {
        teleported.remove();
        this.discard(teleported);
      }
      teleported = null;
    }
    if (teleported && portalContainer) moveTo(portalContainer, teleported);
    const target = teleported || waiting || copies.createPortal(toTeleport);
    const root = this.morphTeleported(target, toTeleport, template, morph);
    // Replace the stored root if morphdom swapped its tag.
    if (!teleported) copies.portals.set(toTeleport.id, root);
  }

  private morphTeleported(
    target: Element,
    toTeleport: Element,
    template: Element,
    morph: Morph,
  ): Element {
    // mark the target as teleported;
    // to prevent unnecessary attribute modifications, we set the attribute
    // on the source and remove it after morphing (we could also just keep it)
    // otherwise morphdom would remove it, as the ref is not present in the source
    // and we'd need to set it back after each morph
    toTeleport.setAttribute(PHX_TELEPORTED_REF, this.view.id);
    toTeleport.setAttribute(PHX_TELEPORTED_SRC, template.id);
    // We need to clone the element, because in some cases morphdom might
    // morph the same element multiple times and morphdom modifies the source
    // element.
    const root = morph(target, toTeleport.cloneNode(true)) as Element;
    toTeleport.removeAttribute(PHX_TELEPORTED_REF);
    toTeleport.removeAttribute(PHX_TELEPORTED_SRC);
    return root;
  }

  private handleRuntimeHook(el: HTMLScriptElement, source: string | Node) {
    // usually, scripts are not executed when morphdom adds them to the DOM
    // we special case runtime colocated hooks
    const name = el.getAttribute(PHX_RUNTIME_HOOK)!;
    let nonce = el.hasAttribute("nonce") ? el.getAttribute("nonce") : null;
    if (typeof source !== "string") {
      nonce = el.nonce || nonce;
    } else if (el.hasAttribute("nonce")) {
      const template = document.createElement("template");
      template.innerHTML = source;
      nonce =
        template.content
          .querySelector(`script[${PHX_RUNTIME_HOOK}="${CSS.escape(name)}"]`)
          ?.getAttribute("nonce") ?? null;
    }
    const script = document.createElement("script");
    script.textContent = el.textContent;
    DOM.mergeAttrs(script, el, { isIgnored: false });
    if (nonce) {
      script.nonce = nonce;
    }
    el.replaceWith(script);
    return script;
  }
}

const moveTo = (container: Element, el: Element) => {
  if (el.parentNode !== container) container.appendChild(el);
};
