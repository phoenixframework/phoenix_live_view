import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { liveViewDOM, simulateJoinedView } from "../test_helpers";

// The server can send updates and a push_patch before it receives the patch
// of a clicked link. Updates are buffered while the link is pending.
describe("push_patch while a patch link is pending", () => {
  let socket: any;
  let view: any;
  let reply: (resp: object) => void;
  const initialHref = window.location.href;

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket);
    view = simulateJoinedView(liveViewDOM("<p></p>"), socket);
    socket.main = view;
    view.update(
      {
        s: ["<p>", "</p>"],
        0: { s: ["<i>", "</i>"], k: { 0: { 0: "one" }, kc: 1 } },
      },
      [],
    );
    view.channel.push = () => {
      const push = {
        receive(kind: string, callback: any) {
          if (kind === "ok") reply = callback;
          return push;
        },
      };
      return push;
    };
    view.pushLinkPatch(new Event("click"), "/link", null);
    // buffered
    view.update({ 0: { k: { 0: { 0: "two" }, kc: 1 } } }, []);
    expect(content()).toBe("<i>one</i>");
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
    window.history.replaceState(null, "", initialHref);
  });

  const content = () => view.el.querySelector("p").innerHTML;

  test("applies buffered updates before later ones", async () => {
    view.onLivePatch({ to: "/server", kind: "push" });
    expect(content()).toBe("<i>two</i>");

    // replaces the comprehension, so the buffered update doesn't fit any more
    view.update({ 0: { s: ["<b>", "</b>"], 0: "none" } }, []);
    expect(content()).toBe("<b>none</b>");

    reply({});
    await new Promise((resolve) => setTimeout(resolve));
    expect(content()).toBe("<b>none</b>");
    expect(view.pendingDiffs).toEqual([]);
  });

  test("waits for a transition, but not for updates behind it", async () => {
    socket.transition(5, () => {});
    socket.requestDOMUpdate(() =>
      view.update({ 0: { s: ["<b>", "</b>"], 0: "none" } }, []),
    );

    view.onLivePatch({ to: "/server", kind: "push" });
    expect(content()).toBe("<i>one</i>");

    await new Promise<void>((resolve) => socket.requestDOMUpdate(resolve));
    expect(content()).toBe("<b>none</b>");
    expect(view.pendingDiffs).toEqual([]);
  });
});
