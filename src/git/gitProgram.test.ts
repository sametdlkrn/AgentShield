import { describe, expect, it } from "vitest";
import { findGit } from "./gitProgram";

const files = (...names: string[]) => (file: string) => names.includes(file);
const CMD = "C:\\Program Files\\Git\\cmd";
const WRAPPER = `${CMD}\\git.exe`;
const REAL = "C:\\Program Files\\Git\\mingw64\\bin\\git.exe";

describe("findGit", () => {
  it("starts the real git of Git for Windows and lets it find its own tools", () => {
    const env = { Path: `C:\\Windows;${CMD}`, HOME: "C:\\me" };
    expect(findGit(env, "win32", files(WRAPPER, REAL))).toEqual({
      command: REAL,
      env: { Path: `C:\\Program Files\\Git\\mingw64\\bin;C:\\Windows;${CMD};C:\\Program Files\\Git\\usr\\bin`, HOME: "C:\\me" }
    });
    expect(env.Path).toBe(`C:\\Windows;${CMD}`);
  });

  it("keeps the first git on the PATH when it is another one", () => {
    const env = { PATH: `C:\\scoop\\shims;${CMD}` };
    expect(findGit(env, "win32", files("C:\\scoop\\shims\\git.exe", WRAPPER, REAL))).toEqual({ command: "git", env });
  });

  it("keeps the usual git when the real one is not where it is expected", () => {
    const env = { PATH: CMD };
    expect(findGit(env, "win32", files(WRAPPER))).toEqual({ command: "git", env });
    expect(findGit({ PATH: "" }, "win32", files())).toEqual({ command: "git", env: { PATH: "" } });
    expect(findGit({}, "win32", files(WRAPPER, REAL))).toEqual({ command: "git", env: {} });
  });

  it("changes nothing on other systems", () => {
    const env = { PATH: "/usr/bin" };
    expect(findGit(env, "linux", () => true)).toEqual({ command: "git", env });
  });
});
