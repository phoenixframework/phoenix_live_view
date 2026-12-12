import { Socket } from "phoenix";
import { createHook } from "phoenix_live_view/index";
import LiveSocket from "phoenix_live_view/live_socket";
import DOM from "phoenix_live_view/dom";
import LiveUploader from "phoenix_live_view/live_uploader";
import UploadEntry from "phoenix_live_view/upload_entry";
import View from "phoenix_live_view/view";
import ViewHook, { HooksOptions } from "phoenix_live_view/view_hook";

import { version as liveview_version } from "../../package.json";

import {
  PHX_LOADING_CLASS,
  PHX_ERROR_CLASS,
  PHX_SERVER_ERROR_CLASS,
  PHX_HAS_FOCUSED,
  PHX_LV_DEBUG,
  MAX_CHILD_JOIN_ATTEMPTS,
} from "phoenix_live_view/constants";

import {
  tag,
  simulateJoinedView,
  stubChannel,
  rootContainer,
  liveViewDOM,
  simulateVisibility,
  appendTitle,
  captureDiagnostics,
} from "./test_helpers";

const simulateUsedInput = (input) => {
  DOM.putPrivate(input, PHX_HAS_FOCUSED, true);
};

// debug-level diagnostics are only emitted while debugging is enabled, so
// enable it and capture everything dispatched until stop() is called
const captureDebugDiagnostics = () => {
  const consoleLog = jest.spyOn(console, "log").mockImplementation(() => {});
  window.sessionStorage.setItem(PHX_LV_DEBUG, "true");
  const { diagnostics, stop } = captureDiagnostics();
  return {
    diagnostics,
    stop: () => {
      stop();
      window.sessionStorage.removeItem(PHX_LV_DEBUG);
      consoleLog.mockRestore();
    },
  };
};

