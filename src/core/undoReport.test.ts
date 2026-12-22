import { expect, it } from "vitest";
import { quoteForShells } from "./undoReport";

it("quotes only what PowerShell and POSIX shells read alike", () => {
  expect(quoteForShells("npm test $HOME `x` [id]")).toBe("'npm test $HOME `x` [id]'");
  for (const value of ["it's", "say \"x\"", "a\u2019; rm x", "a\u001b[0m", "dir\\"]) {
    expect(quoteForShells(value)).toBeUndefined();
  }
});
