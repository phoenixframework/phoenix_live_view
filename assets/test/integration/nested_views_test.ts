import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

describe("nested LiveViews", () => {
  let socket: LiveSocket;
  let view: any;
  const byId = (id: string) => document.getElementById(id);
  const update = (diff: object) =>
    view.update(JSON.parse(JSON.stringify(diff)), []);

  const children = ["one", "two"]
    .map(
      (id) =>
        `<div id="${id}" data-phx-session="${id}" data-phx-static="" data-phx-parent-id="root"></div>`,
    )
    .join("");
  const section = (attrs = "") =>
    `<section id="card" ${attrs}>${children}</section>`;
  const stream = (isShown: boolean) => ({
    k: isShown ? { 0: { 0: children }, kc: 1 } : { kc: 0 },
    s: ['<section id="card">', "</section>"],
    stream: [
      "0",
      isShown ? [["card", -1, null, false]] : [],
      isShown ? [] : ["card"],
    ],
  });
  const kinds: Record<string, (isShown: boolean) => unknown> = {
    element: (isShown) => (isShown ? section() : ""),
    "element with phx-remove": (isShown) =>
      isShown ? section(`phx-remove='[["dispatch",{"event":"removed"}]]'`) : "",
    portal: (isShown) =>
      isShown
        ? `<template id="portal" data-phx-portal="body">${section()}</template>`
        : "",
    stream,
  };

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket);
    const el = rootContainer("");
    el.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(el, socket);
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  test.each(
    Object.keys(kinds).flatMap((kind) => [
      [kind, false],
      [kind, true],
    ]) as Array<[string, boolean]>,
  )(
    "start again after they were removed (%s, locked: %s)",
    (kind, isLocked) => {
      const render = kinds[kind];
      const streamAttr = kind === "stream" ? ' phx-update="stream"' : "";
      update({ 0: render(true), s: [`<div id="box"${streamAttr}>`, "</div>"] });
      const removed = ["one", "two"].map((id) => view.getChildById(id));
      expect(removed.map((child) => child.el)).toEqual([
        byId("one"),
        byId("two"),
      ]);
      const elements = [{ el: byId("box"), lock: true, loading: true }];
      const ref = isLocked && view.putRef(elements, "event", "click")[0];
      update({ 0: render(false) });
      if (isLocked) view.undoRefs(ref, "event");
      expect(byId("two")).toBeNull();
      expect(removed.map((child) => child.destroyed)).toEqual([true, true]);
      update({ 0: render(true) });
      ["one", "two"].forEach((id) =>
        expect(view.getChildById(id).el).toBe(byId(id)),
      );
    },
  );

  test("start again in a stream item if they are sticky", () => {
    const sticky =
      '<div id="sticky" data-phx-session="s" data-phx-static="" data-phx-sticky=""></div>';
    const items = (isShown: boolean) => ({
      ...stream(isShown),
      k: isShown ? { 0: { 0: sticky }, kc: 1 } : { kc: 0 },
    });
    const current = () => (socket as any).roots.sticky;
    update({
      0: items(true),
      s: ['<div id="box" phx-update="stream">', "</div>"],
    });
    const removed = current();
    expect(removed.el).toBe(byId("sticky"));
    update({ 0: items(false) });
    expect(removed.destroyed).toBe(true);
    update({ 0: items(true) });
    expect(current().el).toBe(byId("sticky"));
  });
});
