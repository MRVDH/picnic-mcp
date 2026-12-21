import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { type DeliveryOutput, formatDelivery } from "../format/deliveries.js";
import { formatDate } from "../format/prices.js";
import type { DeliverySummary } from "../types.js";
import type { ToolContext } from "./context.js";
import { jsonResult, runTool } from "./result.js";

/** Deliveries shown when the model doesn't ask for a number, each costing one or two requests. */
const DEFAULT_COUNT = 3;
const MAX_COUNT = 10;

/** A product search opens at most this many deliveries per call, one request each. */
const MAX_SEARCHED = 24;

/** Deliveries opened side by side, to keep Picnic from throttling. */
const PARALLEL = 4;

export function registerDeliveryTools(server: McpServer, context: ToolContext): void {
  const { client, countryCode, onError } = context;

  server.registerTool(
    "get_deliveries",
    {
      title: "Get deliveries",
      description:
        'Show the user\'s Picnic deliveries: with when "upcoming" the ones still to come, with when "past" the delivered ones, newest first, e.g. for "what did I order last time?". ' +
        "Each has the date, the delivery window, the number of packages (the quantities added up, so it can be higher than the number of products), the total, and for an upcoming one the expected arrival while the driver is on the way. " +
        "Set includeProducts to list everything that was ordered, e.g. to order the same again: show the products and add the ones the user wants with add_to_cart. " +
        'To find when the user last bought something, e.g. the ingredients of a dish, set productNames: only past deliveries with a matching product come back. Use before to go further back in time; the "next" hint says which date to pass.',
      inputSchema: z.object({
        when: z
          .enum(["upcoming", "past"])
          .describe(
            '"upcoming" for deliveries still to come, "past" for orders that were delivered already.'
          ),
        includeProducts: z
          .boolean()
          .default(false)
          .describe("Also list all products of each delivery. Default false."),
        count: z
          .number()
          .int()
          .min(1)
          .max(MAX_COUNT)
          .default(DEFAULT_COUNT)
          .describe(`How many deliveries to show, at most ${MAX_COUNT}. Default ${DEFAULT_COUNT}.`),
        before: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date as YYYY-MM-DD, e.g. "2026-10-23".')
          .optional()
          .describe(
            "Past deliveries only: show the ones delivered before this date (YYYY-MM-DD), to go further back in time. Leave out for the latest ones."
          ),
        productNames: z
          .array(z.string().trim().min(2))
          .min(1)
          .max(5)
          .optional()
          .describe(
            'Past deliveries only: show only the deliveries with a product whose name contains one of these words, in the store\'s language, e.g. ["kidneybonen", "tortilla"]. Each delivery then lists the matching products, or all its products with includeProducts.'
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ when, includeProducts, count, before, productNames }) =>
      runTool(async () => {
        const past = when === "past";
        const summaries = (
          await client.delivery.getDeliverySummaries([past ? "COMPLETED" : "CURRENT"])
        )
          .filter((summary) => !past || !before || deliveryDate(summary) < before)
          .sort((a, b) => (past ? byWindowStart(b, a) : byWindowStart(a, b)));

        if (past && summaries.length === 0) {
          return jsonResult({
            next: before
              ? `The user has no deliveries before ${before}.`
              : "The user has no past deliveries.",
            deliveries: [],
          });
        }
        if (past && productNames) {
          return jsonResult(
            await searchDeliveries(summaries, productNames, count, includeProducts)
          );
        }

        const shown = summaries.slice(0, count);
        if (shown.length === 0) {
          return jsonResult({
            next: 'The user has no upcoming deliveries. For orders delivered already: get_deliveries with when "past".',
            deliveries: [],
          });
        }
        const deliveries = await Promise.all(
          shown.map(async (summary) => {
            const [position, delivery] = await Promise.all([
              // Only an upcoming delivery has a position. One that hasn't left yet may have none;
              // that only hides the arrival time.
              past ? null : client.delivery.getDeliveryPosition(summary.id).catch(() => null),
              includeProducts ? client.delivery.getDelivery(summary.id) : null,
            ]);
            return formatDelivery(summary, position, delivery, countryCode);
          })
        );
        const older = past && summaries.length > shown.length;
        return jsonResult({
          ...(older && {
            next: `There are older deliveries. For those: get_deliveries with before "${deliveryDate(shown[shown.length - 1])}".`,
          }),
          deliveries,
        });
      }, onError)
  );

  /**
   * Opens past deliveries newest first, a few at a time, until `count` of them have a product
   * matching one of the words or {@link MAX_SEARCHED} have been opened.
   */
  async function searchDeliveries(
    summaries: DeliverySummary[],
    productNames: string[],
    count: number,
    includeProducts: boolean
  ): Promise<{ next?: string; deliveries: DeliveryOutput[] }> {
    const words = productNames.map(normalize);
    const matches = (name: string) => words.some((word) => normalize(name).includes(word));
    const limit = Math.min(summaries.length, MAX_SEARCHED);
    const found: DeliveryOutput[] = [];
    let searched = 0;
    while (found.length < count && searched < limit) {
      const batch = summaries.slice(searched, Math.min(searched + PARALLEL, limit));
      const loaded = await Promise.all(
        batch.map((summary) => client.delivery.getDelivery(summary.id))
      );
      searched += batch.length;
      for (const [index, delivery] of loaded.entries()) {
        const hasMatch = delivery.orders.some((order) =>
          order.items.some((item) => matches(item.name))
        );
        if (!hasMatch || found.length === count) continue;
        found.push(
          formatDelivery(
            batch[index],
            null,
            delivery,
            countryCode,
            includeProducts ? undefined : matches
          )
        );
      }
    }

    if (found.length === count) return { deliveries: found };
    const quoted = productNames.map((name) => `"${name}"`).join(", ");
    if (summaries.length > searched) {
      const oldest = deliveryDate(summaries[searched - 1]);
      return {
        next: `Searched the deliveries back to ${oldest}${found.length === 0 ? `, and none has a product matching ${quoted}` : ""}. To search further back: get_deliveries with the same productNames and before "${oldest}".`,
        deliveries: found,
      };
    }
    return {
      next:
        found.length === 0
          ? `No past delivery has a product matching ${quoted}. Try other or shorter words.`
          : "These are all past deliveries with a matching product.",
      deliveries: found,
    };
  }
}

/** Lowercase without accents, so "mais" finds "Maïs". */
function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

/** The delivery's date in Picnic's time zone, e.g. "2026-10-23"; empty without a window. */
function deliveryDate(summary: DeliverySummary): string {
  return summary.windowStart ? formatDate(summary.windowStart) : "";
}

function byWindowStart(a: DeliverySummary, b: DeliverySummary): number {
  return (a.windowStart ?? "").localeCompare(b.windowStart ?? "");
}
