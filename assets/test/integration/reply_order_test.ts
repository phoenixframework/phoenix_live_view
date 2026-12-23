import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

describe("replies during a transition", () => {
  let socket: any;
  let view: any;
  let target: Element;
  let replies: ((resp: object) => void)[];

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket, { hooks: { Hook: {} } });
    const el = rootContainer("");
    el.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(el, socket);
    const s = ['<div id="el" phx-hook="Hook">', "</div>"];
    view.update({ 0: "0", s }, []);
    target = document.getElementById("el")!;
    replies = [];
    view.channel.push = () => {
      const push = {
        receive(kind: string, callback: any) {
          if (kind === "ok") replies.push(callback);
          return push;
        },
      };
      return push;
    };
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  const push = (event: string) =>
    view.pushWithReply(
      () => view.putRef([{ el: target, lock: true, loading: true }], event, ""),
      "event",
      { event },
    );

  test("are handled in their order if one has no diff", async () => {
    const pushes = [push("first"), push("second")];
    const calls: string[] = [];
    [0, 1].forEach((ref) =>
      target.addEventListener(`phx:undo-lock:${ref}`, () =>
        calls.push(`${ref} ${target.textContent}`),
      ),
    );
    socket.transition(5, () => {});
    replies[0]({ diff: { 0: "1" } });
    replies[1]({});
    expect(calls).toEqual([]);
    await Promise.all(pushes);
    // the listeners see the content of the first reply
    expect(calls.sort()).toEqual(["0 1", "1 1"]);
    expect(target.textContent).toBe("1");

    // later ones don't wait any more
    const third = push("third");
    let isDone = false;
    socket.transitions.addAsyncTransition(new Promise(() => {}));
    third.then(() => (isDone = true));
    replies[2]({});
    await third;
    expect(isDone).toBe(true);
  });

  test.each([[true], [false]])(
    "don't block a transition that waits for them (earlier diff: %s)",
    async (hasEarlierDiff) => {
      const isDone = new Promise<void>((resolve) =>
        target.addEventListener("save", async (e: any) => {
          await view.getHook(target).pushEvent("save", {});
          e.detail.done();
          resolve();
        }),
      );
      const earlier = push("refresh");
      socket.execJS(target, '[["dispatch",{"event":"save","blocking":true}]]');
      expect(socket.transitions.size()).toBe(1);
      replies[0](hasEarlierDiff ? { diff: { 0: "1" } } : {});
      replies[1]({});
      await isDone;
      await earlier;
      await new Promise<void>((resolve) => socket.requestDOMUpdate(resolve));
      expect(socket.transitions.size()).toBe(0);
      expect(target.textContent).toBe(hasEarlierDiff ? "1" : "0");
      expect(target.hasAttribute("data-phx-ref-lock")).toBe(false);
    },
  );
});
