import {
  CHECKS,
  type Check,
  type Step,
  failedChecks,
  findFailure,
  generate,
  run,
} from "./session";

/**
 * Runs random sessions in which elements are locked while the server sends
 * updates. Once nothing is locked, the page must match the page of the server. Locked
 * elements must not change.
 * Sessions that already fail without the lock steps are counted separately.
 *
 * The seeds are fixed, so the number of failures only changes if the code changes. If a
 * change fixes failures, lower the number in KNOWN_FAILURES.
 *
 * To see minimal sessions for the first failures of a check, or to search with other seeds:
 *
 *     FUZZ_CHECK="unique ids" npx jest assets/test/locks
 *     FUZZ_CHECK="unique ids" FUZZ_RUNS=20000 FUZZ_SEED=1000 npx jest assets/test/locks
 */
const KNOWN_FAILURES: Record<Check, number> = {
  "unique ids": 0,
  "page around locks": 0,
  hooks: 0,
  callbacks: 0,
  "stream refs": 0,
  portals: 0,
  "nested LiveView": 0,
  "kept elements": 0,
  "page without locks": 0,
  "page with locks": 0,
  "typed text": 0,
  components: 0,
};
const LENGTH = 15;

const only = process.env.FUZZ_CHECK as Check | "all" | undefined;
if (only && only !== "all" && !CHECKS.includes(only)) {
  throw new Error(`FUZZ_CHECK must be one of: all, ${CHECKS.join(", ")}`);
}
const RUNS = Number(process.env.FUZZ_RUNS || 500);
const SEED = Number(process.env.FUZZ_SEED || 1);

if (only) {
  test(`${only} (seeds ${SEED} to ${SEED + RUNS - 1})`, async () => {
    const failures: string[] = [];
    for (let seed = SEED; seed < SEED + RUNS && failures.length < 5; seed++) {
      const steps = generate(seed, LENGTH);
      const unlocked = steps.filter(({ step }) => step !== "lock");
      if ((await failedChecks(unlocked)).size > 0) continue;
      const failure = await findFailure(
        steps,
        only === "all" ? CHECKS : [only],
      );
      if (failure) {
        const steps = failure.steps.map((step) => `  ${JSON.stringify(step)}`);
        failures.push(
          `Seed ${seed}:\n${steps.join("\n")}\n${failure.error.message}`,
        );
      }
    }
    if (failures.length > 0) throw new Error(failures.join("\n\n"));
  }, 3_600_000);
} else {
  test("random sessions with locked elements", async () => {
    const failures = Object.fromEntries(CHECKS.map((check) => [check, 0]));
    let withoutLocks = 0;
    for (let seed = SEED; seed < SEED + RUNS; seed++) {
      const steps = generate(seed, LENGTH);
      // main fails some sessions without any lock. They say nothing about locks.
      const unlocked = steps.filter(({ step }) => step !== "lock");
      if ((await failedChecks(unlocked)).size > 0) {
        withoutLocks++;
        continue;
      }
      const failed = await failedChecks(steps);
      failed.forEach((check) => failures[check]++);
    }
    expect({ ...failures, "fails without locks": withoutLocks }).toEqual({
      ...KNOWN_FAILURES,
      "fails without locks": 0,
    });
  }, 3_600_000);
}

// Minimal sessions that failed with earlier lock implementations.
const lock = (id: string): Step => ({ step: "lock", id, by: 0 });
const view = (...changes: any[]): Step => ({
  step: "view",
  all: false,
  changes,
});
const component = (name: string, ...changes: any[]): Step => ({
  step: "component",
  name,
  changes,
});
const ack: Step = { step: "ack", by: 0 };
// without a place, the component is removed
const move = (name: string, place?: string, index = 0) => ({
  change: "move",
  name,
  place,
  index,
});
const assign = (name: string, key: string) => ({ change: "assign", name, key });

