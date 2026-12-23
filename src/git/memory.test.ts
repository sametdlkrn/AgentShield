import { describe, expect, it, vi } from "vitest";
import { forgetGitState, rememberObject, rememberState, withGitMemory } from "./memory";

describe("what git already answered", () => {
  it("is kept during one call only", async () => {
    const read = vi.fn(async () => "answer");
    const twice = async () => [await rememberState("a", read), await rememberState("a", read)];
    expect(await twice()).toEqual(["answer", "answer"]);
    expect(read).toHaveBeenCalledTimes(2);

    await withGitMemory(twice);
    expect(read).toHaveBeenCalledTimes(3);
    await twice();
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("is asked again after something ran, except for content that cannot change", async () => {
    const [state, content] = [vi.fn(async () => 1), vi.fn(async () => 2)];
    await withGitMemory(async () => {
      for (let round = 0; round < 2; round += 1) {
        await rememberState("a", state);
        await rememberObject("a", content);
        forgetGitState();
      }
    });
    expect(state).toHaveBeenCalledTimes(2);
    expect(content).toHaveBeenCalledTimes(1);
  });

  it("does not keep a failure", async () => {
    await withGitMemory(async () => {
      await expect(rememberState("a", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
      expect(await rememberState("a", async () => "yes")).toBe("yes");
    });
  });
});
