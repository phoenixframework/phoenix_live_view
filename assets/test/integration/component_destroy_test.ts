import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

// The client reports removed components with cids_will_destroy. After the reply,
// it sends cids_destroyed for the components that are still missing from the DOM.
describe("destroying components", () => {
  type Push = { event: string; cids: number[]; reply: (resp?: object) => void };
  let socket: LiveSocket;
  let view: any;
  let pushes: Push[];

  const COMPONENT = { 0: "item", s: ['<div id="item">', "</div>"], r: 1 };
  const update = (diff: object) => view.update(diff, []);
  const show = (component?: object) =>
    update({ 0: 1, ...(component ? { c: { 1: component } } : {}) });
  const hide = () => update({ 0: "" });
  const sent = () => pushes.map(({ event, cids }) => [event, cids]);
  // The client checks the DOM after the reply and after pending transitions.
  const reply = async (push: Push, resp: object = {}) => {
    push.reply(resp);
    await new Promise((resolve) => setTimeout(resolve));
  };

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket);
    const root = rootContainer("");
    root.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(root, socket);
    pushes = [];
    jest
      .spyOn(view, "pushWithReply")
      .mockImplementation((_refGenerator: any, event: any, payload: any) => {
        return new Promise((resolve) => {
          const reply = (resp = {}) => resolve({ type: "ok", resp });
          pushes.push({ event, cids: payload.cids, reply });
        });
      });
    update({ 0: 1, 1: "0", c: { 1: COMPONENT }, s: ["", "<p>", "</p>"] });
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test("destroys a component that is still missing after the reply", async () => {
    hide();
    expect(sent()).toEqual([["cids_will_destroy", [1]]]);
    await reply(pushes[0]);
    expect(sent()[1]).toEqual(["cids_destroyed", [1]]);
    await reply(pushes[1], { cids: [1] });
    expect(view.rendered.get().c[1]).toBeUndefined();
  });

  test("keeps a component that is back in the DOM after the reply", async () => {
    hide();
    show();
    await reply(pushes[0]);
    expect(sent()).toEqual([["cids_will_destroy", [1]]]);
  });

  // The server handles the messages below in this order:
  //
  //     cids_will_destroy [1]   marks the component
  //     event "show"            renders the component and removes the mark
  //     cids_will_destroy [1]   marks the component again
  //
  // The client receives the first reply before the reply to "show". The
  // component is missing from the DOM at that time. If the client sent
  // cids_destroyed now, the server would find the second mark and delete a
  // component that is on the page.
  // https://github.com/phoenixframework/phoenix_live_view/issues/4543
  test("keeps a component that it reported again before the reply", async () => {
    hide();
    show();
    hide();
    expect(sent()).toEqual([
      ["cids_will_destroy", [1]],
      ["cids_will_destroy", [1]],
    ]);
    await reply(pushes[0]);
    // the reply to "show": the server rendered the component in full
    show(COMPONENT);
    await reply(pushes[1]);
    expect(sent()).toHaveLength(2);
    expect(document.getElementById("item")).not.toBeNull();
    // the view can still render
    update({ 1: "1" });
    expect(document.querySelector("p")!.textContent).toBe("1");
  });

  test("destroys a component that is still missing after it reported it again", async () => {
    hide();
    show();
    hide();
    await reply(pushes[0]);
    expect(sent()).toHaveLength(2);
    await reply(pushes[1]);
    expect(sent()[2]).toEqual(["cids_destroyed", [1]]);
  });

  // While a lock defers updates, the view renders a component diff for a
  // component without an element. The render clears the report, and the view
  // reports the component again.
  test("destroys a component that rendered without an element after the report", async () => {
    update({
      0: 1,
      1: "0",
      2: "0",
      c: { 1: COMPONENT },
      s: ["", "<p>", '</p><button id="lock">', "</button>"],
    });
    const lock = document.getElementById("lock")!;
    view.putRef([{ el: lock, lock: true, loading: true }], "event", "click");
    update({ 2: "1" });
    hide();
    expect(sent()).toEqual([["cids_will_destroy", [1]]]);
    update({ c: { 1: { 0: "new" } } });
    expect(sent()).toEqual([
      ["cids_will_destroy", [1]],
      ["cids_will_destroy", [1]],
    ]);
    await reply(pushes[0]);
    expect(sent()).toHaveLength(2);
    await reply(pushes[1]);
    expect(sent()[2]).toEqual(["cids_destroyed", [1]]);
  });

  // The server handles the messages below in this order:
  //
  //     send_update to the parent   renders the child in full, as it was marked
  //     cids_will_destroy [2]       marks the child again
  //
  // The parent is not on the page, so the client never renders the child. The
  // full render must not discard the pending report, otherwise the client never
  // sends cids_destroyed and the server keeps the child.
  test("destroys a component that the server rendered in full before the reply", async () => {
    update({
      0: 1,
      1: "0",
      c: {
        1: { 0: 2, s: ['<div id="parent">', "</div>"], r: 1 },
        2: COMPONENT,
      },
      s: ["", '<button id="lock">', "</button>"],
    });
    const lock = document.getElementById("lock")!;
    const { ref } = view;
    view.putRef([{ el: lock, lock: true, loading: true }], "event", "click");
    update({ 1: "1" });
    hide();
    // The render for the deferred update clears the report of the child.
    update({ c: { 2: { 0: "new" } } });
    expect(sent()).toEqual([
      ["cids_will_destroy", [2, 1]],
      ["cids_will_destroy", [2]],
    ]);
    await reply(pushes[0]);
    expect(sent()[2]).toEqual(["cids_destroyed", [1]]);
    view.undoRefs(ref, "event");
    update({ c: { 1: { 0: 2 }, 2: COMPONENT } });
    await reply(pushes[1]);
    expect(sent()[3]).toEqual(["cids_destroyed", [2]]);
  });

  // The server shows the component again before it handles cids_will_destroy.
  // The diff arrives while an element around the component is locked, so the
  // component is not in the DOM when the reply arrives. The client must not send
  // cids_destroyed, because the server would delete a component that is on the
  // page after the ack.
  // https://github.com/phoenixframework/phoenix_live_view/issues/4546
  describe("keeps a component that is added back to a locked element", () => {
    const WRAPPER = ['<div id="wrapper">', "</div><p>", "</p>"];
    const conditional = (cid: number) => ({ 0: cid, s: ["<div>", "</div>"] });
    const lock = () => {
      const { ref } = view;
      const el = document.getElementById("wrapper")!;
      view.putRef([{ el, lock: true, loading: true }], "slow", "hook");
      return ref;
    };
    const expectKept = async (ref: number) => {
      expect(sent()).toEqual([["cids_will_destroy", [pushes[0].cids[0]]]]);
      await reply(pushes[0]);
      expect(sent()).toHaveLength(1);
      expect(document.getElementById("item")).toBeNull();
      view.undoRefs(ref, "slow");
      expect(document.getElementById("item")).not.toBeNull();
      // the view can still render
      update({ 1: "1" });
      expect(document.querySelector("p")!.textContent).toBe("1");
      expect(sent()).toHaveLength(1);
    };

    test.each([
      ["without a component diff", {}],
      ["with an empty component diff", { c: { 1: {} } }],
    ])("by the LiveView, %s", async (_label, componentDiff) => {
      update({ 0: conditional(1), 1: "0", c: { 1: COMPONENT }, s: WRAPPER });
      hide();
      const ref = lock();
      update({ 0: conditional(1), ...componentDiff });
      await expectKept(ref);
    });

    test.each([
      ["without a component diff", {}],
      ["with an empty component diff", { 2: {} }],
    ])("by its parent component, %s", async (_label, componentDiff) => {
      const parent = (child: object | string) => ({ 0: child });
      update({
        0: 1,
        1: "0",
        c: {
          1: {
            ...parent(conditional(2)),
            s: ["<section>", "</section>"],
            r: 1,
          },
          2: COMPONENT,
        },
        s: WRAPPER,
      });
      update({ c: { 1: parent("") } });
      const ref = lock();
      update({ c: { 1: parent(conditional(2)), ...componentDiff } });
      await expectKept(ref);
    });

    // An element inside of the locked element is locked as well.
    test("inside nested locks", async () => {
      update({
        0: conditional(1),
        1: "0",
        c: { 1: COMPONENT },
        s: ['<div id="wrapper"><div id="inner">', "</div></div><p>", "</p>"],
      });
      hide();
      const inner = document.getElementById("inner")!;
      view.putRef([{ el: inner, lock: true, loading: true }], "slow", "hook");
      const ref = lock();
      update({ 0: conditional(1) });
      await expectKept(ref);
    });
  });
});
