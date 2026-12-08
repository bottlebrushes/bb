import { z } from "zod";

const threadSearchSourceKindValues = [
  "title",
  "title_fallback",
  "user_message",
  "assistant_message",
  "system_message",
  /** A generated summary of the thread; searched, never shown as a match. */
  "summary",
] as const;

export const threadSearchSourceKindSchema = z.enum(
  threadSearchSourceKindValues,
);
export type ThreadSearchSourceKind = z.infer<
  typeof threadSearchSourceKindSchema
>;