describe("View + DOM", function () {
  let liveSocket;

  beforeEach(() => {
    submitBefore = HTMLFormElement.prototype.submit;
    global.Phoenix = { Socket };
    global.document.body.innerHTML = liveViewDOM().outerHTML;
  });

  afterEach(() => {
    liveSocket && liveSocket.destroyAllViews();
    liveSocket = null;
  });

  afterAll(() => {
    global.document.body.innerHTML = "";
  });

  test("onJoin refreshes history from a previous document after reload", () => {
    const initialState = window.history.state;
    const initialHref = window.location.href;
    window.history.replaceState(
      { type: "patch", id: "previous-document", position: 7 },
      "",
    );
    window.sessionStorage.setItem("phx:nav-history-position", "7");

    try {
      liveSocket = new LiveSocket("/live", Socket);
      const view = simulateJoinedView(liveViewDOM(), liveSocket);

      expect(window.history.state).toEqual({
        type: "patch",
        id: view.id,
        position: 7,
      });
      expect(liveSocket.currentHistoryPosition).toBe(7);

      liveSocket.main = view;
      liveSocket.requestDOMUpdate = (callback) => callback();
      const pushLinkPatch = jest
        .spyOn(view, "pushLinkPatch")
        .mockImplementation(() => {});
      const replaceMain = jest.spyOn(liveSocket, "replaceMain");
      const addEventListener = jest
        .spyOn(window, "addEventListener")
        .mockImplementation(() => {});
      let popstate: EventListener;
      try {
        liveSocket.bindNav();
        popstate = addEventListener.mock.calls.find(
          ([name]) => name === "popstate",
        )![1] as EventListener;
      } finally {
        addEventListener.mockRestore();
      }

      const reloadedState = window.history.state;
      liveSocket.reserveHistoryEntry(`${initialHref}?page=two`, "patch");
      // Return to the reloaded entry, as a browser back traversal would.
      window.history.replaceState(reloadedState, "", initialHref);
      popstate!(new PopStateEvent("popstate", { state: reloadedState }));

      expect(pushLinkPatch).toHaveBeenCalled();
      expect(replaceMain).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(initialState, "", initialHref);
      window.sessionStorage.removeItem("phx:nav-history-position");
    }
  });

  test("update", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const updateDiff = {
      s: ["<h2>", "</h2>"],
      fingerprint: 123,
    };

    const view = simulateJoinedView(el, liveSocket);
    view.update(updateDiff, []);

    expect(view.el.firstChild!["tagName"]).toBe("H2");
    expect(view["rendered"]!.get()).toEqual(updateDiff);
  });

  test("applies diffs buffered during a join once the join completes", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM("<div>initial</div>");
    const view = simulateJoinedView(el, liveSocket);

    view.update(
      {
        s: ["<section>", "</section>"],
        0: { s: ["<span>", "</span>"], k: { 0: { 0: "a" }, kc: 1 } },
      },
      [],
    );

    // a diff arrives while the join is still pending
    view["joinPending"] = true;
    view.update({ 0: { k: { 0: { 0: "b" }, kc: 1 } } }, []);
    expect(view["pendingDiffs"].length).toBe(1);
    expect(view.el.innerHTML).toContain("<span>a</span>");

    view["joinPending"] = false;
    view.applyPendingUpdates();

    expect(view["pendingDiffs"]).toEqual([]);
    expect(view.el.innerHTML).toContain("<span>b</span>");
  });

  test("discards diffs buffered against the tree a rejoin replaced", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM("<div>initial</div>");
    const view = simulateJoinedView(el, liveSocket);

    // the tree the server computed the next diff against: a keyed comprehension
    // nested two levels down
    view.update(
      {
        s: ["<section>", "</section>"],
        0: {
          s: ["<div>", "</div>"],
          0: {
            s: ["<span>", "</span>"],
            k: { 0: { 0: "a" }, 1: { 0: "b" }, 2: { 0: "c" }, kc: 3 },
          },
        },
      },
      [],
    );

    // a broadcast arrives while the join is pending and is buffered: a new entry
    // at the top, so every other entry moves down one
    view["joinPending"] = true;
    view.update(
      {
        0: { 0: { k: { 0: { 0: "new" }, 1: 0, 2: 1, 3: 2, kc: 4, km: true } } },
      },
      [],
    );
    expect(view["pendingDiffs"].length).toBe(1);

    // the view rejoins before that diff is applied. The new LiveView renders a
    // plain nested struct where the previous one rendered the comprehension, so
    // merging the buffered diff into it would walk into a subtree that has no
    // keyed entries at all.
    view.onJoin({
      rendered: {
        s: ["<section>", "</section>"],
        0: { s: ["<div>", "</div>"], 0: { s: ["<b>", "</b>"], 0: "hello" } },
      },
      liveview_version,
    });

    expect(view["pendingDiffs"]).toEqual([]);
    expect(view.el.innerHTML).toContain("<b>hello</b>");
    expect(view.el.innerHTML).not.toContain("new");
  });

  describe("a diff the tree is out of step with", () => {
    const outOfStepView = (initial) => {
      liveSocket = new LiveSocket("/live", Socket);
      const view = simulateJoinedView(liveViewDOM(), liveSocket);
      view.update(initial, []);
      const rejoin = jest.fn();
      view["channel"]["rejoin"] = rejoin;
      return { view, rejoin };
    };

    let consoleError;
    beforeEach(() => {
      consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => consoleError.mockRestore());

    // The server sent `{0: {s: ["<b>", "</b>"], 0: "a"}}` next, and believes the
    // client has those statics; the client never saw that diff.
    const missedStatics = () => ({ s: ["<div>", "</div>"], 0: "plain" });
    const usesMissedStatics = () => ({ 0: { 0: "b" } });

    test("rejoins instead of throwing, and says why", () => {
      const { view, rejoin } = outOfStepView(missedStatics());
      const { diagnostics, stop } = captureDiagnostics();

      expect(() => view.update(usesMissedStatics(), [])).not.toThrow();
      stop();

      expect(rejoin).toHaveBeenCalledTimes(1);
      expect(diagnostics).toEqual([
        expect.objectContaining({
          code: "render.out-of-step",
          level: "error",
          viewId: view.id,
        }),
      ]);
    });

    test("holds later diffs until the rejoin replaces the tree", () => {
      const { view, rejoin } = outOfStepView(missedStatics());
      view.update(usesMissedStatics(), []);

      expect(() => view.update({ 0: { 0: "c" } }, [])).not.toThrow();
      expect(rejoin).toHaveBeenCalledTimes(1);
      expect(view["pendingDiffs"].length).toBe(1);

      view.onJoin({
        rendered: { s: ["<div>", "</div>"], 0: { s: ["<b>", "</b>"], 0: "d" } },
        liveview_version,
      });

      expect(view["pendingDiffs"]).toEqual([]);
      expect(view.el.innerHTML).toContain("<b>d</b>");

      view.update({ 0: { 0: "e" } }, []);
      expect(view.el.innerHTML).toContain("<b>e</b>");
    });

    test("rejoins on a component-only diff", () => {
      const { view, rejoin } = outOfStepView({
        s: ["<div>", "</div>"],
        0: 1,
        c: { 1: { s: ["<p>", "</p>"], 0: "plain", r: 1 } },
      });

      expect(() =>
        view.update({ c: { 1: { 0: { 0: "b" } } } }, []),
      ).not.toThrow();
      expect(rejoin).toHaveBeenCalledTimes(1);
    });

    test("rejoins when a stream entry uses statics it never got", () => {
      const { view, rejoin } = outOfStepView({
        s: ["<ul>", "</ul>"],
        0: {
          s: ["<li>", "</li>"],
          k: { 0: { 0: "first" }, kc: 1 },
          stream: ["rows", [], [], false],
        },
      });

      expect(() =>
        view.update(
          {
            0: {
              k: { 0: { 0: { 0: "x" } }, kc: 1 },
              stream: ["rows", [], [], false],
            },
          },
          [],
        ),
      ).not.toThrow();
      expect(rejoin).toHaveBeenCalledTimes(1);
    });
  });

  test("applyDiff with empty title uses default if present", async () => {
    appendTitle({}, "Foo");

    const titleEl = document.querySelector("title")!;
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const updateDiff = {
      s: ["<h2>", "</h2>"],
      fingerprint: 123,
      t: "",
    };

    const view = simulateJoinedView(el, liveSocket);
    view.applyDiff("mount", updateDiff, ({ diff, events }) =>
      view.update(diff, events),
    );

    expect(view.el.firstChild!["tagName"]).toBe("H2");
    expect(view["rendered"]!.get()).toEqual(updateDiff);

    await new Promise(requestAnimationFrame);
    expect(document.title).toBe("Foo");
    titleEl.setAttribute("data-default", "DEFAULT");
    view.applyDiff("mount", updateDiff, ({ diff, events }) =>
      view.update(diff, events),
    );
    await new Promise(requestAnimationFrame);
    expect(document.title).toBe("DEFAULT");
  });

  test("applyDiff with empty title does not use default for non-main views", async () => {
    appendTitle({}, "Foo");

    const titleEl = document.querySelector("title")!;
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const updateDiff = {
      s: ["<h2>", "</h2>"],
      fingerprint: 123,
      t: "",
    };

    const view = simulateJoinedView(el, liveSocket);
    view.el.removeAttribute("data-phx-main");
    view.applyDiff("mount", updateDiff, ({ diff, events }) =>
      view.update(diff, events),
    );

    expect(view.el.firstChild!["tagName"]).toBe("H2");
    expect(view["rendered"]!.get()).toEqual(updateDiff);

    await new Promise(requestAnimationFrame);
    expect(document.title).toBe("Foo");
    titleEl.setAttribute("data-default", "DEFAULT");
    view.applyDiff("mount", updateDiff, ({ diff, events }) =>
      view.update(diff, events),
    );
    await new Promise(requestAnimationFrame);
    expect(document.title).toBe("Foo");
  });

  test("pushWithReply", function () {
    expect.assertions(1);

    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();

    const view = simulateJoinedView(el, liveSocket);
    const channelStub = {
      leave() {
        return {
          receive(_status, _cb) {
            return this;
          },
        };
      },
      push(_evt, payload, _timeout) {
        expect(payload.value).toBe("increment=1");
        return {
          receive() {
            return this;
          },
        };
      },
    };
    (view["channel"] as unknown) = channelStub;

    view.pushWithReply(
      null,
      { target: el.querySelector("form") },
      { value: "increment=1" },
    );
  });

  test("pushWithReply with update", function () {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();

    const view = simulateJoinedView(el, liveSocket);
    const channelStub = {
      leave() {
        return {
          receive(_status, _cb) {
            return this;
          },
        };
      },
      push(_evt, payload, _timeout) {
        expect(payload.value).toBe("increment=1");
        return {
          receive(_status, cb) {
            const diff = {
              s: ["<h2>", "</h2>"],
              fingerprint: 123,
            };
            cb(diff);
            return this;
          },
        };
      },
    };
    (view["channel"] as unknown) = channelStub;

    view.pushWithReply(
      null,
      { target: el.querySelector("form") },
      { value: "increment=1" },
    );

    expect(view.el.querySelector("form")).toBeTruthy();
  });

  test("pushWithReply stops page loading when a push errors", async function () {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);
    const events: string[] = [];
    const pageLoadingListener = (event: Event) => events.push(event.type);
    window.addEventListener("phx:page-loading-start", pageLoadingListener);
    window.addEventListener("phx:page-loading-stop", pageLoadingListener);

    const push = {
      receives: [] as [string, (reason: { reason: string }) => void][],
      receive(status: string, callback: (reason: { reason: string }) => void) {
        this.receives.push([status, callback]);
        return this;
      },
    };
    (view["channel"] as any).push = () => push;

    const result = view.pushWithReply(
      () => [null, [el], { page_loading: true }],
      "event",
      { event: "save" },
    );
    push.receives.find(([status]) => status === "error")![1]({
      reason: "invalid",
    });

    await expect(result).resolves.toMatchObject({ type: "error" });
    expect(events).toEqual(["phx:page-loading-start", "phx:page-loading-stop"]);

    window.removeEventListener("phx:page-loading-start", pageLoadingListener);
    window.removeEventListener("phx:page-loading-stop", pageLoadingListener);
  });

  test("pushWithReply stops page loading when a push times out", async function () {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);
    const events: string[] = [];
    const pageLoadingListener = (event: Event) => events.push(event.type);
    window.addEventListener("phx:page-loading-start", pageLoadingListener);
    window.addEventListener("phx:page-loading-stop", pageLoadingListener);
    const reloadWithJitter = jest
      .spyOn(liveSocket, "reloadWithJitter")
      .mockImplementation(() => {});

    const push = {
      receives: [] as [string, () => void][],
      receive(status: string, callback: () => void) {
        this.receives.push([status, callback]);
        return this;
      },
    };
    (view["channel"] as any).push = () => push;

    const result = view.pushWithReply(
      () => [null, [el], { page_loading: true }],
      "event",
      { event: "save" },
    );
    push.receives.find(([status]) => status === "timeout")![1]();

    await expect(result).resolves.toMatchObject({ type: "error" });
    expect(events).toEqual(["phx:page-loading-start", "phx:page-loading-stop"]);
    expect(reloadWithJitter).toHaveBeenCalledWith(view, expect.any(Function));

    window.removeEventListener("phx:page-loading-start", pageLoadingListener);
    window.removeEventListener("phx:page-loading-stop", pageLoadingListener);
  });

  test("pushEvent", function () {
    expect.assertions(3);

    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const input = el.querySelector("input");

    const view = simulateJoinedView(el, liveSocket);
    const channelStub = {
      leave() {
        return {
          receive(_status, _cb) {
            return this;
          },
        };
      },
      push(_evt, payload, _timeout) {
        expect(payload.type).toBe("keyup");
        expect(payload.event).toBeDefined();
        expect(payload.value).toEqual({ value: "1" });
        return {
          receive() {
            return this;
          },
        };
      },
    };
    (view["channel"] as unknown) = channelStub;

    view.pushEvent("keyup", input, el, "click", {});
  });

  test("pushEvent as checkbox not checked", function () {
    expect.assertions(1);

    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const input = el.querySelector('input[type="checkbox"]');

    const view = simulateJoinedView(el, liveSocket);
    const channelStub = {
      leave() {
        return {
          receive(_status, _cb) {
            return this;
          },
        };
      },
      push(_evt, payload, _timeout) {
        expect(payload.value).toEqual({});
        return {
          receive() {
            return this;
          },
        };
      },
    };
    (view["channel"] as unknown) = channelStub;

    view.pushEvent("click", input, el, "toggle_me", {});
  });

  test("pushEvent as checkbox when checked", function () {
    expect.assertions(1);

    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const input: HTMLInputElement = el.querySelector('input[type="checkbox"]')!;
    const view = simulateJoinedView(el, liveSocket);

    input.checked = true;

    const channelStub = {
      leave() {
        return {
          receive(_status, _cb) {
            return this;
          },
        };
      },
      push(_evt, payload, _timeout) {
        expect(payload.value).toEqual({ value: "on" });
        return {
          receive() {
            return this;
          },
        };
      },
    };
    (view["channel"] as unknown) = channelStub;

    view.pushEvent("click", input, el, "toggle_me", {});
  });

  test("pushEvent as checkbox with value", function () {
    expect.assertions(1);

    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const input: HTMLInputElement = el.querySelector('input[type="checkbox"]')!;
    const view = simulateJoinedView(el, liveSocket);

    input.value = "1";
    input.checked = true;

    const channelStub = {
      leave() {
        return {
          receive(_status, _cb) {
            return this;
          },
        };
      },
      push(_evt, payload, _timeout) {
        expect(payload.value).toEqual({ value: "1" });
        return {
          receive() {
            return this;
          },
        };
      },
    };
    (view["channel"] as unknown) = channelStub;

    view.pushEvent("click", input, el, "toggle_me", {});
  });

  test("pushInput", function () {
    expect.assertions(4);

    const liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const input = el.querySelector("input")!;
    simulateUsedInput(input);
    const view = simulateJoinedView(el, liveSocket);
    const channelStub = {
      leave() {
        return {
          receive(_status, _cb) {
            return this;
          },
        };
      },
      push(_evt, payload, _timeout) {
        expect(payload.type).toBe("form");
        expect(payload.event).toBeDefined();
        expect(payload.value).toBe("increment=1&_unused_note=&note=2");
        expect(payload.meta).toEqual({ _target: "increment" });
        return {
          receive() {
            return this;
          },
        };
      },
    };
    (view["channel"] as unknown) = channelStub;

    view.pushInput(input, el, null, "validate", { _target: input.name });
  });

  test("pushInput with with phx-value and JS command value", function () {
    expect.assertions(4);

    const liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM(`
      <form id="my-form" phx-value-attribute_value="attribute">
        <label for="plus">Plus</label>
        <input id="plus" value="1" name="increment" />
        <textarea id="note" name="note">2</textarea>
        <input type="checkbox" phx-click="toggle_me" />
        <button phx-click="inc_temperature">Inc Temperature</button>
      </form>
    `);
    const input = el.querySelector("input")!;
    simulateUsedInput(input);
    const view = simulateJoinedView(el, liveSocket);
    const channelStub = {
      push(_evt, payload, _timeout) {
        expect(payload.type).toBe("form");
        expect(payload.event).toBeDefined();
        expect(payload.value).toBe("increment=1&_unused_note=&note=2");
        expect(payload.meta).toEqual({
          _target: "increment",
          attribute_value: "attribute",
          nested: {
            command_value: "command",
            array: [1, 2],
          },
        });
        return {
          receive() {
            return this;
          },
        };
      },
    };
    (view["channel"] as unknown) = channelStub;
    const optValue = { nested: { command_value: "command", array: [1, 2] } };
    view.pushInput(input, el, null, "validate", {
      _target: input.name,
      value: optValue,
    });
  });

  test("pushInput with nameless input", function () {
    expect.assertions(4);

    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const input = el.querySelector("input")!;
    input.removeAttribute("name");
    simulateUsedInput(input);
    const view = simulateJoinedView(el, liveSocket);
    const channelStub = {
      leave() {
        return {
          receive(_status, _cb) {
            return this;
          },
        };
      },
      push(_evt, payload, _timeout) {
        expect(payload.type).toBe("form");
        expect(payload.event).toBeDefined();
        expect(payload.value).toBe("_unused_note=&note=2");
        expect(payload.meta).toEqual({ _target: "undefined" });
        return {
          receive() {
            return this;
          },
        };
      },
    };
    (view["channel"] as unknown) = channelStub;

    view.pushInput(input, el, null, "validate", { _target: input.name });
  });

  test("getFormsForRecovery", function () {
    let view, html;
    liveSocket = new LiveSocket("/live", Socket);

    html = '<form id="my-form" phx-change="cg"><input name="foo"></form>';
    view = new View(liveViewDOM(html), liveSocket, null, null, null);
    expect(view.joinCount).toBe(0);
    expect(Object.keys(view.getFormsForRecovery()).length).toBe(0);

    view.joinCount++;
    expect(Object.keys(view.getFormsForRecovery()).length).toBe(1);

    view.joinCount++;
    expect(Object.keys(view.getFormsForRecovery()).length).toBe(1);

    html =
      '<form phx-change="cg" phx-auto-recover="ignore"><input name="foo"></form>';
    view = new View(liveViewDOM(html), liveSocket, null, null, null);
    view.joinCount = 2;
    expect(Object.keys(view.getFormsForRecovery()).length).toBe(0);

    html = '<form><input name="foo"></form>';
    view = new View(liveViewDOM(html), liveSocket, null, null, null);
    view.joinCount = 2;
    expect(Object.keys(view.getFormsForRecovery()).length).toBe(0);

    html = '<form phx-change="cg"></form>';
    view = new View(liveViewDOM(html), liveSocket, null, null, null);
    view.joinCount = 2;
    expect(Object.keys(view.getFormsForRecovery()).length).toBe(0);

    html =
      '<form id=\'my-form\' phx-change=\'[["push",{"event":"update","target":1}]]\'><input name="foo" /></form>';
    view = new View(liveViewDOM(html), liveSocket, null, null, null);
    view.joinCount = 1;
    const newForms = view.getFormsForRecovery();
    expect(Object.keys(newForms).length).toBe(1);
    expect(newForms["my-form"].getAttribute("phx-change")).toBe(
      '[["push",{"event":"update","target":1}]]',
    );
  });

  test("maybeRecoverForms completes when the join HTML has no element", function () {
    liveSocket = new LiveSocket("/live", Socket);
    const view = new View(liveViewDOM(), liveSocket, null, null, null);
    const callback = jest.fn();

    view.maybeRecoverForms("", callback);

    expect(callback).toHaveBeenCalledTimes(1);
  });

  test("maybeRecoverForms waits for every form when the last form finishes first", function () {
    liveSocket = new LiveSocket("/live", Socket);
    const forms =
      '<form id="first" phx-change="validate"><input name="first"></form>' +
      '<form id="second" phx-change="validate"><input name="second"></form>';
    const view = new View(liveViewDOM(forms), liveSocket, null, null, null);
    view["joinCount"] = 1;
    view["formsForRecovery"] = view.getFormsForRecovery();

    let finishFirst: () => void = () => {};
    jest
      .spyOn(view, "pushFormRecovery")
      .mockImplementation((_oldForm, newForm, _templateDom, done) => {
        if (newForm.id === "first") {
          finishFirst = done;
        } else {
          done();
        }
      });
    const callback = jest.fn();

    view.maybeRecoverForms(liveViewDOM(forms).outerHTML, callback);

    expect(callback).not.toHaveBeenCalled();
    expect(view["pendingForms"].has("first")).toBe(true);
    finishFirst();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(view["pendingForms"].size).toBe(0);
  });

  test("maybeRecoverForms does not parse the HTML without forms to recover", function () {
    liveSocket = new LiveSocket("/live", Socket);
    const html = liveViewDOM().outerHTML;
    const view = new View(liveViewDOM(), liveSocket, null, null, null);
    const createElement = jest.spyOn(document, "createElement");
    const callback = jest.fn();

    view.maybeRecoverForms(html, callback);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(createElement).not.toHaveBeenCalled();
    createElement.mockRestore();
  });

  test("maybeRecoverForms recovers a form with the id __proto__", function () {
    liveSocket = new LiveSocket("/live", Socket);
    const form =
      '<form id="__proto__" phx-change="validate"><input name="foo"></form>';
    const view = new View(liveViewDOM(form), liveSocket, null, null, null);
    view["joinCount"] = 1;
    view["formsForRecovery"] = view.getFormsForRecovery();
    const pushFormRecovery = jest
      .spyOn(view, "pushFormRecovery")
      .mockImplementation((_oldForm, _newForm, _templateDom, done) => done());
    const callback = jest.fn();

    view.maybeRecoverForms(liveViewDOM(form).outerHTML, callback);

    expect(pushFormRecovery).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  test("parses the HTML only once on a first join without child LiveViews", function () {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = new View(el, liveSocket, null, null, null);
    stubChannel(view);
    liveSocket.roots[view.id] = view;
    const createElement = jest.spyOn(document, "createElement");

    view.onJoin({ rendered: { s: [el.innerHTML] }, liveview_version });

    const templates = createElement.mock.calls.filter(
      ([tagName]) => tagName === "template",
    );
    expect(templates.length).toBe(1);
    expect(view.isJoinPending()).toBe(false);
    createElement.mockRestore();
  });

  test("joins child LiveViews found in the HTML of a first join", function () {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = new View(el, liveSocket, null, null, null);
    stubChannel(view);
    liveSocket.roots[view.id] = view;
    const childHTML = `<div id="child" data-phx-session="abc456" data-phx-parent-id="${view.id}"></div>`;

    view.onJoin({ rendered: { s: [childHTML] }, liveview_version });

    expect(view.getChildById("child")).toBeDefined();
    expect(view.isJoinPending()).toBe(true);
  });

  describe("submitForm", function () {
    test("submits payload", function () {
      expect.assertions(3);

      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM();
      const form = el.querySelector("form");

      const view = simulateJoinedView(el, liveSocket);
      const channelStub = {
        push(_evt, payload, _timeout) {
          expect(payload.type).toBe("form");
          expect(payload.event).toBeDefined();
          expect(payload.value).toBe("increment=1&note=2");
          return {
            receive() {
              return this;
            },
          };
        },
      };
      (view["channel"] as unknown) = channelStub;
      view.submitForm(form, form, "submit", null, { target: form });
    });

    test("payload includes phx-value and JS command value", function () {
      expect.assertions(4);

      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM(`
        <form id="my-form" phx-value-attribute_value="attribute">
          <label for="plus">Plus</label>
          <input id="plus" value="1" name="increment" />
          <textarea id="note" name="note">2</textarea>
          <input type="checkbox" phx-click="toggle_me" />
          <button phx-click="inc_temperature">Inc Temperature</button>
        </form>
      `);
      const form = el.querySelector("form");

      const view = simulateJoinedView(el, liveSocket);
      const channelStub = {
        push(_evt, payload, _timeout) {
          expect(payload.type).toBe("form");
          expect(payload.event).toBeDefined();
          expect(payload.value).toBe("increment=1&note=2");
          expect(payload.meta).toEqual({
            attribute_value: "attribute",
            nested: {
              command_value: "command",
              array: [1, 2],
            },
          });
          return {
            receive() {
              return this;
            },
          };
        },
      };
      (view["channel"] as unknown) = channelStub;
      const opts = {
        value: { nested: { command_value: "command", array: [1, 2] } },
      };
      view.submitForm(form, form, "submit", undefined, opts);
    });

    test("payload includes submitter when name is provided", function () {
      const btn = document.createElement("button");
      btn.setAttribute("type", "submit");
      btn.setAttribute("name", "btnName");
      btn.setAttribute("value", "btnValue");
      submitWithButton(btn, "increment=1&note=2&btnName=btnValue");
    });

    test("payload includes submitter when name is provided (submitter outside form)", function () {
      const btn = document.createElement("button");
      btn.setAttribute("form", "my-form");
      btn.setAttribute("type", "submit");
      btn.setAttribute("name", "btnName");
      btn.setAttribute("value", "btnValue");
      submitWithButton(
        btn,
        "increment=1&note=2&btnName=btnValue",
        document.body,
      );
    });

    test("payload does not include submitter when name is not provided", function () {
      const btn = document.createElement("button");
      btn.setAttribute("type", "submit");
      btn.setAttribute("value", "btnValue");
      submitWithButton(btn, "increment=1&note=2");
    });

    function submitWithButton(
      btn,
      queryString,
      appendTo?: HTMLElement,
      opts = {},
    ) {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM();
      const form = el.querySelector("form")!;
      if (appendTo) {
        appendTo.appendChild(btn);
      } else {
        form.appendChild(btn);
      }

      const view = simulateJoinedView(el, liveSocket);
      const channelStub = {
        push(_evt, payload, _timeout) {
          expect(payload.type).toBe("form");
          expect(payload.event).toBeDefined();
          expect(payload.value).toBe(queryString);
          return {
            receive() {
              return this;
            },
          };
        },
      };

      (view["channel"] as unknown) = channelStub;
      view.submitForm(form, form, "submit", btn, opts);
    }

    test("disables elements after submission", function () {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM();
      const form = el.querySelector("form")!;

      const view = simulateJoinedView(el, liveSocket);
      stubChannel(view);

      view.submitForm(form, form, "submit", null, { target: form });
      expect(DOM.private(form, "phx-has-submitted")).toBeTruthy();
      Array.from(form.elements).forEach((input) => {
        expect(DOM.private(input, "phx-has-submitted")).toBeTruthy();
      });
      expect(form.classList.contains("phx-submit-loading")).toBeTruthy();
      expect(form.querySelector("button")!.dataset.phxDisabled).toBeTruthy();
      expect(form.querySelector("input")!.dataset.phxReadonly).toBeTruthy();
      expect(form.querySelector("textarea")!.dataset.phxReadonly).toBeTruthy();
    });

    test("disables elements outside form", function () {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM(`
      <form id="my-form">
      </form>
      <label for="plus">Plus</label>
      <input id="plus" value="1" name="increment" form="my-form"/>
      <textarea id="note" name="note" form="my-form">2</textarea>
      <input type="checkbox" phx-click="toggle_me" form="my-form"/>
      <button phx-click="inc_temperature" form="my-form">Inc Temperature</button>
      `);
      const form = el.querySelector("form")!;

      const view = simulateJoinedView(el, liveSocket);
      stubChannel(view);

      view.submitForm(form, form, "submit", null, { target: form });
      expect(DOM.private(form, "phx-has-submitted")).toBeTruthy();
      expect(form.classList.contains("phx-submit-loading")).toBeTruthy();
      expect(el.querySelector("button")!.dataset.phxDisabled).toBeTruthy();
      expect(el.querySelector("input")!.dataset.phxReadonly).toBeTruthy();
      expect(el.querySelector("textarea")!.dataset.phxReadonly).toBeTruthy();
    });

    test("disables elements", function () {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM(`
      <button phx-click="inc" phx-disable-with>+</button>
      `);
      const button = el.querySelector("button")!;

      const view = simulateJoinedView(el, liveSocket);
      stubChannel(view);

      expect(button.disabled).toEqual(false);
      view.pushEvent("click", button, el, "inc", {});
      expect(button.disabled).toEqual(true);
    });

    test("logs a diagnostic when invalid entries block a submit", () => {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM(`
      <form id="upload-form" phx-submit="save">
        <input type="file" name="avatar" id="uploads0" data-phx-upload-ref="0"
          data-phx-active-refs="0" data-phx-done-refs="" data-phx-error-refs="0"
          data-phx-preflighted-refs="" data-phx-update="ignore">
      </form>
      `);
      const view = simulateJoinedView(el, liveSocket);
      const form = view.el.querySelector("form")!;
      const push = jest.spyOn(view, "pushWithReply");
      const { diagnostics, stop } = captureDebugDiagnostics();
      try {
        view.pushFormSubmit(form, null, "save", null, {}, () => {});
      } finally {
        stop();
      }
      expect(push).not.toHaveBeenCalled();
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          level: "debug",
          code: "upload.submit-blocked",
          message: "save not sent (entry-errors): avatar",
          viewId: view.id,
          metadata: expect.objectContaining({
            event: "save",
            reason: "entry-errors",
            uploads: ["avatar"],
            scheduled: false,
          }),
        }),
      );
    });

    test("logs a diagnostic when the preflight rejects the entries of a submit", async () => {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM(`
      <form id="upload-form" phx-submit="save">
        <input type="file" name="avatar" id="uploads0" data-phx-upload-ref="0"
          data-phx-active-refs="" data-phx-done-refs="" data-phx-preflighted-refs="">
        <button id="submit" type="submit">Save</button>
      </form>
      `);
      const view = simulateJoinedView(el, liveSocket);
      const form = view.el.querySelector("form")!;
      const button = form.querySelector("button")!;
      const input = form.querySelector("input")!;
      LiveUploader.trackFiles(input, [new File(["first"], "first.txt")]);
      input.setAttribute(
        "data-phx-active-refs",
        LiveUploader.activeFiles(input)
          .map((file) => LiveUploader.genFileRef(file))
          .join(","),
      );
      // this is how an :external presign failure is reported by the server
      const push = jest
        .spyOn(view, "pushWithReply")
        .mockImplementation((_ref, event, payload) => {
          expect(event).toBe("allow_upload");
          return Promise.resolve({
            type: "ok",
            resp: {
              ref: "0",
              error: [[payload.entries[0].ref, { reason: "presign failed" }]],
            },
          } as any);
        });
      const onReply = jest.fn();
      const { diagnostics, stop } = captureDebugDiagnostics();
      try {
        view.pushFormSubmit(form, form, "save", button, {}, onReply);
        expect(form.classList.contains("phx-submit-loading")).toBe(true);
        await Promise.resolve();
      } finally {
        stop();
      }
      expect(push).toHaveBeenCalledTimes(1);
      expect(onReply).not.toHaveBeenCalled();
      expect(form.classList.contains("phx-submit-loading")).toBe(false);
      expect(button.disabled).toBe(false);
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          code: "upload.submit-blocked",
          message: "save not sent (preflight-rejected): avatar",
          metadata: expect.objectContaining({
            reason: "preflight-rejected",
            uploads: ["avatar"],
          }),
        }),
      );
    });

    test("does not log a blocked submit when a change-triggered auto upload fails its preflight", async () => {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM(`
      <form id="upload-form" phx-change="validate" phx-submit="save">
        <input type="file" name="avatar" id="uploads0" data-phx-upload-ref="0"
          data-phx-active-refs="" data-phx-done-refs="" data-phx-preflighted-refs=""
          data-phx-auto-upload="">
      </form>
      `);
      const view = simulateJoinedView(el, liveSocket);
      const form = view.el.querySelector("form")!;
      const input = form.querySelector("input")!;
      LiveUploader.trackFiles(input, [new File(["first"], "first.txt")]);
      input.setAttribute(
        "data-phx-active-refs",
        LiveUploader.activeFiles(input)
          .map((file) => LiveUploader.genFileRef(file))
          .join(","),
      );
      const pushes: string[] = [];
      jest
        .spyOn(view, "pushWithReply")
        .mockImplementation((_ref, event, payload) => {
          pushes.push(event);
          if (event === "event") {
            return Promise.resolve({ type: "ok", resp: {} } as any);
          }
          return Promise.resolve({
            type: "ok",
            resp: {
              ref: "0",
              error: [[payload.entries[0].ref, { reason: "presign failed" }]],
            },
          } as any);
        });
      const { diagnostics, stop } = captureDebugDiagnostics();
      try {
        view.pushInput(input, form, null, "validate", { _target: input.name });
        await Promise.resolve();
        await Promise.resolve();
      } finally {
        stop();
      }
      expect(pushes).toEqual(["event", "allow_upload"]);
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ code: "upload.preflight-rejected" }),
      );
      expect(diagnostics).not.toContainEqual(
        expect.objectContaining({ code: "upload.submit-blocked" }),
      );
    });

    test("logs a diagnostic when a failed upload cancels a scheduled submit", () => {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM(`
      <form id="upload-form" phx-submit="save">
        <input type="file" name="avatar" id="uploads0" data-phx-upload-ref="0"
          data-phx-active-refs="0" data-phx-done-refs="" data-phx-preflighted-refs="0">
        <button id="submit" type="submit">Save</button>
      </form>
      `);
      const view = simulateJoinedView(el, liveSocket);
      const form = view.el.querySelector("form")!;
      const button = form.querySelector("button")!;
      const input = form.querySelector("input")!;
      const push = jest.spyOn(view, "pushWithReply");
      const { diagnostics, stop } = captureDebugDiagnostics();
      const blocked = () =>
        diagnostics.filter((d) => d.code === "upload.submit-blocked");
      try {
        // the upload is still in progress, so the submit is scheduled
        view.pushFormSubmit(form, form, "save", button, {}, () => {});
        expect(view.getScheduledSubmit(form)).toBeTruthy();
        expect(button.disabled).toBe(true);
        // dequeuing the scheduled submit to send it is not a block
        view.triggerAwaitingSubmit(form);
        expect(blocked()).toEqual([]);
        expect(view.getScheduledSubmit(form)).toBeTruthy();
        // the upload fails, as reported by EntryUploader.error
        view.cancelSubmit(form, {
          reason: "upload-failed",
          inputs: [input],
        });
      } finally {
        stop();
      }
      expect(view.getScheduledSubmit(form)).toBeUndefined();
      expect(push).not.toHaveBeenCalled();
      expect(form.classList.contains("phx-submit-loading")).toBe(false);
      expect(button.disabled).toBe(false);
      expect(blocked()).toEqual([
        expect.objectContaining({
          code: "upload.submit-blocked",
          message: "scheduled save not sent (upload-failed): avatar",
          metadata: expect.objectContaining({
            event: "save",
            reason: "upload-failed",
            uploads: ["avatar"],
            scheduled: true,
          }),
        }),
      ]);
    });

    test("reports a rejected preflight once the uploads of the other inputs are done", async () => {
      const entries: UploadEntry[] = [];
      const liveSocket = new LiveSocket("/live", Socket, {
        uploaders: { Test: (uploads) => entries.push(...uploads) },
      });
      const el = liveViewDOM(`
      <form id="upload-form" phx-submit="save">
        <input id="upload-0" type="file" name="files-0" data-phx-upload-ref="upload-ref-0"
          data-phx-active-refs="" data-phx-preflighted-refs="" data-phx-done-refs="">
        <input id="upload-1" type="file" name="files-1" data-phx-upload-ref="upload-ref-1"
          data-phx-active-refs="" data-phx-preflighted-refs="" data-phx-done-refs="">
        <button id="submit" type="submit">Save</button>
      </form>
      `);
      const view = simulateJoinedView(el, liveSocket);
      const form = view.el.querySelector("form")!;
      const button = form.querySelector("button")!;
      form.querySelectorAll("input").forEach((input, i) => {
        LiveUploader.trackFiles(input, [
          new File([`file ${i}`], `file-${i}.txt`),
        ]);
        input.setAttribute(
          "data-phx-active-refs",
          LiveUploader.activeFiles(input)
            .map((file) => LiveUploader.genFileRef(file))
            .join(","),
        );
      });
      // the first input's preflight is rejected, the second one is accepted
      jest
        .spyOn(view, "pushWithReply")
        .mockImplementation((_ref, _event, payload) => {
          if (payload.ref === "upload-ref-0") {
            return Promise.resolve({
              type: "ok",
              resp: {
                ref: payload.ref,
                error: [[payload.entries[0].ref, "too_large"]],
              },
            } as any);
          }
          return Promise.resolve({
            type: "ok",
            resp: {
              entries: Object.fromEntries(
                payload.entries.map((entry) => [
                  entry.ref,
                  { uploader: "Test" },
                ]),
              ),
            },
          } as any);
        });
      // reply to the progress push right away so the entry can complete
      jest
        .spyOn(view, "pushFileProgress")
        .mockImplementation((_el, _ref, _progress, onReply) => {
          onReply?.();
        });
      const onReply = jest.fn();
      const { diagnostics, stop } = captureDebugDiagnostics();
      try {
        view.pushFormSubmit(form, form, "save", button, {}, onReply);
        await Promise.resolve();
        expect(entries).toHaveLength(1);
        // the form stays locked while the accepted upload is still running
        expect(form.classList.contains("phx-submit-loading")).toBe(true);
        entries[0].progress(100);
      } finally {
        stop();
      }
      expect(view["activeUploaders"].size).toBe(0);
      expect(onReply).not.toHaveBeenCalled();
      expect(form.classList.contains("phx-submit-loading")).toBe(false);
      expect(button.disabled).toBe(false);
      expect(
        diagnostics.filter((d) => d.code === "upload.submit-blocked"),
      ).toEqual([
        expect.objectContaining({
          message: "save not sent (preflight-rejected): files-0",
          metadata: expect.objectContaining({
            reason: "preflight-rejected",
            uploads: ["files-0"],
          }),
        }),
      ]);
    });

    test("logs a diagnostic and releases the form when the preflight push fails", async () => {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM(`
      <form id="upload-form" phx-submit="save">
        <input type="file" name="avatar" id="uploads0" data-phx-upload-ref="0"
          data-phx-active-refs="" data-phx-done-refs="" data-phx-preflighted-refs="">
        <button id="submit" type="submit">Save</button>
      </form>
      `);
      const view = simulateJoinedView(el, liveSocket);
      const form = view.el.querySelector("form")!;
      const button = form.querySelector("button")!;
      const input = form.querySelector("input")!;
      LiveUploader.trackFiles(input, [new File(["first"], "first.txt")]);
      input.setAttribute(
        "data-phx-active-refs",
        LiveUploader.activeFiles(input)
          .map((file) => LiveUploader.genFileRef(file))
          .join(","),
      );
      jest.spyOn(view, "pushWithReply").mockImplementation(() =>
        Promise.resolve({
          type: "error",
          error: "push timeout",
          context: { attribution: "network" },
        } as any),
      );
      const consoleError = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const onReply = jest.fn();
      const { diagnostics, stop } = captureDebugDiagnostics();
      try {
        view.pushFormSubmit(form, form, "save", button, {}, onReply);
        expect(LiveUploader.inputsAwaitingPreflight(form)).toEqual([]);
        await Promise.resolve();
      } finally {
        stop();
        consoleError.mockRestore();
      }
      expect(onReply).not.toHaveBeenCalled();
      expect(form.classList.contains("phx-submit-loading")).toBe(false);
      expect(button.disabled).toBe(false);
      // the entries are preflighted again on the next submit
      expect(LiveUploader.inputsAwaitingPreflight(form)).toEqual([input]);
      expect(diagnostics).toContainEqual(
        expect.objectContaining({ level: "error", code: "upload.push-failed" }),
      );
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          code: "upload.submit-blocked",
          message: "save not sent (preflight-failed): avatar",
        }),
      );
    });
  });

  describe("phx-trigger-action", () => {
    test("triggers external submit on updated DOM el", (done) => {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM();
      const view = simulateJoinedView(el, liveSocket);
      const html =
        '<form id="form" phx-submit="submit"><input type="text"></form>';

      stubChannel(view);
      view.onJoin({
        rendered: { s: [html], fingerprint: 123 },
        liveview_version,
      });
      expect(view.el.innerHTML).toBe(html);

      const formEl = document.getElementById("form");
      Object.getPrototypeOf(formEl).submit = done;
      const updatedHtml =
        '<form id="form" phx-submit="submit" phx-trigger-action><input type="text"></form>';
      view.update({ s: [updatedHtml] }, []);

      expect(liveSocket.socket["closeWasClean"]).toBe(true);
      expect(view.el.innerHTML).toBe(
        '<form id="form" phx-submit="submit" phx-trigger-action=""><input type="text"></form>',
      );
    });

    test("triggers external submit on added DOM el", (done) => {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM();
      const view = simulateJoinedView(el, liveSocket);
      const html = "<div>not a form</div>";
      HTMLFormElement.prototype.submit = done;

      stubChannel(view);
      view.onJoin({
        rendered: { s: [html], fingerprint: 123 },
        liveview_version,
      });
      expect(view.el.innerHTML).toBe(html);

      const updatedHtml =
        '<form id="form" phx-submit="submit" phx-trigger-action><input type="text"></form>';
      view.update({ s: [updatedHtml] }, []);

      expect(liveSocket.socket["closeWasClean"]).toBe(true);
      expect(view.el.innerHTML).toBe(
        '<form id="form" phx-submit="submit" phx-trigger-action=""><input type="text"></form>',
      );
    });
  });

  describe("phx-update", function () {
    const childIds = () =>
      Array.from(document.getElementById("list")!.children).map((child) =>
        parseInt(child.id),
      );
    const countChildNodes = () =>
      document.getElementById("list")!.childNodes.length;

    const createView = (updateType, initialEntries) => {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = liveViewDOM();
      const view = simulateJoinedView(el, liveSocket);

      stubChannel(view);

      const joinDiff = {
        "0": { k: initialEntries, s: ['\n<div id="', '">', "</div>\n"] },
        s: [`<div id="list" phx-update="${updateType}">`, "</div>"],
      };

      view.onJoin({ rendered: joinDiff, liveview_version });

      return view;
    };

    const updateEntries = (view, entries) => {
      const updateDiff = {
        "0": {
          k: entries,
        },
      };

      view.update(updateDiff, []);
    };

    test("replace", async () => {
      const view = createView("replace", { 0: { 0: "1", 1: "1" }, kc: 1 });
      expect(childIds()).toEqual([1]);

      updateEntries(view, {
        0: { 0: "2", 1: "2" },
        1: { 0: "3", 1: "3" },
        kc: 2,
      });
      expect(childIds()).toEqual([2, 3]);
    });

    test("append", async () => {
      const view = createView("append", { 0: { 0: "1", 1: "1" }, kc: 1 });
      expect(childIds()).toEqual([1]);

      // Append two elements
      updateEntries(view, {
        0: { 0: "2", 1: "2" },
        1: { 0: "3", 1: "3" },
        kc: 2,
      });
      expect(childIds()).toEqual([1, 2, 3]);

      // Update the last element
      updateEntries(view, {
        0: { 0: "3", 1: "3" },
        kc: 1,
      });
      expect(childIds()).toEqual([1, 2, 3]);

      // Update the first element
      updateEntries(view, {
        0: { 0: "1", 1: "1" },
        kc: 1,
      });
      expect(childIds()).toEqual([1, 2, 3]);

      // Update before new elements
      updateEntries(view, {
        0: { 0: "4", 1: "4" },
        1: { 0: "5", 1: "5" },
        kc: 2,
      });
      expect(childIds()).toEqual([1, 2, 3, 4, 5]);

      // Update after new elements
      updateEntries(view, {
        0: { 0: "6", 1: "6" },
        1: { 0: "7", 1: "7" },
        2: { 0: "5", 1: "modified" },
        kc: 3,
      });
      expect(childIds()).toEqual([1, 2, 3, 4, 5, 6, 7]);

      // Sandwich an update between two new elements
      updateEntries(view, {
        0: { 0: "8", 1: "8" },
        1: { 0: "7", 1: "modified" },
        2: { 0: "9", 1: "9" },
        kc: 3,
      });
      expect(childIds()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

      // Update all elements in reverse order
      updateEntries(view, {
        0: { 0: "9", 1: "9" },
        1: { 0: "8", 1: "8" },
        2: { 0: "7", 1: "7" },
        3: { 0: "6", 1: "6" },
        4: { 0: "5", 1: "5" },
        5: { 0: "4", 1: "4" },
        6: { 0: "3", 1: "3" },
        7: { 0: "2", 1: "2" },
        8: { 0: "1", 1: "1" },
        kc: 9,
      });
      expect(childIds()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

      // Make sure we don't have a memory leak when doing updates
      const initialCount = countChildNodes();
      updateEntries(view, {
        0: { 0: "1", 1: "1" },
        1: { 0: "2", 1: "2" },
        2: { 0: "3", 1: "3" },
        kc: 3,
      });
      updateEntries(view, {
        0: { 0: "1", 1: "1" },
        1: { 0: "2", 1: "2" },
        2: { 0: "3", 1: "3" },
        kc: 3,
      });
      updateEntries(view, {
        0: { 0: "1", 1: "1" },
        1: { 0: "2", 1: "2" },
        2: { 0: "3", 1: "3" },
        kc: 3,
      });

      expect(countChildNodes()).toBe(initialCount);
    });

    test("prepend", async () => {
      const view = createView("prepend", { 0: { 0: "1", 1: "1" }, kc: 1 });
      expect(childIds()).toEqual([1]);

      // Append two elements
      updateEntries(view, {
        0: { 0: "2", 1: "2" },
        1: { 0: "3", 1: "3" },
        kc: 2,
      });
      expect(childIds()).toEqual([2, 3, 1]);

      // Update the last element
      updateEntries(view, {
        0: { 0: "3", 1: "3" },
        kc: 1,
      });
      expect(childIds()).toEqual([2, 3, 1]);

      // Update the first element
      updateEntries(view, {
        0: { 0: "1", 1: "1" },
        kc: 1,
      });
      expect(childIds()).toEqual([2, 3, 1]);

      // Update before new elements
      updateEntries(view, {
        0: { 0: "4", 1: "4" },
        1: { 0: "5", 1: "5" },
        kc: 2,
      });
      expect(childIds()).toEqual([4, 5, 2, 3, 1]);

      // Update after new elements
      updateEntries(view, {
        0: { 0: "6", 1: "6" },
        1: { 0: "7", 1: "7" },
        2: { 0: "5", 1: "modified" },
        kc: 3,
      });
      expect(childIds()).toEqual([6, 7, 4, 5, 2, 3, 1]);

      // Sandwich an update between two new elements
      updateEntries(view, {
        0: { 0: "8", 1: "8" },
        1: { 0: "7", 1: "modified" },
        2: { 0: "9", 1: "9" },
        kc: 3,
      });
      expect(childIds()).toEqual([8, 9, 6, 7, 4, 5, 2, 3, 1]);

      // Update all elements in reverse order
      updateEntries(view, {
        0: { 0: "9", 1: "9" },
        1: { 0: "8", 1: "8" },
        2: { 0: "7", 1: "7" },
        3: { 0: "6", 1: "6" },
        4: { 0: "5", 1: "5" },
        5: { 0: "4", 1: "4" },
        6: { 0: "3", 1: "3" },
        7: { 0: "2", 1: "2" },
        8: { 0: "1", 1: "1" },
        kc: 9,
      });
      expect(childIds()).toEqual([8, 9, 6, 7, 4, 5, 2, 3, 1]);

      // Make sure we don't have a memory leak when doing updates
      const initialCount = countChildNodes();
      updateEntries(view, {
        0: { 0: "1", 1: "1" },
        1: { 0: "2", 1: "2" },
        2: { 0: "3", 1: "3" },
        kc: 3,
      });
      updateEntries(view, {
        0: { 0: "1", 1: "1" },
        1: { 0: "2", 1: "2" },
        2: { 0: "3", 1: "3" },
        kc: 3,
      });
      updateEntries(view, {
        0: { 0: "1", 1: "1" },
        1: { 0: "2", 1: "2" },
        2: { 0: "3", 1: "3" },
        kc: 3,
      });
      updateEntries(view, {
        0: { 0: "1", 1: "1" },
        1: { 0: "2", 1: "2" },
        2: { 0: "3", 1: "3" },
        kc: 3,
      });

      expect(countChildNodes()).toBe(initialCount);
    });

    test("ignore", async () => {
      const view = createView("ignore", { 0: { 0: "1", 1: "1" }, kc: 1 });
      expect(childIds()).toEqual([1]);

      // Append two elements
      updateEntries(view, {
        0: { 0: "2", 1: "2" },
        1: { 0: "3", 1: "3" },
        kc: 2,
      });
      expect(childIds()).toEqual([1]);
    });
  });

  describe("JS integration", () => {
    test("ignore_attributes skips attributes on update", () => {
      let liveSocket = new LiveSocket("/live", Socket);
      let el = liveViewDOM();
      let updateDiff = {
        "0": ' phx-mounted="[[&quot;ignore_attrs&quot;,{&quot;attrs&quot;:[&quot;open&quot;]}]]"',
        "1": "0",
        s: [
          "<details",
          ">\n    <summary>A</summary>\n    <span>",
          "</span></details>",
        ],
      };

      let view = simulateJoinedView(el, liveSocket);
      view.applyDiff("update", updateDiff, ({ diff, events }) =>
        view.update(diff, events),
      );

      expect(view.el.firstChild!["tagName"]).toBe("DETAILS");
      expect(view.el.firstChild!["open"]).toBe(false);
      view.el.firstChild!["open"] = true;
      (view.el.firstChild! as HTMLElement).setAttribute("data-foo", "bar");

      // now update, the HTML patch would normally reset the open attribute
      view.applyDiff("update", { "1": "1" }, ({ diff, events }) =>
        view.update(diff, events),
      );
      // open is ignored, so it is kept as is
      expect(view.el.firstChild!["open"]).toBe(true);
      // foo is not ignored, so it is reset
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-foo"),
      ).toBe(null);
      expect(view.el.firstChild!.textContent!.replace(/\s+/g, "")).toEqual(
        "A1",
      );
    });

    test("ignore_attributes skips boolean attributes on update when not set", () => {
      let liveSocket = new LiveSocket("/live", Socket);
      let el = liveViewDOM();
      let updateDiff = {
        "0": ' phx-mounted="[[&quot;ignore_attrs&quot;,{&quot;attrs&quot;:[&quot;open&quot;]}]]"',
        "1": "0",
        s: [
          "<details open",
          ">\n    <summary>A</summary>\n    <span>",
          "</span></details>",
        ],
      };

      let view = simulateJoinedView(el, liveSocket);
      view.applyDiff("update", updateDiff, ({ diff, events }) =>
        view.update(diff, events),
      );

      expect(view.el.firstChild!["tagName"]).toBe("DETAILS");
      expect(view.el.firstChild!["open"]).toBe(true);
      view.el.firstChild!["open"] = false;
      (view.el.firstChild! as HTMLElement).setAttribute("data-foo", "bar");

      // now update, the HTML patch would normally reset the open attribute
      view.applyDiff("update", { "1": "1" }, ({ diff, events }) =>
        view.update(diff, events),
      );
      // open is ignored, so it is kept as is
      expect(view.el.firstChild!["open"]).toBe(false);
      // foo is not ignored, so it is reset
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-foo"),
      ).toBe(null);
      expect(view.el.firstChild!.textContent!.replace(/\s+/g, "")).toEqual(
        "A1",
      );
    });

    test("ignore_attributes wildcard", () => {
      let liveSocket = new LiveSocket("/live", Socket);
      let el = liveViewDOM();
      let updateDiff = {
        "0": ' phx-mounted="[[&quot;ignore_attrs&quot;,{&quot;attrs&quot;:[&quot;open&quot;,&quot;data-*&quot;]}]]"',
        "1": ' data-foo="foo" data-bar="bar"',
        "2": "0",
        s: [
          "<details",
          "",
          ">\n    <summary>A</summary>\n    <span>",
          "</span></details>",
        ],
      };

      let view = simulateJoinedView(el, liveSocket);
      view.applyDiff("update", updateDiff, ({ diff, events }) =>
        view.update(diff, events),
      );

      expect(view.el.firstChild!["tagName"]).toBe("DETAILS");
      expect(view.el.firstChild!["open"]).toBe(false);
      view.el.firstChild!["open"] = true;
      (view.el.firstChild! as HTMLElement).setAttribute("data-foo", "bar");
      (view.el.firstChild! as HTMLElement).setAttribute(
        "data-other",
        "also kept",
      );
      // apply diff
      view.applyDiff(
        "update",
        { "1": 'data-foo="foo" data-bar="bar" data-new="new"', "2": "1" },
        ({ diff, events }) => view.update(diff, events),
      );
      expect(view.el.firstChild!["open"]).toBe(true);
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-foo"),
      ).toBe("bar");
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-bar"),
      ).toBe("bar");
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-other"),
      ).toBe("also kept");
      expect(view.el.firstChild!.textContent!.replace(/\s+/g, "")).toEqual(
        "A1",
      );

      // Not added for being ignored
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-new"),
      ).toBe(null);
    });

    test("ignore_attributes *", () => {
      let liveSocket = new LiveSocket("/live", Socket);
      let el = liveViewDOM();
      let updateDiff = {
        "0": ' phx-mounted="[[&quot;ignore_attrs&quot;,{&quot;attrs&quot;:[&quot;open&quot;,&quot;*&quot;]}]]"',
        "1": ' data-foo="foo" data-bar="bar"',
        "2": "0",
        s: [
          "<details",
          "",
          ">\n    <summary>A</summary>\n    <span>",
          "</span></details>",
        ],
      };

      let view = simulateJoinedView(el, liveSocket);
      view.applyDiff("update", updateDiff, ({ diff, events }) =>
        view.update(diff, events),
      );

      expect(view.el.firstChild!["tagName"]).toBe("DETAILS");
      expect(view.el.firstChild!["open"]).toBe(false);
      view.el.firstChild!["open"] = true;
      (view.el.firstChild! as HTMLElement).setAttribute("data-foo", "bar");
      (view.el.firstChild! as HTMLElement).setAttribute(
        "data-other",
        "also kept",
      );
      (view.el.firstChild! as HTMLElement).setAttribute("something", "else");
      // apply diff
      view.applyDiff(
        "update",
        { "1": 'data-foo="foo" data-bar="bar" data-new="new"', "2": "1" },
        ({ diff, events }) => view.update(diff, events),
      );
      expect(view.el.firstChild!["open"]).toBe(true);
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-foo"),
      ).toBe("bar");
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-bar"),
      ).toBe("bar");
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("something"),
      ).toBe("else");
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-other"),
      ).toBe("also kept");
      expect(
        (view.el.firstChild! as HTMLElement).textContent!.replace(/\s+/g, ""),
      ).toEqual("A1");

      // Not added for being ignored
      expect(
        (view.el.firstChild! as HTMLElement).getAttribute("data-new"),
      ).toBe(null);
    });
  });
});

