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
});
