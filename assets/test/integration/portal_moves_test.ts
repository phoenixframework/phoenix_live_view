import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

// A component keeps its element if one diff moves it between a portal and the rest
// of the view. The diffs have the same format as those of Phoenix.LiveView.Diff.
describe("moves between portals and the view", () => {
  let socket: LiveSocket;
  let view: any;
  let calls: string[];

  const CARD = 9;
  const card = {
    0: {
      k: { 0: { 0: "row" }, kc: 1 },
      stream: ["1", [["row", -1, null, false]], []],
      s: ['<li id="', '"></li>'],
    },
    s: [
      '<div id="card" phx-hook="Card"><ul id="rows" phx-update="stream">',
      "</ul></div>",
    ],
    r: 1,
  };
  const portal = (id: string, target = "body") => [
    `<template id="${id}" data-phx-portal="${target}"><div id="${id}-root">`,
    "</div></template>",
  ];
  const byId = (id: string) => document.getElementById(id);
  const update = (diff: object) =>
    view.update(JSON.parse(JSON.stringify(diff)), []);

  beforeEach(() => {
    calls = [];
    const Card = {
      mounted: () => calls.push("mounted"),
      destroyed: () => calls.push("destroyed"),
    };
    socket = new LiveSocket("/live", Socket, { hooks: { Card } });
    const el = rootContainer("");
    el.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(el, socket);
    view.pushWithReply = (_ref: any, event: string) => {
      calls.push(event);
      return new Promise(() => {});
    };
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  const expectMove = (diff: object, parentId: string) => {
    const el = byId("card")!;
    update(diff);
    expect(byId("card")).toBe(el);
    expect(document.querySelectorAll("[id=card]")).toHaveLength(1);
    expect(byId(parentId)!.contains(el)).toBe(true);
    expect(el.querySelectorAll("li")).toHaveLength(1);
    expect(calls).toEqual(["mounted"]);
  };

  // the LiveView has three places: the list and two portals
  const s = ['<div id="list">', "</div>", "", ""];
  const [open, close] = portal("a");
  const [openB, closeB] = portal("b");
  const places = (list: any, a: any, b: any) => ({
    0: list,
    1: { 0: a, s: [open, close] },
    2: { 0: b, s: [openB, closeB] },
  });
  const place = (name: string) =>
    places(
      name === "list" ? CARD : "",
      name === "a" ? CARD : "",
      name === "b" ? CARD : "",
    );

  test.each([
    ["list", "a"],
    ["a", "list"],
    ["a", "b"],
    ["b", "a"],
  ])("in the LiveView from %s to %s", (from, to) => {
    update({ ...place(from), s, c: { [CARD]: card } });
    expectMove(place(to), to === "list" ? "list" : `${to}-root`);
  });

  test.each([
    ["list", "a"],
    ["a", "list"],
  ])("in a component from %s to %s", (from, to) => {
    const outer = { ...place(from), s: ["<div>" + s[0], s[1], "", "</div>"] };
    update({ 0: 1, s: ["", ""], c: { 1: { ...outer, r: 1 }, [CARD]: card } });
    expectMove({ c: { 1: place(to) } }, to === "list" ? "list" : "a-root");
  });

  test("into a new wrapper in a portal", () => {
    update({ ...place("list"), s, c: { [CARD]: card } });
    const wrapped = { 0: CARD, s: ["<section><p>", "</p></section>"] };
    expectMove(places("", wrapped, ""), "a-root");
  });

  test("into and out of a nested portal", () => {
    const nested = (content: any) => ({ 0: content, s: [openB, closeB] });
    const tree = (list: any, content: any) => ({
      0: list,
      1: { 0: nested(content), s: [open, close] },
    });
    const s = ['<div id="list">', "</div>", ""];
    update({ ...tree(CARD, ""), s, c: { [CARD]: card } });
    expectMove(tree("", CARD), "b-root");
    expectMove(tree(CARD, ""), "list");
  });

  test("while the portal is added or removed", () => {
    const s = ['<div id="list">', "</div>", ""];
    update({ 0: CARD, 1: "", s, c: { [CARD]: card } });
    expectMove({ 0: "", 1: { 0: CARD, s: [open, close] } }, "a-root");
    expectMove({ 0: CARD, 1: "" }, "list");
    expect(byId("a-root")).toBeNull();
  });

  test("removes a component that is not placed again", () => {
    update({ ...place("a"), s, c: { [CARD]: card } });
    update(place(""));
    expect(byId("card")).toBeNull();
    expect(calls).toEqual(["mounted", "destroyed", "cids_will_destroy"]);
  });

  test("uses the new target if the patch removes the old one", () => {
    const target = (id: string) =>
      `<div id="${id}" class="target" data-id="${id}"></div>`;
    const [open, close] = portal("a", ".target");
    update({
      0: target("old"),
      1: CARD,
      s: ["", open, close],
      c: { [CARD]: card },
    });
    expect(byId("old")!.contains(byId("card"))).toBe(true);
    expectMove({ 0: "<p></p>" + target("new") }, "new");
    expect(byId("old")).toBeNull();
  });

  test("throws if the patch removes the target", () => {
    const [open, close] = portal("a", "#target");
    update({ 0: '<div id="target"></div>', 1: "", s: ["", open, close] });
    expect(() => update({ 0: '<p id="other"></p>' })).toThrow(
      "portal target with selector #target not found",
    );
    expect(byId("target")).toBeNull();
  });

  test("disappear with an element that phx-remove removes", async () => {
    const transition =
      '[["transition",{"time":10,"transition":[["a"],["b"],["c"]]}]]';
    const modal = [`<div id="modal" phx-remove='${transition}'>`, "</div>"];
    const nested = { 0: { 0: CARD, s: [openB, closeB] }, s: [open, close] };
    update({ 0: { 0: nested, s: modal }, s: ["", ""], c: { [CARD]: card } });
    expect(byId("card")).not.toBeNull();
    update({ 0: "" });
    expect(byId("card")).not.toBeNull();
    while (byId("modal")) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(byId("a-root")).toBeNull();
    expect(byId("b-root")).toBeNull();
    expect(calls).toEqual(["mounted", "destroyed", "cids_will_destroy"]);
  });

  test.each([[true], [false]])(
    "keep content that moves to an element around its target (old target: %s)",
    (keepsOld) => {
      const target = '<div id="target"></div>';
      const template = (selector: string) => portal("a", selector).join("text");
      update({ 0: template("#target"), 1: target, s: ["", "", ""] });
      update({ 0: template("body"), 1: keepsOld ? target : "" });
      expect(byId("a-root")!.parentElement).toBe(document.body);
      expect(byId("a-root")!.textContent).toBe("text");
    },
  );

  test.each([["p"], ["div"]])(
    "are replaced by an element (%s) with the ID of their content",
    (tag) => {
      update({ 0: "", 1: portal("a").join("old"), s: ["", "", ""] });
      update({ 0: `<${tag} id="a-root">new</${tag}>`, 1: "" });
      expect(document.querySelectorAll("[id=a-root]")).toHaveLength(1);
      expect(byId("a-root")!.textContent).toBe("new");
    },
  );
});
