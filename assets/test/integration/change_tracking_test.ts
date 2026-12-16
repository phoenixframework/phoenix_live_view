import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

describe("applied roots", () => {
  let socket: LiveSocket;
  let root: HTMLElement;
  let view: any;

  beforeEach(() => {
    socket = new LiveSocket("/live", Socket);
    root = rootContainer("");
    root.setAttribute("data-phx-session", "session");
    view = simulateJoinedView(root, socket);
  });

  afterEach(() => {
    socket.destroyAllViews();
    document.body.innerHTML = "";
  });

  const name = (text: string, attrs: string) => ({
    0: text,
    s: [`<span ${attrs}>`, "</span>"],
    r: 1,
  });
  const item = (id: string, text: string, updateOnly = false) => ({
    k: { 0: { 0: id, 1: name(text, `id="${id}-name"`) }, kc: 1 },
    stream: ["items", [[id, -1, null, updateOnly]], []],
  });
  const list = (diff: object) => ({
    0: { ...diff, s: ['<li id="', '">', "</li>"] },
    s: ['<ul id="items" phx-update="stream">', "</ul>"],
  });
  test.each<[string, object, (i: number) => object, string]>([
    [
      "an element with an ID gets new statics",
      { 0: "", s: ["", ""] },
      (i) => ({ 0: name(String(i), `id="name" class="v${i % 2}"`) }),
      "2",
    ],
    [
      "a stream item is updated",
      list(item("a", "0")),
      (i) => ({ 0: item("a", String(i)) }),
      "2",
    ],
    [
      "an entry of a comprehension gets new statics",
      {
        0: {
          k: { 0: { 0: name("0", 'id="name"') }, kc: 1 },
          s: ["<p>", "</p>"],
        },
        s: ["<div>", "</div>"],
      },
      (i) => ({ 0: { k: { 0: { 0: name(String(i), 'id="name"') }, kc: 1 } } }),
      "2",
    ],
    [
      "a stream item with update_only is not on the page",
      list(item("a", "0")),
      (i) => ({ 0: item("b", String(i), true) }),
      "0",
    ],
    [
      "content in phx-update=ignore gets new statics",
      {
        0: name("0", 'class="v0"'),
        s: ['<div id="ignored" phx-update="ignore">', "</div>"],
      },
      (i) => ({ 0: name(String(i), `class="v${i % 2}"`) }),
      "0",
    ],
  ])("release emitted roots when %s", (_name, initial, update, expected) => {
    view.update(initial, []);
    view.update(update(1), []);
    view.update(update(2), []);
    expect(root.textContent).toBe(expected);
    expect(view.rendered.emitted).toHaveLength(0);
    expect(view.rendered.streams.size).toBe(0);
  });

  test("reinsert a removed component with an unchanged nested function component", () => {
    view.update(
      {
        0: 1,
        s: ["", ""],
        c: {
          1: {
            0: name("hello", 'id="inside"'),
            s: ['<div id="component">', "</div>"],
            r: 1,
          },
        },
      },
      [],
    );
    const inside = root.querySelector("#inside")!;
    const magicId = inside.getAttribute("data-phx-id");
    expect(magicId).toBeTruthy();
    view.update({ 0: "" }, []);
    expect(root.querySelector("#inside")).toBeNull();
    view.update({ 0: 1 }, []);
    expect(root.querySelector("#inside")?.getAttribute("data-phx-id")).toBe(
      magicId,
    );
    expect(root.querySelector("#inside")?.textContent).toBe("hello");
  });
});
