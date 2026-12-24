import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import DOMPatch from "phoenix_live_view/dom_patch";
import DOM from "phoenix_live_view/dom";
import { version } from "../../../package.json";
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
          expect(root.querySelector("[data-phx-ref-loading]")).toBeNull();
          expect(root.querySelector(".phx-click-loading")).toBeNull();
        },
      );
    }
  }

  // A child acked before its locked ancestor is patched by the ancestor's
  // clone, which still holds the child's loading state.
  test("clears the loading state of an input acked before its form", () => {
    const html = '<form id="form"><input id="first"><input id="second"></form>';
    socket = new LiveSocket("/live", Socket);
    const root = rootContainer(html);
    root.setAttribute("data-phx-session", "session");
    const view = simulateJoinedView(root, socket);
    const push = (...ids: string[]) =>
      view.putRef(
        ids.map((id) => ({
          el: root.querySelector(`#${id}`)!,
          lock: true,
          loading: true,
        })),
        "event",
        "change",
      );
    const patch = (value: string) =>
      view.performPatch(
        new DOMPatch(
          view,
          root,
          `<div id="root">${html.replace('id="first"', `id="first" data-value="${value}"`)}</div>`,
          new Set(),
          null,
        ),
        false,
      );

    push("first", "form");
    push("second", "form");
    patch("before ack");
    view.undoRefs(0, "event");
    patch("after ack");
    view.undoRefs(1, "event");

    expect(root.innerHTML).toBe(
      '<form id="form"><input id="first" data-value="after ack"><input id="second"></form>',
    );
  });

  test("restores a submitted form's inputs acked before the form's own lock", () => {
    const html =
      '<form id="form"><input id="text"><input id="toggle" type="checkbox"><button id="save" phx-disable-with="Saving">Save</button></form>';
    socket = new LiveSocket("/live", Socket);
    const root = rootContainer(html);
    root.setAttribute("data-phx-session", "session");
    const view = simulateJoinedView(root, socket);
    const form: HTMLFormElement = root.querySelector("#form")!;
    const toggle: HTMLInputElement = root.querySelector("#toggle")!;
    const text: HTMLInputElement = root.querySelector("#text")!;
    const save: HTMLButtonElement = root.querySelector("#save")!;

    view.disableForm(form, "save", { form });
    expect([text.readOnly, save.disabled]).toEqual([true, true]);
    view.putRef(
      [toggle, form].map((el) => ({ el, lock: true, loading: true })),
      "validate",
      "change",
    );
    // the reply to the submit leaves these elements unchanged, so their clones
    // keep the attributes set while submitting
    view.performPatch(
      new DOMPatch(
        view,
        root,
        '<div id="root"><form id="form"><input id="text" data-phx-skip><input id="toggle" type="checkbox"><button id="save" data-phx-skip></button></form></div>',
        new Set(),
        null,
      ),
      false,
    );

    view.undoRefs(0, "save");
    expect([text.readOnly, save.disabled]).toEqual([false, false]);
    view.undoRefs(1, "validate");

    expect([text.readOnly, save.disabled]).toEqual([false, false]);
    expect(save.textContent).toBe("Save");
    for (const el of [form, text, toggle, save]) {
      expect(el.className).toBe("");
      expect(
        el.getAttributeNames().filter((name) => name.startsWith("data-phx-")),
      ).toEqual([]);
    }
  });

  test("keeps a newer loading state when an ancestor is unlocked", () => {
    const html =
      '<div id="outer"><form id="form"><input id="input"></form></div>';
    socket = new LiveSocket("/live", Socket);
    const root = rootContainer(html);
    root.setAttribute("data-phx-session", "session");
    const view = simulateJoinedView(root, socket);
    const outer = root.querySelector("#outer")!;
    const form = root.querySelector("#form")!;

    view.putRef([{ el: form, lock: true, loading: true }], "event", "change");
    view.putRef([{ el: outer, lock: true, loading: true }], "event", "click");
    view.performPatch(
      new DOMPatch(view, root, `<div id="root">${html}</div>`, new Set(), null),
      false,
    );
    view.undoRefs(0, "event");
    view.putRef([{ el: form, lock: false, loading: true }], "event", "submit");

    view.undoRefs(1, "event");
    expect(form.getAttribute("data-phx-ref-loading")).toBe("2");
    expect(form.classList.contains("phx-submit-loading")).toBe(true);

    view.undoRefs(2, "event");
    expect(root.querySelector("[data-phx-ref-src]")).toBeNull();
    expect(root.querySelector("[data-phx-ref-loading]")).toBeNull();
    expect(form.className).toBe("");
  });

  // https://github.com/phoenixframework/phoenix_live_view/issues/4553
  test("drops stale lock clones when the view rejoins", () => {
    socket = new LiveSocket("/live", Socket);
    const root = rootContainer("");
    root.setAttribute("data-phx-session", "session");
    const view = simulateJoinedView(root, socket);
    const icon = { s: ["<svg><circle></circle></svg>"], r: 1 };
    const notice = { s: ["<p></p>"], r: 1 };
    // the notice changes the data-phx-id of the icon
    const page = (text: string, hasNotice: boolean) => ({
      0: hasNotice ? notice : "",
      1: text,
      2: icon,
      s: ["", '<form id="form"><input id="input" value="', '">', "</form>"],
    });
    const update = (diff: object) =>
      view.update(JSON.parse(JSON.stringify(diff)), []);
    const lock = () => {
      const [ref] = view.putRef(
        ["input", "form"].map((id) => ({
          el: root.querySelector(`#${id}`)!,
          lock: true,
          loading: true,
        })),
        "event",
        "change",
      );
      return () => view.undoRefs(ref, "event");
    };

    update(page("", false));
    const releaseFirst = lock();
    lock();
    releaseFirst();
    update({ 1: "a" });
    view.onJoin({ rendered: page("ab", true), liveview_version: version });
    lock()();
    update({ 1: "abc" });

    expect(root.querySelector("#input")!.getAttribute("value")).toBe("abc");
    expect(root.querySelectorAll("svg > circle")).toHaveLength(1);
    expect(root.querySelector("[data-phx-skip]")).toBeNull();
  });
});
