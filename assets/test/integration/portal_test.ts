import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import DOMPatch from "phoenix_live_view/dom_patch";
import { PHX_PORTAL, PHX_SKIP } from "phoenix_live_view/constants";
import { simulateJoinedView } from "../test_helpers";

// Helper functions
function createViewWithPortal(rootId = "root", hooks = {}) {
  document.body.innerHTML = `
    <div data-phx-session="abc123"
         data-phx-root-id="${rootId}"
         data-phx-static="456"
         id="${rootId}">
      <div id="content"></div>
      <div id="portal-target"></div>
      <div id="portal-target-2"></div>
    </div>
  `;

  const rootEl = document.getElementById(rootId);
  const liveSocket = new LiveSocket("/live", Socket, { hooks });
  const view = simulateJoinedView(rootEl, liveSocket);

  return { liveSocket, view };
}

function createHtmlWithPortal(id, targetId, content) {
  const portalHtml = `
    <template id="${id}" ${PHX_PORTAL}="#${targetId}">
      <div id="portal-content-${id}">
        ${content}
      </div>
    </template>
  `;
  return portalHtml;
}

function performPatch(view, container, htmlString) {
  const tempDiv = document.createElement("div");
  tempDiv.innerHTML = htmlString;

  const domPatch = new DOMPatch(view, container, tempDiv, new Set(), null);
  domPatch.perform(false);
}

