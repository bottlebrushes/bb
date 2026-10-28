import { describe, expect, it } from "vitest";
import { getLeadingIndentColumns } from "./source-code-wrap-indent";

describe("getLeadingIndentColumns", () => {
  it("counts indentation split across highlighted tokens", () => {
    expect(getLeadingIndentColumns(["  ", "    1-1", ": What"], 2)).toBe(6);
  });

  it("advances tabs to the next tab stop after spaces", () => {
    expect(getLeadingIndentColumns([" \t\tvalue"], 4)).toBe(8);
    expect(getLeadingIndentColumns(["\t  value"], 2)).toBe(4);
  });

  it("returns zero for unindented lines", () => {
    expect(getLeadingIndentColumns(["feature:", "  "], 2)).toBe(0);
  });
});
