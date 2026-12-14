import { Socket } from "phoenix";
import LiveSocket from "phoenix_live_view/live_socket";
import { rootContainer, simulateJoinedView } from "../test_helpers";

// Rendered tracks applied roots by magic ID so it can skip unchanged content.
// Replacing a root can leave a stale ID. Once the set exceeds the pruning
// threshold, Rendered drops IDs that are no longer in use.
describe("magic IDs of roots that don't exist any more", () => {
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
  const onPage = () =>
    Array.from(root.querySelectorAll("[data-phx-id]")).map((el) =>
      el.getAttribute("data-phx-id"),
    );

  test.each<[string, object, (i: number) => object]>([
    [
      "an element with an ID gets new statics",
      { 0: "", s: ["", ""] },
      (i) => ({ 0: name(String(i), `id="name" class="v${i % 2}"`) }),
    ],
    [
      "a stream item is updated",
      list(item("a", "0")),
      (i) => ({ 0: item("a", String(i)) }),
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
    ],
    [
      "a stream item with update_only is not on the page",
      list(item("a", "0")),
      (i) => ({ 0: item("b", String(i), true) }),
    ],
    [
      "content in phx-update=ignore gets new statics",
      {
        0: name("0", 'class="v0"'),
        s: ['<div id="ignored" phx-update="ignore">', "</div>"],
      },
      (i) => ({ 0: name(String(i), `class="v${i % 2}"`) }),
    ],
  ])("are pruned if %s", (_name, initial, update) => {
    view.update(initial, []);
    for (let i = 1; i <= 1100; i++) view.update(update(i), []);
    const applied: Set<string> = view.rendered.applied;
    expect(applied.size).toBeLessThan(200);
    // Pruning preserves the IDs of roots still in the DOM.
    onPage().forEach((id) => expect(applied).toContain(id));
  });

  test("are not searched while there are few", () => {
    view.update({ 0: "", s: ["", ""] }, []);
    const query = jest.spyOn(document, "querySelectorAll");
    for (let i = 1; i <= 100; i++) {
      view.update({ 0: name(String(i), `id="name" class="v${i % 2}"`) }, []);
    }
    expect(
      query.mock.calls.filter(([selector]) => selector === "[data-phx-id]"),
    ).toEqual([]);
    query.mockRestore();
  });
});
