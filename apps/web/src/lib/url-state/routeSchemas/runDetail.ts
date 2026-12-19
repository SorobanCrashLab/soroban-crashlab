// Route view schema for run detail (#2277). Enum panel only.
import { z } from "zod";
import { defineRouteViewSchema } from "../schema";

const runDetailViewSchema = z.object({
  panel: z.enum(["overview", "logs", "artifacts", "sequence"]).default("overview"),
});

export type RunDetailView = z.infer<typeof runDetailViewSchema>;

export const runDetailRouteView = defineRouteViewSchema<RunDetailView>({
  version: 1,
  schema: runDetailViewSchema,
  defaults: { panel: "overview" },
});
