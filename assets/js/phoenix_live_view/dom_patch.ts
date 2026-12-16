import {
  PHX_COMPONENT,
  PHX_REF_LOCK,
  PHX_VIEW_REF,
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
import DOM from "./dom";
import DOMPostMorphRestorer from "./dom_post_morph_restorer";
import morphdom from "morphdom";
import View from "./view";
import LiveSocket from "./live_socket";
import { Stream, StreamPatch } from "./stream";

// During a patch, we attach `view.parked` so morphdom can find its children by
// key. Without a key of its own, the container could match an unkeyed <div> in the
// new HTML and lose its children. A symbol can never match an ID or magic ID,
// which are always strings.
const parkedKey = Symbol("parked");

type MorphdomOptions = Parameters<typeof morphdom>[2] & {
  // morphdom's types are outdated
  onBeforeElUpdated: (fromEl: Element, toEl: Element) => boolean | Element;
};
type BeforeUpdatedCallback = (fromEl: Element, toEl: Element) => void;
type AfterAddedCallback = (el: Node) => void;
type AfterUpdatedCallback = (el: Element) => void;
type AfterPhxChildAddedCallback = (el: Element) => void;
type AfterDiscardedCallback = (el: Node) => void;
type AfterTransitionsDiscardedCallback = (els: Element[]) => void;

export default class DOMPatch {
  // Magic IDs of skipped roots that this patch could not find, see
  // placeholders.
  readonly missingRoots = new Set<string>();
  private view: View;
  private liveSocket: LiveSocket;
  private container: Element;
  private rootID: string;
  private html: string | Node;
  private streamPatch: StreamPatch;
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
  // IDs of updates blocked by a lock or a missing portal target.
  private deferredIDs = new Set<string>();
  // Roots inside of portals by magic ID, see findInPortals().
  private portalRoots?: Map<string, Element>;
  private lockedComponents?: Map<string, Element>;
  private retry?: Set<Element>;

  constructor(
    view: View,
    container: Element,
    html: string | Node,
    streams: Set<Stream>,
    targetCID: number | null,
    retry?: Set<Element>,
  ) {
    this.view = view;
    this.liveSocket = view.liveSocket;
    this.container = container;
    this.rootID = view.root.id;
    this.html = html;
    this.targetCID = targetCID;
    this.retry = retry;
    this.pendingRemoves = [];
    this.phxRemove = this.liveSocket.binding("remove");
    // If we patch a component, we always pass a string
    this.targetContainer = targetCID
      ? DOM.getComponent(this.view.id, targetCID)
      : container;
    this.beforeUpdatedCallbacks = [];
    this.afterAddedCallbacks = [];
    this.afterUpdatedCallbacks = [];
    this.afterPhxChildAddedCallbacks = [];
    this.afterDiscardedCallbacks = [];
    this.afterTransitionsDiscardedCallbacks = [];
    this.streamPatch = new StreamPatch(view, streams, {
      removeItem: (el) => this.removeStreamItem(el),
      // A limit or update_only can discard a component before it mounts.
      // Reset its render state and report missing CIDs like any other removal.
      discardItem: (el) => this.trackAfterDiscarded(el),
      parkItem: (el) => this.park(el),
      isDeferred: (id) => this.deferredIDs.has(id),
    });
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
    const focused = liveSocket.getActiveElement();
    const { selectionStart, selectionEnd } =
      focused && DOM.hasSelectionRange(focused) ? focused : {};
    const phxUpdate = liveSocket.binding(PHX_UPDATE);
    const phxViewportTop = liveSocket.binding(PHX_VIEWPORT_TOP);
    const phxViewportBottom = liveSocket.binding(PHX_VIEWPORT_BOTTOM);
    const phxTriggerExternal = liveSocket.binding(PHX_TRIGGER_ACTION);
    const phxPatchFocused = liveSocket.binding(PHX_PATCH_FOCUSED);
    const parkedInputs = view.parked.hasChildNodes()
      ? new Set(DOM.all(view.parked, "input:not([value])"))
      : null;
    const added: Array<Node> = [];
    const updates: Array<Element> = [];
    // Let morphdom match unkeyed elements too. Along the paths to the locks,
    // leave sibling subtrees alone. Once inside a lock, patch normally.
    const retry = this.retry;
    const ancestors = retry && this.retryAncestors(retry);
    // Skipped roots that a previous patch could not find, see onNodeAdded.
    const placeholders = new Set<Element>();
    const appendPrependUpdates: Array<DOMPostMorphRestorer> = [];

    // Targets may come after their sources. Patch portals after the main
    // morph and keep any components moving into them until then.
    let pendingPortals = new Map<HTMLTemplateElement, HTMLTemplateElement>();
    // The destination of each incoming LiveComponent, by magic ID.
    const portalComponents = new Map<string, HTMLTemplateElement>();
    const queuePortal = (source: HTMLTemplateElement, template = source) => {
      pendingPortals.set(source, template);
      const visit = (content: DocumentFragment) =>
        DOM.all(content, `[${PHX_COMPONENT}], template`, (el) => {
          const id = el.getAttribute(PHX_MAGIC_ID);
          if (id && el.hasAttribute(PHX_COMPONENT))
            portalComponents.set(id, source);
          if (DOM.isPortalTemplate(el)) visit(el.content);
        });
      visit(template.content);
    };

    let externalFormTriggered: Element | null = null;
    let appliedStreams: Stream[] = [];

    // A view patch only includes the container's children. Component and
    // portal patches include the root. When applying append/prepend under a
    // lock, always patch children only, even on a component root.
    const morph = (targetContainer, source, childrenOnly: boolean) => {
      const morphCallbacks: MorphdomOptions = {
        childrenOnly,
        keyedRoot: targetContainer.getAttribute(PHX_COMPONENT) != null,
        getNodeKey: (node) => {
          if (node === view.parked) return parkedKey;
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
        // skip indexing from children when container is stream
        skipFromChildren: (from) => {
          return from.getAttribute(phxUpdate) === PHX_STREAM;
        },
        // tell morphdom how to add a child
        addChild: (parent: Element, child: Element) => {
          if (!this.streamPatch.addItem(parent, child)) {
            parent.appendChild(child);
          }
        },
        onBeforeNodeAdded: (el) => {
          if (!(el instanceof Element)) {
            return el;
          }

          DOM.maintainPrivateHooks(el, el, phxViewportTop, phxViewportBottom);

          return el;
        },
        onNodeAdded: (el) => {
          if (!(el instanceof Element)) {
            added.push(el);
            return;
          }

          // A component patch only indexes its own subtree. Reuse a component
          // moving from behind a lock, as a full patch would. Two nodes with
          // the same key would confuse the next full patch.
          if (this.targetCID !== null && el.hasAttribute(PHX_COMPONENT)) {
            const existing = this.findInLocks(el);
            if (existing) {
              el.replaceWith(existing);
              this.streamPatch.reuseItem(existing, el);
              if (!this.skipCIDSibling(el)) {
                morph(existing, el, false);
                // morphdom would otherwise visit the old children of the
                // placeholder a second time in handleNodeAdded.
                el.replaceChildren();
              }
              return;
            }
          }
          if (DOM.isPhxUpdate(el, phxUpdate, [PHX_STREAM])) {
            this.streamPatch.patchContainer(el, el, isJoinPatch);
          }

          // A component can move out of a portal. The main morph does not index
          // portal content, so replace the skip marker with the existing element.
          // If the component also changed, only the roots inside it are skipped.
          if (this.skipCIDSibling(el)) {
            const existing = this.findInPortals(el);
            if (existing) {
              el.replaceWith(existing);
              return;
            }
            // The page shows this root, but not where this patch can find it.
            // For example, a component moves to another parent component, and
            // the new parent updates first. The old parent may still render
            // the root, so we can't move it. Keep the empty element as a
            // placeholder, and let the view render the root in full.
            this.missingRoots.add(el.getAttribute(PHX_MAGIC_ID)!);
            if (el.hasAttribute(PHX_STREAM_REF)) this.streamPatch.deferItem(el);
            this.deferAncestors(el.parentElement!);
            return;
          }

          // phx-portal handling
          if (DOM.isPortalTemplate(el)) {
            queuePortal(el);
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
            el = this.handleRuntimeHook(el as HTMLScriptElement, source);
          }

          added.push(el);
        },
        onNodeDiscarded: (el) => this.onNodeDiscarded(el),
        onBeforeNodeDiscarded: (el) => {
          // Non-element nodes can always be discarded
          if (!(el instanceof Element)) {
            return true;
          }

          // Keep the parking container and its children even though the new HTML
          // omits it.
          if (el === view.parked) {
            return false;
          }
          if (el.getAttribute(PHX_PRUNE) !== null) {
            return true;
          }
          if (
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
          if (this.park(el, portalComponents)) {
            return false;
          }
          if (this.maybePendingRemove(el)) {
            return false;
          }
          if (this.skipCIDSibling(el)) {
            return false;
          }

          return true;
        },
        onElUpdated: (el) => {
          if (DOM.isNowTriggerFormExternal(el, phxTriggerExternal)) {
            externalFormTriggered = el;
          }
          (placeholders.has(el) ? added : updates).push(el);
        },
        onBeforeElUpdated: (fromEl, toEl) => {
          if (
            ancestors?.has(fromEl.parentElement!) &&
            fromEl !== targetContainer &&
            !ancestors.has(fromEl) &&
            !retry!.has(fromEl)
          ) {
            return false;
          }
          if (this.streamPatch.streamById.size) {
            this.streamPatch.reuseItem(fromEl, toEl);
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
            return false;
          }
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
            updates.push(fromEl);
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
          // Defer updates to the locked subtree until the server replies. A nested
          // LiveView manages its own content, so the parent can still patch its
          // container attributes.
          if (DOM.isLocked(fromEl) && !DOM.isPhxChild(toEl)) {
            DOM.applyStickyOperations(fromEl);
            view.markDeferred(fromEl, this.targetCID);
            this.deferContent(fromEl, toEl);
            // Apply append and prepend updates immediately, even under a lock. The
            // server sends only the new children, and a later diff can overwrite
            // them before the lock clears.
            const selector = `[${phxUpdate}=append], [${phxUpdate}=prepend]`;
            [toEl, ...DOM.all(toEl, selector)].forEach((to) => {
              const from =
                to === toEl ? fromEl : document.getElementById(to.id);
              if (!to.matches(selector) || !from || !fromEl.contains(from)) {
                return;
              }
              appendPrependUpdates.push(
                new DOMPostMorphRestorer(from, to, to.getAttribute(phxUpdate)),
              );
              morph(from, to.cloneNode(true), true);
            });
            return false;
          }
          const hasNewItems =
            DOM.isPhxUpdate(toEl, phxUpdate, [PHX_STREAM]) &&
            this.streamPatch.patchContainer(fromEl, toEl, isJoinPatch);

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
            queuePortal(fromEl, toEl);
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
            if (DOM.isPhxUpdate(toEl, phxUpdate, ["append", "prepend"])) {
              appendPrependUpdates.push(
                new DOMPostMorphRestorer(
                  fromEl,
                  toEl,
                  toEl.getAttribute(phxUpdate),
                ),
              );
            }

            // When restoring a parked input, morphdom would clear the user's text
            // if the new HTML omitted the value. Preserve the text unless the
            // server supplies a value or changes the input type.
            if (
              parkedInputs?.has(fromEl) &&
              DOM.isTextualInput(fromEl) &&
              fromEl.type === toEl.type &&
              !toEl.hasAttribute("value")
            ) {
              toEl.value = fromEl.value;
            }
            DOM.syncAttrsToProps(toEl);
            DOM.applyStickyOperations(toEl);
            if (this.skipCIDSibling(fromEl)) placeholders.add(fromEl);
            this.trackBeforeUpdated(fromEl, toEl);
            // Morphdom indexes the keys of an element that we return. It does
            // not know the items that moved here from outside of the subtree
            // it patches, and would add them a second time.
            return hasNewItems ? fromEl : true;
          }
        },
      };

      return morphdom(targetContainer, source, morphCallbacks);
    };

    this.trackBeforeUpdated(container, container);

    liveSocket.time("morphdom", () => {
      if (view.parked.hasChildNodes()) {
        // Let morphdom reuse parked nodes by key.
        targetContainer.appendChild(view.parked);
      }
      morph(targetContainer, html, this.targetCID === null);
      view.parked.remove();

      // Restore parked portals first. Otherwise each portal patch would have to
      // index the content of all others that are still parked.
      this.restorePortals();

      // Patch one level at a time, including nested portals up to depth 5.
      for (let depth = 0; pendingPortals.size && depth < 5; depth++) {
        const current = pendingPortals;
        pendingPortals = new Map();
        this.parkPortalComponents(current, portalComponents);
        current.forEach((template, source) =>
          this.teleport(source, template, morph),
        );
      }

      appliedStreams = this.streamPatch.finish();

      // Wait for all portal patches before discarding parked nodes. A portal can
      // reuse a node or add its ID to `deferredIDs` if its destination is locked.
      this.discardParked();
      this.syncPortals().forEach((el) => this.trackAfterDiscarded(el));
    });

    // Report deferred roots and stream items so Rendered emits them in full next
    // time.
    view.acknowledgePatch(
      this.deferredIDs,
      appliedStreams,
      this.streamPatch.deferredItems,
    );

    if (liveSocket.isDebugEnabled()) {
      detectDuplicateIds(reportError);
      detectInvalidStreamInserts(
        Object.fromEntries(
          [...this.streamPatch.streamById.keys()].map((id) => [id, true]),
        ),
        reportError,
      );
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
    added.forEach((el) => this.trackAfterAdded(el));
    // Skip callbacks for items that a stream limit removed during this patch.
    updates.forEach((el) => el.isConnected && this.trackAfterUpdated(el));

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

  // A portal target can disappear while its source is still on the page.
  // Detach the wrapper before walking the discarded subtree.
  private parkPortals(el: Element) {
    if (!this.view.portals.size || !el.firstElementChild) return;
    DOM.all(el, `[${PHX_TELEPORTED_REF}="${this.view.id}"]`, (wrapper) =>
      this.view.parked.appendChild(wrapper),
    );
  }

  private onNodeDiscarded(el) {
    // Morphdom reports a replaced component root before detaching it.
    if (
      el instanceof Element &&
      (!el.parentNode || el === this.targetContainer)
    )
      this.parkPortals(el);
    // nested view handling
    if (DOM.isPhxChild(el) || DOM.isPhxSticky(el)) {
      this.liveSocket.destroyViewByEl(el);
    }
    this.trackAfterDiscarded(el);
  }

  private maybePendingRemove(node) {
    if (node.getAttribute && node.getAttribute(this.phxRemove) !== null) {
      this.pendingRemoves.push(node);
      return true;
    } else {
      return false;
    }
  }

  private removeStreamItem(el) {
    if (this.pendingRemoves.includes(el)) return;
    // only remove the element now if it has no phx-remove binding
    if (!this.maybePendingRemove(el)) {
      el.remove();
      this.onNodeDiscarded(el);
    }
  }

  private transitionPendingRemoves() {
    const { pendingRemoves, liveSocket } = this;
    if (pendingRemoves.length > 0) {
      liveSocket.transitionRemoves(pendingRemoves, this.view, () => {
        pendingRemoves.forEach((el) => {
          this.parkPortals(el);
          const child = DOM.firstPhxChild(el);
          if (child) {
            liveSocket.destroyViewByEl(child);
          }
          el.remove();
        });
        this.trackAfterTransitionsDiscarded([
          ...pendingRemoves,
          ...this.syncPortals(),
        ]);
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

  // A lock or a missing portal target blocked the update. Keep the affected
  // roots, nodes moving into the subtree and pending stream changes for retry.
  private deferContent(fromEl: Element, toEl: Element) {
    this.deferAncestors(fromEl);
    // Collect IDs from the new subtree, including the locked element itself.
    //
    // - Magic IDs: Rendered decides for each root on its own whether to skip it.
    //   The patch did not apply the roots inside the locked element either. If
    //   we only deferred `outer`, the next render would skip them.
    // - Element IDs: park() keeps elements that the server moved into this
    //   subtree, and StreamPatch.finish() keeps the changes of a stream in it.
    //
    // Each <template> stores its content in a separate document fragment.
    const visit = (root: Element | DocumentFragment) => {
      const els = DOM.all(root, `[id], [${PHX_MAGIC_ID}], template`);
      if (root instanceof Element) els.unshift(root);
      els.forEach((el) => {
        const magicID = el.getAttribute(PHX_MAGIC_ID);
        if (magicID) this.deferredIDs.add(magicID);
        if (el.id) this.deferredIDs.add(el.id);
        if (el instanceof HTMLTemplateElement) {
          this.streamPatch.deferMarker(el);
          visit(el.content);
        }
      });
    };
    visit(toEl);
  }

  // The patch did not apply the content of the given element. Find everything
  // around it that must render again.
  //
  // - Roots: their templates can set attributes on a locked element. For example,
  //   m1 must render again to update the button's class.
  //
  //       <div data-phx-id="m1">
  //         <button class={@class} data-phx-ref-lock="1">Save</button>
  //       </div>
  //
  // - Stream items: Rendered must keep their content for the next patch, because
  //   the tree has no other copy.
  //
  // Stop at the nearest component, as it renders everything inside of it. A full
  // render may not reach it, see View.patchUnappliedComponents(). Also stop at
  // the container of the LiveView, as it can be nested in another one.
  private deferAncestors(start: Element) {
    const selector = [
      PHX_MAGIC_ID,
      PHX_STREAM_REF,
      PHX_TELEPORTED_SRC,
      PHX_SESSION,
    ]
      .map((attr) => `[${attr}]`)
      .join(", ");
    let el = start.closest(selector);
    while (el && !el.hasAttribute(PHX_SESSION)) {
      const magicID = el.getAttribute(PHX_MAGIC_ID);
      if (magicID) this.deferredIDs.add(magicID);
      if (el.hasAttribute(PHX_STREAM_REF)) this.streamPatch.deferItem(el);
      if (el.hasAttribute(PHX_COMPONENT)) break;
      // Portal content renders in a separate tree. Continue at its <template>.
      const src = el.getAttribute(PHX_TELEPORTED_SRC);
      const parent = src ? document.getElementById(src) : el.parentElement;
      el = parent && parent.closest(selector);
    }
  }

  // Keep nodes moving into a locked subtree or a portal that patches later.
  // Return true only if we parked the node itself.
  private park(
    el: Element,
    portalComponents?: Map<string, HTMLTemplateElement>,
  ): boolean {
    if (this.deferredIDs.size === 0 && !portalComponents?.size) return false;
    const isDeferred = (el: Element) =>
      this.deferredIDs.has(el.id || el.getAttribute(PHX_MAGIC_ID) || "") ||
      portalComponents?.has(el.getAttribute(PHX_MAGIC_ID) || "");
    const { parked } = this.view;
    if (isDeferred(el)) {
      parked.appendChild(el);
      return true;
    }
    // If only descendants moved, park them and let morphdom remove the wrapper.
    DOM.all(el, `[id], [${PHX_MAGIC_ID}]`).forEach((child) => {
      // Skip descendants that already moved with a parked ancestor.
      if (isDeferred(child) && el.contains(child)) parked.appendChild(child);
    });
    return false;
  }

  // Discard parked nodes that no longer have a locked destination.
  private discardParked() {
    // A component patch only sees locks within that component.
    if (this.targetCID !== null) return;
    Array.from(this.view.parked.children).forEach((el) => {
      if (el.hasAttribute(PHX_TELEPORTED_SRC)) return;
      if (!this.park(el)) {
        el.remove();
        this.onNodeDiscarded(el);
      }
    });
  }

  // When moving between portals, the destination may patch first. Park the
  // component before either portal patches. Only a source that is changing
  // or disappearing can lose a component.
  private parkPortalComponents(
    pending: Map<HTMLTemplateElement, HTMLTemplateElement>,
    destinations: Map<string, HTMLTemplateElement>,
  ) {
    if (!destinations.size) return;
    this.view.portals.forEach(({ source, wrapper }) => {
      if (source.isConnected && (pending.size === 1 || !pending.has(source)))
        return;
      DOM.all(wrapper, `[${PHX_COMPONENT}]`, (el) => {
        const dest = destinations.get(el.getAttribute(PHX_MAGIC_ID)!);
        if (dest && dest !== source) this.view.parked.appendChild(el);
      });
    });
  }

  // Follow a portal back to its source, just like deferAncestors. Start a
  // normal patch at the outermost retry root even if it contains other locks.
  private retryAncestors(roots: Set<Element>) {
    const ancestors = new Set<Element>();
    roots.forEach((el) => {
      const path: Element[] = [];
      while (el !== this.targetContainer) {
        const src = el.getAttribute(PHX_TELEPORTED_SRC);
        const parent = src ? document.getElementById(src) : el.parentElement;
        if (!parent || roots.has(parent)) return;
        if (ancestors.has(parent)) break;
        path.push(parent);
        el = parent;
      }
      path.forEach((ancestor) => ancestors.add(ancestor));
    });
    return ancestors;
  }

  private findInLocks(el: Element): Element | null {
    if (!this.lockedComponents) {
      const roots = (this.lockedComponents = new Map<string, Element>());
      const selector = `[${PHX_REF_LOCK}] [${PHX_VIEW_REF}="${this.view.id}"][${PHX_COMPONENT}]`;
      DOM.all(document, selector, (root) => {
        if (
          !this.targetContainer.contains(root) &&
          this.view.ownsElement(root.closest(`[${PHX_REF_LOCK}]`)!)
        ) {
          roots.set(root.getAttribute(PHX_MAGIC_ID)!, root);
        }
      });
    }
    const existing = this.lockedComponents.get(el.getAttribute(PHX_MAGIC_ID)!);
    return existing?.isConnected &&
      !existing.contains(el) &&
      existing.nodeName === el.nodeName &&
      !this.targetContainer.contains(existing)
      ? existing
      : null;
  }

  private findInPortals(el: Element): Element | null {
    if (!this.view.portals.size) return null;
    if (!this.portalRoots) {
      const roots = (this.portalRoots = new Map<string, Element>());
      this.view.portals.forEach(({ wrapper }) =>
        DOM.all(wrapper, `[${PHX_MAGIC_ID}]`, (root) =>
          roots.set(root.getAttribute(PHX_MAGIC_ID)!, root),
        ),
      );
    }
    const existing = this.portalRoots.get(el.getAttribute(PHX_MAGIC_ID) || "");
    return existing?.closest(`[${PHX_TELEPORTED_REF}]`) &&
      !existing.contains(el)
      ? existing
      : null;
  }

  // The portal source can be skipped entirely when only the target changes.
  // Restore the original wrapper if its target is back, and discard it only
  // when its source is gone.
  private syncPortals(): Element[] {
    const { portals, parked } = this.view;
    const removed: Element[] = [];
    portals.forEach(({ source, wrapper }, id) => {
      if (!source.isConnected && !parked.contains(source)) {
        portals.delete(id);
        wrapper.remove();
        this.parkPortals(wrapper);
        [wrapper, ...DOM.all(wrapper, "*")].forEach((el) => {
          if (DOM.isPhxChild(el) || DOM.isPhxSticky(el)) {
            this.liveSocket.destroyViewByEl(el);
          }
        });
        removed.push(wrapper);
      }
    });
    this.restorePortals();
    return removed;
  }

  // Move wrappers to their target, or park them while it is missing.
  private restorePortals() {
    const { portals, parked } = this.view;
    portals.forEach(({ source, wrapper, target }) => {
      if (wrapper.isConnected) return;
      if (!source.isConnected && !parked.contains(source)) return;
      const container = document.querySelector(target) || parked;
      if (wrapper.parentElement !== container) container.appendChild(wrapper);
    });
  }

  private teleport(
    source: HTMLTemplateElement,
    template: HTMLTemplateElement,
    morph,
  ) {
    // A portal has a single wrapper with a stable ID.
    const toTeleport = template.content.firstElementChild;
    if (!toTeleport?.id) {
      throw new Error(
        "phx-portal template must have a single root element with ID!",
      );
    }
    const { portals, parked } = this.view;
    const previous = portals.get(toTeleport.id);
    const target = template.getAttribute(PHX_PORTAL)!;
    const container = document.querySelector(target);
    if (!container) {
      // An existing target can disappear temporarily. Still report a missing
      // target on the first render or when the selector changes.
      if (previous?.target === target && previous.source === source) {
        this.deferContent(source, template);
        return;
      }
      throw new Error("portal target with selector " + target + " not found");
    }
    if (this.skipCIDSibling(toTeleport)) return;

    const existing =
      document.getElementById(toTeleport.id) || previous?.wrapper;
    const wrapper =
      existing ||
      document.createElementNS(toTeleport.namespaceURI, toTeleport.localName);
    if (!container.contains(wrapper)) container.appendChild(wrapper);

    // Morph a copy so the template can be used again.
    const content = toTeleport.cloneNode(true) as Element;
    content.setAttribute(PHX_TELEPORTED_REF, this.view.id);
    content.setAttribute(PHX_TELEPORTED_SRC, source.id);

    // Attach parked nodes to each portal in turn. Morphdom can only match
    // keys within the subtree it is patching.
    if (parked.hasChildNodes()) wrapper.appendChild(parked);
    try {
      const updated = morph(wrapper, content, false);
      portals.set(toTeleport.id, { source, target, wrapper: updated });
    } finally {
      parked.remove();
    }
  }

  private handleRuntimeHook(el: HTMLScriptElement, source: string) {
    // usually, scripts are not executed when morphdom adds them to the DOM
    // we special case runtime colocated hooks
    const name = el.getAttribute(PHX_RUNTIME_HOOK)!;
    let nonce = el.hasAttribute("nonce") ? el.getAttribute("nonce") : null;
    if (el.hasAttribute("nonce")) {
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
