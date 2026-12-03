import { afterEach, describe, expect, it, vi } from "vitest";
import { navigate } from "./router.tsx";

describe("navigate", () => {
  afterEach(() => {
    window.history.pushState({}, "", "/");
  });

  it("pushes a new history entry by default", () => {
    const pushSpy = vi.spyOn(window.history, "pushState");
    const replaceSpy = vi.spyOn(window.history, "replaceState");

    navigate("/connect-email");

    expect(pushSpy).toHaveBeenCalledWith({}, "", "/connect-email");
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/connect-email");

    pushSpy.mockRestore();
    replaceSpy.mockRestore();
  });

  it("replaces the current history entry instead of pushing when replace: true is passed", () => {
    window.history.pushState({}, "", "/dashboard");
    const pushSpy = vi.spyOn(window.history, "pushState");
    const replaceSpy = vi.spyOn(window.history, "replaceState");

    navigate("/", { replace: true });

    expect(replaceSpy).toHaveBeenCalledWith({}, "", "/");
    expect(pushSpy).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/");

    pushSpy.mockRestore();
    replaceSpy.mockRestore();
  });

  it("notifies mounted usePathname() listeners on a replace navigation too", () => {
    window.history.pushState({}, "", "/dashboard");
    const listener = vi.fn();
    window.addEventListener("pushstate", listener);

    navigate("/", { replace: true });

    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener("pushstate", listener);
  });
});