let submitBefore;
describe("View", function () {
  let liveSocket;

  beforeEach(() => {
    submitBefore = HTMLFormElement.prototype.submit;
    global.Phoenix = { Socket };
    global.document.body.innerHTML = liveViewDOM().outerHTML;
  });

  afterEach(() => {
    liveSocket && liveSocket.destroyAllViews();
    liveSocket = null;
    HTMLFormElement.prototype.submit = submitBefore;
    jest.useRealTimers();
  });

  afterAll(() => {
    global.document.body.innerHTML = "";
  });

  test("sets defaults", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);
    expect(view.liveSocket).toBe(liveSocket);
    expect(view["parent"]).toBe(null);
    expect(view.el).toBe(el);
    expect(view.id).toEqual("container");
    expect(view.getSession).toBeDefined();
    expect(view["channel"]).toBeDefined();
    expect(view["loaderTimer"]).toBeDefined();
  });

  test("binding", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);
    expect(view.binding("submit")).toEqual("phx-submit");
  });

  test("getSession", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);
    expect(view.getSession()).toEqual("abc123");
  });

  test("getStatic", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    let view = simulateJoinedView(el, liveSocket);
    expect(view.getStatic()).toEqual(null);
    view.destroy();

    el.setAttribute("data-phx-static", "foo");
    view = simulateJoinedView(el, liveSocket);
    expect(view.getStatic()).toEqual("foo");
  });

  test("showLoader and hideLoader", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = document.querySelector("[data-phx-session]")!;

    const view = simulateJoinedView(el, liveSocket);
    view.showLoader();
    expect(el.classList.contains("phx-loading")).toBeTruthy();
    expect(el.classList.contains("phx-connected")).toBeFalsy();
    expect(el.classList.contains("user-implemented-class")).toBeTruthy();

    view.hideLoader();
    expect(el.classList.contains("phx-loading")).toBeFalsy();
    expect(el.classList.contains("phx-connected")).toBeTruthy();
  });

  test("displayError and hideLoader", (done) => {
    jest.useFakeTimers();
    liveSocket = new LiveSocket("/live", Socket);
    const loader = document.createElement("span");
    const phxView = document.querySelector("[data-phx-session]")!;
    phxView.parentNode!.insertBefore(loader, phxView.nextSibling);
    const el = document.querySelector("[data-phx-session]")!;
    const status: HTMLElement = el.querySelector("#status")!;

    const view = simulateJoinedView(el, liveSocket);

    expect(status.style.display).toBe("none");
    view.displayError([
      PHX_LOADING_CLASS,
      PHX_ERROR_CLASS,
      PHX_SERVER_ERROR_CLASS,
    ]);
    expect(el.classList.contains("phx-loading")).toBeTruthy();
    expect(el.classList.contains("phx-error")).toBeTruthy();
    expect(el.classList.contains("phx-connected")).toBeFalsy();
    expect(el.classList.contains("user-implemented-class")).toBeTruthy();
    jest.runAllTimers();
    expect(status.style.display).toBe("block");
    simulateVisibility(status);
    view.hideLoader();
    jest.runAllTimers();
    expect(status.style.display).toBe("none");
    done();
  });

  test("reconnecting cancels disconnected commands after repeated errors", () => {
    jest.useFakeTimers();
    liveSocket = new LiveSocket("/live", Socket, { disconnectedTimeout: 1000 });
    const el = document.querySelector("[data-phx-session]")!;
    const status: HTMLElement = el.querySelector("#status")!;
    const view = simulateJoinedView(el, liveSocket);
    const execAll = jest.spyOn(view, "execAll");
    const classes = [
      PHX_LOADING_CLASS,
      PHX_ERROR_CLASS,
      PHX_SERVER_ERROR_CLASS,
    ];

    view.displayError(classes);
    jest.advanceTimersByTime(100);
    view.displayError(classes);
    jest.advanceTimersByTime(100);
    view.hideLoader();
    jest.runAllTimers();

    expect(execAll).toHaveBeenCalledWith("phx-connected");
    expect(execAll).not.toHaveBeenCalledWith("phx-disconnected");
    expect(status.style.display).toBe("none");
    expect(el.classList.contains("phx-connected")).toBeTruthy();
  });

  test("repeated errors keep the pending disconnected timer", () => {
    jest.useFakeTimers();
    liveSocket = new LiveSocket("/live", Socket, { disconnectedTimeout: 1000 });
    const el = document.querySelector("[data-phx-session]")!;
    const view = simulateJoinedView(el, liveSocket);
    const execAll = jest.spyOn(view, "execAll");
    const classes = [
      PHX_LOADING_CLASS,
      PHX_ERROR_CLASS,
      PHX_SERVER_ERROR_CLASS,
    ];

    view.displayError(classes);
    jest.advanceTimersByTime(100);
    view.displayError(classes);
    jest.advanceTimersByTime(899);
    expect(execAll).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(execAll).toHaveBeenCalledTimes(1);
    expect(execAll).toHaveBeenCalledWith("phx-disconnected");

    jest.runAllTimers();
    expect(execAll).toHaveBeenCalledTimes(1);
  });

  test("errors after reconnecting schedule a new disconnected timer", () => {
    jest.useFakeTimers();
    liveSocket = new LiveSocket("/live", Socket, { disconnectedTimeout: 1000 });
    const el = document.querySelector("[data-phx-session]")!;
    const view = simulateJoinedView(el, liveSocket);
    const execAll = jest.spyOn(view, "execAll");
    const classes = [
      PHX_LOADING_CLASS,
      PHX_ERROR_CLASS,
      PHX_SERVER_ERROR_CLASS,
    ];

    view.displayError(classes);
    jest.advanceTimersByTime(100);
    view.hideLoader();
    execAll.mockClear();

    view.displayError(classes);
    jest.advanceTimersByTime(1000);
    expect(execAll).toHaveBeenCalledTimes(1);
    expect(execAll).toHaveBeenCalledWith("phx-disconnected");
  });

  test("join", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const _view = simulateJoinedView(el, liveSocket);

    // view.join()
    // still need a few tests
  });

  test("onJoinError dispatches mount reply events before redirecting", () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = new View(el, liveSocket, null, null, null);
    stubChannel(view);

    const payloads: unknown[] = [];
    window.addEventListener("phx:mount-error", (e) => {
      payloads.push((e as CustomEvent).detail);
    });

    const redirectSpy = jest
      .spyOn(view, "onRedirect")
      .mockImplementation(() => undefined);

    view.onJoinError({
      events: [["mount-error", { from: "mount" }]],
      redirect: { to: "/redirected" },
    });

    expect(payloads).toEqual([{ from: "mount" }]);
    expect(redirectSpy).toHaveBeenCalledWith({ to: "/redirected" });
  });

  test("onJoinError reports join timeouts separately", () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = new View(el, liveSocket, null, null, null);
    stubChannel(view);
    const error = { reason: "timeout" };
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { diagnostics, stop } = captureDiagnostics();

    try {
      view.onJoinError(error);
    } finally {
      stop();
      consoleError.mockRestore();
    }

    expect(diagnostics).toContainEqual({
      version: 1,
      level: "error",
      code: "view.join-timeout",
      message: "join timed out",
      viewId: view.id,
      metadata: { error },
      attribution: "network",
    });
  });

  test("stops processing after exhausting child join attempts", () => {
    jest.useFakeTimers();
    liveSocket = new LiveSocket("/live", Socket);
    const root = simulateJoinedView(liveViewDOM(), liveSocket);
    const childEl = document.createElement("div");
    childEl.id = "child";
    childEl.setAttribute("data-phx-parent-id", root.id);
    childEl.setAttribute("data-phx-session", "abc123");
    childEl.setAttribute("data-phx-static", "");
    root.el.appendChild(childEl);

    const child = new View(childEl, liveSocket, root, null, null);
    root["children"]![root.id][child.id] = child;
    stubChannel(child);
    child["joinAttempts"] = MAX_CHILD_JOIN_ATTEMPTS;
    const destroySpy = jest.spyOn(child, "destroy");
    const displayErrorSpy = jest.spyOn(child, "displayError");

    child.onJoinError({ reason: "error" });

    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(displayErrorSpy).not.toHaveBeenCalled();
    expect(child.isDestroyed()).toBe(true);
    expect(child["disconnectedTimer"]).toBeNull();

    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test("sends _track_static and _mounts on params", () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = new View(el, liveSocket, null, null, null);
    stubChannel(view);

    expect((view["channel"] as any).params()).toEqual({
      flash: undefined,
      params: { _mounts: 0, _mount_attempts: 0, _live_referer: undefined },
      session: "abc123",
      static: null,
      url: undefined,
      redirect: undefined,
      sticky: false,
    });

    el.innerHTML +=
      '<link rel="stylesheet" href="/css/app-123.css?vsn=d" phx-track-static="">';
    el.innerHTML += '<link rel="stylesheet" href="/css/nontracked.css">';
    el.innerHTML += '<img src="/img/tracked.png" phx-track-static>';
    el.innerHTML += '<img src="/img/untracked.png">';

    expect((view["channel"] as any).params()).toEqual({
      flash: undefined,
      session: "abc123",
      static: null,
      url: undefined,
      redirect: undefined,
      params: {
        _mounts: 0,
        _mount_attempts: 1,
        _live_referer: undefined,
        _track_static: [
          "http://localhost/css/app-123.css?vsn=d",
          "http://localhost/img/tracked.png",
        ],
      },
      sticky: false,
    });
  });

  test("pushLinkPatch resolves the href to a full URL", async () => {
    const initialHref = window.location.href;
    window.history.replaceState(null, "", "/users/1?page=1");

    liveSocket = new LiveSocket("/live", Socket);
    liveSocket.requestDOMUpdate = (callback) => callback();
    const view = simulateJoinedView(liveViewDOM(), liveSocket);
    const pushWithReply = jest
      .spyOn(view, "pushWithReply")
      .mockResolvedValue({ type: "ok", resp: {} } as any);

    try {
      await new Promise((resolve) =>
        view.pushLinkPatch(
          new CustomEvent("phx:exec"),
          "?page=2",
          null,
          resolve,
        ),
      );

      expect(pushWithReply).toHaveBeenCalledWith(null, "live_patch", {
        url: "http://localhost/users/1?page=2",
      });

      // a rejoin sends the URL as resolved at the time of the patch
      window.history.replaceState(null, "", "/posts");
      expect((view["channel"] as any).params().url).toBe(
        "http://localhost/users/1?page=2",
      );
    } finally {
      window.history.replaceState(null, "", initialHref);
    }
  });
});

