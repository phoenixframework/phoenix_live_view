import {
  PHX_ACTIVE_ENTRY_REFS,
  PHX_ERROR_REFS,
  PHX_LIVE_FILE_UPDATED,
  PHX_PREFLIGHTED_REFS,
  PHX_UPLOAD_REF,
  PHX_VIEWPORT_OVERRUN_TARGET,
} from "./constants";

import type { Hook } from "./view_hook";

import LiveUploader from "./live_uploader";
import ARIA from "./aria";

const findScrollContainer = (el): HTMLElement | null => {
  // the scroll event won't be fired on the html/body element even if overflow is set
  // therefore we return null to instead listen for scroll events on document
  if (["HTML", "BODY"].indexOf(el.nodeName.toUpperCase()) >= 0) return null;
  if (["scroll", "auto"].indexOf(getComputedStyle(el).overflowY) >= 0)
    return el;
  return findScrollContainer(el.parentElement);
};

const scrollTop = (scrollContainer: HTMLElement | null) => {
  if (scrollContainer) {
    return scrollContainer.scrollTop;
  } else {
    return document.documentElement.scrollTop || document.body.scrollTop;
  }
};

const bottom = (scrollContainer: HTMLElement | null) => {
  if (scrollContainer) {
    return scrollContainer.getBoundingClientRect().bottom;
  } else {
    // when we have no container, the whole page scrolls,
    // therefore the bottom coordinate is the viewport height
    return window.innerHeight || document.documentElement.clientHeight;
  }
};

const top = (scrollContainer: HTMLElement | null) => {
  if (scrollContainer) {
    return scrollContainer.getBoundingClientRect().top;
  } else {
    // when we have no container the whole page scrolls,
    // therefore the top coordinate is 0
    return 0;
  }
};

const findRenderedChild = (
  child: Element | null,
  sibling: "nextElementSibling" | "previousElementSibling",
) => {
  while (child) {
    const rect = child.getBoundingClientRect();
    // A zero-sized element can still have a layout box.
    if (rect.width || rect.height || child.getClientRects().length) {
      return { child, rect };
    }
    child = child[sibling];
  }
  return null;
};

const isAtViewportTop = (
  rect: DOMRect,
  scrollContainer: HTMLElement | null,
) => {
  return (
    Math.ceil(rect.top) >= top(scrollContainer) &&
    Math.floor(rect.top) <= bottom(scrollContainer)
  );
};

const isAtViewportBottom = (
  rect: DOMRect,
  scrollContainer: HTMLElement | null,
) => {
  return (
    Math.ceil(rect.bottom) >= top(scrollContainer) &&
    Math.floor(rect.bottom) <= bottom(scrollContainer)
  );
};

const isWithinViewport = (el: Element, scrollContainer: HTMLElement | null) => {
  const rect = el.getBoundingClientRect();
  return (
    Math.ceil(rect.top) >= top(scrollContainer) &&
    Math.floor(rect.top) <= bottom(scrollContainer)
  );
};

const InfiniteScroll: Hook<
  {
    scrollContainer: HTMLElement | null;
  },
  HTMLElement
