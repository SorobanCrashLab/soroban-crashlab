// Route view schema for analytics (#2277). Enum + bounded string: any other
// value the schema rejects resolves to the safe default (#2617).
import { z } from "zod";
import { defineRouteViewSchema } from "../schema";

const MAX_METRIC_LENGTH = 120;

const analyticsViewSchema = z.object({
  timeRange: z.enum(["24h", "7d", "30d", "90d"]).default("7d"),
  metric: z.string().max(MAX_METRIC_LENGTH).default("crash-rate"),
});

export type AnalyticsView = z.infer<typeof analyticsViewSchema>;

export const analyticsRouteView = defineRouteViewSchema<AnalyticsView>({
  version: 1,
  schema: analyticsViewSchema,
  defaults: { timeRange: "7d", metric: "crash-rate" },
});
