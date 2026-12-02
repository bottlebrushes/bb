/**
 * A question card's text split into what the agent explains and what it asks.
 * `context` is null when the prompt is only the question.
 */
export interface QuestionPromptMarkdown {
  context: string | null;
  ask: string | null;
}

const BULLET_GLYPH_LINE = /^(\s*)[•·▪◦‣●]\s*/u;
const LIST_ITEM_LINE = /^\s*(?:[-*+]|\d+[.)])\s+/u;
const CODE_FENCE_LINE = /^\s*(?:```|~~~)/u;
// snake_case and SCREAMING_SNAKE identifiers, with an optional requirement
// suffix such as `.4-1`: `spec_plan_changed`, `INDUSTRY_SEARCH.4-1`. Query
// strings, emails and URL paths are left alone.
const SNAKE_IDENTIFIER =
  /(?<![\w`/.=&?#@:-])([A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+(?:\.\d+(?:[-–]\d+)?)?)(?![\w`/@])/gu;
// Relative file paths with an extension: `docs/plans/x.md`. A URL's path
// follows `/` or `:`, and a markdown link target follows `](`.
const FILE_PATH =
  /(?<![\w`/:.=-])(?<!\]\()((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z]{1,8})(?![\w`/])/gu;
// The last sentence boundary of a paragraph, skipping common abbreviations.
const SENTENCE_BOUNDARY =
  /(?<!\b(?:e\.g|i\.e|etc|vs|cf|approx|incl))[.!?][)"”’]?\s+(?=["“(]?[A-Z0-9])/gu;
const MAX_ASK_LENGTH = 300;
const MIN_SPLIT_PARAGRAPH_LENGTH = 120;
// Agents hard-wrap prose near 80-100 columns; a paragraph whose lines (but
// the last) are all at least this long is one wrapped paragraph.
const MIN_HARD_WRAP_LINE_LENGTH = 60;
// A short lead label: `Rollout: …`, `- Where they meet: …`, `CAMPAIGN.8-1: …`.
const LEAD_LABEL = /^(\s*(?:[-*+]|\d+[.)])\s+)?([A-Z][^:`()*_[\],\n]{0,31}?):(?=\s)/u;
const MAX_LEAD_LABEL_WORDS = 4;

/** Markdown fixes for how agents write question text in plain prose. */
export function questionPromptMarkdown(prompt: string): QuestionPromptMarkdown {
  const markdown = codeSpanIdentifiers(
    separateLists(prompt.replace(/\r\n?/gu, "\n").trim()),
  );
  const hasFence = markdown.split("\n").some((line) => CODE_FENCE_LINE.test(line));
  const blocks = markdown
    .split(/\n{2,}/u)
    .map((block) => (hasFence ? block : boldLeadLabels(unwrapHardWraps(block))));
  const last = blocks.at(-1) ?? "";
  if (blocks.length > 1 && isAskBlock(last)) {
    return { context: blocks.slice(0, -1).join("\n\n"), ask: last };
  }
  if (blocks.length === 1) {
    const split = splitTrailingQuestion(last);
    if (split) return split;
    return isAskBlock(last) ? { context: null, ask: last } : { context: last, ask: null };
  }
  return { context: blocks.join("\n\n"), ask: null };
}

function unwrapHardWraps(block: string): string {
  const lines = block.split("\n");
  if (lines.length < 2 || LIST_ITEM_LINE.test(lines[0] ?? "")) return block;
  const wrapped = lines
    .slice(0, -1)
    .every((line) => line.trim().length >= MIN_HARD_WRAP_LINE_LENGTH);
  return wrapped ? lines.map((line) => line.trim()).join(" ") : block;
}

function boldLeadLabels(block: string): string {
  return block
    .split("\n")
    .map((line) =>
      line.replace(LEAD_LABEL, (whole, marker: string | undefined, label: string) =>
        label.trim().split(/\s+/u).length > MAX_LEAD_LABEL_WORDS
          ? whole
          : `${marker ?? ""}**${label}:**`,
      ),
    )
    .join("\n");
}

/** `•` lines become list items, and lists get blank lines around them. */
function separateLists(text: string): string {
  const out: string[] = [];
  let inFence = false;
  let previousKind: "list" | "text" | "blank" = "blank";
  for (const raw of text.split("\n")) {
    if (CODE_FENCE_LINE.test(raw)) inFence = !inFence;
    const line = inFence ? raw : raw.replace(BULLET_GLYPH_LINE, "$1- ");
    const kind = line.trim() === "" ? "blank" : !inFence && LIST_ITEM_LINE.test(line) ? "list" : "text";
    // An indented line under a list item continues it.
    const continues: boolean = previousKind === "list" && kind === "text" && /^\s+/u.test(line);
    if (kind !== "blank" && previousKind !== "blank" && kind !== previousKind && !continues) {
      out.push("");
    }
    out.push(line);
    previousKind = continues ? "list" : kind;
  }
  return out.join("\n");
}

/** Identifiers and file paths outside code read better as code. */
function codeSpanIdentifiers(markdown: string): string {
  let inFence = false;
  return markdown
    .split("\n")
    .map((line) => {
      if (CODE_FENCE_LINE.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      // Odd segments are inside backticks already.
      return line
        .split(/(`[^`]*`)/u)
        .map((segment, index) =>
          index % 2 === 1
            ? segment
            : segment.replace(FILE_PATH, "`$1`").replace(SNAKE_IDENTIFIER, "`$1`"),
        )
        .join("");
    })
    .join("\n");
}

function isAskBlock(block: string): boolean {
  return (
    block.length <= MAX_ASK_LENGTH &&
    !LIST_ITEM_LINE.test(block) &&
    !block.split("\n").some((line) => CODE_FENCE_LINE.test(line))
  );
}

/** A long paragraph ending in a question: its last sentence is the ask. */
function splitTrailingQuestion(paragraph: string): QuestionPromptMarkdown | null {
  if (paragraph.length < MIN_SPLIT_PARAGRAPH_LENGTH || !paragraph.endsWith("?")) return null;
  if (paragraph.includes("\n")) return null;
  let cut = -1;
  for (const match of paragraph.matchAll(SENTENCE_BOUNDARY)) {
    cut = match.index + match[0].trimEnd().length;
  }
  if (cut <= 0) return null;
  const ask = paragraph.slice(cut).trim();
  if (ask.length === 0 || ask.length > MAX_ASK_LENGTH) return null;
  return { context: paragraph.slice(0, cut).trim(), ask };
}