describe("View Hooks", function () {
  let liveSocket;

  beforeEach(() => {
    global.document.body.innerHTML = liveViewDOM().outerHTML;
  });

  afterEach(() => {
    liveSocket && liveSocket.destroyAllViews();
    liveSocket = null;
  });

  afterAll(() => {
    global.document.body.innerHTML = "";
  });

  test("phx-mounted", (done) => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();

    const html =
      '<h2 id="test" phx-mounted="[[&quot;add_class&quot;,{&quot;names&quot;:[&quot;new-class&quot;],&quot;time&quot;:200,&quot;to&quot;:null,&quot;transition&quot;:[[],[],[]]}]]">test mounted</h2>';
    el.innerHTML = html;

    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: {
        s: [html],
        fingerprint: 123,
      },
      liveview_version,
    });
    window.requestAnimationFrame(() => {
      expect(document.getElementById("test")!.getAttribute("class")).toBe(
        "new-class",
      );
      view.update(
        {
          s: [
            html +
              '<h2 id="test2" phx-mounted="[[&quot;add_class&quot;,{&quot;names&quot;:[&quot;new-class2&quot;],&quot;time&quot;:200,&quot;to&quot;:null,&quot;transition&quot;:[[],[],[]]}]]">test mounted</h2>',
          ],
          fingerprint: 123,
        },
        [],
      );
      window.requestAnimationFrame(() => {
        expect(document.getElementById("test")!.getAttribute("class")).toBe(
          "new-class",
        );
        expect(document.getElementById("test2")!.getAttribute("class")).toBe(
          "new-class2",
        );
        done();
      });
    });
  });

  test("hooks", async () => {
    let upcaseWasDestroyed = false;
    let upcaseBeforeUpdate = false;
    let hookLiveSocket;
    const Hooks = <HooksOptions>{
      Upcase: {
        mounted() {
          hookLiveSocket = this.liveSocket;
          this.el.innerHTML = this.el.innerHTML.toUpperCase();
        },
        beforeUpdate() {
          upcaseBeforeUpdate = true;
        },
        updated() {
          this.el.innerHTML = this.el.innerHTML + " updated";
        },
        disconnected() {
          this.el.innerHTML = "disconnected";
        },
        reconnected() {
          this.el.innerHTML = "connected";
        },
        destroyed() {
          upcaseWasDestroyed = true;
        },
      },
    };
    liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
    const el = liveViewDOM();

    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: {
        s: ['<h2 id="up" phx-hook="Upcase">test mount</h2>'],
        fingerprint: 123,
      },
      liveview_version,
    });
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("TEST MOUNT");
    expect(Object.keys(view["viewHooks"])).toHaveLength(1);

    view.update(
      {
        s: ['<h2 id="up" phx-hook="Upcase">test update</h2>'],
        fingerprint: 123,
      },
      [],
    );
    expect(upcaseBeforeUpdate).toBe(true);
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe(
      "test update updated",
    );

    view.showLoader();
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("disconnected");

    view.triggerReconnected();
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("connected");

    view.update({ s: ["<div></div>"], fingerprint: 123 }, []);
    expect(upcaseWasDestroyed).toBe(true);
    expect(hookLiveSocket).toBeDefined();
    expect(Object.keys(view["viewHooks"])).toEqual([]);
  });

  test("dynamically added phx-hook is mounted", async () => {
    let mounted = false;
    let updated = false;
    const Hooks = <HooksOptions>{
      DynHook: {
        mounted() {
          mounted = true;
        },
        updated() {
          updated = true;
        },
      },
    };
    liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
    const el = liveViewDOM();

    const view = simulateJoinedView(el, liveSocket);

    // initial render: element exists but has no phx-hook
    view.onJoin({
      rendered: {
        s: ['<h2 id="dyn">no hook yet</h2>'],
        fingerprint: 123,
      },
      liveview_version,
    });
    expect(mounted).toBe(false);
    expect(Object.keys(view["viewHooks"])).toHaveLength(0);

    // update: element gains phx-hook attribute dynamically
    view.update(
      {
        s: ['<h2 id="dyn" phx-hook="DynHook">now with hook</h2>'],
        fingerprint: 123,
      },
      [],
    );
    expect(mounted).toBe(true);
    expect(Object.keys(view["viewHooks"])).toHaveLength(1);
    // mounted, not updated — this is the first time the hook is attached
    expect(updated).toBe(false);
  });

  test("changing phx-hook", async () => {
    let dynMounted = false;
    let dynDestroyed = false;
    let otherMounted = false;
    let otherDestroyed = false;
    const Hooks = <HooksOptions>{
      DynHook: {
        mounted() {
          dynMounted = true;
        },
        destroyed() {
          dynDestroyed = true;
        },
      },
      OtherHook: {
        mounted() {
          otherMounted = true;
        },
        destroyed() {
          otherDestroyed = true;
        },
      },
    };
    liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
    const el = liveViewDOM();

    const view = simulateJoinedView(el, liveSocket);

    // initial render: element exists but has no phx-hook
    view.onJoin({
      rendered: {
        s: ['<h2 id="dyn" phx-hook="DynHook">initial</h2>'],
        fingerprint: 123,
      },
      liveview_version,
    });
    expect(dynMounted).toBe(true);
    expect(dynDestroyed).toBe(false);
    expect(otherMounted).toBe(false);
    expect(Object.keys(view["viewHooks"])).toHaveLength(1);

    // update: element gains phx-hook attribute dynamically
    view.update(
      {
        s: ['<h2 id="dyn" phx-hook="OtherHook">now with different hook</h2>'],
        fingerprint: 123,
      },
      [],
    );
    expect(dynDestroyed).toBe(true);
    expect(otherMounted).toBe(true);
    expect(Object.keys(view["viewHooks"])).toHaveLength(1);

    // update: hook removed altogether
    view.update(
      {
        s: ['<h2 id="dyn">no hook any more</h2>'],
        fingerprint: 123,
      },
      [],
    );
    expect(otherDestroyed).toBe(true);
    expect(Object.keys(view["viewHooks"])).toHaveLength(0);
  });

  test("class based hook", async () => {
    let upcaseWasDestroyed = false;
    let upcaseBeforeUpdate = false;
    let hookLiveSocket;
    const Hooks = {
      Upcase: class extends ViewHook {
        mounted() {
          hookLiveSocket = this.liveSocket;
          this.el.innerHTML = this.el.innerHTML.toUpperCase();
        }
        beforeUpdate() {
          upcaseBeforeUpdate = true;
        }
        updated() {
          this.el.innerHTML = this.el.innerHTML + " updated";
        }
        disconnected() {
          this.el.innerHTML = "disconnected";
        }
        reconnected() {
          this.el.innerHTML = "connected";
        }
        destroyed() {
          upcaseWasDestroyed = true;
        }
      },
    };
    const liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
    const el = liveViewDOM();

    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: {
        s: ['<h2 id="up" phx-hook="Upcase">test mount</h2>'],
        fingerprint: 123,
      },
      liveview_version,
    });
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("TEST MOUNT");
    expect(Object.keys(view["viewHooks"])).toHaveLength(1);

    view.update(
      {
        s: ['<h2 id="up" phx-hook="Upcase">test update</h2>'],
        fingerprint: 123,
      },
      [],
    );
    expect(upcaseBeforeUpdate).toBe(true);
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe(
      "test update updated",
    );

    view.showLoader();
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("disconnected");

    view.triggerReconnected();
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("connected");

    view.update({ s: ["<div></div>"], fingerprint: 123 }, []);
    expect(upcaseWasDestroyed).toBe(true);
    expect(hookLiveSocket).toBeDefined();
    expect(Object.keys(view["viewHooks"])).toEqual([]);
  });

  test("createHook", (done) => {
    const liveSocket = new LiveSocket("/live", Socket, {});
    const el = liveViewDOM();
    customElements.define(
      "custom-el",
      class extends HTMLElement {
        hook!: ViewHook;
        connectedCallback() {
          this.hook = createHook(this, {
            mounted: () => {
              expect(this.hook.liveSocket).toBeTruthy();
              done();
            },
          });
          // Before mounting, accessing liveSocket throws (hook not yet attached to a live view)
          expect(() => this.hook.liveSocket).toThrow();
        }
      },
    );
    const customEl = document.createElement("custom-el");
    customEl.id = "foo";
    el.appendChild(customEl);
    simulateJoinedView(el, liveSocket);
  });

  test("view destroyed", async () => {
    const values: Array<string> = [];
    const Hooks = <HooksOptions>{
      Check: {
        destroyed() {
          values.push("destroyed");
        },
      },
    };
    const liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
    const el = liveViewDOM();

    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: {
        s: ['<h2 id="check" phx-hook="Check">test mount</h2>'],
        fingerprint: 123,
      },
      liveview_version,
    });
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("test mount");

    view.destroy();

    expect(values).toEqual(["destroyed"]);
  });

  test("view reconnected", async () => {
    const values: Array<string> = [];
    const Hooks = {
      Check: <HooksOptions>{
        mounted() {
          values.push("mounted");
        },
        disconnected() {
          values.push("disconnected");
        },
        reconnected() {
          values.push("reconnected");
        },
      },
    };
    const liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
    const el = liveViewDOM();

    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: {
        s: ['<h2 id="check" phx-hook="Check"></h2>'],
        fingerprint: 123,
      },
      liveview_version,
    });
    expect(values).toEqual(["mounted"]);

    view.triggerReconnected();
    // The hook hasn't disconnected, so it shouldn't receive "reconnected" message
    expect(values).toEqual(["mounted"]);

    view.showLoader();
    expect(values).toEqual(["mounted", "disconnected"]);

    view.showLoader();
    // The hook is already disconnected, so it shouldn't receive another
    // "disconnected" message
    expect(values).toEqual(["mounted", "disconnected"]);

    view.triggerReconnected();
    expect(values).toEqual(["mounted", "disconnected", "reconnected"]);

    view.showLoader();
    expect(values).toEqual([
      "mounted",
      "disconnected",
      "reconnected",
      "disconnected",
    ]);
  });

  test.each([
    [false, 1],
    [true, 1],
    [false, 2],
    [true, 2],
  ])(
    "upload errors release form refs without submitting (auto upload: %s, inputs: %s)",
    async (autoUpload, numInputs) => {
      const entries: UploadEntry[] = [];
      liveSocket = new LiveSocket("/live", Socket, {
        uploaders: { Test: (uploads) => entries.push(...uploads) },
      });
      const el = liveViewDOM(`
        <form id="upload-form" phx-submit="save">
          ${Array.from(
            { length: Number(numInputs) },
            (_, i) => `
            <input id="upload-${i}" type="file" name="files-${i}" multiple
              data-phx-upload-ref="upload-ref-${i}" data-phx-active-refs=""
              data-phx-preflighted-refs="" data-phx-done-refs=""
              ${autoUpload ? 'data-phx-auto-upload=""' : ""}>
          `,
          ).join("")}
          <button id="submit" type="submit">Save</button>
        </form>
      `);
      const view = simulateJoinedView(el, liveSocket);
      const form = view.el.querySelector("form")!;
      const button = form.querySelector("button")!;
      const files = [
        new File(["first"], "first.txt"),
        new File(["second"], "second.txt"),
      ];
      form.querySelectorAll("input").forEach((input, i) => {
        LiveUploader.trackFiles(input, numInputs === 1 ? files : [files[i]]);
        input.setAttribute(
          "data-phx-active-refs",
          LiveUploader.activeFiles(input)
            .map((file) => LiveUploader.genFileRef(file))
            .join(","),
        );
      });
      const push = jest
        .spyOn(view, "pushWithReply")
        .mockImplementation((_ref, event, payload) => {
          expect(event).toBe("allow_upload");
          return Promise.resolve({
            type: "ok",
            resp: {
              entries: Object.fromEntries(
                payload.entries.map((entry) => [
                  entry.ref,
                  { uploader: "Test" },
                ]),
              ),
            },
          } as any);
        });
      // No server progress reply is needed to release a failed upload.
      jest.spyOn(view, "pushFileProgress").mockImplementation(() => {});
      const onReply = jest.fn();
      const { diagnostics, stop } = captureDebugDiagnostics();
      try {
        view.pushFormSubmit(form, form, "save", button, {}, onReply);
        await Promise.resolve();
        expect(form.classList.contains("phx-submit-loading")).toBe(true);
        expect(button.disabled).toBe(true);
        expect(entries).toHaveLength(2);

        entries[0].error("timeout");
        entries[0].error("closed");
        entries[0].cancel();
        expect(view["activeUploaders"].size).toBe(1);
        entries[1].cancel();
      } finally {
        stop();
      }

      expect(view["activeUploaders"].size).toBe(0);
      expect(form.classList.contains("phx-submit-loading")).toBe(false);
      expect(button.disabled).toBe(false);
      expect(push).toHaveBeenCalledTimes(Number(numInputs));
      expect(onReply).not.toHaveBeenCalled();
      // only the input whose upload failed is named
      expect(diagnostics).toContainEqual(
        expect.objectContaining({
          code: "upload.submit-blocked",
          message: "save not sent (upload-failed): files-0",
          metadata: expect.objectContaining({
            reason: "upload-failed",
            uploads: ["files-0"],
            scheduled: false,
          }),
        }),
      );
    },
  );

  test("dispatches uploads", async () => {
    const hooks = { Recorder: {} };
    const liveSocket = new LiveSocket("/live", Socket, { hooks });
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);

    const template = `
    <form id="rec" phx-hook="Recorder" phx-change="change">
    <input accept="*" data-phx-active-refs="" data-phx-done-refs="" data-phx-preflighted-refs="" data-phx-update="ignore" data-phx-upload-ref="0" id="uploads0" name="doc" phx-hook="Phoenix.LiveFileUpload" type="file">
    </form>
    `;
    view.onJoin({
      rendered: {
        s: [template],
        fingerprint: 123,
      },
      liveview_version,
    });

    const recorderHook = view.getHook(view.el.querySelector("#rec"));
    const fileEl = view.el.querySelector("#uploads0");
    const dispatchEventSpy = jest.spyOn(fileEl as any, "dispatchEvent");

    const contents = { hello: "world" };
    const blob = new Blob([JSON.stringify(contents, null, 2)], {
      type: "application/json",
    });
    recorderHook.upload("doc", [blob] as unknown as FileList);

    expect(dispatchEventSpy).toHaveBeenCalledWith(
      new CustomEvent("track-uploads", {
        bubbles: true,
        cancelable: true,
        detail: { files: [blob] },
      }),
    );
  });

  test("dom hooks", async () => {
    let fromHTML: string | null = null;
    let toHTML: string | null = null;
    const liveSocket = new LiveSocket("/live", Socket, {
      dom: {
        onBeforeElUpdated(from, to) {
          fromHTML = from.innerHTML;
          toHTML = to.innerHTML;
        },
      },
    });
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: { s: ["<div>initial</div>"], fingerprint: 123 },
      liveview_version,
    });
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("initial");

    view.update({ s: ["<div>updated</div>"], fingerprint: 123 }, []);
    expect(fromHTML).toBe("initial");
    expect(toHTML).toBe("updated");
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("updated");
  });

  test("beforeUpdate receives toEl", async () => {
    let args: object | null = null;
    const Hooks = <HooksOptions>{
      MyHook: {
        beforeUpdate(toEl) {
          args = {
            // el is still the unmodified element in the DOM
            elHTML: this.el.outerHTML,
            toHTML: toEl.outerHTML,
            toIsConnected: document.contains(toEl),
          };
        },
      },
    };
    liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: {
        s: ['<div id="hook" phx-hook="MyHook">initial</div>'],
        fingerprint: 123,
      },
      liveview_version,
    });
    expect(args).toBe(null);

    view.update(
      {
        s: ['<div id="hook" phx-hook="MyHook" class="x">updated</div>'],
        fingerprint: 123,
      },
      [],
    );

    expect(args).toEqual({
      elHTML: '<div id="hook" phx-hook="MyHook">initial</div>',
      // toEl carries the update that is about to be applied
      toHTML: '<div id="hook" phx-hook="MyHook" class="x">updated</div>',
      // and it is detached; it is discarded once the patch is applied
      toIsConnected: false,
    });
  });

  test("beforeUpdate receives new attributes for phx-update=ignore", async () => {
    let elV: string | undefined;
    let toV: string | undefined;
    const Hooks = <HooksOptions>{
      MyHook: {
        beforeUpdate(toEl) {
          elV = this.el.dataset.v;
          toV = toEl.dataset.v;
        },
      },
    };
    liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: {
        s: [
          '<div id="hook" phx-hook="MyHook" phx-update="ignore" data-v="1">initial</div>',
        ],
        fingerprint: 123,
      },
      liveview_version,
    });

    view.update(
      {
        s: [
          '<div id="hook" phx-hook="MyHook" phx-update="ignore" data-v="2">updated</div>',
        ],
        fingerprint: 123,
      },
      [],
    );

    // the hook sees the new data attributes before they are merged into el
    expect(elV).toBe("1");
    expect(toV).toBe("2");
    // the content is ignored, but the data attributes are merged
    expect(el.querySelector("#hook")!.outerHTML).toBe(
      '<div id="hook" phx-hook="MyHook" phx-update="ignore" data-v="2">initial</div>',
    );
  });

  test("beforeUpdate observes toEl changes from dom.onBeforeElUpdated", async () => {
    let seen: string | null = null;
    const Hooks = <HooksOptions>{
      MyHook: {
        beforeUpdate(toEl) {
          seen = toEl.getAttribute("data-js-flag");
        },
      },
    };
    liveSocket = new LiveSocket("/live", Socket, {
      hooks: Hooks,
      dom: {
        onBeforeElUpdated(_from, to) {
          to.setAttribute("data-js-flag", "set-by-dom-callback");
        },
      },
    });
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: {
        s: ['<div id="hook" phx-hook="MyHook">initial</div>'],
        fingerprint: 123,
      },
      liveview_version,
    });

    view.update(
      {
        s: ['<div id="hook" phx-hook="MyHook">updated</div>'],
        fingerprint: 123,
      },
      [],
    );

    // onBeforeElUpdated runs before the hook's beforeUpdate
    expect(seen).toBe("set-by-dom-callback");
  });

  test("can overwrite property", async () => {
    let customHandleEventCalled = false;
    const Hooks = <HooksOptions>{
      Upcase: {
        mounted() {
          this.handleEvent = jest
            .fn()
            .mockImplementation(() => (customHandleEventCalled = true));
          this.el.innerHTML = this.el.innerHTML.toUpperCase();
        },
        updated() {
          this.handleEvent("foo", () => {});
        },
      },
    };
    liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
    const el = liveViewDOM();

    const view = simulateJoinedView(el, liveSocket);

    view.onJoin({
      rendered: {
        s: ['<h2 id="up" phx-hook="Upcase">test mount</h2>'],
        fingerprint: 123,
      },
      liveview_version,
    });
    expect((view.el.firstChild! as HTMLElement).innerHTML).toBe("TEST MOUNT");
    expect(Object.keys(view["viewHooks"])).toHaveLength(1);

    expect(customHandleEventCalled).toBe(false);
    view.update(
      {
        s: ['<h2 id="up" phx-hook="Upcase">test update</h2>'],
        fingerprint: 123,
      },
      [],
    );
    expect(customHandleEventCalled).toBe(true);
  });
});

