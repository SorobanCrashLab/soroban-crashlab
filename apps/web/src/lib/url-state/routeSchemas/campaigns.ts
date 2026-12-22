// Route view schema for campaigns (#2277). Bounded search string; enum sort.
import { z } from "zod";
import { defineRouteViewSchema } from "../schema";

const MAX_SEARCH_LENGTH = 300;

const campaignsViewSchema = z.object({
  search: z.string().max(MAX_SEARCH_LENGTH).default(""),
  sort: z.enum(["name", "createdAt", "status"]).default("createdAt"),
});

export type CampaignsView = z.infer<typeof campaignsViewSchema>;

export const campaignsRouteView = defineRouteViewSchema<CampaignsView>({
  version: 1,
  schema: campaignsViewSchema,
  defaults: { search: "", sort: "createdAt" },
});
