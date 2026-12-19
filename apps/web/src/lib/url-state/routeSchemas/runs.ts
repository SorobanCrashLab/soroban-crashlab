// Route view schema for the runs list (#2277). Every field is bounded so a
// hostile or truncated query param resolves to a safe value, never a crash
// and never an unbounded array/string landing in state (#2617).
import { z } from "zod";
import { defineRouteViewSchema } from "../schema";

/** Hostile statuses cannot grow the stored array without limit. */
const MAX_STATUS_FILTERS = 50;
const MAX_SEARCH_LENGTH = 300;
const MAX_PAGE = 10_000;

const runsViewSchema = z.object({
  search: z.string().max(MAX_SEARCH_LENGTH).default(""),
  status: z.array(z.string().max(64)).max(MAX_STATUS_FILTERS).default([]),
  page: z.number().int().min(1).max(MAX_PAGE).default(1),
});

export type RunsView = z.infer<typeof runsViewSchema>;

export const runsRouteView = defineRouteViewSchema<RunsView>({
  version: 1,
  schema: runsViewSchema,
  defaults: { search: "", status: [], page: 1 },
});