> = {
  mounted() {
    this.scrollContainer = findScrollContainer(this.el);
    let scrollBefore = scrollTop(this.scrollContainer);
    let topOverran = false;
    const throttleInterval = 500;
    let pendingOp: (() => void) | null = null;

    const onTopOverrun = this.throttle(
      throttleInterval,
      (topEvent, firstChild) => {
        pendingOp = () => true;
        this.liveSocket.js().push(this.el, topEvent, {
          value: { id: firstChild.id, _overran: true },
          callback: () => {
            pendingOp = null;
          },
        });
      },
    );

    const onFirstChildAtTop = this.throttle(
      throttleInterval,
      (topEvent, firstChild) => {
        pendingOp = () => firstChild.scrollIntoView({ block: "start" });
        this.liveSocket.js().push(this.el, topEvent, {
          value: { id: firstChild.id },
          callback: () => {
            pendingOp = null;
            // make sure that the DOM is patched by waiting for the next tick
            window.requestAnimationFrame(() => {
              if (!isWithinViewport(firstChild, this.scrollContainer)) {
                firstChild.scrollIntoView({ block: "start" });
              }
            });
          },
        });
      },
    );

    const onLastChildAtBottom = this.throttle(
      throttleInterval,
      (bottomEvent, lastChild) => {
        pendingOp = () => lastChild.scrollIntoView({ block: "end" });
        this.liveSocket.js().push(this.el, bottomEvent, {
          value: { id: lastChild.id },
          callback: () => {
            pendingOp = null;
            // make sure that the DOM is patched by waiting for the next tick
            window.requestAnimationFrame(() => {
              if (!isWithinViewport(lastChild, this.scrollContainer)) {
                lastChild.scrollIntoView({ block: "end" });
              }
            });
          },
        });
      },
    );
    this.throttles = [onTopOverrun, onFirstChildAtTop, onLastChildAtBottom];

    this.onScroll = (_e: Event) => {
      const scrollNow = scrollTop(this.scrollContainer);

      if (pendingOp) {
        scrollBefore = scrollNow;
        return pendingOp();
      }

      const rect = this.findOverrunTarget();
      const topEvent = this.el.getAttribute(
        this.liveSocket.binding("viewport-top"),
      );
      const bottomEvent = this.el.getAttribute(
        this.liveSocket.binding("viewport-bottom"),
      );
      const isScrollingUp = scrollNow < scrollBefore;
      const isScrollingDown = scrollNow > scrollBefore;
      const first =
        isScrollingUp && topEvent
          ? findRenderedChild(this.el.firstElementChild, "nextElementSibling")
          : null;
      const last =
        isScrollingDown && bottomEvent
          ? findRenderedChild(
              this.el.lastElementChild,
              "previousElementSibling",
            )
          : null;

      // el overran while scrolling up
      if (first && !topOverran && rect.top >= 0) {
        topOverran = true;
        onTopOverrun(topEvent, first.child);
      } else if (isScrollingDown && topOverran && rect.top <= 0) {
        topOverran = false;
      }

      if (first && isAtViewportTop(first.rect, this.scrollContainer)) {
        onFirstChildAtTop(topEvent, first.child);
      } else if (last && isAtViewportBottom(last.rect, this.scrollContainer)) {
        onLastChildAtBottom(bottomEvent, last.child);
      }
      scrollBefore = scrollNow;
    };

    if (this.scrollContainer) {
      this.scrollContainer.addEventListener("scroll", this.onScroll);
    } else {
      window.addEventListener("scroll", this.onScroll);
    }
  },

  updated() {
    // Check if the scroll container still exists
    // https://github.com/phoenixframework/phoenix_live_view/issues/4169.
    if (this.scrollContainer && !this.scrollContainer.isConnected) {
      this.destroyed!();
      this.mounted!();
    }
  },

  destroyed() {
    this.throttles?.forEach((throttled) => throttled.cancel());
    this.throttles = null;

    if (this.scrollContainer) {
      this.scrollContainer.removeEventListener("scroll", this.onScroll);
    } else {
      window.removeEventListener("scroll", this.onScroll);
    }
  },

  throttle(interval, callback) {
    let lastCallAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const throttled = (...args) => {
      const now = Date.now();
      const remainingTime = interval - (now - lastCallAt);

      if (remainingTime <= 0 || remainingTime > interval) {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        lastCallAt = now;
        callback(...args);
      } else if (timer === null) {
        timer = setTimeout(() => {
          lastCallAt = Date.now();
          timer = null;
          callback(...args);
        }, remainingTime);
      }
    };

    throttled.cancel = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    return throttled;
  },

  findOverrunTarget() {
    let rect;
    const overrunTarget = this.el.getAttribute(
      this.liveSocket.binding(PHX_VIEWPORT_OVERRUN_TARGET),
    );
    if (overrunTarget) {
      const overrunEl = document.getElementById(overrunTarget);
      if (overrunEl) {
        rect = overrunEl.getBoundingClientRect();
      } else {
        throw new Error("did not find element with id " + overrunTarget);
      }
    } else {
      rect = this.el.getBoundingClientRect();
    }
    return rect;
  },
};

