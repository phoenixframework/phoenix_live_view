import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import DOMPatch from "phoenix_live_view/dom_patch";
import DOM from "phoenix_live_view/dom";
import { rootContainer, simulateJoinedView } from "../test_helpers";

// Component diffs must follow all ancestor clones, even if the nearest live
// ancestor has no private clone or the component root is itself locked.
describe("component patches inside nested locks", () => {
  let socket: LiveSocket;
  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test("ignores a component diff when a nested clone has already removed its target", () => {
    socket = new LiveSocket("/live", Socket);
    const root = rootContainer(
      '<div id="outer"><div id="inner"><div id="component" data-phx-component="1" data-phx-view="root">old</div></div></div>',
    );
    root.setAttribute("data-phx-session", "session");
    const view = simulateJoinedView(root, socket);
    const locks = [
      root.querySelector("#outer")!,
      root.querySelector("#inner")!,
    ];
    view.putRef(
      locks.map((el) => ({ el, lock: true, loading: true })),
      "hold",
      "click",
    );
    view.performPatch(
      new DOMPatch(
        view,
        root,
        '<div id="root"><div id="outer"><div id="inner"></div></div></div>',
        new Set(),
        null,
      ),
      false,
    );

    view.performPatch(
      new DOMPatch(
        view,
        root,
        '<div id="component" data-phx-component="1" data-phx-view="root">new</div>',
        new Set(),
        1,
      ),
      false,
    );
    expect(root.querySelector("#component")!.textContent).toBe("old");
    view.undoRefs(0, "hold");
    expect(root.querySelector("#component")).toBeNull();
  });

  // Rendering the ignored diff clears the change tracking of the component, so
  // it must be rendered in full when it is added back.
  test.each([
    ["with a component diff", { c: { 1: { 0: "b" } } }, "b new"],
    ["without a component diff", {}, "a new"],
  ])(
    "applies an ignored component diff when the component is added back %s",
    (_label, componentDiff, expected) => {
      socket = new LiveSocket("/live", Socket);
      const root = rootContainer("");
      root.setAttribute("data-phx-session", "session");
      const view = simulateJoinedView(root, socket);
      const conditional = () => ({ 0: 1, s: ["<section>", "</section>"] });
      view.update(
        {
          0: conditional(),
          s: ['<div id="outer">', "</div>"],
          c: {
            1: {
              0: "a",
              1: { 0: "old", s: ["<p>", "</p>"], r: 1 },
              s: ['<div id="component">', " ", "</div>"],
              r: 1,
            },
          },
        },
        [],
      );
      expect(root.querySelector("#component")!.textContent).toBe("a old");

      const outer = root.querySelector("#outer")!;
      view.putRef([{ el: outer, lock: true, loading: true }], "hold", "click");
      // remove the component and update it while it is removed
      view.update({ 0: "" }, []);
      view.update({ c: { 1: { 1: { 0: "new" } } } }, []);
      expect(root.querySelector("#component")!.textContent).toBe("a old");

      // add it back before the lock is released
      view.update({ 0: conditional(), ...componentDiff }, []);
      view.undoRefs(0, "hold");
      expect(root.querySelector("#component")!.textContent).toBe(expected);
    },
  );

  for (const prepareClone of [false, true]) {
    for (const lockComponent of [false, true]) {
      test.each([
        [0, 0],
        [0, 1],
        [1, 0],
      ])(
        `defers component patches (existing clone=${prepareClone}, component locked=${lockComponent}, refs=%i/%i)`,
        (outerRef, innerRef) => {
          const html =
            '<div id="outer"><div id="inner"><div id="component" data-phx-component="1" data-phx-view="root">old</div></div></div>';
          socket = new LiveSocket("/live", Socket);
          const root = rootContainer(html);
          root.setAttribute("data-phx-session", "session");
          const view = simulateJoinedView(root, socket);
          const outer = root.querySelector("#outer")!;
          const inner = root.querySelector("#inner")!;
          const component = root.querySelector("#component")!;
          const locks = [outer, inner, ...(lockComponent ? [component] : [])];
          view.putRef(
            locks.map((el) => ({ el, lock: true, loading: true })),
            "hold",
            "click",
          );
          for (const el of locks) {
            const ref = el === outer ? outerRef : innerRef;
            el.setAttribute("data-phx-ref-lock", String(ref));
            el.setAttribute("data-phx-ref-loading", String(ref));
          }
          if (prepareClone) {
            view.performPatch(
              new DOMPatch(
                view,
                root,
                `<div id="root">${html}</div>`,
                new Set(),
                null,
              ),
              false,
            );
            expect(DOM.private(outer, "data-phx-ref-lock")).toBeDefined();
          }
          const patch = (label: string) =>
            view.performPatch(
              new DOMPatch(
                view,
                root,
                `<div id="component" data-phx-component="1" data-phx-view="root">${label}</div>`,
                new Set(),
                1,
              ),
              false,
            );
          patch("first");
          patch("new");
          expect(component.textContent).toBe("old");
          view.undoRefs(0, "hold");
          if (outerRef !== innerRef) expect(component.textContent).toBe("old");
          view.undoRefs(1, "hold");
          expect(component.textContent).toBe("new");
          expect(root.querySelector("[data-phx-ref-lock]")).toBeNull();
        },
      );
    }
  }
});
