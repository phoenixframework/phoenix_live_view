import Hooks from "phoenix_live_view/hooks";
import LiveUploader from "phoenix_live_view/live_uploader";

describe("LiveFileUpload", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  test.each(["", "0"])(
    "clears only untracked files on mount (active refs: %s)",
    (activeRefs) => {
      document.body.innerHTML = `<input type="file" disabled data-phx-active-refs="${activeRefs}" data-phx-preflighted-refs="">`;
      const input = document.querySelector("input")!;
      Object.defineProperty(input, "value", {
        configurable: true,
        writable: true,
        value: "restored.txt",
      });
      const ctx = {
        ...Hooks.LiveFileUpload,
        el: input,
        js: () => ({ ignoreAttributes: jest.fn() }),
      };

      Hooks.LiveFileUpload.mounted!.call(ctx as any);

      expect(input.value).toBe(activeRefs === "" ? "" : "restored.txt");
      expect(input.disabled).toBe(false);
    },
  );

  test.each([false, true])(
    "restores caller-disabled state after reconnect (disabled: %s)",
    (disabled) => {
      document.body.innerHTML = `<input type="file" disabled data-phx-active-refs="" data-phx-preflighted-refs="">`;
      const input = document.querySelector("input")!;
      input.toggleAttribute("data-phx-user-disabled", disabled);
      const ctx = {
        ...Hooks.LiveFileUpload,
        el: input,
        js: () => ({ ignoreAttributes: jest.fn() }),
      };

      Hooks.LiveFileUpload.mounted!.call(ctx as any);
      expect(input.disabled).toBe(disabled);

      Hooks.LiveFileUpload.disconnected!.call(ctx as any);
      expect(input.disabled).toBe(true);

      Hooks.LiveFileUpload.reconnected!.call(ctx as any);
      expect(input.disabled).toBe(disabled);
    },
  );

  test("cancels a scheduled submit when the upload becomes errored", () => {
    document.body.innerHTML = `
      <form>
        <input
          type="file"
          required
          data-phx-active-refs=""
          data-phx-preflighted-refs=""
        >
      </form>
    `;

    const input = document.querySelector("input")!;
    const cancelSubmit = jest.fn();
    const ctx = {
      ...Hooks.LiveFileUpload,
      el: input,
      js: () => ({ ignoreAttributes: jest.fn() }),
      __view: () => ({ cancelSubmit }),
    };

    Hooks.LiveFileUpload.mounted!.call(ctx as any);
    input.setAttribute("data-phx-error-refs", "0");
    Hooks.LiveFileUpload.updated!.call(ctx as any);

    expect(cancelSubmit).toHaveBeenCalledWith(input.form, {
      reason: "entry-errors",
      inputs: [input],
    });
    expect(input.required).toBe(false);
  });

  test("cancels a scheduled submit when the preflighted entries are gone", () => {
    document.body.innerHTML = `
      <form>
        <input
          type="file"
          data-phx-active-refs="0"
          data-phx-preflighted-refs="0"
        >
      </form>
    `;

    const input = document.querySelector("input")!;
    const cancelSubmit = jest.fn();
    const ctx = {
      ...Hooks.LiveFileUpload,
      el: input,
      js: () => ({ ignoreAttributes: jest.fn() }),
      __view: () => ({ cancelSubmit }),
    };

    Hooks.LiveFileUpload.mounted!.call(ctx as any);
    input.setAttribute("data-phx-active-refs", "");
    input.setAttribute("data-phx-preflighted-refs", "");
    Hooks.LiveFileUpload.updated!.call(ctx as any);

    expect(cancelSubmit).toHaveBeenCalledTimes(1);
    expect(cancelSubmit).toHaveBeenCalledWith(input.form, {
      reason: "entries-removed",
      inputs: [input],
    });
  });

  test("removes required while the upload has selected files", () => {
    document.body.innerHTML = `
      <form>
        <input
          type="file"
          required
          data-phx-active-refs="0"
          data-phx-preflighted-refs=""
        >
      </form>
    `;

    const input = document.querySelector("input")!;
    const ctx = {
      ...Hooks.LiveFileUpload,
      el: input,
      js: () => ({ ignoreAttributes: jest.fn() }),
    };

    Hooks.LiveFileUpload.mounted!.call(ctx as any);

    expect(input.required).toBe(false);

    input.setAttribute("required", "");
    input.setAttribute("data-phx-active-refs", "");
    Hooks.LiveFileUpload.updated!.call(ctx as any);

    expect(input.required).toBe(true);
  });

  test("leaves required in place when the upload has no selected files", () => {
    document.body.innerHTML = `
      <form>
        <input
          type="file"
          required
          data-phx-active-refs=""
          data-phx-preflighted-refs=""
        >
      </form>
    `;

    const input = document.querySelector("input")!;
    const ctx = {
      ...Hooks.LiveFileUpload,
      el: input,
      js: () => ({ ignoreAttributes: jest.fn() }),
    };

    Hooks.LiveFileUpload.mounted!.call(ctx as any);

    expect(input.required).toBe(true);
  });

  test("does not discard programmatically tracked files when removing required", () => {
    document.body.innerHTML = `
      <form>
        <input
          type="file"
          name="documents"
          multiple
          required
          data-phx-upload-ref="upload-ref"
          data-phx-active-refs=""
          data-phx-preflighted-refs=""
        >
      </form>
    `;

    const input = document.querySelector("input")!;
    const ctx = {
      ...Hooks.LiveFileUpload,
      el: input,
      js: () => ({ ignoreAttributes: jest.fn() }),
    };

    Hooks.LiveFileUpload.mounted!.call(ctx as any);
    LiveUploader.trackFiles(input, [new File(["first"], "first.txt")]);
    input.dispatchEvent(new Event("input"));

    expect(input.required).toBe(false);
    expect(LiveUploader.serializeUploads(input)).toMatchObject({
      "upload-ref": [{ name: "first.txt" }],
    });
  });
});