const LiveFileUpload: Hook<object, HTMLInputElement> = {
  activeRefs() {
    return this.el.getAttribute(PHX_ACTIVE_ENTRY_REFS);
  },

  preflightedRefs() {
    return this.el.getAttribute(PHX_PREFLIGHTED_REFS);
  },

  errorRefs() {
    return this.el.getAttribute(PHX_ERROR_REFS) || "";
  },

  hasSelectedFiles() {
    return (
      (this.el.files?.length || 0) > 0 ||
      LiveUploader.activeFiles(this.el).length > 0 ||
      this.activeRefs() !== "" ||
      this.errorRefs() !== ""
    );
  },

  maybeRemoveRequired() {
    if (this.hasSelectedFiles()) {
      this.el.removeAttribute("required");
    }
  },

  maybeRemoveDisabled() {
    if (!this.el.hasAttribute("data-phx-user-disabled")) {
      this.el.disabled = false;
    }
  },

  mounted() {
    this.js().ignoreAttributes(this.el, ["value"]);
    this.preflightedWas = this.preflightedRefs();
    this.errorRefsWas = this.errorRefs();
    this.el.addEventListener("input", () => this.maybeRemoveRequired());
    // Clear browser-restored files that are not tracked by LiveView.
    if (this.activeRefs() === "") {
      this.el.value = "";
    }
    this.maybeRemoveRequired();
    this.maybeRemoveDisabled();
  },

  updated() {
    const newPreflights = this.preflightedRefs();
    const newErrorRefs = this.errorRefs();

    if (this.errorRefsWas !== newErrorRefs) {
      this.errorRefsWas = newErrorRefs;
      if (newErrorRefs !== "") {
        this.__view().cancelSubmit(this.el.form, {
          reason: "entry-errors",
          inputs: [this.el],
        });
      }
    }

    if (this.preflightedWas !== newPreflights) {
      this.preflightedWas = newPreflights;
      if (newPreflights === "") {
        this.__view().cancelSubmit(this.el.form, {
          reason: "entries-removed",
          inputs: [this.el],
        });
      }
    }

    if (this.activeRefs() === "") {
      this.el.value = "";
    }
    this.maybeRemoveRequired();
    this.maybeRemoveDisabled();
    this.el.dispatchEvent(new CustomEvent(PHX_LIVE_FILE_UPDATED));
  },

  disconnected() {
    this.el.disabled = true;
  },

  reconnected() {
    this.maybeRemoveDisabled();
  },
};

const LiveImgPreview: Hook<object, HTMLImageElement> = {
  mounted() {
    this.ref = this.el.getAttribute("data-phx-entry-ref");
    this.inputEl = document.getElementById(
      this.el.getAttribute(PHX_UPLOAD_REF)!,
    );
    this.url = LiveUploader.getEntryDataURL(this.inputEl, this.ref);
    this.el.src = this.url;
  },
  destroyed() {
    URL.revokeObjectURL(this.url);
  },
};

const Hooks: Record<string, Hook<any, any>> = {
  LiveFileUpload,
  LiveImgPreview,
  FocusWrap: {
    mounted() {
      this.focusStart = this.el.firstElementChild;
      this.focusEnd = this.el.lastElementChild;
      this.focusStart.addEventListener("focus", (e) => {
        if (!e.relatedTarget || !this.el.contains(e.relatedTarget)) {
          // Handle focus entering from outside (e.g. Tab when body is focused)
          // https://github.com/phoenixframework/phoenix_live_view/issues/3636
          const nextFocus = e.target.nextElementSibling;
          ARIA.attemptFocus(nextFocus) || ARIA.focusFirst(nextFocus);
        } else {
          ARIA.focusLast(this.el);
        }
      });
      this.focusEnd.addEventListener("focus", (e) => {
        if (!e.relatedTarget || !this.el.contains(e.relatedTarget)) {
          // Handle focus entering from outside (e.g. Shift+Tab when body is focused)
          // https://github.com/phoenixframework/phoenix_live_view/issues/3636
          const nextFocus = e.target.previousElementSibling;
          ARIA.attemptFocus(nextFocus) || ARIA.focusLast(nextFocus);
        } else {
          ARIA.focusFirst(this.el);
        }
      });
      // only try to change the focus if it is not already inside
      if (!this.el.contains(document.activeElement)) {
        this.el.addEventListener("phx:show-end", () => this.el.focus());
        if (window.getComputedStyle(this.el).display !== "none") {
          ARIA.focusFirst(this.el);
        }
      }
    },
  },
  InfiniteScroll,
};

export default Hooks;
