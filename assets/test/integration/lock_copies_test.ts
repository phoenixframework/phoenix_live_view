import { Socket } from "phoenix";
import { createHook } from "phoenix_live_view";
import LiveSocket from "phoenix_live_view/live_socket";
import { isCopy } from "phoenix_live_view/lock_copies";
import { version } from "../../../package.json";
import { rootContainer, simulateJoinedView } from "../test_helpers";

// Locked elements don't change until the server replies, see LockCopies. The random
// sessions in test/locks cover moves of components and streams.
describe("locked elements", () => {
  let socket: LiveSocket;
  let view: any;
  let calls: string[];
  let nodes: Node[]; // passed to dom callbacks
  let seenCopies: Node[];
  let messages: [event: string, cids: number[]][];

  const byId = (id: string) => document.getElementById(id) as any;
  const update = (diff: object) =>
    view.update(JSON.parse(JSON.stringify(diff)), []);
  const lock = (...ids: string[]): (() => void) => {
    const [ref] = view.putRef(
      ids.map((id) => ({ el: byId(id), lock: true, loading: true })),
      "event",
      "click",
    );
    return () => view.undoRefs(ref, "event");
  };

  beforeEach(() => {
    calls = [];
    nodes = [];
    seenCopies = [];
    const see = (el: Node) => {
      nodes.push(el);
      if (isCopy(el)) seenCopies.push(el);
    };
    messages = [];
    const log = (name: string) =>
      function (this: any) {
        calls.push(`${name} ${this.el.id} ${this.el.textContent.trim()}`);
      };
    const Hook = {
      mounted: log("mounted"),
      beforeUpdate: log("beforeUpdate"),
      updated: log("updated"),
      destroyed: log("destroyed"),
    };
    socket = new LiveSocket("/live", Socket, {
      hooks: { Hook },
      dom: {
        onBeforeElUpdated: see,
        onNodeAdded: see,
      } as any,
    });
    const el = rootContainer("");
    el.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(el, socket);
    view.pushWithReply = (_ref: any, event: string, { cids }: any) => {
      messages.push([event, cids]);
      return new Promise(() => {});
    };
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
    expect(seenCopies).toEqual([]);
  });

  describe("updates", () => {
    const form = (text: string) => ({
      0: text,
      s: [
        '<form id="form"><b id="text" phx-hook="Hook">',
        '</b><input id="input"></form>',
      ],
      r: 1,
    });

    test("run hooks once, when the lock is released", () => {
      update({ 0: form("0"), s: ["", ""] });
      calls = [];
      const release = lock("form");
      update({ 0: { 0: "1" } });
      update({ 0: { 0: "2" } });
      expect(byId("text").textContent).toBe("0");
      expect(calls).toEqual([]);
      release();
      expect(calls).toEqual(["beforeUpdate text 0", "updated text 2"]);
    });

    test("show the reply before the undo events", () => {
      update({ 0: form("0"), s: ["", ""] });
      lock("form");
      update({ 0: { 0: "1" } });
      const seen: string[] = [];
      ["lock", "loading"].forEach((kind) =>
        byId("form").addEventListener(`phx:undo-${kind}:0`, () =>
          seen.push(`${kind} ${byId("text").textContent}`),
        ),
      );
      const dispatch = view.releaseRefs(0, "event");
      update({ 0: { 0: "2" } });
      dispatch();
      expect(seen).toEqual(["lock 2", "loading 2"]);
    });

    test("dispatch the undo event if the element was removed", () => {
      update({ 0: form("0"), s: ["", ""] });
      const release = lock("form");
      const el = byId("form");
      const undone = jest.fn();
      el.addEventListener("phx:undo-lock:0", undone);
      update({ 0: "" });
      expect(byId("form")).toBeNull();
      release();
      expect(undone).toHaveBeenCalledTimes(1);
    });

    test("keep client state that no diff changed", () => {
      const part = (id: string) => ({
        0: "0",
        s: [`<div id="${id}"><input id="${id}-input"><i>`, "</i></div>"],
        r: 1,
      });
      update({
        0: part("a"),
        1: part("b"),
        s: ['<div id="el">', "", "</div>"],
      });
      const release = lock("el");
      update({ 1: { 0: "1" } });
      byId("a-input").value = "a";
      byId("a").setAttribute("data-client", "");
      byId("el").setAttribute("data-client", "");
      byId("b").setAttribute("data-client", "");
      release();
      expect(byId("a-input").value).toBe("a");
      expect(byId("a").hasAttribute("data-client")).toBe(true);
      expect(byId("b").textContent).toBe("1");
      expect(byId("b").hasAttribute("data-client")).toBe(false);
    });

    test("keep elements that user code changed around an update", () => {
      const component = { 0: "0", s: ["<b>", "</b>"], r: 1 };
      const s = [
        '<div id="el" phx-hook="Hook"><i id="removed"></i><i id="moved"></i>',
        "</div>",
      ];
      update({ 0: 1, s, c: { 1: component } });
      const release = lock("el");
      update({ c: { 1: { 0: "1" } } });
      calls = [];
      byId("removed").remove();
      byId("el").append(byId("moved"));
      byId("el").insertAdjacentHTML("afterbegin", '<i id="added"></i>text');
      release();
      expect(byId("el").textContent).toBe("text1");
      const ids = Array.from(byId("el").children, (el: any) => el.id);
      expect(ids).toEqual(["added", "", "moved"]);
      // only the component changed
      expect(calls).toEqual([]);
    });

    // https://github.com/phoenixframework/phoenix_live_view/issues/4553
    test.each([["form"], ["around"]])(
      "are dropped if the view joins again (locked: %s)",
      (id) => {
        const icon = { s: ["<svg><circle></circle></svg>"], r: 1 };
        const notice = { s: ["<p></p>"], r: 1 };
        // the notice changes the data-phx-id of the icon
        const page = (text: string, hasNotice: boolean) => ({
          0: hasNotice ? notice : "",
          1: text,
          2: icon,
          s: [
            "",
            '<div id="around"><form id="form"><input id="input" value="',
            '">',
            "</form></div>",
          ],
        });
        update(page("", false));
        const releaseFirst = lock("input", id);
        lock("input", id);
        releaseFirst();
        update({ 1: "a" });
        view.onJoin({ rendered: page("ab", true), liveview_version: version });
        lock("input", id)();
        update({ 1: "abc" });
        expect(byId("input").getAttribute("value")).toBe("abc");
        expect(document.querySelectorAll("svg > circle")).toHaveLength(1);
        expect(document.querySelector("[data-phx-skip]")).toBeNull();
      },
    );

    test("don't include loading states", () => {
      const s = [
        '<div id="el"><button id="button" phx-disable-with="Saving">Save</button><i>',
        "</i></div>",
      ];
      update({ 0: "0", s });
      const release = lock("el", "button");
      update({ 0: "1" });
      expect(byId("button").textContent).toBe("Saving");
      release();
      expect(byId("el").outerHTML).toBe(
        '<div id="el"><button id="button" phx-disable-with="Saving">Save</button><i>1</i></div>',
      );
    });

    test("keep the text in a focused input", () => {
      const s = ['<form id="form"><input id="input" value="', '"></form>'];
      update({ 0: "0", s });
      const release = lock("form", "input");
      byId("input").focus();
      update({ 0: "1" });
      expect(byId("input").getAttribute("value")).toBe("0");
      byId("input").value = "typed";
      release();
      expect(byId("input").value).toBe("typed");
    });
  });

  describe("nested locks", () => {
    const s = [
      '<div id="outer"><i id="a">',
      '</i><div id="inner"><i id="b">',
      "</i></div></div>",
    ];
    const texts = () => [byId("a").textContent, byId("b").textContent];

    test.each([[["outer", "inner"]], [["inner", "outer"]]])(
      "in the order %j",
      (order) => {
        update({ 0: "0", 1: "0", s });
        const isOuterFirst = order[0] === "outer";
        const first = lock(order[0]);
        update({ 0: "1", 1: "1" });
        const visible = isOuterFirst ? "0" : "1";
        expect(texts()).toEqual([visible, "0"]);
        const second = lock(order[1]);
        update({ 0: "2" });
        expect(texts()).toEqual([visible, "0"]);
        first();
        // the other element is still locked
        expect(texts()).toEqual([isOuterFirst ? "2" : visible, "0"]);
        second();
        expect(texts()).toEqual(["2", "1"]);
      },
    );

    test("a locked element that moves out keeps its lock", () => {
      const input = '<div id="inner"><input id="input">';
      const inner = (text: string) => ({ 0: text, s: [input, "</div>"] });
      const s = ['<div id="outer">', '</div><div id="other">', "</div>"];
      update({ 0: inner("0"), 1: "", s });
      const releaseOuter = lock("outer");
      const releaseInner = lock("inner");
      const el = byId("inner");
      byId("input").value = "typed";
      update({ 0: "", 1: inner("1") });
      expect(byId("inner")).toBe(el);
      expect(byId("other").contains(el)).toBe(true);
      expect(byId("input").value).toBe("typed");
      expect(el.textContent).toBe("0");
      releaseOuter();
      expect(el.textContent).toBe("0");
      releaseInner();
      expect(byId("inner").textContent).toBe("1");
    });
  });

  describe("hooks", () => {
    const el = (text: string) => ({
      0: text,
      s: ['<p id="el" phx-hook="Hook">', "</p>"],
    });
    const s = ['<div id="a">', '</div><div id="b">', "</div>"];

    test("stop while their element waits in a copy", () => {
      update({ 0: el("0"), 1: "", s });
      const release = lock("b");
      update({ 0: "", 1: el("1") });
      expect(byId("el")).toBeNull();
      update({ 1: { 0: "2" } });
      expect(calls).toEqual(["mounted el 0", "destroyed el 0"]);
      release();
      expect(calls.slice(2)).toEqual(["mounted el 2"]);
    });

    test("keep running if their element leaves a nested locked element", () => {
      const s = [
        '<div id="outer"><div id="inner">',
        '</div><div id="place">',
        "</div></div>",
      ];
      update({ 0: el("0"), 1: "", s });
      const release = lock("outer");
      const releaseInner = lock("inner");
      update({ 0: "", 1: { 0: el("1"), s: ["<i>", "</i>"] } });
      expect(byId("el").textContent).toBe("0");
      release();
      expect(document.querySelectorAll("#el")).toHaveLength(1);
      expect(byId("place").contains(byId("el"))).toBe(true);
      expect(calls).toEqual([
        "mounted el 0",
        "beforeUpdate el 0",
        "updated el 1",
      ]);
      releaseInner();
      expect(calls).toHaveLength(3);
    });

    test("don't start if another element with the ID replaces theirs", () => {
      const s = ["", '<div id="a">', "</div>"];
      update({ 0: "", 1: "", s });
      const release = lock("a");
      update({ 1: el("0") });
      update({ 0: '<section id="el"></section>', 1: "" });
      expect(calls).toEqual([]);
      release();
      expect(calls).toEqual([]);
      expect(byId("el").nodeName).toBe("SECTION");
    });

    test("of custom elements start again after a move into a locked one", () => {
      const callbacks = {
        mounted: () => calls.push("mounted"),
        updated: () => calls.push("updated"),
        destroyed: () => calls.push("destroyed"),
      };
      customElements.define(
        "x-lock-copies",
        class extends HTMLElement {
          connectedCallback() {
            createHook(this, callbacks);
          }
        },
      );
      const custom = (value: string) =>
        `<x-lock-copies id="custom" data-value="${value}"></x-lock-copies>`;
      update({ 0: custom("0"), 1: "", s });
      const release = lock("b");
      update({ 0: "", 1: custom("1") });
      release();
      update({ 1: custom("2") });
      expect(calls).toEqual(["mounted", "destroyed", "mounted", "updated"]);
    });

    test("see the latest state if nested locks end together", () => {
      update({ 0: "", 1: el("0"), s });
      lock("a");
      lock("el");
      calls = [];
      update({ 0: el("1"), 1: "" });
      view.undoRefs(1, "event");
      expect(calls).toEqual(["destroyed el 0", "mounted el 1"]);
    });

    test("don't come back with an element that moved into a locked one", () => {
      const box = (content: any) => ({
        0: content,
        s: ['<div id="box">', "</div>"],
      });
      const s = ['<div id="a">', '</div><div id="b">', "</div>", ""];
      update({ 0: "", 1: "", 2: box(el("0")), s });
      const release = lock("a");
      lock("box");
      update({ 0: box(el("0")), 2: "" });
      update({ 0: box(""), 1: el("1") });
      release();
      expect(byId("a").contains(byId("box"))).toBe(true);
      expect(document.querySelectorAll("#el")).toHaveLength(1);
      expect(calls).toEqual(["mounted el 0", "destroyed el 0", "mounted el 1"]);
    });

    test("start again when their element leaves a locked one", () => {
      update({ 0: el("0"), 1: "", s });
      const release = lock("a");
      update({ 0: "", 1: el("1") });
      expect(document.querySelectorAll("#el")).toHaveLength(1);
      expect(byId("b").textContent).toBe("1");
      expect(calls.sort()).toEqual([
        "destroyed el 0",
        "mounted el 0",
        "mounted el 1",
      ]);
      release();
      expect(calls).toHaveLength(3);
    });
  });

  describe("nested LiveViews", () => {
    const child =
      '<div id="child" data-phx-session="child" data-phx-static="" data-phx-parent-id="root"></div>';
    const s = ['<div id="a">', '</div><div id="b">', "</div>"];
    const childView = () => view.getChildById("child");

    test("stay connected if they leave a locked element", () => {
      update({ 0: child, 1: "", s });
      const { el } = childView();
      const joined = childView();
      el.innerHTML = "<p>content</p>";
      const release = lock("a");
      update({ 0: "", 1: child });
      expect(byId("b").firstElementChild).toBe(el);
      release();
      expect(childView()).toBe(joined);
      expect(el.innerHTML).toBe("<p>content</p>");
    });

    test("stay connected in a locked element that changes", () => {
      update({ 0: "", 1: child, s });
      const joined = childView();
      joined.el.innerHTML = "<p>content</p>";
      const release = lock("b");
      update({ 1: `<i></i>${child}` });
      release();
      expect(byId("b").querySelector("i")).not.toBeNull();
      expect(childView()).toBe(joined);
      expect(byId("child")).toBe(joined.el);
      expect(byId("child").innerHTML).toBe("<p>content</p>");
    });

    test("stay connected in an element that leaves a locked one", () => {
      const card = (text: string) => ({
        0: text,
        s: [`<div id="card">${child}`, "</div>"],
      });
      update({ 0: card("0"), 1: "", s });
      const joined = childView();
      joined.el.innerHTML = '<p id="content"></p>';
      lock("a");
      nodes = [];
      update({ 0: "", 1: card("1") });
      expect(childView()).toBe(joined);
      expect(byId("b").contains(joined.el)).toBe(true);
      expect(nodes).not.toContain(byId("content"));
    });

    test("stay connected if they move to a new portal in the locked element", () => {
      const portal = `<template id="portal" data-phx-portal="body"><div id="content">${child}</div></template>`;
      update({ 0: child, 1: "", s });
      const joined = childView();
      const release = lock("a");
      update({ 0: portal });
      expect(byId("a").contains(joined.el)).toBe(true);
      release();
      expect(byId("content").contains(joined.el)).toBe(true);
      expect(childView()).toBe(joined);
    });

    test("stay connected in a stream item that leaves a locked stream", () => {
      const items = (
        stream: string,
        ids: string[],
        deletes: string[] = [],
      ) => ({
        k: { ...ids.map((id) => ({ 0: id })), kc: ids.length },
        stream: [stream, ids.map((id) => [id, -1, null, false]), deletes],
        s: ['<li id="', `">${child}</li>`],
      });
      const s = [
        '<ul id="a" phx-update="stream">',
        '</ul><ul id="b" phx-update="stream">',
        "</ul>",
      ];
      update({ 0: items("1", []), 1: items("2", ["item"]), s });
      const joined = childView();
      lock("b");
      update({ 0: items("1", ["item"]), 1: items("2", [], ["item"]) });
      expect(document.querySelectorAll("#item")).toHaveLength(1);
      expect(byId("a").contains(joined.el)).toBe(true);
      expect(childView()).toBe(joined);
    });

    test("restart if they are sticky and move into a locked element", () => {
      const sticky =
        '<div id="sticky" data-phx-session="s" data-phx-static="" data-phx-sticky=""></div>';
      const card = { 0: "", s: [`<div id="card">${sticky}`, "</div>"] };
      update({ 0: card, 1: "", s });
      const joined = (socket as any).roots.sticky;
      const release = lock("b");
      update({ 0: "", 1: card });
      expect(joined.isDestroyed()).toBe(true);
      release();
      expect((socket as any).roots.sticky.el).toBe(byId("sticky"));
    });

    test("join again if they move into a locked element", () => {
      update({ 0: child, 1: "", s });
      const joined = childView();
      const release = lock("b");
      update({ 0: "", 1: child });
      expect(joined.isDestroyed()).toBe(true);
      expect(childView()).toBeUndefined();
      release();
      expect(childView()).not.toBe(joined);
      expect(byId("child").getAttribute("data-phx-session")).toBe("child");
      expect(byId("b").contains(childView().el)).toBe(true);
    });

    test("restore forms of other views if they join again", () => {
      const form = `<form id="form"><input id="input"><button id="button" phx-disable-with="Saving">Save</button></form>`;
      update({ 0: form, 1: child, s });
      const html = byId("form").outerHTML;
      childView().disableForm(byId("form"), "save");
      expect(byId("button").disabled).toBe(true);
      expect(byId("input").readOnly).toBe(true);
      childView().dropPendingRefs();
      expect(byId("button").disabled).toBe(false);
      expect(byId("input").readOnly).toBe(false);
      expect(byId("form").outerHTML).toBe(html);
    });

    test("only show new stream items if they join again while they are locked", () => {
      const page = (id: string) => ({
        0: {
          k: { 0: { 0: id }, kc: 1 },
          stream: ["1", [[id, -1, null, false]], []],
          s: ['<li id="', '"></li>'],
        },
        s: ['<div id="box"><ul id="list" phx-update="stream">', "</ul></div>"],
      });
      const ids = () => Array.from(byId("list").children, (el: any) => el.id);
      update(page("old"));
      const otherEl = document.createElement("div");
      otherEl.id = "other";
      document.body.append(otherEl);
      const other: any = simulateJoinedView(otherEl, socket);
      const elements = [{ el: byId("box"), lock: true, loading: true }];
      const [ref] = other.putRef(elements, "event", "click");
      view.onJoin({ rendered: page("new"), liveview_version: version });
      expect(ids()).toEqual(["old"]);
      other.undoRefs(ref, "event");
      expect(ids()).toEqual(["new"]);
    });

    test("release locks in other views if they join again", () => {
      update({ 0: "0", 1: child, s });
      const joined = childView();
      joined.putRef(
        [{ el: byId("a"), lock: true, loading: true }],
        "event",
        "",
      );
      update({ 0: "1" });
      expect(byId("a").textContent).toBe("0");
      joined.dropPendingRefs();
      expect(byId("a").textContent).toBe("1");
      update({ 0: "2" });
      expect(byId("a").textContent).toBe("2");
    });

    test("release locks in other views if they are removed", async () => {
      const s = [
        '<div id="a"><button phx-disable-with="Saving">Save</button><b>',
        '</b></div><div id="b">',
        "</div>",
      ];
      update({ 0: "0", 1: child, s });
      const button = byId("a").querySelector("button");
      childView().putRef(
        [byId("a"), button].map((el) => ({ el, lock: true, loading: true })),
        "event",
        "click",
      );
      update({ 0: "1" });
      expect(byId("a").textContent).toBe("Saving0");
      update({ 1: "" });
      await Promise.resolve();
      expect(byId("a").textContent).toBe("Save1");
      expect(byId("a").className).toBe("");
      update({ 0: "2" });
      expect(byId("a").textContent).toBe("Save2");
    });

    test.each([[true], [false]])(
      "keep their lock with the loading option of another view (first reply: %s)",
      (isOtherFirst) => {
        update({ 0: "0", 1: child, s });
        lock("b")(); // so that the views have different refs
        const release = lock("a");
        const other = childView();
        other.isConnected = () => true;
        const [ref] = other.putRef([], "event", "click", { loading: "#a" });
        update({ 0: "1" });
        const releases = [() => other.undoRefs(ref, "event"), release];
        if (!isOtherFirst) releases.reverse();
        releases[0]();
        expect(byId("a").textContent).toBe(isOtherFirst ? "0" : "1");
        releases[1]();
        expect(byId("a").outerHTML).toBe('<div id="a">1</div>');
      },
    );

    test.each([[true], [false]])(
      "pass their lock to the view that submits the form (first reply: %s)",
      (isOtherFirst) => {
        const s = ['<form id="form"><b>', "</b></form>", ""];
        update({ 0: "0", 1: child, s });
        const other = childView();
        other.isConnected = () => true;
        other.putRef([], "event", "click"); // so that the views have different refs
        const elements = [{ el: byId("form"), lock: true, loading: true }];
        const [otherRef] = other.putRef(elements, "event", "change");
        const [ref] = view.disableForm(byId("form"), "event");
        update({ 0: "1" });
        const releases = [
          () => other.undoRefs(otherRef, "event"),
          () => view.undoRefs(ref, "event"),
        ];
        if (!isOtherFirst) releases.reverse();
        releases[0]();
        expect(byId("form").textContent).toBe(isOtherFirst ? "0" : "1");
        releases[1]();
        expect(byId("form").outerHTML).toBe('<form id="form"><b>1</b></form>');
      },
    );

    test("release elements that another view locks with detail.lock", () => {
      const s = [
        '<div id="a"><button id="button" phx-disable-with="Saving">Save</button>',
        "</div>",
        "",
      ];
      update({ 0: "", 1: child, s });
      const other = childView();
      other.isConnected = () => true;
      other.putRef([], "event", "click"); // so that the views have different refs
      const elements = [{ el: byId("button"), lock: true, loading: true }];
      const [otherRef] = other.putRef(elements, "event", "click");
      byId("a").addEventListener(
        "phx:push",
        (e: any) => e.detail.lock(byId("button")),
        { once: true },
      );
      const release = lock("a");
      release();
      other.undoRefs(otherRef, "event");
      expect(byId("button").outerHTML).toBe(
        '<button id="button" phx-disable-with="Saving">Save</button>',
      );
    });

    test("don't lose the lock of another view to the loading option", () => {
      update({ 0: "0", 1: child, s });
      const other = childView();
      other.isConnected = () => true;
      const elements = [{ el: byId("a"), lock: true, loading: true }];
      const [ref] = other.putRef(elements, "event", "click");
      const [ownRef] = view.putRef([], "event", "click", { loading: "#a" });
      update({ 0: "1" });
      view.undoRefs(ownRef, "event");
      expect(byId("a").textContent).toBe("0");
      other.undoRefs(ref, "event");
      expect(byId("a").outerHTML).toBe('<div id="a">1</div>');
    });

    test("don't get a lock from the loading option of another view", () => {
      update({ 0: child, 1: "", s });
      byId("child").innerHTML = '<p id="other"></p>';
      view.putRef([], "event", "click", { loading: "#other, #b" });
      expect(byId("other").className).toBe("phx-click-loading");
      expect(byId("other").hasAttribute("data-phx-ref-lock")).toBe(false);
      expect(byId("b").hasAttribute("data-phx-ref-lock")).toBe(true);
    });
  });

  describe("portals", () => {
    const portal = (content: any, target = "body") => ({
      0: content,
      s: [
        `<template id="portal" data-phx-portal="${target}"><div id="content">`,
        "</div></template>",
      ],
    });
    const s = ['<div id="el">', "", "</div>"];
    const text = (value: string) => ({
      0: value,
      s: ['<p id="text" phx-hook="Hook">', "</p>"],
      r: 1,
    });

    test("update immediately if the source is locked", () => {
      update({ 0: "0", 1: portal(text("0")), s });
      const release = lock("el");
      update({ 0: "1", 1: { 0: { 0: "1" } } });
      expect(byId("el").textContent.trim()).toBe("0");
      expect(byId("text").textContent).toBe("1");
      update({ 0: "2" });
      release();
      expect(byId("el").textContent.trim()).toBe("2");
      expect(byId("text").textContent).toBe("1");
      expect(calls.filter((call) => call.startsWith("mounted"))).toHaveLength(
        1,
      );
    });

    test("are frozen by a lock in their content", () => {
      update({ 0: "0", 1: portal(text("0")), s });
      const release = lock("text");
      update({ 0: "1", 1: { 0: { 0: "1" } } });
      expect(byId("el").textContent.trim()).toBe("1");
      expect(byId("text").textContent).toBe("0");
      release();
      expect(byId("text").textContent).toBe("1");
    });

    test("appear and disappear with a source in a locked element", () => {
      update({ 0: "0", 1: "", s });
      let release = lock("el");
      update({ 1: portal(text("1")) });
      update({ 0: "1" });
      update({ 1: { 0: { 0: "2" } } });
      update({ 0: "2" });
      expect(byId("content")).toBeNull();
      release();
      expect(byId("text").textContent).toBe("2");
      expect(calls).toEqual(["mounted text 2"]);

      release = lock("el");
      update({ 1: "" });
      expect(byId("text").textContent).toBe("2");
      release();
      expect(byId("content")).toBeNull();
      expect(calls.slice(1)).toEqual(["destroyed text 2"]);
    });

    test("are replaced if the source is removed and added again", () => {
      update({ 0: "0", 1: portal(text("0")), s });
      const release = lock("el");
      update({ 1: "" });
      update({ 1: portal(text("1")) });
      expect(byId("text").textContent).toBe("0");
      release();
      expect(document.querySelectorAll("#content")).toHaveLength(1);
      expect(byId("text").textContent).toBe("1");
      expect(calls.sort()).toEqual([
        "destroyed text 0",
        "mounted text 0",
        "mounted text 1",
      ]);
    });

    test("keep stream items when the source is unlocked", () => {
      const items = (...ids: string[]) => ({
        0: {
          k: { ...ids.map((id) => ({ 0: id })), kc: ids.length },
          stream: ["1", ids.map((id) => [id, -1, null, false]), []],
          s: ['<li id="', '"></li>'],
        },
        s: ['<ul id="list" phx-update="stream">', "</ul>"],
      });
      update({ 0: "0", 1: portal(items("a")), s });
      let release = lock("el");
      update({ 0: "1", 1: { 0: { 0: items("b")[0] } } });
      update({ 0: "2" });
      release();
      const ids = () =>
        Array.from(document.querySelectorAll("li"), ({ id }) => id);
      expect(ids()).toEqual(["a", "b"]);

      update({ 1: "" });
      release = lock("el");
      update({ 1: portal(items("c")) });
      update({ 1: { 0: { 0: items("d")[0] } } });
      release();
      expect(ids()).toEqual(["c", "d"]);
    });

    test("report components if the source is removed again", () => {
      const component = { 0: "0", s: ['<b id="b">', "</b>"], r: 1 };
      update({ 0: "", 1: "", s });
      const release = lock("el");
      update({ 1: portal(1), c: { 1: component } });
      expect(messages).toEqual([]);
      update({ 1: "" });
      expect(messages).toEqual([["cids_will_destroy", [1]]]);
      release();
      expect(messages).toHaveLength(1);
      expect(byId("b")).toBeNull();
    });

    test("don't use outdated content of a locked element", () => {
      const card = (value: string) => ({
        0: { 0: portal(text(value)), s: ['<div id="inner">', "</div>"] },
        s: ['<div id="card">', "</div>"],
      });
      const s = ['<div id="a">', '</div><div id="b">', "</div>"];
      update({ 0: card("0"), 1: "", s });
      lock("a");
      const releaseInner = lock("inner");
      update({ 0: { 0: { 0: { 0: { 0: "1" } } } } });
      expect(byId("text").textContent).toBe("1");
      update({ 0: "", 1: card("1") });
      expect(byId("text").textContent).toBe("1");
      releaseInner();
      expect(byId("text").textContent).toBe("1");
    });

    describe("wait for a target in a locked element", () => {
      const s = ['<div id="el">', "</div>", "", ""];
      const target = '<div id="target"></div>';
      const component = (text: string) => ({
        0: text,
        s: ['<b id="b" phx-hook="Hook">', "</b>"],
        r: 1,
      });
      let release: () => void;

      beforeEach(() => {
        update({ 0: "", 1: "", 2: "0", s });
        release = lock("el");
        update({
          0: target,
          1: { ...portal(1, "#target"), r: 1 },
          2: "1",
          c: { 1: component("0") },
        });
        expect(byId("content")).toBeNull();
        expect(byId("root").textContent).toBe("1");
        expect(calls).toEqual([]);
      });

      test("until the lock is released", () => {
        update({ c: { 1: { 0: "1" } } });
        update({ 2: "2" });
        release();
        expect(byId("target").contains(byId("b"))).toBe(true);
        expect(byId("b").textContent).toBe("1");
        expect(calls).toEqual(["mounted b 1"]);
        update({ c: { 1: { 0: "2" } } });
        expect(byId("b").textContent).toBe("2");
      });

      test("until the target leaves the locked element", () => {
        update({ 0: "", 2: target });
        expect(byId("target").contains(byId("b"))).toBe(true);
        expect(calls).toEqual(["mounted b 0"]);
        release();
        expect(byId("b").textContent).toBe("0");
        expect(calls).toHaveLength(1);
      });

      test("unless the source is removed", () => {
        update({ 1: "" });
        expect(messages).toEqual([["cids_will_destroy", [1]]]);
        release();
        expect(byId("target")).not.toBeNull();
        expect(byId("b")).toBeNull();
      });
    });

    describe("in portals", () => {
      const s = ['<div id="a">', "</div>", ""];
      const template = (id: string, target: string, content: string) =>
        `<template id="${id}" data-phx-portal="${target}"><div id="${id}-content">${content}</div></template>`;
      const hook = '<b id="hook" phx-hook="Hook"></b>';

      test.each([
        ["source", template("p1", "body", template("p2", "body", hook)), ""],
        [
          "target",
          '<div id="target"></div>',
          template("p1", "#target", template("p2", "body", hook)),
        ],
      ])("mount hooks after waiting for the %s", (_name, inLock, outside) => {
        update({ 0: "", 1: "", s });
        const release = lock("a");
        update({ 0: inLock, 1: outside });
        expect(byId("hook")).toBeNull();
        release();
        expect(byId("p2-content").contains(byId("hook"))).toBe(true);
        expect(calls).toEqual(["mounted hook "]);
      });

      test("wait for a target in another waiting portal", () => {
        const target = (id: string) => `<div id="${id}"></div>`;
        update({ 0: "", 1: "", s });
        const release = lock("a");
        update({ 0: target("t2"), 1: template("p2", "#t2", "text") });
        update({
          0: target("t1"),
          1:
            template("p2", "#t2", "text") + template("p1", "#t1", target("t2")),
        });
        release();
        expect(byId("t1").contains(byId("t2"))).toBe(true);
        expect(byId("t2").textContent).toBe("text");
      });

      test("report components that were moved to a removed portal", () => {
        const portal = (id: string, content: any) => ({
          0: content,
          s: template(id, "body", "|").split("|"),
        });
        const component = { 0: "", s: ["<b>", "</b>"], r: 1 };
        update({ 0: "", 1: "", s });
        lock("a");
        update({ 0: portal("p2", 1), c: { 1: component } });
        update({ 0: portal("p1", portal("p2", 1)) });
        expect(messages).toEqual([]);
        update({ 0: "" });
        expect(messages).toEqual([["cids_will_destroy", [1]]]);
      });
    });

    test("keep outdated content until the new content is shown", () => {
      const s = ['<div id="el">', "</div>", ""];
      update({ 0: portal("old"), 1: "", s });
      const release = lock("el");
      update({ 0: "" });
      update({ 0: '<div id="target"></div>', 1: portal("new", "#target") });
      expect(byId("content").textContent).toBe("old");
      release();
      expect(document.querySelectorAll("#content")).toHaveLength(1);
      expect(byId("target").textContent).toBe("new");
    });

    test.each([[true], [false]])(
      "wait if their target moves into a locked element (update: %s)",
      (hasUpdate) => {
        const target = '<div id="target"></div>';
        const s = ['<div id="el">', "</div>", "", ""];
        update({ 0: "", 1: target, 2: portal(text("0"), "#target"), s });
        const release = lock("el");
        update({ 0: target, 1: "" });
        if (hasUpdate) update({ 2: { 0: { 0: "1" } } });
        expect(byId("text")).toBeNull();
        expect(calls).toEqual(["mounted text 0", "destroyed text 0"]);
        release();
        const value = hasUpdate ? "1" : "0";
        expect(document.querySelectorAll("#content")).toHaveLength(1);
        expect(byId("target").textContent).toBe(value);
        expect(calls.slice(2)).toEqual([`mounted text ${value}`]);
        update({ 2: { 0: { 0: "2" } } });
        expect(byId("target").textContent).toBe("2");
      },
    );

    test.each([[true], [false]])(
      "move to another target if the source is locked (old target: %s)",
      (keepsOld) => {
        const target = (id: string) => `<div id="${id}"></div>`;
        const template = (id: string, text: string) =>
          `<template id="portal" data-phx-portal="#${id}"><div id="content">${text}</div></template>`;
        const s = ['<div id="el">', "</div>", ""];
        const both = target("one") + target("two");
        update({ 0: template("one", "0"), 1: both, s });
        const release = lock("el");
        update({
          0: template("two", "1"),
          1: keepsOld ? both : target("two"),
        });
        expect(byId("two").textContent).toBe("1");
        release();
        expect(byId("two").textContent).toBe("1");
        expect(document.querySelectorAll("#content")).toHaveLength(1);
      },
    );

    test("are replaced if their target is in another outdated portal", () => {
      const template = (id: string, target: string, content: string) =>
        `<template id="${id}" data-phx-portal="${target}"><div id="${id}-content">${content}</div></template>`;
      const s = ['<div id="el">', '</div><div id="other">', "</div>"];
      const portals =
        template("p1", "body", '<div id="target"></div>') +
        template("p2", "#target", "old");
      update({ 0: portals, 1: "", s });
      const release = lock("el");
      update({ 0: "" });
      expect(byId("p2-content").textContent).toBe("old");
      update({ 1: '<div id="p2-content">new</div>' });
      expect(document.querySelectorAll("#p2-content")).toHaveLength(1);
      expect(byId("other").textContent).toBe("new");
      release();
      expect(byId("p1-content")).toBeNull();
      expect(byId("other").textContent).toBe("new");
    });

    test.each([["text"], ["content"]])(
      "are replaced by a new element with the ID %s",
      (id) => {
        update({ 0: portal(text("0")), 1: "", s });
        const release = lock("el");
        const element = `<b id="${id}" phx-hook="Hook">1</b>`;
        update({ 0: "", 1: { 0: element, s: ["<div>", "</div>"] } });
        // it is in the locked element, see below for one outside of it
        expect(byId(id).textContent).toBe("0");
        release();
        expect(document.querySelectorAll(`#${id}`)).toHaveLength(1);
        expect(byId(id).textContent).toBe("1");
      },
    );

    test.each([["text"], ["content"]])(
      "disappear if a new element outside of the lock has the ID %s",
      (id) => {
        const s = ['<div id="el">', "</div>", ""];
        update({ 0: portal(text("0")), 1: "", s });
        const release = lock("el");
        update({ 0: "", 1: `<b id="${id}" phx-hook="Hook">1</b>` });
        for (const step of [() => {}, release]) {
          step();
          expect(document.querySelectorAll(`#${id}`)).toHaveLength(1);
          expect(byId(id).textContent).toBe("1");
        }
        expect(calls).toHaveLength(3);
        expect(calls).toEqual(
          expect.arrayContaining(["destroyed text 0", `mounted ${id} 1`]),
        );
      },
    );

    test.each([["div"], ["p"]])(
      "wait if a regular element (%s) becomes their content",
      (tag) => {
        const s = ['<div id="el">', "</div>", ""];
        const element = `<${tag} id="content" phx-hook="Hook">0</${tag}>`;
        update({ 0: "", 1: element, s });
        const release = lock("el");
        update({ 0: portal(text("1")), 1: "" });
        expect(byId("content")).toBeNull();
        expect(calls).toEqual(["mounted content 0", "destroyed content 0"]);
        release();
        expect(document.querySelectorAll("#content")).toHaveLength(1);
        expect(byId("content").parentElement).toBe(document.body);
        expect(byId("content").textContent).toBe("1");
        update({ 0: "" });
        expect(byId("content")).toBeNull();
      },
    );

    test.each([[true], [false]])(
      "are not shown if an element with the ID of their source replaces it (in the lock: %s)",
      (isInLock) => {
        const s = ['<div id="el">', "</div>", ""];
        update({ 0: "", 1: "", s });
        const release = lock("el");
        update({ 0: portal(text("0")) });
        const element = '<section id="portal">new</section>';
        update(isInLock ? { 0: element } : { 0: "", 1: element });
        release();
        expect(byId("portal").textContent).toBe("new");
        expect(byId("content")).toBeNull();
        expect(calls).toEqual([]);
      },
    );

    test("don't start hooks if their source is replaced before it is shown", () => {
      const s = ["", '<div id="el">', "</div>"];
      update({ 0: "", 1: "", s });
      const release = lock("el");
      update({ 1: portal(text("0")) });
      update({ 0: '<section id="portal"></section>', 1: "" });
      expect(calls).toEqual([]);
      release();
      expect(calls).toEqual([]);
      expect(byId("content")).toBeNull();
    });

    test("disappear if another element gets the ID of their source", () => {
      const s = ["", "", '<button id="other"></button>'];
      update({ 0: portal(text("0")), 1: "", s });
      const release = lock("other");
      update({ 0: '<section id="portal">new</section>' });
      expect(byId("content")).toBeNull();
      release();
      expect(byId("content")).toBeNull();
      expect(byId("portal").textContent).toBe("new");
    });

    test("can change their container before they are shown", () => {
      const container = (tag: string, value: string) =>
        `<template id="portal" data-phx-portal="body"><${tag} id="content">${value}</${tag}></template>`;
      update({ 0: "", 1: "", s });
      const release = lock("el");
      update({ 0: container("div", "0") });
      update({ 0: container("section", "1") });
      update({ 0: container("section", "2") });
      release();
      expect(document.querySelectorAll("#content")).toHaveLength(1);
      expect(byId("content").nodeName).toBe("SECTION");
      expect(byId("content").textContent).toBe("2");
    });

    test("disappear with a locked element in another portal", () => {
      const inner = portal(text("0"));
      const outer = {
        0: inner,
        s: [
          '<template id="outer" data-phx-portal="body"><div id="outer-content"><div id="el">',
          "</div></div></template>",
        ],
      };
      update({ 0: outer, s: ["", ""] });
      const release = lock("el");
      update({ 0: "" });
      expect(byId("outer-content")).toBeNull();
      expect(byId("content")).toBeNull();
      release();
      expect(calls).toEqual(["mounted text 0", "destroyed text 0"]);
    });

    test("don't use an outdated target", () => {
      const s = ['<div id="el">', "</div>", "", ""];
      update({ 0: '<div class="target"></div>', 1: "", 2: "", s });
      const release = lock("el");
      update({
        0: "",
        1: '<div id="new" class="target"></div>',
        2: portal(text("1"), ".target"),
      });
      expect(byId("new").contains(byId("text"))).toBe(true);
      release();
      expect(byId("new").contains(byId("text"))).toBe(true);
    });

    test("update in a target in a locked element", () => {
      const s = ['<div id="el"><i>', '</i><div id="target"></div></div>', ""];
      update({ 0: "0", 1: portal(text("0"), "#target"), s });
      const release = lock("el");
      update({ 0: "1", 1: { 0: { 0: "1" } } });
      expect(byId("el").querySelector("i").textContent).toBe("0");
      expect(byId("text").textContent).toBe("1");
      release();
      expect(byId("el").querySelector("i").textContent).toBe("1");
      expect(byId("target").contains(byId("text"))).toBe(true);
      expect(byId("text").textContent).toBe("1");
    });
  });

  test.each([[""], [' id="button"']])(
    "restore the text of a button that leaves them (attributes: %j)",
    (attrs) => {
      const button = `<button${attrs} phx-disable-with="Saving">Save</button>`;
      const card = { 0: "", s: [`<div id="card">${button}`, "</div>"], r: 1 };
      const s = ['<div id="a">', '</div><div id="b">', "</div>"];
      update({ 0: 1, 1: "", s, c: { 1: card } });
      lock("a");
      const el = byId("card").querySelector("button");
      view.putRef([{ el, lock: false, loading: true }], "event", "click");
      expect(el.textContent).toBe("Saving");
      update({ 0: "", 1: 1 });
      expect(byId("b").textContent).toBe("Save");
    },
  );

  test("don't call user code for a stream item that moves into them", () => {
    const items = (stream: string, ids: string[], reset: true[] = []) => ({
      k: { ...ids.map((id) => ({ 0: id })), kc: ids.length },
      stream: [stream, ids.map((id) => [id, -1, null, false]), [], ...reset],
      s: ['<li id="', '"><b></b></li>'],
    });
    const s = [
      '<ul id="a" phx-update="stream">',
      '</ul><ul id="b" phx-update="stream">',
      "</ul>",
    ];
    update({ 0: items("1", []), 1: items("2", ["item"]), s });
    const release = lock("a");
    const el = byId("item");
    nodes = [];
    update({ 0: items("1", ["item"]), 1: items("2", [], [true]) });
    expect(byId("item")).toBeNull();
    expect(nodes).not.toContain(el);
    release();
    expect(byId("a").contains(byId("item"))).toBe(true);
  });

  describe("in an element with phx-remove", () => {
    const component = { 0: "0", s: ["<b>", "</b>"], r: 1 };
    const modal = (content: any) => ({
      0: content,
      s: [
        `<div id="modal" phx-remove='[["transition",{"time":10,"transition":[["a"],["b"],["c"]]}]]'><div id="el">`,
        "</div></div>",
      ],
    });
    const isRemoved = async () => {
      while (byId("modal")) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };

    test.each([
      ["without a diff", []],
      ["after a diff", [{ c: { 1: { 0: "1" } } }]],
    ])("report their components %s", async (_name, diffs) => {
      update({ 0: modal(1), s: ["", ""], c: { 1: component } });
      const release = lock("el");
      diffs.forEach(update);
      update({ 0: "" });
      await isRemoved();
      expect(messages).toEqual([["cids_will_destroy", [1]]]);
      nodes = [];
      release();
      expect(nodes).toEqual([]);
    });

    test("report components in a portal that was never shown", async () => {
      const portal = {
        0: 1,
        s: [
          '<template id="portal" data-phx-portal="body"><div id="content">',
          "</div></template>",
        ],
      };
      update({ 0: modal(""), s: ["", ""] });
      lock("el");
      update({ 0: { 0: portal }, c: { 1: component } });
      update({ 0: "" });
      await isRemoved();
      expect(messages).toEqual([["cids_will_destroy", [1]]]);
    });

    test("run the commands once if the reply has a diff", async () => {
      const removed = jest.fn();
      window.addEventListener("test:removed", removed);
      const s = [
        `<div id="el"><div id="modal" phx-remove='[["dispatch",{"event":"test:removed"}],["transition",{"time":10,"transition":[["a"],["b"],["c"]]}]]'></div>`,
        "</div>",
      ];
      update({ 0: { 0: "", s }, s: ["", ""] });
      lock("el");
      update({ 0: { 0: "0", s: ['<div id="el">', "</div>"] } });
      const dispatch = view.releaseRefs(0, "event");
      update({ 0: { 0: "1" } });
      dispatch();
      await isRemoved();
      expect(byId("el").textContent).toBe("1");
      expect(removed).toHaveBeenCalledTimes(1);
    });

    test("report components that were never shown", async () => {
      update({ 0: modal(""), s: ["", ""] });
      lock("el");
      update({ 0: { 0: 1 }, c: { 1: component } });
      update({ 0: "" });
      await isRemoved();
      expect(messages).toEqual([["cids_will_destroy", [1]]]);
    });
  });

  test("are not removed by an element with the ID of a component", () => {
    const component = { 0: "text", s: ["<b>", "</b>"], r: 1 };
    const s = ['<div id="a">', '</div><div id="b">', "</div>"];
    update({ 0: 1, 1: "", s, c: { 1: component } });
    lock("a");
    update({ 1: '<p id="1"></p>' });
    expect(byId("a").textContent).toBe("text");
  });

  test.each([
    ["tag", ['<i id="old">', "</i>"], "I old"],
    ["ID", ['<b id="new">', "</b>"], "B new"],
  ])("show a component with another root %s", (_name, statics, root) => {
    const component = { 0: "0", s: ['<b id="old">', "</b>"], r: 1 };
    const s = ['<div id="el">', "</div>"];
    update({ 0: 1, s, c: { 1: component } });
    const release = lock("el");
    update({ c: { 1: { 0: "1", s: statics, r: 1 } } });
    update({ c: { 1: { 0: "2" } } });
    expect(byId("el").textContent).toBe("0");
    release();
    const [el] = byId("el").children;
    expect(`${el.nodeName} ${el.id}`).toBe(root);
    expect(byId("el").textContent).toBe("2");
  });

  test("remove the old version of a component that leaves with another ID", () => {
    const component = { 0: "0", s: ['<p id="old">', "</p>"], r: 1 };
    const s = ['<div id="a">', '</div><div id="b">', "</div>"];
    update({ 0: 1, 1: "", s, c: { 1: component } });
    lock("a");
    const statics = ['<p id="new">', "</p>"];
    update({ 0: "", 1: 1, c: { 1: { 0: "1", s: statics, r: 1 } } });
    expect(byId("b").textContent).toBe("1");
    expect(byId("a").innerHTML).toBe("");
  });

  test("patch a component in a locked component once", () => {
    const parent = { 0: 2, 1: "0", s: ['<div id="el">', "", "</div>"], r: 1 };
    const child = { 0: "0", s: ["<b>", "</b>"], r: 1 };
    update({ 0: 1, s: ["", ""], c: { 1: parent, 2: child } });
    lock("el");
    update({ c: { 1: { 1: "1" } } });
    const patch = jest.spyOn(view, "componentPatch");
    update({ c: { 1: { 1: "2" }, 2: { 0: "1" } } });
    expect(patch.mock.calls.map(([, cid]) => cid)).toEqual([1]);
  });

  test("ignore a diff for a component that a copy doesn't contain", () => {
    const component = { 0: "0", s: ['<b id="b">', "</b>"], r: 1 };
    update({ 0: 1, s: ['<div id="el">', "</div>"], c: { 1: component } });
    const release = lock("el");
    update({ 0: "" });
    update({ c: { 1: { 0: "1" } } });
    expect(byId("b").textContent).toBe("0");
    release();
    expect(byId("b")).toBeNull();
  });
});
