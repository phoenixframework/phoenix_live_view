import { Stream } from "phoenix_live_view/stream";

describe("Stream", () => {
  const insert = (
    id: string,
    at = -1,
    limit: number | null = null,
    updateOnly = false,
  ): [string, number, number | null, boolean] => [id, at, limit, updateOnly];
  const add = (
    stream: Stream,
    inserts: ReturnType<typeof insert>[],
    deleteIds: string[] = [],
    reset = false,
  ) => {
    const entries = inserts.map(([id]) => `content of ${id}`);
    stream.add(inserts, entries, deleteIds, reset);
  };

  describe("run", () => {
    // A child in parentheses is not a stream item.
    const run = (
      list: string,
      ...operations: [ReturnType<typeof insert>[], string[]?, boolean?][]
    ) => {
      const stream = new Stream("0", null);
      operations.forEach((operation) => add(stream, ...operation));
      const children = list.split(" ").filter(Boolean);
      return Stream.run(
        children.map((id) => ({
          id: id.replace(/[()]/g, ""),
          ref: id.startsWith("(") ? null : "0",
        })),
        [stream],
      )
        .map(({ id, ref }) => (ref ? id : `(${id})`))
        .join(" ");
    };

    test("adds items at their index", () => {
      expect(run("a b", [[insert("c")]])).toBe("a b c");
      expect(run("a b", [[insert("c", 0)]])).toBe("c a b");
      expect(run("a b", [[insert("c", 1)]])).toBe("a c b");
      expect(run("a b", [[insert("c", 9)]])).toBe("a b c");
      // later inserts see earlier ones
      expect(run("a", [[insert("b", 1), insert("c", 1)]])).toBe("a c b");
    });

    test("keeps the position of existing items", () => {
      expect(run("a b c", [[insert("b", 0), insert("a")]])).toBe("a b c");
    });

    test("moves an item that is deleted and inserted again", () => {
      expect(run("a b c", [[insert("a")], ["a"]])).toBe("b c a");
    });

    test("only adds an updateOnly item if the operation removes it", () => {
      const update = insert("b", -1, null, true);
      expect(run("a", [[update]])).toBe("a");
      expect(run("b a", [[update], [], true])).toBe("b");
    });

    test("applies limits after each new item", () => {
      expect(run("a b", [[insert("c", -1, -2)]])).toBe("b c");
      expect(run("a b", [[insert("c", 0, 2)]])).toBe("c a");
      // The limit does not keep the new item.
      expect(run("a b", [[insert("c", -1, 2)]])).toBe("a b");
      // Updating an item does not apply the limit.
      expect(run("a b", [[insert("a", 0, 1)]])).toBe("a b");
      // The first limit removes b, the second insert adds it again.
      expect(run("a b", [[insert("c", 0, 2), insert("b")]])).toBe("c a b");
    });

    test("counts children that are not items", () => {
      expect(run("(x) a", [[insert("b", 1)]])).toBe("(x) b a");
      expect(run("a (x)", [[insert("b", -1, 2)]])).toBe("a b");
    });

    test("adds items before other children at the end", () => {
      expect(run("a (x)", [[insert("b"), insert("c")]])).toBe("a b c (x)");
    });

    test("only removes items on reset", () => {
      const inserts = [insert("c"), insert("a")];
      expect(run("a b (x)", [inserts, [], true])).toBe("c a (x)");
    });

    test("runs all operations in order", () => {
      expect(
        run("a", [[insert("b")]], [[insert("c", 0)], ["a"]], [[], ["b"]]),
      ).toBe("c");
    });
  });

  test("only keeps the latest content of each item", () => {
    const stream = new Stream("0", null);
    stream.add([insert("a"), insert("b")], ["a 1", "b 1"], [], false);
    stream.add([insert("a")], ["a 2"], ["b"], false);
    expect([...stream.items]).toEqual([["a", "a 2"]]);
  });

  test("keeps the content of blocked items after the operations ran", () => {
    const stream = new Stream("0", null);
    add(stream, [insert("a"), insert("b")]);
    expect(stream.acknowledge(new Set(["b"]))).toBe(false);
    expect(stream.operations).toEqual([]);
    expect([...stream.items.keys()]).toEqual(["b"]);
    expect(stream.acknowledge(new Set())).toBe(true);
  });

  test("only removes elements in other containers that have its ref", () => {
    const stream = new Stream("0", null);
    const element = (id: string, ref: string) => {
      const el = document.createElement("li");
      el.id = id;
      el.setAttribute("data-phx-stream", ref);
      return el;
    };
    add(stream, [], ["a"]);
    expect(stream.removes(element("a", "0"))).toBe(true);
    expect(stream.removes(element("b", "0"))).toBe(false);
    // The server moved the item to another stream.
    expect(stream.removes(element("a", "1"))).toBe(false);
    add(stream, [], [], true);
    expect(stream.removes(element("b", "0"))).toBe(true);
  });
});