describe("InfiniteScroll", () => {
  afterEach(() => {
    jest.useRealTimers();
    document.body.innerHTML = "";
  });

  test.each([
    { edge: "top", from: 2, to: 1 },
    { edge: "bottom", from: 1, to: 2 },
  ])("uses the rendered item at the $edge edge", ({ edge, from, to }) => {
    document.body.innerHTML = `
      <div id="scroller" style="overflow-y: scroll">
        <div id="stream" phx-viewport-${edge}="load-more">
          <div style="display: none"></div>
          <div id="item"></div>
          <div style="display: none"></div>
        </div>
      </div>
    `;
    const scrollContainer = document.querySelector<HTMLElement>("#scroller")!;
    const hookEl = document.querySelector<HTMLElement>("#stream")!;
    const item = document.querySelector<HTMLElement>("#item")!;
    const rect = new DOMRect(0, 100, 100, 100);
    jest.spyOn(scrollContainer, "getBoundingClientRect").mockReturnValue(rect);
    jest
      .spyOn(hookEl, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, -10));
    jest.spyOn(item, "getBoundingClientRect").mockReturnValue(rect);
    scrollContainer.scrollTop = from;

    const push = jest.fn();
    const ctx = {
      el: hookEl,
      liveSocket: {
        binding: (name: string) => `phx-${name}`,
        js: () => ({ push }),
      },
      findOverrunTarget: Hooks.InfiniteScroll.findOverrunTarget,
      throttle: Hooks.InfiniteScroll.throttle,
    };

    Hooks.InfiniteScroll.mounted!.call(ctx as any);
    scrollContainer.scrollTop = to;
    scrollContainer.dispatchEvent(new Event("scroll"));
    Hooks.InfiniteScroll.destroyed!.call(ctx as any);

    expect(push).toHaveBeenCalledWith(
      hookEl,
      "load-more",
      expect.objectContaining({ value: { id: "item" } }),
    );
  });

  describe("updated", () => {
    // https://github.com/phoenixframework/phoenix_live_view/issues/4169
    test("does not throw when scrollContainer is null (window scrolls)", () => {
      const ctx = {
        scrollContainer: null,
        destroyed: jest.fn(),
        mounted: jest.fn(),
      };

      expect(() =>
        Hooks.InfiniteScroll.updated!.call(ctx as any),
      ).not.toThrow();
      expect(ctx.destroyed).not.toHaveBeenCalled();
      expect(ctx.mounted).not.toHaveBeenCalled();
    });

    test("re-mounts when scrollContainer was removed from the DOM", () => {
      const container = document.createElement("div");
      const ctx = {
        scrollContainer: container,
        destroyed: jest.fn(),
        mounted: jest.fn(),
      };

      Hooks.InfiniteScroll.updated!.call(ctx as any);

      expect(ctx.destroyed).toHaveBeenCalledTimes(1);
      expect(ctx.mounted).toHaveBeenCalledTimes(1);
    });

    test("does nothing when scrollContainer is still connected", () => {
      const container = document.createElement("div");
      document.body.appendChild(container);
      const ctx = {
        scrollContainer: container,
        destroyed: jest.fn(),
        mounted: jest.fn(),
      };

      Hooks.InfiniteScroll.updated!.call(ctx as any);

      expect(ctx.destroyed).not.toHaveBeenCalled();
      expect(ctx.mounted).not.toHaveBeenCalled();
    });
  });

  test("cancels pending throttle timers when destroyed", () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);

    const scrollContainer = document.createElement("div");
    scrollContainer.style.overflowY = "scroll";
    const hookEl = document.createElement("div");
    hookEl.setAttribute("phx-viewport-bottom", "load-more");
    const item = document.createElement("div");
    jest
      .spyOn(item, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 0, 10));
    hookEl.appendChild(item);
    scrollContainer.appendChild(hookEl);
    document.body.appendChild(scrollContainer);
    Object.defineProperty(scrollContainer, "scrollTop", {
      configurable: true,
      writable: true,
      value: 0,
    });

    const push = jest.fn();
    const ctx = {
      el: hookEl,
      liveSocket: {
        binding: (name: string) => `phx-${name}`,
        js: () => ({ push }),
      },
      findOverrunTarget: Hooks.InfiniteScroll.findOverrunTarget,
      throttle: Hooks.InfiniteScroll.throttle,
    };

    Hooks.InfiniteScroll.mounted!.call(ctx as any);
    scrollContainer.scrollTop = 1;
    (ctx as any).onScroll(new Event("scroll"));
    expect(jest.getTimerCount()).toBe(1);
    Hooks.InfiniteScroll.destroyed!.call(ctx as any);

    jest.runAllTimers();

    expect(push).not.toHaveBeenCalled();
  });
});
