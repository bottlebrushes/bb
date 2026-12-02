import { describe, expect, it } from "vitest";
import { questionPromptMarkdown } from "./question-prompt-markdown";

describe("questionPromptMarkdown", () => {
  it("turns • lines into a list and sets the closing question apart", () => {
    const prompt = [
      "Overlap with TRA-3528, checked:",
      "• Rollout: icp_industry_fit at everyone from the deploy.",
      "• Where they meet: a word with no industry says so (INDUSTRY_SEARCH.4-1).",
      "Approve docs/plans/2026-12-02-x.md?",
    ].join("\n");
    expect(questionPromptMarkdown(prompt)).toEqual({
      context: [
        "Overlap with TRA-3528, checked:",
        "",
        "- **Rollout:** `icp_industry_fit` at everyone from the deploy.",
        "- **Where they meet:** a word with no industry says so (`INDUSTRY_SEARCH.4-1`).",
      ].join("\n"),
      ask: "Approve `docs/plans/2026-12-02-x.md`?",
    });
  });

  it("splits a long paragraph's closing question but not at abbreviations", () => {
    const context =
      "TRA-3313 caps paid lookups at 50 companies per request, e.g. Autumn batches, and reads stay uncapped. Rollout ships with no flag for every account.";
    expect(questionPromptMarkdown(`${context} Approve?`)).toEqual({ context, ask: "Approve?" });
    const lone =
      "How do an agency's existing paid workspaces (e.g. Harry's 10 Pro workspaces, renewals Dec 4–29) move onto the agency subscription?";
    expect(questionPromptMarkdown(lone)).toEqual({ context: null, ask: lone });
  });

  it("treats a short last paragraph as the question and unwraps hard-wrapped prose", () => {
    const wrapped = [
      "CAMPAIGN.8-1: A campaign with Find new leads off keeps sending and an assistant can",
      "still add by name a lead that was in its list before new leads were turned off.",
    ].join("\n");
    expect(questionPromptMarkdown(`${wrapped}\n\nSpec diff and plan`)).toEqual({
      context:
        "**CAMPAIGN.8-1:** A campaign with Find new leads off keeps sending and an assistant can still add by name a lead that was in its list before new leads were turned off.",
      ask: "Spec diff and plan",
    });
  });

  it("leaves code, links, URLs and existing code spans alone", () => {
    const context = [
      "See [the plan](docs/plans/a_b.md) and https://example.com/x/y_z.md?q=a_b.",
      "Already `spec_plan_changed`.",
      "```",
      "• keep_this.ts",
      "```",
    ].join("\n");
    expect(questionPromptMarkdown(context)).toEqual({ context, ask: null });
  });
});
