import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import {
  rootContainer,
  simulateJoinedView,
  stubChannel,
} from "../test_helpers";

// While an element waits for the server to acknowledge an event, the client defers
// updates to it. Once the lock clears, the client applies the latest content.
describe("locked elements", () => {
  let socket: LiveSocket;
  let root: HTMLElement;
  let view: any;
  let calls: string[];

  const find = <T extends Element = HTMLElement>(selector: string): T =>
    document.querySelector<T>(selector)!;
  const lock = (selector: string): number => {
    const ref = view.ref;
    view.putRef(
      [{ el: find(selector), lock: true, loading: true }],
      "event",
      "click",
    );
    return ref;
  };
  const ack = (ref: number) => view.undoRefs(ref, "event");
  const patch = (html: string) => view.update({ 0: html }, []);
  const update = (diff: object) => view.update(diff, []);
  const join = (el: HTMLElement) => {
    const view: any = simulateJoinedView(el, socket);
    view.update({ 0: el.innerHTML, s: ["", ""] }, []);
    return view;
  };
  const start = (html: string) => {
    calls = [];
    const callbacks = ["mounted", "beforeUpdate", "updated", "destroyed"];
    const Hook = Object.fromEntries(
      callbacks.map((name) => [
        name,
        function (this: any) {
          calls.push(`${name} ${this.el.id}`);
        },
      ]),
    );
    socket = new LiveSocket("/live", Socket, { hooks: { Hook } });
    root = rootContainer("");
    root.setAttribute("data-phx-session", "session");
    view = join(root);
    patch(html);
  };

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test("don't need an id", () => {
    start("<p>0</p><button>0</button>");
    const button = find("button");
    const ref = lock("button");
    patch("<p>1</p><button>1</button><i>new</i>");
    patch("<p>2</p><button>2</button><i>new</i>");
    expect(root.textContent).toBe("20new");
    ack(ref);
    expect(root.textContent).toBe("22new");
    expect(find("button")).toBe(button);
  });

  test("freeze a focused input, also with phx-patch-focused", () => {
    start('<input id="input" value="0">');
    const input = find<HTMLInputElement>("#input");
    input.focus();
    input.value = "typed";
    const first = lock("#input");
    patch('<input id="input" value="1" class="new">');
    expect(input.className).toBe("phx-click-loading");
    ack(first);
    expect(input.className).toBe("new");
    expect(input.value).toBe("typed");

    const second = lock("#input");
    patch('<input id="input" value="2" phx-patch-focused>');
    expect(input.value).toBe("typed");
    ack(second);
    expect(input.value).toBe("2");
    expect(document.activeElement).toBe(input);
  });

  test("keep text that is typed while an unrelated part is updated", () => {
    start('<form id="form"><input id="input"></form><p id="text">0</p>');
    const ref = lock("#form");
    patch('<form id="form"><input id="input"></form><p id="text">1</p>');
    ack(ref);
    const other = lock("#text");
    find<HTMLInputElement>("#input").value = "typed";
    patch(
      '<form id="form" data-phx-skip data-phx-id="x"></form><p id="text">2</p>',
    );
    ack(other);
    expect(find<HTMLInputElement>("#input").value).toBe("typed");
    expect(find("#text").textContent).toBe("2");
  });

  test("run hooks once, when the change is visible", () => {
    const hook = (id: string, text: string) =>
      `<b id="${id}" phx-hook="Hook">${text}</b>`;
    start(`<div id="lock">${hook("a", "0")}${hook("b", "0")}</div>`);
    expect(calls.splice(0)).toEqual(["mounted a", "mounted b"]);
    const ref = lock("#lock");
    patch(`<div id="lock">${hook("a", "1")}</div>`);
    patch(`<div id="lock">${hook("a", "2")}${hook("c", "2")}</div>`);
    expect(calls).toEqual([]);
    ack(ref);
    expect(calls.sort()).toEqual(
      ["beforeUpdate a", "updated a", "destroyed b", "mounted c"].sort(),
    );
  });

  test("show deferred updates and the reply in one step", () => {
    const html = (text: string) =>
      `<div id="lock"><b id="a" phx-hook="Hook">${text}</b></div>`;
    start(html("0"));
    calls = [];
    const ref = lock("#lock");
    patch(html("1"));
    const texts: string[] = [];
    find("#lock").addEventListener(`phx:undo-lock:${ref}`, () =>
      texts.push(find("#a").textContent!),
    );
    view.undoRefs(ref, "event", null, () => patch(html("2")));
    expect(calls).toEqual(["beforeUpdate a", "updated a"]);
    expect(texts).toEqual(["2"]);
  });

  test("keep the element and its hook while parked", () => {
    const hook = (text: string) => `<b id="b" phx-hook="Hook">${text}</b>`;
    start(`<div id="a"></div>${hook("0")}`);
    calls = [];
    const el = find("#b");
    const first = lock("#a");
    const second = lock("#b");
    patch(`<div id="a">${hook("1")}</div>`);
    expect(find("#b")).toBeNull();
    ack(first);
    expect(find("#a > #b")).toBe(el);
    expect(el.textContent).toBe("0");
    expect(calls).toEqual([]);
    ack(second);
    expect(find("#a > #b")).toBe(el);
    expect(el.textContent).toBe("1");
    expect(calls).toEqual(["beforeUpdate b", "updated b"]);
  });

  test("destroy the hook if the server removes a parked element", () => {
    const hook = '<b id="b" phx-hook="Hook"></b>';
    start(`<div id="a"></div>${hook}`);
    calls = [];
    const ref = lock("#a");
    lock("#b");
    patch(`<div id="a">${hook}</div>`);
    expect(calls).toEqual([]);
    patch('<div id="a"></div>');
    expect(calls).toEqual(["destroyed b"]);
    ack(ref);
    expect(find("#b")).toBeNull();
  });

  test("keep content with phx-update=ignore", () => {
    const html = (text: string) =>
      `<div id="lock"><p>${text}</p><div id="ignored" phx-update="ignore" data-text="${text}">server</div></div>`;
    start(html("0"));
    const ref = lock("#lock");
    patch(html("1"));
    find("#ignored").innerHTML = "<i>client</i>";
    patch(html("2"));
    ack(ref);
    expect(find("#lock > p").textContent).toBe("2");
    expect(find("#ignored").innerHTML).toBe("<i>client</i>");
    expect(find("#ignored").dataset.text).toBe("2");
  });

  test.each([
    ["append", "abc"],
    ["prepend", "cab"],
  ])(
    "add items to containers with phx-update=%s immediately",
    (update, expected) => {
      const html = (...items: string[][]) =>
        `<div id="list" phx-update="${update}">${items
          .map(([id, text]) => `<p id="${id}">${text}</p>`)
          .join("")}</div>`;
      start(html(["a", "a"], ["b", "b"]));
      const ref = lock("#list");
      // The server sends a new item followed by an existing item.
      patch(html(["c", "c"], ["a", "a"]));
      expect(find("#list").textContent).toBe(expected);
      ack(ref);
      expect(find("#list").textContent).toBe(expected);

      // Repeat the update without a lock.
      patch("");
      patch(html(["a", "a"], ["b", "b"]));
      patch(html(["c", "c"], ["a", "a"]));
      expect(find("#list").textContent).toBe(expected);
    },
  );

  test("keep elements if client code changed their id", () => {
    const html = (text: string) =>
      `<p id="lock">${text}</p><b data-phx-id="m1">${text}</b>`;
    start(html("0"));
    const el = find("b");
    view.liveSocket.js().setAttribute(el, "id", "client");
    const ref = lock("#lock");
    patch(html("1"));
    expect(find("b")).toBe(el);
    expect(el.textContent).toBe("1");
    ack(ref);
    expect(find("b")).toBe(el);
  });

  test("freeze portals inside of them", () => {
    const html = (text: string) =>
      `<div id="lock"><template id="portal" data-phx-portal="#target"><p id="content">${text}</p></template></div><i>${text}</i>`;
    const target = document.createElement("div");
    target.id = "target";
    socket = new LiveSocket("/live", Socket);
    root = rootContainer("");
    root.setAttribute("data-phx-session", "session");
    document.body.append(target);
    view = join(root);
    patch(html("0"));
    const content = find("#target > #content");
    expect(content.textContent).toBe("0");

    const outer = lock("#lock");
    patch(html("1"));
    expect(content.textContent).toBe("0");
    expect(find("i").textContent).toBe("1");
    ack(outer);
    expect(content.textContent).toBe("1");

    const inner = lock("#content");
    patch(html("2"));
    expect(content.textContent).toBe("1");
    ack(inner);
    expect(content.textContent).toBe("2");
    expect(find("#target > #content")).toBe(content);
  });

  test.each([undefined, "server", ""])(
    "restore a parked input inside a portal with incoming value %p",
    (value) => {
      start("");
      const target = document.createElement("aside");
      target.id = "target";
      document.body.append(target);
      const portal = (children: string) =>
        `<template id="portal" data-phx-portal="#target"><section id="content">${children}</section></template>`;
      patch(portal('<div id="dst"></div><input id="item" phx-hook="Hook">'));
      const original = find<HTMLInputElement>("#item");
      original.value = "typed";
      const itemRef = lock("#item");
      const dstRef = lock("#dst");
      const unlocked = jest.fn();
      original.addEventListener(`phx:undo-lock:${itemRef}`, unlocked);
      const valueAttr = value === undefined ? "" : ` value="${value}"`;
      const destination = `<div id="dst"><input id="item" phx-hook="Hook"${valueAttr}></div>`;
      patch(portal(destination));
      expect(find("#item")).toBeNull();
      ack(itemRef);
      expect(unlocked).toHaveBeenCalledTimes(1);
      expect(find("#item")).toBeNull();
      view.undoRefs(dstRef, "event", null, () =>
        patch(portal(destination + "<div>footer</div>")),
      );
      expect(find("#dst + div")?.textContent).toBe("footer");
      expect(find("#target #dst > #item")).toBe(original);
      expect(original.value).toBe(value ?? "typed");
      expect(calls.filter((call) => call === "mounted item")).toHaveLength(1);
      expect(calls).not.toContain("destroyed item");
    },
  );

  test("retain parked portal nodes across an unrelated update", () => {
    start("");
    const target = document.createElement("aside");
    target.id = "target";
    document.body.append(target);
    const input = '<input id="item">';
    update({
      0: {
        r: 1,
        s: [
          '<div><template id="portal" data-phx-portal="#target"><section id="content">',
          "</section></template></div>",
        ],
        0: '<div id="dst"></div>' + input,
      },
      1: "before",
      s: ["", "<p>", "</p>"],
    });
    const item = find<HTMLInputElement>("#item");
    const ref = lock("#dst");
    update({ 0: { 0: '<div id="dst">' + input + "</div>" } });
    expect(find("#item")).toBeNull();
    update({ 1: "after" });
    ack(ref);
    expect(find("#target #dst > #item")).toBe(item);
  });

  test("don't freeze nested LiveViews", () => {
    const child =
      '<div id="child" data-phx-session="child" data-phx-parent-id="root" data-phx-root-id="root"></div>';
    start(`<div id="lock">${child}<p>0</p></div>`);
    const parentView = view;
    const childView: any = socket.getViewByEl(find("#child"));
    stubChannel(childView);
    childView.onJoin({
      rendered: { 0: "", s: ["", ""] },
      liveview_version: socket.version(),
    });
    const ref = lock("#lock");
    view = childView;
    patch("<b>child 1</b>");
    expect(find("#child").innerHTML).toBe("<b>child 1</b>");
    view = parentView;
    patch(`<div id="lock">${child}<p>1</p></div>`);
    view = childView;
    patch("<b>child 2</b>");
    view = parentView;
    ack(ref);
    expect(find("#lock").textContent).toBe("child 21");
  });

  test.each(["full", "partial"])(
    "%s release finds an explicit parent lock parked by a child LiveView",
    (release) => {
      start(
        '<button id="submit"></button><div id="child" data-phx-session="child" data-phx-parent-id="root" data-phx-root-id="root"></div>',
      );
      const child: any = socket.getViewByEl(find("#child"));
      stubChannel(child);
      child.onJoin({
        rendered: {
          0: '<div id="dst"></div><b id="item">old</b><i>old</i>',
          s: ["", ""],
        },
        liveview_version: socket.version(),
      });
      child.isConnected = () => true;
      const item = find("#item");
      const [parentRef] = view.putRef(
        [{ el: find("#submit"), lock: true, loading: true }],
        "event",
        "click",
        { loading: "#item" },
      );
      const unlocked = jest.fn();
      item.addEventListener(`phx:undo-lock:${parentRef}`, unlocked);
      child.update(
        { 0: '<div id="dst"></div><b id="item">new</b><i>new</i>' },
        [],
      );
      expect(item.textContent).toBe("old");
      expect(find("#child i").textContent).toBe("new");

      const [childRef] = child.putRef(
        [{ el: find("#dst"), lock: true, loading: true }],
        "event",
        "click",
      );
      child.update(
        { 0: '<div id="dst"><b id="item">new</b></div><i>new</i>' },
        [],
      );
      expect(find("#item")).toBeNull();
      if (release === "partial") {
        view.undoRefs(parentRef, "event", [item]);
        expect(find("#submit").hasAttribute("data-phx-ref-lock")).toBe(true);
      } else {
        ack(parentRef);
      }
      expect(unlocked).toHaveBeenCalledTimes(1);
      expect(item.hasAttribute("data-phx-ref-lock")).toBe(false);
      expect(item.hasAttribute("data-phx-ref-loading")).toBe(false);
      expect(find("#dst").hasAttribute("data-phx-ref-lock")).toBe(true);
      child.undoRefs(childRef, "event");
      expect(find("#dst > #item")).toBe(item);
      expect(item.textContent).toBe("new");
    },
  );

  test("move an element out of a lock immediately", () => {
    start('<div id="lock"><p>0</p><b id="b">0</b></div><div id="out"></div>');
    const el = find("#b");
    const ref = lock("#lock");
    patch('<div id="lock"><p>1</p></div><div id="out"><b id="b">1</b></div>');
    expect(document.querySelectorAll("#b").length).toBe(1);
    expect(find("#out > #b")).toBe(el);
    expect(el.textContent).toBe("1");
    expect(find("#lock > p").textContent).toBe("0");
    ack(ref);
    expect(find("#lock").innerHTML).toBe("<p>1</p>");
  });

  test("keep an element in a lock if its old parent leaves the lock", () => {
    start(
      '<div id="lock"><div id="parent"><b id="b">0</b></div></div><div id="out"></div>',
    );
    const el = find("#b");
    const ref = lock("#lock");
    patch(
      '<div id="lock"><b id="b">1</b></div><div id="out"><div id="parent"></div></div>',
    );
    expect(find("#out > #parent").innerHTML).toBe("");
    expect(document.querySelectorAll("#b").length).toBeLessThan(2);
    ack(ref);
    expect(find("#lock > #b")).toBe(el);
    expect(el.textContent).toBe("1");
  });

  test("keep elements nested if they move into a lock together", () => {
    start(
      '<div id="lock"></div><div id="x"><div id="a"><b id="b">0</b></div></div>',
    );
    const [a, b] = [find("#a"), find("#b")];
    const ref = lock("#lock");
    // Remove the unkeyed parent and move its children into the locked subtree.
    patch('<div id="lock"><div id="a"><b id="b">1</b></div></div>');
    expect(find("#x")).toBeNull();
    expect(b.parentElement).toBe(a);
    ack(ref);
    expect(find("#lock > #a > #b")).toBe(b);
    expect(b.textContent).toBe("1");
  });

  test("remove an element at the ack if the server removed it", () => {
    start('<div id="lock"><b id="b">0</b></div>');
    const outer = lock("#lock");
    patch('<div id="lock"></div>');
    lock("#b");
    ack(outer);
    expect(find("#b")).toBeNull();
    patch('<div id="lock"><b id="b">1</b></div>');
    expect(find("#b").textContent).toBe("1");
    expect(find("#b").hasAttribute("data-phx-ref-lock")).toBe(false);
  });

  test("render deferred function components again after the ack", () => {
    start("");
    update({
      0: {
        0: "0",
        1: { 0: "0", s: ["<i>", "</i>"], r: 1 },
        s: ['<div id="lock" class="', '">', "</div>"],
        r: 1,
      },
      1: "0",
      s: ["", '<p id="other">', "</p>"],
    });
    const ref = lock("#lock");
    update({ 0: { 0: "1", 1: { 0: "1" } } });
    // The next patch would skip both roots if their updates had been applied.
    update({ 1: "1" });
    expect(find("#lock").className).toBe("0 phx-click-loading");
    expect(find("#lock > i").textContent).toBe("0");
    ack(ref);
    expect(find("#lock").className).toBe("1");
    expect(find("#lock > i").textContent).toBe("1");
    expect(find("#other").textContent).toBe("1");
  });

  test("keep text that is typed into a locked form after an update", () => {
    start("");
    // Later diffs omit the input, so Rendered can mark it with data-phx-skip.
    update({
      0: "0",
      1: { s: ['<input id="input">'], r: 1 },
      s: ['<form id="form"><p>', "</p>", "</form>"],
    });
    const ref = lock("#form");
    update({ 0: "1" });
    find<HTMLInputElement>("#input").value = "typed";
    ack(ref);
    expect(find("#form > p").textContent).toBe("1");
    expect(find<HTMLInputElement>("#input").value).toBe("typed");
  });

  test("don't hide portals with a target inside of the LiveView", () => {
    const html = (text: string) =>
      `<div id="lock"><template id="portal" data-phx-portal="#target"><p id="content">${text}</p></template></div><div id="target"></div>`;
    start(html("0"));
    const content = find("#target > #content");
    const ref = lock("#lock");
    patch(html("1"));
    expect(find("#target > #content")).toBe(content);
    expect(content.textContent).toBe("0");
    ack(ref);
    expect(find("#target > #content")).toBe(content);
    expect(content.textContent).toBe("1");
  });

  describe("streams", () => {
    type Insert = [id: string, text: string, at?: number, limit?: number];
    const LI = ['<li id="', '">', "</li>"];
    const stream = (
      inserts: Insert[],
      deletes: string[] = [],
      reset = false,
    ) => ({
      k: {
        ...inserts.map(([id, text]) => ({ 0: id, 1: text })),
        kc: inserts.length,
      },
      // Insert metadata lists the newest item first. Entries follow insertion
      // order.
      stream: [
        "items",
        inserts
          .map(([id, _text, at = -1, limit = null]) => [id, at, limit, false])
          .reverse(),
        deletes,
        ...(reset ? [true] : []),
      ],
    });
    const items = () =>
      Array.from(find("#items").children)
        .map((li) => `${li.id}:${li.textContent}`)
        .join(" ");
    // The locked element contains the list.
    const startList = (inserts: Insert[]) => {
      start("");
      update({
        0: { ...stream(inserts), s: LI },
        s: [
          '<div id="lock"><ul id="items" phx-update="stream">',
          "</ul></div>",
        ],
      });
    };

    test("insert items after the ack", () => {
      startList([
        ["a", "0"],
        ["b", "0"],
      ]);
      const ref = lock("#lock");
      update({ 0: stream([["c", "1", 0]]) });
      expect(items()).toBe("a:0 b:0");
      ack(ref);
      expect(items()).toBe("c:1 a:0 b:0");
    });

    test("delete items after the ack", () => {
      startList([
        ["a", "0"],
        ["b", "0"],
      ]);
      const ref = lock("#lock");
      update({ 0: stream([], ["a"]) });
      expect(items()).toBe("a:0 b:0");
      ack(ref);
      expect(items()).toBe("b:0");
    });

    test("reset after the ack", () => {
      startList([
        ["a", "0"],
        ["b", "0"],
      ]);
      const ref = lock("#lock");
      update({ 0: stream([["c", "1"]], [], true) });
      expect(items()).toBe("a:0 b:0");
      ack(ref);
      expect(items()).toBe("c:1");
    });

    test("apply all operations in order after the ack", () => {
      startList([
        ["a", "0"],
        ["b", "0"],
      ]);
      const ref = lock("#lock");
      update({ 0: stream([["c", "1"]]) });
      update({ 0: stream([], ["a"]) });
      update({ 0: stream([["d", "2", 0]]) });
      update({ 0: stream([["b", "3"]]) });
      update({ 0: stream([["b", "4"]]) });
      expect(items()).toBe("a:0 b:0");
      ack(ref);
      expect(items()).toBe("d:2 b:4 c:1");
    });

    test("apply limits after the ack", () => {
      startList([["a", "0"]]);
      const ref = lock("#lock");
      ["b", "c", "d"].forEach((id) =>
        update({ 0: stream([[id, "1", -1, -2]]) }),
      );
      expect(items()).toBe("a:0");
      ack(ref);
      expect(items()).toBe("c:1 d:1");
    });

    describe("an item that is updated and then removed by a limit", () => {
      const startHooks = () => {
        start("");
        update({
          0: {
            ...stream([
              ["a", "0"],
              ["b", "0"],
            ]),
            s: ['<li id="', '" phx-hook="Hook">', "</li>"],
          },
          s: [
            '<div id="lock"><ul id="items" phx-update="stream">',
            "</ul></div>",
          ],
        });
        calls = [];
      };
      const destroyed = ["beforeUpdate b", "mounted c", "destroyed b"];

      test("is destroyed", () => {
        startHooks();
        update({
          0: stream([
            ["b", "1"],
            ["c", "1", 0, 2],
          ]),
        });
        expect(items()).toBe("c:1 a:0");
        expect(calls).toEqual(destroyed);
      });

      test("gets no callbacks if it is new", () => {
        startHooks();
        update({
          0: stream([
            ["c", "1", 0, 2],
            ["d", "1", 0, 2],
            ["e", "1", 0, 2],
          ]),
        });
        expect(items()).toBe("e:1 d:1");
        expect(calls.sort()).toEqual([
          "destroyed a",
          "destroyed b",
          "mounted d",
          "mounted e",
        ]);
      });

      test("is destroyed if the ack shows both operations", () => {
        startHooks();
        const ref = lock("#lock");
        update({ 0: stream([["b", "1"]]) });
        update({ 0: stream([["c", "1", 0, 2]]) });
        expect(calls).toEqual([]);
        ack(ref);
        expect(items()).toBe("c:1 a:0");
        expect(calls).toEqual(destroyed);
      });

      // Collect the IDs of items that ran phx-remove.
      const startRemove = () => {
        start("");
        const remove = JSON.stringify([
          ["dispatch", { event: "removed", bubbles: true }],
        ]);
        update({
          0: {
            ...stream([
              ["a", "0"],
              ["b", "0"],
            ]),
            s: ['<li id="', `" phx-remove='${remove}'>`, "</li>"],
          },
          s: ['<ul id="items" phx-update="stream">', "</ul>"],
        });
        const removed: string[] = [];
        root.addEventListener("removed", (e) =>
          removed.push((e.target as Element).id),
        );
        return removed;
      };

      test("executes phx-remove if it was on the page", () => {
        const removed = startRemove();
        update({
          0: stream([
            ["b", "1"],
            ["c", "1", 0, 2],
          ]),
        });
        expect(items()).toBe("c:1 a:0");
        expect(removed).toEqual(["b"]);
      });

      test("doesn't execute phx-remove if it is new", () => {
        const removed = startRemove();
        update({
          0: stream([
            ["c", "1", 0, 2],
            ["d", "1", 0, 2],
            ["e", "1", 0, 2],
          ]),
        });
        expect(items()).toBe("e:1 d:1");
        expect(removed).toContain("a");
        expect(removed).not.toContain("c");
      });
    });

    // Each LiveView numbers streams from zero, so nested views can reuse a ref.
    test("ignore the items of a nested LiveView with the same stream ref", () => {
      start("");
      const child =
        '<div id="child" data-phx-session="child" data-phx-parent-id="root" data-phx-root-id="root"></div>';
      update({
        0: { ...stream([]), s: LI },
        1: "0",
        s: [
          '<ul id="items" phx-update="stream">',
          `</ul><div id="lock">${child}</div><p>`,
          "</p>",
        ],
      });
      const childView: any = socket.getViewByEl(find("#child"));
      stubChannel(childView);
      childView.onJoin({
        rendered: {
          0: { ...stream([["x", "0"]]), s: LI },
          s: ['<ul id="child-items" phx-update="stream">', "</ul>"],
        },
        liveview_version: socket.version(),
      });
      lock("#lock");
      update({ 0: stream([["c", "1"]], [], true) });
      expect(items()).toBe("c:1");
      expect(find("#child-items").children).toHaveLength(1);
      // The patch applied the reset, so the next render should omit it.
      expect(view.rendered.streams.size).toBe(0);
    });

    test("update a list immediately if it moves out of the lock", () => {
      start("");
      const list = (inserts: Insert[], deletes: string[] = []) => ({
        0: { ...stream(inserts, deletes), s: LI },
        s: ['<ul id="items" phx-update="stream">', "</ul>"],
      });
      update({
        0: list([
          ["a", "0"],
          ["b", "0"],
        ]),
        1: "",
        s: ['<div id="lock">', '</div><div id="out">', "</div>"],
      });
      lock("#lock");
      update({ 0: "", 1: list([["b", "1", 0]], ["a"]) });
      expect(find("#out > #items")).not.toBeNull();
      expect(items()).toBe("b:1");
    });

    test("keep updates of a locked list that moves into another lock", () => {
      start("");
      const list = (inserts: Insert[]) => ({
        0: { ...stream(inserts), s: LI },
        s: [
          '<div id="list"><ul id="items" phx-update="stream">',
          "</ul></div>",
        ],
      });
      update({
        0: "",
        1: { 0: list([["a", "0"]]), s: ["<i>", "</i>"] },
        s: ['<div id="lock">', '</div><div id="out">', "</div>"],
      });
      lock("#list");
      update({ 1: { 0: { 0: stream([["b", "1"]]) } } });
      expect(items()).toBe("a:0");
      const ref = lock("#lock");
      // Remove the unkeyed parent.
      update({ 0: list([]), 1: "" });
      ack(ref);
      expect(find("#lock > #list > #items")).not.toBeNull();
      expect(items()).toBe("a:0 b:1");
    });
  });

  describe("components", () => {
    const component = (id: string, text: string) => ({
      0: text,
      s: [`<div id="${id}">`, "</div>"],
      r: 1,
    });
    let pushed: number[][];
    const startComponents = (diff: object) => {
      start("");
      pushed = [];
      jest.spyOn(view, "pushWithReply").mockImplementation((...args: any[]) => {
        if (args[1] === "cids_will_destroy") pushed.push(args[2].cids);
        return new Promise(() => {});
      });
      update(diff);
    };

    test("report a component that is removed before it is shown", () => {
      startComponents({ 0: "", s: ['<div id="lock">', "</div>"] });
      const ref = lock("#lock");
      update({ 0: 1, c: { 1: component("c", "0") } });
      update({ 0: "" });
      expect(pushed).toEqual([[1]]);
      ack(ref);
      expect(find("#c")).toBeNull();
    });

    test("report a component that is removed with its locked element", () => {
      startComponents({
        0: { 0: "", s: ['<div id="lock">', "</div>"] },
        s: ["<section>", "</section>"],
      });
      lock("#lock");
      update({ 0: { 0: 1 }, c: { 1: component("c", "0") } });
      expect(pushed).toEqual([]);
      update({ 0: "" });
      expect(find("#lock")).toBeNull();
      expect(pushed).toEqual([[1]]);
    });

    test("find the removed components with one query", () => {
      const cids = Array.from({ length: 20 }, (_, i) => i + 1);
      startComponents({
        0: {
          k: { ...cids.map((cid) => ({ 0: cid })), kc: cids.length },
          s: ["", ""],
        },
        1: "0",
        c: Object.fromEntries(
          cids.map((cid) => [cid, component(`c${cid}`, "0")]),
        ),
        s: ["", '<button id="lock">', "</button>"],
      });
      const ref = lock("#lock");
      const query = jest.spyOn(document, "querySelector");
      const walk = jest.spyOn(view.rendered, "reachableCIDs");
      // The deferred button update triggers a check of all components.
      update({ 1: "1" });
      expect(query).not.toHaveBeenCalled();
      ack(ref);
      // With no deferred updates, the view skips the tree traversal.
      update({ 0: { k: { kc: 0 } } });
      expect(pushed).toEqual([cids]);
      expect(query).not.toHaveBeenCalled();
      expect(walk).not.toHaveBeenCalled();
      query.mockRestore();
    });

    test("don't report a component that moves into a lock", () => {
      startComponents({
        0: "",
        1: 1,
        c: { 1: component("c", "0") },
        s: ['<div id="lock">', '</div><div id="out">', "</div>"],
      });
      const el = find("#c");
      const ref = lock("#lock");
      update({ 0: 1, 1: "" });
      expect(pushed).toEqual([]);
      ack(ref);
      expect(find("#lock > #c")).toBe(el);
      expect(pushed).toEqual([]);
    });

    test("move a component and its old parent into a lock separately", () => {
      startComponents({
        0: "",
        1: "",
        2: 1,
        c: {
          1: { 0: 2, s: ['<div id="parent">', "</div>"], r: 1 },
          2: component("b", "0"),
        },
        s: ['<div id="lock">', "", '</div><div id="out">', "</div>"],
      });
      const [parent, b] = [find("#parent"), find("#b")];
      const ref = lock("#lock");
      update({ 0: 1, 1: 2, 2: "", c: { 1: { 0: "" } } });
      expect(document.querySelectorAll("#b").length).toBeLessThan(2);
      ack(ref);
      expect(find("#lock").children).toEqual(
        expect.objectContaining({ 0: parent, 1: b, length: 2 }),
      );
      expect(parent.innerHTML).toBe("");
      expect(pushed).toEqual([]);
    });

    test("keep a component update if an element around the lock is locked later", () => {
      startComponents({
        0: 1,
        c: { 1: component("c", "0") },
        s: ['<div id="outer"><div id="inner">', "</div></div>"],
      });
      lock("#inner");
      update({ 0: "" });
      const outer = lock("#outer");
      update({ c: { 1: { 0: "1" } } });
      expect(find("#c").textContent).toBe("0");
      ack(outer);
      expect(find("#c")).toBeNull();
    });
  });

  test("don't create a copy of the page if nothing is locked", () => {
    start("<p>0</p>");
    const clone = jest.spyOn(Node.prototype, "cloneNode");
    patch("<p>1</p>");
    expect(clone).not.toHaveBeenCalled();
    clone.mockRestore();
  });
});
