import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

describe("elements that are added again while phx-remove runs", () => {
  let socket: any;
  let view: any;
  const byId = (id: string) => document.getElementById(id);
  const item =
    '<p id="item" phx-remove=\'[["transition",{"time":10,"transition":[["a"],["b"],["c"]]}]]\'></p>';
  const isIdle = () =>
    new Promise<void>((resolve) => socket.requestDOMUpdate(resolve));

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket);
    const el = rootContainer("");
    el.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(el, socket);
    view.update({ 0: item, s: ['<div id="el">', "</div>"] }, []);
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test("stay if the updates waited for another transition", async () => {
    socket.transition(5, () => {});
    ["", item].forEach((content) =>
      socket.requestDOMUpdate(() => view.update({ 0: content }, [])),
    );
    await isIdle();
    expect(byId("item")).not.toBeNull();
  });

  test("stay if the reply adds them after the lock is released", async () => {
    let receiveOk: any;
    const push = {
      receive(kind: string, callback: any) {
        if (kind === "ok") receiveOk = callback;
        return push;
      },
    };
    view.channel.push = () => push;
    const elements = [{ el: byId("el")!, lock: true, loading: true }];
    const reply = view.pushWithReply(
      () => view.putRef(elements, "event", "click"),
      "event",
      { event: "event" },
    );
    view.update({ 0: "" }, []);
    const undone = jest.fn(() => expect(byId("item")).not.toBeNull());
    byId("el")!.addEventListener("phx:undo-lock:0", undone);
    const original = byId("item");
    receiveOk({ diff: { 0: item } });
    await reply;
    expect(undone).toHaveBeenCalledTimes(1);
    expect(byId("item")).not.toBeNull();
    expect(byId("item")).not.toBe(original);
  });
});