function liveViewComponent() {
  const div = document.createElement("div");
  div.setAttribute("data-phx-session", "abc123");
  div.setAttribute("id", "container");
  div.setAttribute("class", "user-implemented-class");
  div.innerHTML = `
    <article class="form-wrapper" data-phx-component="0">
      <form>
        <label for="plus">Plus</label>
        <input id="plus" value="1" name="increment" phx-target=".form-wrapper" />
        <input type="checkbox" phx-click="toggle_me" phx-target=".form-wrapper" />
        <button phx-click="inc_temperature">Inc Temperature</button>
      </form>
    </article>
  `;
  return div;
}

describe("View + Component", function () {
  let liveSocket;

  beforeEach(() => {
    global.Phoenix = { Socket };
    global.document.body.innerHTML = liveViewComponent().outerHTML;
  });

  afterEach(() => {
    liveSocket && liveSocket.destroyAllViews();
    liveSocket = null;
  });

  afterAll(() => {
    global.document.body.innerHTML = "";
  });

  test("targetComponentID", async () => {
    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewComponent();
    const view = simulateJoinedView(el, liveSocket);
    const form = el.querySelector('input[type="checkbox"]');
    const targetCtx = el.querySelector(".form-wrapper");
    expect(view.targetComponentID(el, targetCtx)).toBe(null);
    expect(view.targetComponentID(form, targetCtx)).toBe(0);
  });

  test("pushEvent", (done) => {
    expect.assertions(19);

    liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewComponent();
    const targetCtx = el.querySelector(".form-wrapper");

    const view = simulateJoinedView(el, liveSocket);
    const input = view.el.querySelector("input[id=plus]")!;
    const channelStub = {
      leave() {
        return {
          receive(_status, _cb) {
            return this;
          },
        };
      },
      push(_evt, payload, _timeout) {
        expect(payload.type).toBe("keyup");
        expect(payload.event).toBeDefined();
        expect(payload.value).toEqual({ value: "1" });
        expect(payload.cid).toEqual(0);
        return {
          receive(_status, cb) {
            cb({ ref: payload.ref });
            return this;
          },
        };
      },
    };
    (view as any).channel = channelStub;

    // resolved by the extra element locked via detail.lock() below
    let extraLockComplete;

    input.addEventListener("phx:push:myevent", (e) => {
      const { ref, lockComplete, loadingComplete } = e["detail"];
      expect(ref).toBe(0);
      expect(e.target).toBe(input);
      loadingComplete.then((detail) => {
        expect(detail.event).toBe("myevent");
        expect(detail.ref).toBe(0);
        lockComplete.then((detail) => {
          expect(detail.event).toBe("myevent");
          expect(detail.ref).toBe(0);
          // the promise returned by detail.lock() must settle as well
          extraLockComplete.then((detail) => {
            expect(detail.event).toBe("myevent");
            expect(detail.ref).toBe(0);
            done();
          });
        });
      });
    });
    input.addEventListener("phx:push", (e) => {
      const { lock, unlock, lockComplete } = e["detail"];
      expect(typeof lock).toBe("function");
      expect(view.el.getAttribute("data-phx-ref-lock")).toBe(null);
      lockComplete.then((detail) => {
        expect(detail.event).toBe("myevent");
      });
      extraLockComplete = lock(view.el);
      expect(e.target).toBe(input);
      expect(input.getAttribute("data-phx-ref-lock")).toBe("0");
      expect(view.el.getAttribute("data-phx-ref-lock")).toBe("0");
      unlock(view.el);
      expect(view.el.getAttribute("data-phx-ref-lock")).toBe(null);
    });

    view.pushEvent("keyup", input, targetCtx, "myevent", {});
  });

  test("pushInput", function (done) {
    const html = `<form id="form" phx-change="validate">
      <label for="first_name">First Name</label>
      <input id="first_name" value="" name="user[first_name]" />

      <label for="last_name">Last Name</label>
      <input id="last_name" value="" name="user[last_name]" />
    </form>`;
    const liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM(html);
    const view = simulateJoinedView(el, liveSocket);
    Array.from(view.el.querySelectorAll("input")).forEach((input) =>
      simulateUsedInput(input),
    );
    const channelStub = {
      validate: "",
      meta: null,
      nextValidate(payload, meta) {
        this.meta = meta;
        this.validate = Object.entries(payload)
          .map(
            ([key, value]) =>
              `${encodeURIComponent(key)}=${value ? encodeURIComponent(value as string) : ""}`,
          )
          .join("&");
      },
      push(_evt, payload, _timeout) {
        expect(payload.value).toBe(this.validate);
        expect(payload.meta).toEqual(this.meta);
        return {
          receive(status, cb) {
            if (status === "ok") {
              const diff = {
                s: [
                  `
                <form id="form" phx-change="validate">
                  <label for="first_name">First Name</label>
                  <input id="first_name" value="" name="user[first_name]" />
                  <span class="feedback">can't be blank</span>

                  <label for="last_name">Last Name</label>
                  <input id="last_name" value="" name="user[last_name]" />
                  <span class="feedback">can't be blank</span>
                </form>
                `,
                ],
                fingerprint: 345,
              };
              cb({ diff: diff });
              return this;
            } else {
              return this;
            }
          },
        };
      },
    };
    (view as any).channel = channelStub;

    const first_name = view.el.querySelector(
      "#first_name",
    )! as HTMLInputElement;
    const last_name = view.el.querySelector("#last_name")! as HTMLInputElement;
    (view as any).channel.nextValidate(
      { "user[first_name]": null, "user[last_name]": null },
      { _target: "user[first_name]" },
    );
    // we have to set this manually since it's set by a change event that would require more plumbing with the liveSocket in the test to hook up
    DOM.putPrivate(first_name, "phx-has-focused", true);
    view.pushInput(first_name, el, null, "validate", {
      _target: first_name.name,
    });
    window.requestAnimationFrame(() => {
      (view as any).channel.nextValidate(
        { "user[first_name]": null, "user[last_name]": null },
        { _target: "user[last_name]" },
      );
      view.pushInput(last_name, el, null, "validate", {
        _target: last_name.name,
      });
      window.requestAnimationFrame(() => {
        done();
      });
    });
  });

  test("adds auto ID to prevent teardown/re-add", () => {
    const liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);

    stubChannel(view);

    const joinDiff = {
      "0": { "0": "", "1": 0, s: ["", "", "<h2>2</h2>\n"] },
      c: {
        "0": { s: ['<div phx-click="show-rect">Menu</div>\n'], r: 1 },
      },
      s: ["", ""],
    };

    const updateDiff = {
      "0": {
        "0": { s: ["  <h1>1</h1>\n"], r: 1 },
      },
    };

    view.onJoin({ rendered: joinDiff, liveview_version });
    expect(view.el.innerHTML.trim()).toBe(
      '<div data-phx-id="c0-container" data-phx-component="0" data-phx-view="container" phx-click="show-rect">Menu</div>\n<h2>2</h2>',
    );

    view.update(updateDiff, []);
    expect(view.el.innerHTML.trim().replace("\n", "")).toBe(
      '<h1 data-phx-id="m1-container">1</h1><div data-phx-id="c0-container" data-phx-component="0" data-phx-view="container" phx-click="show-rect">Menu</div>\n<h2>2</h2>',
    );
  });

  test("respects nested components", () => {
    const liveSocket = new LiveSocket("/live", Socket);
    const el = liveViewDOM();
    const view = simulateJoinedView(el, liveSocket);

    stubChannel(view);

    const joinDiff = {
      "0": 0,
      c: {
        "0": { "0": 1, s: ["<div>Hello</div>", ""], r: 1 },
        "1": { s: ["<div>World</div>"], r: 1 },
      },
      s: ["", ""],
    };

    view.onJoin({ rendered: joinDiff, liveview_version });
    expect(view.el.innerHTML.trim()).toBe(
      '<div data-phx-id="c0-container" data-phx-component="0" data-phx-view="container">Hello</div><div data-phx-id="c1-container" data-phx-component="1" data-phx-view="container">World</div>',
    );
  });

  test("destroys children when they are removed by an update", () => {
    const id = "root";
    const childHTML = `<div data-phx-parent-id="${id}" data-phx-session="" data-phx-static="" id="bar" data-phx-root-id="${id}"></div>`;
    const newChildHTML = `<div data-phx-parent-id="${id}" data-phx-session="" data-phx-static="" id="baz" data-phx-root-id="${id}"></div>`;
    const el = document.createElement("div");
    el.setAttribute("data-phx-session", "abc123");
    el.setAttribute("id", id);
    document.body.appendChild(el);

    const liveSocket = new LiveSocket("/live", Socket);

    const view = simulateJoinedView(el, liveSocket);

    const joinDiff = { s: [childHTML] };

    const updateDiff = { s: [newChildHTML] };

    view.onJoin({ rendered: joinDiff, liveview_version });
    expect(view.el.innerHTML.trim()).toEqual(childHTML);
    expect(view.getChildById("bar")).toBeDefined();

    view.update(updateDiff, []);
    expect(view.el.innerHTML.trim()).toEqual(newChildHTML);
    expect(view.getChildById("baz")).toBeDefined();
    expect(view.getChildById("bar")).toBeUndefined();
  });

  describe("undoRefs", () => {
    test.each([
      [0, 0, false, true],
      [0, 1, false, true],
      [1, 0, false, true],
      [0, 0, true, true],
      [0, 1, true, true],
      [1, 0, true, true],
      [0, 0, false, false],
      [0, 1, false, false],
      [1, 0, false, false],
    ] as const)(
      "nested clones reconcile once (parent %i, child %i, opt-in %s, focused %s)",
      (parentRef, childRef, patchFocused, focused) => {
        const liveSocket = new LiveSocket("/live", Socket);
        const el = rootContainer(
          '<form id="form"><input id="input" value="initial" phx-patch-focused /></form>',
        );
        const view = simulateJoinedView(el, liveSocket);
        const form = el.querySelector("form")!;
        const input = el.querySelector("input")!;
        for (const [node, ref] of [
          [form, parentRef],
          [input, childRef],
        ] as const) {
          node.setAttribute("data-phx-ref-src", el.id);
          node.setAttribute("data-phx-ref-lock", String(ref));
          node.setAttribute("data-phx-ref-loading", String(ref));
        }
        input.value = "si";
        const formClone = form.cloneNode(true) as HTMLFormElement;
        const outerInput = formClone.querySelector("input")!;
        const nestedInput = outerInput.cloneNode(true) as HTMLInputElement;
        nestedInput.value = "server";
        if (!patchFocused) nestedInput.removeAttribute("phx-patch-focused");
        DOM.putPrivate(outerInput, "data-phx-ref-lock", nestedInput);
        DOM.putPrivate(form, "data-phx-ref-lock", formClone);
        input.value = "silk";
        if (focused) input.focus();
        else input.blur();
        const values: string[] = [];
        const original = view.undoElRef.bind(view);
        view.undoElRef = (...args) => {
          const result = original(...args);
          values.push(input.value);
          return result;
        };

        view.undoRefs(Math.min(parentRef, childRef), "q");
        view.undoRefs(Math.max(parentRef, childRef), "q");

        expect(input.value).toBe(focused && !patchFocused ? "silk" : "server");
        expect(values).not.toContain("si");
        expect(input.hasAttribute("phx-patch-focused")).toBe(patchFocused);
        expect(el.querySelector("[data-phx-ref-lock]")).toBeNull();
        expect(DOM.private(input, "data-phx-ref-lock")).toBeUndefined();
      },
    );

    test("restores phx specific attributes awaiting a ref", () => {
      const content = `
        <span data-phx-ref-loading="1" data-phx-ref-src="root"></span>
        <form phx-change="suggest" phx-submit="search" class="phx-submit-loading" data-phx-ref-loading="38" data-phx-ref-src="root">
          <input type="text" name="q" value="ddsdsd" placeholder="Live dependency search" list="results" autocomplete="off" data-phx-readonly="false" readonly="" class="phx-submit-loading" data-phx-ref-loading="38" data-phx-ref-src="root">
          <datalist id="results">
          </datalist>
          <button type="submit" phx-disable-with="Searching..." data-phx-disabled="false" disabled="" class="phx-submit-loading" data-phx-ref-loading="38" data-phx-ref-src="root" data-phx-disable-with-restore="GO TO HEXDOCS">Searching...</button>
        </form>
      `.trim();
      const liveSocket = new LiveSocket("/live", Socket);
      const el = rootContainer(content);
      const view = simulateJoinedView(el, liveSocket);

      view.undoRefs(1, "");
      expect(el.innerHTML).toBe(
        `
        <span></span>
        <form phx-change="suggest" phx-submit="search" class="phx-submit-loading" data-phx-ref-src="root" data-phx-ref-loading="38">
          <input type="text" name="q" value="ddsdsd" placeholder="Live dependency search" list="results" autocomplete="off" data-phx-readonly="false" readonly="" class="phx-submit-loading" data-phx-ref-src="root" data-phx-ref-loading="38">
          <datalist id="results">
          </datalist>
          <button type="submit" phx-disable-with="Searching..." data-phx-disabled="false" disabled="" class="phx-submit-loading" data-phx-disable-with-restore="GO TO HEXDOCS" data-phx-ref-src="root" data-phx-ref-loading="38">Searching...</button>
        </form>
      `.trim(),
      );

      view.undoRefs(38, "");
      expect(el.innerHTML).toBe(
        `
        <span></span>
        <form phx-change="suggest" phx-submit="search">
          <input type="text" name="q" value="ddsdsd" placeholder="Live dependency search" list="results" autocomplete="off">
          <datalist id="results">
          </datalist>
          <button type="submit" phx-disable-with="Searching...">GO TO HEXDOCS</button>
        </form>
      `.trim(),
      );
    });

    test("replaces any previous applied component", () => {
      const liveSocket = new LiveSocket("/live", Socket);
      const el = rootContainer("");

      const fromEl = tag(
        "span",
        { "data-phx-ref-src": el.id, "data-phx-ref-lock": "1" },
        "hello",
      );
      const toEl = tag("span", { class: "new" }, "world");

      DOM.putPrivate(fromEl, "data-phx-ref-lock", toEl);

      el.appendChild(fromEl);
      const view = simulateJoinedView(el, liveSocket);

      view.undoRefs(1, "");
      expect(el.innerHTML).toBe('<span class="new">world</span>');
    });

    test("triggers beforeUpdate and updated hooks", () => {
      global.document.body.innerHTML = "";
      let beforeUpdate = false;
      let updated = false;
      const Hooks = {
        MyHook: {
          beforeUpdate() {
            beforeUpdate = true;
          },
          updated() {
            updated = true;
          },
        },
      };
      const liveSocket = new LiveSocket("/live", Socket, { hooks: Hooks });
      const el = liveViewDOM();
      const view = simulateJoinedView(el, liveSocket);
      stubChannel(view);
      view.onJoin({
        rendered: { s: ['<span id="myhook" phx-hook="MyHook">Hello</span>'] },
        liveview_version,
      });

      view.update(
        {
          s: [
            '<span id="myhook" data-phx-ref-loading="1" data-phx-ref-lock="2" data-phx-ref-src="container" phx-hook="MyHook" class="phx-change-loading">Hello</span>',
          ],
        },
        [],
      );

      const toEl = tag("span", { id: "myhook", "phx-hook": "MyHook" }, "world");
      DOM.putPrivate(el.querySelector("#myhook"), "data-phx-ref-lock", toEl);

      view.undoRefs(1, "");

      expect(el.querySelector("#myhook")!.outerHTML).toBe(
        '<span id="myhook" phx-hook="MyHook" data-phx-ref-src="container" data-phx-ref-lock="2" data-phx-ref-loading="1">Hello</span>',
      );
      view.undoRefs(2, "");
      expect(el.querySelector("#myhook")!.outerHTML).toBe(
        '<span id="myhook" phx-hook="MyHook">world</span>',
      );
      expect(beforeUpdate).toBe(true);
      expect(updated).toBe(true);
    });
  });
});

describe("DOM", function () {
  it("mergeAttrs attributes", function () {
    const target = document.createElement("input");
    target.type = "checkbox";
    target.id = "foo";
    target.setAttribute("checked", "true");

    const source = document.createElement("input");
    source.type = "checkbox";
    source.id = "bar";

    expect(target.getAttribute("checked")).toEqual("true");
    expect(target.id).toEqual("foo");

    DOM.mergeAttrs(target, source);

    expect(target.getAttribute("checked")).toEqual(null);
    expect(target.id).toEqual("bar");
  });

  it("mergeAttrs with properties", function () {
    const target = document.createElement("input");
    target.type = "checkbox";
    target.id = "foo";
    target.checked = true;

    const source = document.createElement("input");
    source.type = "checkbox";
    source.id = "bar";

    expect(target.checked).toEqual(true);
    expect(target.id).toEqual("foo");

    DOM.mergeAttrs(target, source);

    expect(target.checked).toEqual(true);
    expect(target.id).toEqual("bar");
  });
});