describe("Portal handling", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  describe("portal updates through the rendered tree", () => {
    let view: ReturnType<typeof createViewWithPortal>["view"];
    let calls: string[];
    const update = (diff: object) => view.update(diff, []);
    const target = () => ({ s: ['<div id="portal-target"></div>'] });
    const portal = (
      child: object | number | string,
      id = "source",
      selector = "#portal-target",
    ) => ({
      0: child,
      r: 1,
      s: [
        `<template id="${id}" data-phx-portal="${selector}"><div id="wrapper-${id}">`,
        "</div></template>",
      ],
    });
    const content = () => ({
      0: "Hello",
      s: ['<span id="label">', "</span>"],
      r: 1,
    });
    const component = () => ({
      0: content(),
      s: ['<section id="component">', "</section>"],
      r: 1,
    });

    const hooked = () => ({
      0: "Hello",
      s: ['<b id="hooked" phx-hook="Hook">', "</b>"],
      r: 1,
    });

    beforeEach(() => {
      calls = [];
      const Hook = {
        mounted(this: any) {
          calls.push(`mounted ${this.el.id}`);
        },
        destroyed(this: any) {
          calls.push(`destroyed ${this.el.id}`);
        },
      };
      view = createViewWithPortal("root", { Hook }).view;
    });

    test("an empty reply follows a portal to the lock and skips unrelated fields", () => {
      update({
        0: target(),
        1: portal({
          0: "before",
          s: ['<input id="inside"><button id="submit">', "</button>"],
        }),
        s: ['<input id="outside">', "", ""],
      });
      const el = document.getElementById("submit")!;
      const [ref] = view.putRef(
        [{ el, lock: true, loading: true }],
        "event",
        "click",
      );
      update({ 1: { 0: { 0: "after" } } });
      expect(el.textContent).toBe("before");
      const inputs = Array.from(document.querySelectorAll("input"));
      inputs.forEach((input) => (input.value = "draft"));
      view.undoRefs(ref, "event");
      expect(el.textContent).toBe("after");
      expect(inputs.map((input) => input.value)).toEqual(["draft", "draft"]);
    });

    test("restores a skipped portal when its target returns", () => {
      update({ 0: target(), 1: portal(content()), s: ["", "", ""] });
      const el = document.querySelector("#portal-target #label");
      expect(el?.textContent).toBe("Hello");
      update({ 0: "" });
      expect(document.getElementById("label")).toBeNull();
      update({ 0: target() });
      expect(document.querySelector("#portal-target #label")).toBe(el);
    });

    test("keeps a LiveComponent while the portal target is missing", () => {
      const push = jest.spyOn(view, "pushWithReply");
      update({
        0: target(),
        1: portal(1),
        2: "before",
        s: ["", "", "<p>", "</p>"],
        c: { 1: component() },
      });
      const el = document.getElementById("component");
      update({ 0: "" });
      update({ 2: "after" });
      expect(document.querySelector("p")?.textContent).toBe("after");
      expect(push).not.toHaveBeenCalled();
      update({ 2: "again", c: { 1: { 0: { 0: "Updated" } } } });
      update({ 0: target() });
      expect(document.querySelector("#portal-target #component")).toBe(el);
      expect(el?.textContent).toBe("Updated");
    });

    test("retries changes when a component patch restores the target", () => {
      update({
        0: 2,
        1: portal(1),
        s: ["", "", ""],
        c: {
          1: component(),
          2: { 0: target(), s: ["<aside>", "</aside>"], r: 1 },
        },
      });
      update({ c: { 2: { 0: "" } } });
      update({ c: { 1: { 0: { 0: "Updated" } } } });
      update({ c: { 2: { 0: target() } } });
      expect(document.querySelector("#portal-target #label")?.textContent).toBe(
        "Updated",
      );
    });

    test("only patches the changed component while the portal target is missing", () => {
      update({
        0: target(),
        1: portal(1),
        2: 2,
        s: ["", "", "", ""],
        c: {
          1: component(),
          2: { 0: "before", s: ['<p id="other">', "</p>"], r: 1 },
        },
      });
      update({ 0: "" });
      const renderView = jest.spyOn(view, "renderContainer");
      update({ c: { 2: { 0: "after" } } });
      expect(document.getElementById("other")?.textContent).toBe("after");
      // This component is inside the portal, so its change has to wait.
      update({ c: { 1: { 0: { 0: "Updated" } } } });
      // A reply or an event without a diff.
      update({});
      expect(renderView).not.toHaveBeenCalled();
      update({ 0: target() });
      expect(renderView).toHaveBeenCalledTimes(1);
      expect(document.querySelector("#portal-target #label")?.textContent).toBe(
        "Updated",
      );
    });

    test.each(["", ' phx-remove="[]"'])(
      "only reports the component as destroyed when its source disappears (target attrs %p)",
      (attrs) => {
        const push = jest.spyOn(view, "pushWithReply");
        update({
          0: { s: [`<div id="portal-target"${attrs}></div>`] },
          1: portal(1),
          s: ["", "", ""],
          c: { 1: component() },
        });
        update({ 0: "" });
        expect(push).not.toHaveBeenCalled();
        update({ 1: "" });
        expect(push).toHaveBeenCalledWith(null, "cids_will_destroy", {
          cids: [1],
        });
        expect(view.parked.childElementCount).toBe(0);
        expect(view.portals.size).toBe(0);
      },
    );

    test("restores a portal if its target is missing when rejoining", () => {
      const rendered = () => ({
        0: "",
        1: portal(hooked()),
        2: "after",
        s: ["", "", "<p>", "</p>"],
      });
      update({ ...rendered(), 0: target(), 2: "before" });
      update({ 0: "" });
      view.onJoin({
        rendered: rendered(),
        liveview_version: view.liveSocket.version(),
      });
      expect(document.querySelector("p")?.textContent).toBe("after");
      expect(document.getElementById("hooked")).toBeNull();
      update({ 0: target() });
      const el = document.querySelector("#portal-target #hooked");
      expect(el?.textContent).toBe("Hello");
      expect(calls).toEqual([
        "mounted hooked",
        "destroyed hooked",
        "mounted hooked",
      ]);
    });

    test("applies a deferred update if the ack arrives while the target is missing", () => {
      update({ 0: target(), 1: portal(content()), s: ["", "", ""] });
      const el = document.getElementById("label")!;
      const ref = view["ref"];
      view.putRef([{ el, lock: true, loading: true }], "event", "click");
      update({ 1: { 0: { 0: "Updated" } } });
      expect(el.textContent).toBe("Hello");
      update({ 0: "" });
      view.undoRefs(ref, "event");
      update({ 0: target() });
      expect(document.querySelector("#portal-target #label")).toBe(el);
      expect(el.textContent).toBe("Updated");
      expect(el.hasAttribute("data-phx-ref-lock")).toBe(false);
    });

    test("moves an unchanged LiveComponent into a portal", () => {
      update({
        0: 1,
        1: portal(""),
        2: target(),
        s: ["<main>", "</main>", "", ""],
        c: { 1: component() },
      });
      const el = document.querySelector("main #component");
      expect(el?.textContent).toBe("Hello");
      update({ 0: "", 1: { 0: 1 } });
      expect(document.querySelector("#portal-target #component")).toBe(el);
      expect(el?.textContent).toBe("Hello");
      expect(document.querySelectorAll("#component")).toHaveLength(1);
    });

    test("moves a component between portals when the destination patches first", () => {
      update({
        0: portal("", "a"),
        1: portal(1, "b"),
        2: target(),
        s: ["", "", "", ""],
        c: { 1: component() },
      });
      const el = document.querySelector("#wrapper-b #component");
      expect(el?.textContent).toBe("Hello");
      update({ 0: { 0: 1 }, 1: { 0: "" } });
      expect(document.querySelector("#wrapper-a #component")).toBe(el);
    });

    test("moves an unchanged LiveComponent into a nested portal", () => {
      update({
        0: 1,
        1: portal(portal("", "inner"), "outer"),
        2: target(),
        s: ["<main>", "</main>", "", ""],
        c: { 1: component() },
      });
      const el = document.querySelector("main #component");
      update({ 0: "", 1: { 0: { 0: 1 } } });
      expect(document.querySelector("#wrapper-inner #component")).toBe(el);
      expect(el?.textContent).toBe("Hello");
    });

    test("moves an unchanged LiveComponent out of a portal outside the view", () => {
      const outside = document.createElement("div");
      outside.id = "outside";
      document.body.appendChild(outside);
      update({
        0: "",
        1: portal(1, "source", "#outside"),
        s: ["<main>", "</main>", ""],
        c: { 1: component() },
      });
      const el = outside.querySelector("#component");
      expect(el?.textContent).toBe("Hello");
      update({ 0: 1, 1: { 0: "" } });
      expect(document.querySelector("main #component")).toBe(el);
      expect(el?.textContent).toBe("Hello");
      update({ 0: "" });
      expect(document.getElementById("component")).toBeNull();
    });

    test("keeps unchanged content of a LiveComponent that changes while it leaves a portal", () => {
      const outside = document.createElement("div");
      outside.id = "outside";
      document.body.appendChild(outside);
      update({
        0: "",
        1: portal(1, "source", "#outside"),
        s: ["<main>", "</main>", ""],
        c: {
          1: {
            0: "before",
            1: content(),
            s: ['<section id="component"><i>', "</i>", "</section>"],
            r: 1,
          },
        },
      });
      const label = outside.querySelector("#label");
      update({ 0: 1, 1: { 0: "" }, c: { 1: { 0: "after" } } });
      expect(document.querySelector("main #component i")?.textContent).toBe(
        "after",
      );
      expect(document.querySelector("main #component #label")).toBe(label);
      expect(label?.textContent).toBe("Hello");
      expect(document.querySelectorAll("#component")).toHaveLength(1);
    });

    test.each<[string, object[]]>([
      ["only the source is removed", [{ 1: "" }]],
      ["the target is removed first", [{ 0: "" }, { 1: "" }]],
      ["both are removed together", [{ 0: "", 1: "" }]],
    ])("destroys a nested LiveView when %s", (_name, diffs) => {
      const child = {
        s: [
          '<div id="child" data-phx-session="child" data-phx-static="" data-phx-parent-id="root"></div>',
        ],
      };
      update({ 0: target(), 1: portal(child), s: ["", "", ""] });
      const childView = view.getChildById("child");
      expect(childView.isDestroyed()).toBe(false);
      diffs.forEach(update);
      expect(document.getElementById("child")).toBeNull();
      expect(childView.isDestroyed()).toBe(true);
    });

    test("cleans up the portal when phx-remove of its parent is done", () => {
      const push = jest.spyOn(view, "pushWithReply");
      update({
        0: {
          0: target(),
          1: portal({ 0: hooked(), 1: 1, s: ["", "", ""] }),
          s: ['<div id="modal" phx-remove="[]">', "", "</div>"],
        },
        s: ["", ""],
        c: { 1: component() },
      });
      expect(calls).toEqual(["mounted hooked"]);
      update({ 0: "" });
      expect(document.getElementById("modal")).toBeNull();
      expect(calls).toEqual(["mounted hooked", "destroyed hooked"]);
      expect(push).toHaveBeenCalledWith(null, "cids_will_destroy", {
        cids: [1],
      });
      expect(view.portals.size).toBe(0);
    });

    test("moves to the new target when phx-remove of the old one is done", () => {
      const page = (id: string) => ({
        s: [`<div id="${id}" phx-remove="[]"><div class="slot"></div></div>`],
      });
      update({
        0: page("one"),
        1: portal(hooked(), "source", ".slot"),
        s: ["", "", ""],
      });
      const el = document.querySelector("#one #hooked");
      expect(el?.textContent).toBe("Hello");
      update({ 0: page("two") });
      expect(document.getElementById("one")).toBeNull();
      expect(document.querySelector("#two #hooked")).toBe(el);
      expect(calls).toEqual(["mounted hooked"]);
    });

    test.each([true, false])(
      "keeps hooks when a component root with the target is replaced (source inside: %p)",
      (sourceInside) => {
        const source = portal(hooked(), "source", ".slot");
        update({
          0: 1,
          1: sourceInside ? "" : source,
          s: ["", "", ""],
          c: {
            1: {
              0: "one",
              1: sourceInside ? source : "",
              s: ['<div id="', '"><div class="slot"></div>', "</div>"],
              r: 1,
            },
          },
        });
        const el = document.querySelector("#one .slot #hooked");
        expect(el?.textContent).toBe("Hello");
        update({ c: { 1: { 0: "two" } } });
        expect(document.querySelector("#two .slot #hooked")).toBe(el);
        expect(calls).toEqual(["mounted hooked"]);
      },
    );
  });

  test("basic portal teleporting", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget = document.getElementById("portal-target")!;

    // Create HTML with portal template
    const html = `<div>${createHtmlWithPortal("portal1", "portal-target", "Hello from portal")}</div>`;

    // Perform the patch
    performPatch(view, content, html);

    // Verify portal content was teleported to target
    expect(portalTarget.innerHTML).toContain("Hello from portal");
    expect(
      portalTarget.querySelector("#portal-content-portal1"),
    ).not.toBeNull();

    // Verify portal element ID was tracked
    expect(view.portals.has("portal-content-portal1")).toBe(true);
  });

  test("preserves the namespace of the teleported root", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget = document.getElementById("portal-target")!;
    const html = `
      <div>
        <template id="svg-portal" ${PHX_PORTAL}="#portal-target">
          <svg id="portal-content-svg-portal" viewBox="0 0 10 10">
            <circle cx="5" cy="5" r="5" />
          </svg>
        </template>
      </div>
    `;

    performPatch(view, content, html);

    const svg = portalTarget.querySelector("#portal-content-svg-portal")!;
    expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
    expect(svg.firstElementChild!.namespaceURI).toBe(
      "http://www.w3.org/2000/svg",
    );
  });

  test("updating portal content", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget = document.getElementById("portal-target")!;

    // First patch to create portal
    const html1 = `<div>${createHtmlWithPortal("portal1", "portal-target", "Initial content")}</div>`;
    performPatch(view, content, html1);

    // Second patch to update portal content
    const html2 = `<div>${createHtmlWithPortal("portal1", "portal-target", "Updated content")}</div>`;
    performPatch(view, content, html2);

    // Verify content was updated
    expect(portalTarget.innerHTML).toContain("Updated content");
    expect(portalTarget.innerHTML).not.toContain("Initial content");
  });

  test("removing portal template removes teleported content", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget = document.getElementById("portal-target")!;

    // First patch to create portal
    const html1 = `<div>${createHtmlWithPortal("portal1", "portal-target", "Portal content")}</div>`;
    performPatch(view, content, html1);

    // Verify portal was created
    expect(
      portalTarget.querySelector("#portal-content-portal1"),
    ).not.toBeNull();

    // Second patch to remove portal template
    const html2 = "<div></div>";
    performPatch(view, content, html2);

    // Verify teleported content was removed
    expect(portalTarget.querySelector("#portal-content-portal1")).toBeNull();
    expect(view.portals.size).toBe(0);
  });

  test("removing parent of portal template removes teleported content", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget = document.getElementById("portal-target")!;

    // First patch - create a parent container with portal inside
    const html1 = `
      <div>
        <div id="parent-container">
          ${createHtmlWithPortal("portal1", "portal-target", "Nested portal content")}
        </div>
      </div>
    `;
    performPatch(view, content, html1);

    // Verify portal content was teleported
    expect(
      portalTarget.querySelector("#portal-content-portal1"),
    ).not.toBeNull();

    // Second patch - remove the parent container
    const html2 = "<div></div>";
    performPatch(view, content, html2);

    // Verify teleported content was removed
    expect(portalTarget.querySelector("#portal-content-portal1")).toBeNull();
    expect(view.portals.size).toBe(0);
  });

  test("teleporting to non-existent target throws error", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");

    // Create template with invalid target
    const html = `<div>${createHtmlWithPortal("portal1", "non-existent-target", "Content")}</div>`;

    // Expect error when teleporting
    expect(() => {
      performPatch(view, content, html);
    }).toThrow("portal target with selector #non-existent-target not found");
  });

  test("portal template without id throws error", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");

    // Create template with content that has no ID
    const html = `
      <div>
        <template id="invalid-portal" ${PHX_PORTAL}="#portal-target">
          <div>Content without ID</div>
        </template>
      </div>
    `;

    // Expect error when teleporting
    expect(() => {
      performPatch(view, content, html);
    }).toThrow("phx-portal template must have a single root element with ID");
  });

  test("cleans up teleported elements when view is destroyed", () => {
    const { view, liveSocket } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget = document.getElementById("portal-target")!;

    // Create portal
    const html = `<div>${createHtmlWithPortal("portal1", "portal-target", "Content")}</div>`;
    performPatch(view, content, html);

    // Verify content was teleported
    expect(
      portalTarget.querySelector("#portal-content-portal1"),
    ).not.toBeNull();

    // Destroy the view
    liveSocket.destroyViewByEl(view.el);

    // Verify teleported content was removed
    expect(portalTarget.querySelector("#portal-content-portal1")).toBeNull();
  });

  test("handles multiple portals to the same target", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget = document.getElementById("portal-target")!;

    // Create HTML with two portal templates
    const html = `
      <div>
        ${createHtmlWithPortal("portal1", "portal-target", "First portal")}
        ${createHtmlWithPortal("portal2", "portal-target", "Second portal")}
      </div>
    `;

    // Perform the patch
    performPatch(view, content, html);

    // Verify both portals were teleported
    expect(
      portalTarget.querySelector("#portal-content-portal1"),
    ).not.toBeNull();
    expect(
      portalTarget.querySelector("#portal-content-portal2"),
    ).not.toBeNull();
    expect(portalTarget.innerHTML).toContain("First portal");
    expect(portalTarget.innerHTML).toContain("Second portal");
  });

  test("teleported elements are removed if source is removed", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget = document.getElementById("portal-target")!;

    // First patch to create portals
    const html1 = `
      <div>
        ${createHtmlWithPortal("portal1", "portal-target", "First portal")}
        ${createHtmlWithPortal("portal2", "portal-target", "Second portal")}
      </div>
    `;
    performPatch(view, content, html1);

    // Verify both portals were teleported
    expect(portalTarget.querySelectorAll("div").length).toBe(2);

    // Second patch to remove one portal template
    const html2 = `<div>${createHtmlWithPortal("portal1", "portal-target", "First portal")}</div>`;
    performPatch(view, content, html2);

    // Verify only one portal remains
    expect(portalTarget.querySelectorAll("div").length).toBe(1);
    expect(
      portalTarget.querySelector("#portal-content-portal1"),
    ).not.toBeNull();
    expect(portalTarget.querySelector("#portal-content-portal2")).toBeNull();
    expect(view.portals.size).toBe(1);
    expect(view.portals.has("portal-content-portal1")).toBe(true);
    expect(view.portals.has("portal-content-portal2")).toBe(false);
  });

  test("teleported elements with PHX_SKIP are ignored", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget = document.getElementById("portal-target")!;

    // Create template with skipped content
    const html = `
      <div>
        <template id="skipped-portal" ${PHX_PORTAL}="#portal-target">
          <div id="portal-content-skipped">Hello World!</div>
        </template>
      </div>
    `;

    // Perform the patch
    performPatch(view, content, html);

    // Verify the portal was not teleported because of PHX_SKIP
    expect(
      portalTarget.querySelector("#portal-content-skipped")!.innerHTML,
    ).toBe("Hello World!");

    const html2 = `
      <div>
        <template id="skipped-portal" ${PHX_PORTAL}="#portal-target">
          <div id="portal-content-skipped" ${PHX_SKIP}></div>
        </template>
      </div>
    `;

    performPatch(view, content, html2);
    // PHX_SKIP nodes are skipped
    expect(
      portalTarget.querySelector("#portal-content-skipped")!.innerHTML,
    ).toBe("Hello World!");
  });

  test("changing target of a portal moves content to new target", () => {
    const { view } = createViewWithPortal();
    const content = document.getElementById("content");
    const portalTarget1 = document.getElementById("portal-target")!;
    const portalTarget2 = document.getElementById("portal-target-2")!;

    // First patch to create portal with target1
    const html1 = `<div>${createHtmlWithPortal("portal1", "portal-target", "Portal content")}</div>`;
    performPatch(view, content, html1);

    // Verify content was teleported to first target
    expect(
      portalTarget1.querySelector("#portal-content-portal1"),
    ).not.toBeNull();
    expect(portalTarget2.querySelector("#portal-content-portal1")).toBeNull();

    // Second patch to change target
    const html2 = `<div>${createHtmlWithPortal("portal1", "portal-target-2", "Portal content")}</div>`;
    performPatch(view, content, html2);

    // Verify content was moved to second target
    expect(portalTarget1.querySelector("#portal-content-portal1")).toBeNull();
    expect(
      portalTarget2.querySelector("#portal-content-portal1"),
    ).not.toBeNull();
  });
});