test.each<[string, Step[]]>([
  [
    "a locked component leaves a locked element and returns",
    [
      lock("inner"),
      lock("parent"),
      view(move("parent", "middle")),
      view(move("b")),
      view(move("parent", "inner")),
    ],
  ],
  [
    "a component is locked after it was added to a locked element",
    [
      lock("outer"),
      view(move("b"), assign("b", "inner")),
      view(move("b", "outer", 1)),
      lock("b"),
      view(move("parent", "before", 2)),
    ],
  ],
  [
    "a locked component is removed after a component was added to it",
    [
      view(move("b", "after")),
      lock("parent"),
      view(move("b", "parent")),
      view(move("parent")),
    ],
  ],
  [
    "a component moves into a component that leaves a locked element",
    [lock("inner"), view(move("parent", "other", 1), move("a", "parent", 2))],
  ],
  [
    "a component and its parent move into a locked element separately",
    [
      lock("outer"),
      view(move("parent", "after", 1)),
      view(move("b", "outer", 2), move("parent", "inner", 2)),
    ],
  ],
  [
    "the user types into a locked form after an update",
    [lock("outer"), view({ change: "text" }), { step: "type" }],
  ],
  [
    "an element around a locked element is locked later",
    [
      lock("inner"),
      view(move("parent")),
      lock("outer"),
      component("parent", assign("parent", "text")),
    ],
  ],
  [
    "a stream item is inserted in a locked element",
    [
      lock("outer"),
      component("list", {
        change: "insert",
        stream: "list",
        at: 0,
        existing: null,
      }),
    ],
  ],
  [
    "a stream item is deleted in a locked element after an update",
    [
      lock("outer"),
      view({ change: "text" }),
      view({ change: "delete", stream: "list", index: 0 }),
    ],
  ],
  [
    "a stream is reset in a locked element",
    [
      lock("outer"),
      view(
        { change: "reset", stream: "locked" },
        { change: "insert", stream: "locked", at: -1, existing: null },
      ),
    ],
  ],
  [
    "a stream moves out of a locked element while an item is updated",
    [
      lock("other"),
      view(move("list", "other", 1)),
      view(
        { change: "insert", stream: "list", at: 0, existing: 7 },
        move("list", "after"),
      ),
    ],
  ],
  [
    "a locked component with a stream moves into a locked element",
    [
      lock("list"),
      view(move("list", "middle"), { change: "wrap", zone: "middle" }),
      component("list", {
        change: "insert",
        stream: "list",
        at: 0,
        existing: 1,
      }),
      lock("outer"),
      view(move("list", "inner"), { change: "wrap", zone: "middle" }),
    ],
  ],
  [
    "a removed component is added to an element after its ack",
    [
      lock("outer"),
      view(assign("b", "extra")),
      view(move("parent")),
      lock("b"),
      ack,
      view(move("b", "outer", 1)),
    ],
  ],
  [
    "a removed component returns outside of the locked element",
    [
      lock("inner"),
      view(move("parent")),
      lock("parent"),
      component("b", assign("b", "inner")),
      view(move("parent", "before", 1)),
    ],
  ],
  // The patch detaches the wrapper with the component before it reaches the
  // locked element.
  [
    "a component moves from a removed wrapper into a component in a locked element",
    [
      lock("inner"),
      view({ change: "wrap", zone: "before" }),
      view(move("a", "before", 1)),
      view(move("a", "parent", 2)),
    ],
  ],
  // The LiveView renders the component again inside of its unchanged parent.
  [
    "a component in a locked parent and the LiveView update",
    [
      component("b", assign("b", "extra")),
      lock("parent"),
      lock("simple"),
      view({ change: "text" }),
      component("b", assign("b", "extra"), assign("b", "extra")),
    ],
  ],
  // The component has phx-remove, so morphdom doesn't report that it is gone.
  ["a locked component is removed", [lock("parent"), view(move("parent"))]],
])("%s", (_name, steps) => run(steps));
