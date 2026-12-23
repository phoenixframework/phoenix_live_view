import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

// The server deletes an item from one stream and inserts it into another one. It doesn't
// render a LiveComponent in the item again if the component did not change.
describe("stream items that move to another stream", () => {
  let socket: LiveSocket;
  let view: any;
  let calls: string[];

  const byId = (id: string) => document.getElementById(id) as any;
  const update = (diff: object) =>
    view.update(JSON.parse(JSON.stringify(diff)), []);
  const items = (
    index: number,
    ids: string[],
    deletes: string[] = [],
    tag = "li",
  ) => ({
    k: { ...ids.map((id) => ({ 0: id, 1: 1 })), kc: ids.length },
    stream: [`${index}`, ids.map((id) => [id, -1, null, false]), deletes],
    s: [`<${tag} id="`, '">', `</${tag}>`],
  });
  const component = {
    0: "text",
    s: [
      '<div id="card" phx-hook="Hook"><button id="button">',
      "</button></div>",
    ],
    r: 1,
  };

  beforeEach(() => {
    calls = [];
    const Hook = {
      mounted: () => calls.push("mounted"),
      destroyed: () => calls.push("destroyed"),
    };
    socket = new LiveSocket("/live", Socket, { hooks: { Hook } });
    const el = rootContainer("");
    el.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(el, socket);
    view.pushWithReply = () => new Promise(() => {});
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test.each([
    [0, 1, null],
    [1, 0, null],
    [0, 1, "item"],
    [1, 0, "item"],
    [0, 1, "button"],
    [1, 0, "button"],
  ])("keep their elements (from %i to %i, locked: %s)", (from, to, locked) => {
    const lists = (place: number, deletes: string[] = []) =>
      Object.fromEntries(
        [0, 1].map((index) => [
          index,
          index === place ? items(index, ["item"]) : items(index, [], deletes),
        ]),
      );
    update({
      ...lists(from),
      s: [
        '<ul id="list-0" phx-update="stream">',
        '</ul><ul id="list-1" phx-update="stream">',
        "</ul>",
      ],
      c: { 1: component },
    });
    const els = ["item", "card", "button"].map(byId);
    const elements = [
      { el: byId(locked || "item"), lock: true, loading: true },
    ];
    const [ref] = locked ? view.putRef(elements, "event", "click") : [null];
    update(lists(to, ["item"]));
    expect(["item", "card", "button"].map(byId)).toEqual(els);
    expect(byId(`list-${to}`).contains(byId("card"))).toBe(true);
    expect(byId("button").textContent).toBe("text");
    if (locked) view.undoRefs(ref, "event");
    expect(byId("button").textContent).toBe("text");
    expect(document.querySelectorAll("[id=item]")).toHaveLength(1);
  });

  const page = (lists: object) => ({
    ...lists,
    s: ['<div id="box-0">', '</div><div id="box-1">', "</div>"],
    c: { 1: component },
  });
  const list = (index: number, content: object) => ({
    0: content,
    s: [`<p></p><div id="list-${index}" phx-update="stream">`, "</div>"],
  });
  const cases = [0, 1].flatMap((from) =>
    [[], [from], [1 - from], [0, 1]].flatMap((locked) =>
      [true, false].map((isNew) => [from, locked, isNew] as const),
    ),
  );

  test.each(cases)(
    "can get another tag (from %i, locked boxes: %j, new list: %s)",
    (from, locked, isNew) => {
      const to = 1 - from;
      update(
        page({
          [from]: list(from, items(from, ["item"])),
          [to]: isNew ? "" : list(to, items(to, [], [], "article")),
        }),
      );
      const elements = locked.map((index) => ({
        el: byId(`box-${index}`),
        lock: true,
        loading: true,
      }));
      const [ref] = view.putRef(elements, "event", "click");
      const { s: _s, ...inserts } = items(to, ["item"], [], "article");
      update({
        [from]: { 0: items(from, [], ["item"]) },
        [to]: isNew
          ? list(to, items(to, ["item"], [], "article"))
          : { 0: inserts },
      });
      view.undoRefs(ref, "event");
      expect(document.querySelectorAll("[id=item]")).toHaveLength(1);
      expect(byId("item").nodeName).toBe("ARTICLE");
      expect(byId(`list-${to}`).contains(byId("card"))).toBe(true);
      expect(byId("button").textContent).toBe("text");
      const hooks = Object.values<any>(view.viewHooks);
      expect(hooks.map(({ el }) => el)).toEqual([byId("card")]);
    },
  );

  test("stop their hooks if they are not rendered again", () => {
    update(page({ 0: list(0, items(0, ["item"])), 1: "" }));
    const { s: _s, ...removed } = items(0, [], ["item"]);
    removed.stream[1] = [["item", -1, null, false]];
    update({ 0: { 0: removed } });
    expect(byId("item")).toBeNull();
    expect(calls).toEqual(["mounted", "destroyed"]);
    expect(Object.keys(view.viewHooks)).toEqual([]);
  });

  const strip = ({ s: _s, ...diff }: any) => diff;
  const moves = [0, 1].flatMap((from) =>
    ["reset", "delete", "reset the old one"].flatMap((then) =>
      [true, false].map((isLocked) => [from, then, isLocked] as const),
    ),
  );
  test.each(moves)(
    "belong to the new stream (from %i, then: %s, item is locked: %s)",
    (from, then, isLocked) => {
      const to = 1 - from;
      const lock = (id: string) => {
        const elements = [{ el: byId(id), lock: true, loading: true }];
        const [ref] = view.putRef(elements, "event", "click");
        return () => view.undoRefs(ref, "event");
      };
      update({
        [from]: items(from, ["item"]),
        [to]: items(to, []),
        s: [
          '<div id="box"><ul id="list-0" phx-update="stream">',
          '</ul><ul id="list-1" phx-update="stream">',
          "</ul></div>",
        ],
        c: { 1: component },
      });
      const release = lock("box");
      const releaseItem = isLocked ? lock("item") : () => {};
      update({
        [from]: strip(items(from, [], ["item"])),
        [to]: strip(items(to, ["item"])),
      });
      release();
      expect(byId("item").getAttribute("data-phx-stream")).toBe(`${to}`);

      const releaseAgain = lock("box");
      const isOldReset = then === "reset the old one";
      const change = items(isOldReset ? from : to, []);
      if (then === "delete") change.stream[2] = ["item"];
      else change.stream.push(true as any);
      update({ [isOldReset ? from : to]: strip(change) });
      releaseAgain();
      releaseItem();
      expect(byId("item") !== null).toBe(isOldReset);
    },
  );
});
