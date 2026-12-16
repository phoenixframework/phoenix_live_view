import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

describe("component patches inside nested locks", () => {
  let socket: LiveSocket;
  let root: HTMLElement;
  let view: any;

  const find = (selector: string) => root.querySelector(selector)!;
  const component = (label: string) => ({
    c: { 1: { 0: label, s: ['<div id="component">', "</div>"], r: 1 } },
  });
  const lock = (el: Element, ref: number) => {
    el.setAttribute("data-phx-ref-src", root.id);
    el.setAttribute("data-phx-ref-lock", String(ref));
    el.setAttribute("data-phx-ref-loading", String(ref));
  };

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket);
    root = rootContainer("");
    root.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(root, socket);
    view.update(
      {
        0: 1,
        s: ['<div id="outer"><div id="inner">', "</div></div>"],
        ...component("old"),
      },
      [],
    );
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test("ignores a component diff if the server already removed the component", () => {
    lock(find("#outer"), 0);
    lock(find("#inner"), 0);
    view.update({ 0: "" }, []);
    view.update(component("new"), []);
    expect(find("#component").textContent).toBe("old");
    view.undoRefs(0, "hold");
    expect(find("#component")).toBeNull();
  });

  for (const lockComponent of [false, true]) {
    test.each([
      [0, 0],
      [0, 1],
      [1, 0],
    ])(
      `defers component patches (component locked=${lockComponent}, refs=%i/%i)`,
      (outerRef, innerRef) => {
        const el = find("#component");
        lock(find("#outer"), outerRef);
        lock(find("#inner"), innerRef);
        if (lockComponent) lock(el, innerRef);
        view.update(component("first"), []);
        view.update({ c: { 1: { 0: "new" } } }, []);
        expect(el.textContent).toBe("old");
        view.undoRefs(0, "hold");
        if (outerRef !== innerRef) expect(el.textContent).toBe("old");
        view.undoRefs(1, "hold");
        expect(find("#component")).toBe(el);
        expect(el.textContent).toBe("new");
        expect(find("[data-phx-ref-lock]")).toBeNull();
      },
    );
  }
});
