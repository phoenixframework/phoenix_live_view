import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

describe("streams", () => {
  type Insert = [id: string, at?: number, limit?: number];
  let socket: LiveSocket;
  let view: any;
  let calls: string[];

  const find = (selector: string): HTMLElement =>
    document.querySelector(selector)!;
  const ids = (selector: string) =>
    Array.from(find(selector).children)
      .map(({ id }) => id)
      .join(" ");
  const stream = (
    ref: string,
    inserts: Insert[],
    deletes: string[] = [],
    reset = false,
  ) => ({
    k: { ...inserts.map(([id]) => ({ 0: id })), kc: inserts.length },
    stream: [
      ref,
      inserts
        .map(([id, at = -1, limit = null]) => [id, at, limit, false])
        .reverse(),
      deletes,
      ...(reset ? [true] : []),
    ],
  });
  const initial = (...args: Parameters<typeof stream>) => ({
    ...stream(...args),
    s: ['<li id="', '" phx-hook="Hook"></li>'],
  });
  const list = (id: string, ...args: Parameters<typeof stream>) => ({
    0: initial(...args),
    s: [`<ul id="${id}" phx-update="stream">`, "</ul>"],
  });
  const update = (diff: object) => view.update(diff, []);

  beforeEach(() => {
    calls = [];
    const Hook = {
      mounted(this: any) {
        calls.push(`mounted ${this.el.id}`);
      },
      destroyed(this: any) {
        calls.push(`destroyed ${this.el.id}`);
      },
    };
    socket = new LiveSocket("/live", Socket, { hooks: { Hook } });
    const root = rootContainer("");
    root.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(root, socket);
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test("disjoint filters of one stream keep their own rows on join and reset", () => {
    // Both comprehensions use the same ref, with opposite :if filters.
    const rendered = {
      0: list("left", "0", [["a"]]),
      1: list("right", "0", [["b"]]),
      s: ["", "", ""],
    };
    view.onJoin({ rendered, liveview_version: socket.version() });
    expect([ids("#left"), ids("#right")]).toEqual(["a", "b"]);
    const ref = view.ref;
    view.putRef([{ el: find("#left"), lock: true }], "event", "click");
    update({
      0: { 0: stream("0", [["c"]], [], true) },
      1: { 0: stream("0", [["d"]], [], true) },
    });
    expect([ids("#left"), ids("#right")]).toEqual(["a", "d"]);
    view.undoRefs(ref, "event");
    expect([ids("#left"), ids("#right")]).toEqual(["c", "d"]);
    expect(view.rendered.streams.size).toBe(0);
  });

  test("reset two filters of one stream in the same list", () => {
    update({
      0: initial("0", [["a"]]),
      1: initial("0", [["b"]]),
      s: ['<ul id="items" phx-update="stream">', "", "</ul>"],
    });
    update({
      0: stream("0", [["c"]], [], true),
      1: stream("0", [["d"]], [], true),
    });
    expect(ids("#items")).toBe("c d");
  });

  test.each([false, true])(
    "a deleted insert still applies its limit (locked=%s)",
    (locked) => {
      update({
        0: initial("0", [["a"]]),
        1: initial("1", []),
        s: ['<ul id="items" phx-update="stream">', "", "</ul>"],
      });
      const ref = view.ref;
      if (locked)
        view.putRef([{ el: find("#items"), lock: true }], "event", "click");
      update({ 1: stream("1", [["b", -1, -1]]) });
      update({ 1: stream("1", [], ["b"]) });
      if (locked) {
        expect(ids("#items")).toBe("a");
        view.undoRefs(ref, "event");
      }
      expect(ids("#items")).toBe("");
      expect(find("#items").children).toHaveLength(0);
      expect(view.rendered.streams.size).toBe(0);
    },
  );

  test("queue plain inserts until the locked list can be patched", () => {
    update({
      0: list("items", "0", [["a"]]),
      1: "old",
      s: ["", "<p>", "</p>"],
    });
    const ref = view.ref;
    view.putRef([{ el: find("#items"), lock: true }], "event", "click");
    const render = jest.spyOn(view, "renderContainer");
    const insert = (id: string) => ({ 0: stream("0", [[id, -1, -3]]) });
    for (const id of ["b", "c", "d", "e"]) update({ 0: insert(id) });
    expect(render).toHaveBeenCalledTimes(1);
    // A mixed diff must patch the visible content immediately.
    update({ 0: insert("f"), 1: "new" });
    expect(find("p").textContent).toBe("new");
    expect(ids("#items")).toBe("a");
    update({ 0: insert("g") });
    view.undoRefs(ref, "event");
    expect(ids("#items")).toBe("e f g");
    expect(view.rendered.streams.size).toBe(0);
    update({ 0: insert("h") });
    expect(ids("#items")).toBe("f g h");
  });

  test("a locked item does not postpone inserts in its list", () => {
    update(list("items", "0", [["a"]]));
    const ref = view.ref;
    view.putRef([{ el: find("#a"), lock: true }], "event", "click");
    update({ 0: stream("0", [["a"]]) });
    update({ 0: stream("0", [["b"]]) });
    expect(ids("#items")).toBe("a b");
    view.undoRefs(ref, "event");
    expect(ids("#items")).toBe("a b");
  });

  // Moving an item while morphdom adds its siblings caused an endless loop.
  test("add items at a positive index together with their container", () => {
    update({ 0: "", s: ["", ""] });
    update({ 0: list("list", "0", [["a", 1], ["b", 1], ["c", 1]]) }); // prettier-ignore
    expect(ids("#list")).toBe("a c b");
    expect(calls.sort()).toEqual(["mounted a", "mounted b", "mounted c"]);
  });

  test("a limit preserves the function component in the empty state", () => {
    update({
      0: { 0: "Empty!", s: ["<span>", "</span>"], r: 1 },
      1: initial("0", [["a"]]),
      s: [
        '<ul id="list" phx-update="stream"><li id="empty">',
        "</li>",
        "</ul>",
      ],
    });
    const empty = find("#empty");
    update({ 1: stream("0", [["b", 0, 2]]) });
    expect(ids("#list")).toBe("b a empty");
    update({ 1: stream("0", [["c", 0, 2]]) });
    expect(ids("#list")).toBe("c b empty");
    update({ 1: stream("0", [], [], true) });
    expect(ids("#list")).toBe("empty");
    expect(find("#empty").textContent).toBe("Empty!");
    expect(find("#empty")).toBe(empty);
  });

  test.each([0, 1])("move to a new list at position %i", (to) => {
    const from = 1 - to;
    update({
      [from]: list("one", "0", [["a"], ["b"]]),
      [to]: "",
      s: ["", "", ""],
    });
    const b = find("#b");
    calls = [];
    update({
      [from]: { 0: stream("0", [], ["b"]) },
      [to]: list("two", "1", [["b"]]),
    });
    expect(find("#two > #b")).toBe(b);
    expect(b.getAttribute("data-phx-stream")).toBe("1");
    update({ [from]: { 0: stream("0", [], [], true) } });
    expect(find("#two > #b")).toBe(b);
    expect(calls).toEqual(["destroyed a"]);
  });

  describe("two streams sharing a container", () => {
    beforeEach(() => {
      update({
        0: initial("0", [["a"]]),
        1: initial("1", [["b"]]),
        s: ['<ul id="one" phx-update="stream">', "", "</ul>"],
      });
    });

    test("insert, reset and delete by ref", () => {
      expect(ids("#one")).toBe("a b");
      update({ 0: stream("0", [["c"]]), 1: stream("1", [["d"]]) });
      expect(ids("#one")).toBe("a b c d");
      update({ 0: stream("0", [["e"]], [], true) });
      expect(ids("#one")).toBe("b d e");
      update({ 1: stream("1", [], ["d"]) });
      expect(ids("#one")).toBe("b e");
      update({ 1: stream("1", [], [], true) });
      expect(ids("#one")).toBe("e");
    });

    test("a limit sees earlier inserts even if another stream later resets", () => {
      const ref = view.ref;
      view.putRef([{ el: find("#one"), lock: true }], "event", "click");
      update({ 0: stream("0", [["c"]]) });
      // The list is full, so the limit excludes d.
      update({ 1: stream("1", [["d", -1, 3]]) });
      update({ 0: stream("0", [], [], true) });
      view.undoRefs(ref, "event");
      expect(ids("#one")).toBe("b");
    });

    test("interleave inserts from different diffs while locked", () => {
      const ref = view.ref;
      view.putRef([{ el: find("#one"), lock: true }], "event", "click");
      update({ 1: stream("1", [["c"]]) });
      update({ 0: stream("0", [["d"]]) });
      update({ 1: stream("1", [["e"]]) });
      expect(ids("#one")).toBe("a b");
      view.undoRefs(ref, "event");
      expect(ids("#one")).toBe("a b c d e");
    });
  });

  describe("with two lists", () => {
    beforeEach(() => {
      update({
        0: list("one", "0", [["a"], ["b"], ["c"]]),
        1: list("two", "1", [["x"], ["y"]]),
        s: ["", "", ""],
      });
      calls = [];
    });

    test.each(["one", "two"])("move an item from list %s", (from) => {
      const [id, [remove, insert]] =
        from === "one" ? ["b", [0, 1]] : ["x", [1, 0]];
      const el = find(`#${id}`);
      update({
        [remove]: { 0: stream(`${remove}`, [], [id]) },
        [insert]: { 0: stream(`${insert}`, [[id, 1]]) },
      });
      expect(ids("#one")).toBe(from === "one" ? "a c" : "a x b c");
      expect(ids("#two")).toBe(from === "one" ? "x b y" : "y");
      expect(find(`#${id}`)).toBe(el);
      expect(calls).toEqual([]);
    });

    test("delete an item that client code moved to another list", () => {
      find("#two").prepend(find("#b"));
      update({ 0: { 0: stream("0", [], ["b"]) } });
      expect(ids("#one")).toBe("a c");
      expect(ids("#two")).toBe("x y");
      expect(calls).toEqual(["destroyed b"]);
    });

    test("reset leaves rows moved from another stream alone", () => {
      find("#two").prepend(find("#b"));
      update({ 1: { 0: stream("1", [["z"]], [], true) } });
      expect(ids("#two")).toBe("b z");
      update({ 0: { 0: stream("0", [], ["b"]) } });
      expect(ids("#two")).toBe("z");
    });

    test("only defer deletion of the row in a locked destination", () => {
      find("#two").prepend(find("#b"));
      const ref = view.ref;
      view.putRef([{ el: find("#two"), lock: true }], "event", "click");
      update({ 0: { 0: stream("0", [["d"]], ["b", "c"]) } });
      expect(ids("#one")).toBe("a d");
      expect(ids("#two")).toBe("b x y");
      update({ 0: { 0: stream("0", [["e"]]) } });
      view.undoRefs(ref, "event");
      expect(ids("#one")).toBe("a d e");
      expect(ids("#two")).toBe("x y");
      expect(view.rendered.streams.size).toBe(0);
    });

    test("confirm a move that client code already did", () => {
      const b = find("#b");
      find("#two").prepend(b);
      update({
        0: { 0: stream("0", [], ["b"]) },
        1: { 0: stream("1", [["b", 1]]) },
      });
      expect(ids("#one")).toBe("a c");
      expect(ids("#two")).toBe("x b y");
      expect(find("#b")).toBe(b);
      expect(calls).toEqual([]);
    });

    test("move an item into a locked list after the ack", () => {
      const b = find("#b");
      const ref = view.ref;
      view.putRef([{ el: find("#two"), lock: true }], "event", "click");
      update({
        0: { 0: stream("0", [], ["b"]) },
        1: { 0: stream("1", [["b", 0]]) },
      });
      expect(ids("#one")).toBe("a c");
      expect(ids("#two")).toBe("x y");
      view.undoRefs(ref, "event");
      expect(ids("#two")).toBe("b x y");
      expect(find("#b")).toBe(b);
      expect(calls).toEqual([]);
    });
  });

  describe.each([
    ["first", 1, 2],
    ["last", 2, 1],
  ])("move an item to the list in the %s component", (_name, to, from) => {
    const add = () =>
      update({ c: { [to]: { 0: stream(String(to), [["x", 0]]) } } });
    const remove = () =>
      update({ c: { [from]: { 0: stream(String(from), [], ["x"]) } } });

    beforeEach(() => {
      const component = (cid: number) => ({
        ...list(`list-${cid}`, String(cid), [
          [`item-${cid}`],
          ...(cid === from ? [["x"] as Insert] : []),
        ]),
        r: 1,
      });
      update({
        0: 1,
        1: 2,
        s: ["", "", ""],
        c: { 1: component(1), 2: component(2) },
      });
      calls.length = 0;
    });

    test("if the new list updates first", () => {
      const x = find("#x");
      add();
      expect(ids(`#list-${to}`)).toBe(`x item-${to}`);
      remove();
      expect(ids(`#list-${to}`)).toBe(`x item-${to}`);
      expect(ids(`#list-${from}`)).toBe(`item-${from}`);
      expect(find("#x")).toBe(x);
      expect(calls).toEqual([]);
    });

    test("if the old list updates first", () => {
      remove();
      add();
      expect(ids(`#list-${to}`)).toBe(`x item-${to}`);
      expect(ids(`#list-${from}`)).toBe(`item-${from}`);
      expect(calls).toEqual(["destroyed x", "mounted x"]);
    });
  });
});
