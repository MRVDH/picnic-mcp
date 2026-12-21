// Made-up data in the shape of picnic-api's models. Never copy real account data in here.
import { describe, expect, it } from "vitest";

import type { CartLineItem, Delivery, DeliverySummary } from "../src/types.js";
import { line } from "./fixtures.js";
import { type MockPicnic, call, connect, mockPicnic } from "./helpers.js";

/** A past delivery on the given day of December 2026, around noon. */
function summary(day: number): DeliverySummary {
  const date = `2026-12-${String(day).padStart(2, "0")}`;
  return {
    id: `delivery-${day}`,
    status: "COMPLETED",
    creationTime: `${date}T08:00:00.000Z`,
    windowStart: `${date}T11:00:00.000Z`,
    windowEnd: `${date}T12:00:00.000Z`,
    orderCount: 1,
    totalPrice: 2500,
    itemCount: 0,
  };
}

function delivery(id: string, items: CartLineItem[]): Delivery {
  return { id, orders: [{ id: `order-${id}`, items }] } as unknown as Delivery;
}

/** Past deliveries on days 1 to `days`, each with bread, and with black beans on `beansOn`. */
function withHistory(days: number, beansOn: number[] = []): MockPicnic {
  const picnic = mockPicnic();
  picnic.delivery.getDeliverySummaries.mockResolvedValue(
    Array.from({ length: days }, (_, index) => summary(index + 1))
  );
  picnic.delivery.getDelivery.mockImplementation(async (id: string) => {
    const day = Number(id.split("-")[1]);
    return delivery(id, [
      line({ productId: "s1", name: "Volkoren brood", quantity: 2 }),
      ...(beansOn.includes(day) ? [line({ productId: "s2", name: "Zwarte bonen" })] : []),
    ]);
  });
  return picnic;
}

const dates = (result: { deliveries: { date: string }[] }) => result.deliveries.map((d) => d.date);

describe("get_deliveries", () => {
  it("shows the latest past deliveries with their date and says there are older ones", async () => {
    await connect(withHistory(5), { tools: ["deliveries"] });

    const result = (await call("get_deliveries", { when: "past" })).json();
    expect(dates(result)).toEqual(["2026-12-05", "2026-12-04", "2026-12-03"]);
    expect(result.next).toContain('before "2026-12-03"');
  });

  it("goes further back with before and count", async () => {
    await connect(withHistory(5), { tools: ["deliveries"] });

    const result = (
      await call("get_deliveries", { when: "past", before: "2026-12-03", count: 5 })
    ).json();
    expect(dates(result)).toEqual(["2026-12-02", "2026-12-01"]);
    expect(result.next).toBeUndefined();
  });

  it("finds the latest delivery with a matching product, ignoring case and accents", async () => {
    const picnic = withHistory(10, [7, 2]);
    await connect(picnic, { tools: ["deliveries"] });

    const result = (
      await call("get_deliveries", { when: "past", productNames: ["zwarte BÖNEN"], count: 1 })
    ).json();
    expect(result.deliveries).toEqual([
      expect.objectContaining({
        date: "2026-12-07",
        // All packages count, also those of the products that don't match.
        itemCount: 3,
        products: [expect.objectContaining({ productId: "s2", name: "Zwarte bonen" })],
      }),
    ]);
    expect(result.next).toBeUndefined();
    // Stops after the batch with the match instead of opening every delivery.
    expect(picnic.delivery.getDelivery).toHaveBeenCalledTimes(4);
  });

  it("lists all products of a match with includeProducts", async () => {
    await connect(withHistory(3, [2]), { tools: ["deliveries"] });

    const result = (
      await call("get_deliveries", { when: "past", productNames: ["bonen"], includeProducts: true })
    ).json();
    expect(result.deliveries).toHaveLength(1);
    expect(result.deliveries[0].products.map((p: { name: string }) => p.name)).toEqual([
      "Volkoren brood",
      "Zwarte bonen",
    ]);
    expect(result.next).toMatch(/all past deliveries with a matching product/);
  });

  it("says where to search further back when the searched deliveries have no match", async () => {
    const picnic = withHistory(30, [1]);
    await connect(picnic, { tools: ["deliveries"] });

    const result = (await call("get_deliveries", { when: "past", productNames: ["bonen"] })).json();
    expect(result.deliveries).toEqual([]);
    expect(picnic.delivery.getDelivery).toHaveBeenCalledTimes(24);
    expect(result.next).toContain('before "2026-12-07"');
  });
});
