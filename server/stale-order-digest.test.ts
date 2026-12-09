import { beforeEach, describe, expect, it, vi } from "vitest";
import { daysWithoutMovement, isStaleOrder, latestMovement } from "@shared/stale-orders";

const mocks = vi.hoisted(() => ({
  tenants: vi.fn(), claim: vi.fn(), execute: vi.fn(), admins: vi.fn(), update: vi.fn(), send: vi.fn(),
}));
vi.mock("./db", () => ({
  db: {
    query: { tenants: { findMany: mocks.tenants } },
    insert: () => ({ values: () => ({ onConflictDoNothing: () => ({ returning: mocks.claim }) }) }),
    execute: mocks.execute,
    select: () => ({ from: () => ({ where: mocks.admins }) }),
    update: () => ({ set: (values: unknown) => ({ where: () => mocks.update(values) }) }),
  },
}));
vi.mock("mailersend", () => {
  class EmailParams {
    data: any = {};
    setFrom(v: any) { this.data.from = v; return this; }
    setTo(v: any) { this.data.to = v; return this; }
    setSubject(v: any) { this.data.subject = v; return this; }
    setHtml(v: any) { this.data.html = v; return this; }
  }
  class Sender { constructor(public email: string, public name: string) {} }
  class Recipient { constructor(public email: string, public name?: string) {} }
  class MailerSend { email = { send: (p: any) => mocks.send(p.data) }; }
  return { EmailParams, Sender, Recipient, MailerSend };
});

import { ordersForRecipient, runStaleOrderDigestScheduler } from "./stale-order-digest";

// 2026-12-09 15:00 UTC = 09:00 in America/Monterrey.
const NOW = new Date("2026-12-09T15:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

beforeEach(() => {
  vi.resetAllMocks();
  process.env.MAILERSEND_API_KEY = "test-key";
  mocks.tenants.mockResolvedValue([{ id: "joper", name: "Grupo Joper", subdomain: "joper", timezone: "America/Monterrey" }]);
  mocks.claim.mockResolvedValue([{ tenantId: "joper" }]);
  mocks.execute.mockResolvedValue({ rows: [
    { id: "o1", status: "in_production", release_status: "approved", empresa_id: "e1", folio: "MEX-009166", customer_name: "HOME DEPOT", last_movement_at: daysAgo(176) },
    { id: "o2", status: "released", release_status: "approved", empresa_id: "e2", folio: "MEX-338066", customer_name: "BAUMA", last_movement_at: daysAgo(100) },
    { id: "o3", status: "pending", release_status: "pending", empresa_id: "e1", folio: "MEX-982305", customer_name: "Reciente", last_movement_at: daysAgo(3) },
  ] });
  mocks.admins.mockResolvedValue([
    { email: "Admin@Joper.test", fullName: "Admin General", username: "admin", empresaId: null },
    { email: "admin@joper.test", fullName: "Duplicado", username: "dup", empresaId: null },
    { email: "solo-e2@joper.test", fullName: "Admin E2", username: "e2", empresaId: "e2" },
  ]);
  mocks.update.mockResolvedValue(undefined);
  mocks.send.mockResolvedValue(undefined);
});

describe("stale order helpers", () => {
  it("uses the latest activity and counts whole days", () => {
    const last = latestMovement("2026-06-16T00:00:00Z", null, "2026-07-29T12:00:00Z", undefined);
    expect(last?.toISOString()).toBe("2026-07-29T12:00:00.000Z");
    expect(daysWithoutMovement(last, NOW)).toBe(133);
  });

  it("flags only open orders at or above the threshold", () => {
    expect(isStaleOrder({ status: "in_production", releaseStatus: "approved", daysWithoutMovement: 30 })).toBe(true);
    expect(isStaleOrder({ status: "in_production", releaseStatus: "approved", daysWithoutMovement: 29 })).toBe(false);
    expect(isStaleOrder({ status: "cancelled", releaseStatus: "approved", daysWithoutMovement: 200 })).toBe(false);
    expect(isStaleOrder({ status: "pending", releaseStatus: "rejected", daysWithoutMovement: 200 })).toBe(false);
  });

  it("limits admins restricted to one empresa to that empresa's orders", () => {
    const orders = [{ empresaId: "e1" }, { empresaId: "e2" }] as any;
    expect(ordersForRecipient(orders, { email: "a", name: "a", empresaId: "e2" })).toHaveLength(1);
    expect(ordersForRecipient(orders, { email: "a", name: "a", empresaId: null })).toHaveLength(2);
  });
});

describe("daily stale order digest", () => {
  it("does nothing before 8:00 in the company's timezone", async () => {
    await runStaleOrderDigestScheduler(new Date("2026-12-09T13:30:00Z")); // 07:30 Monterrey
    expect(mocks.claim).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("sends one email per distinct admin with only stale orders they can see", async () => {
    await runStaleOrderDigestScheduler(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(2);

    const general = mocks.send.mock.calls.find(([p]) => p.to[0].email === "admin@joper.test")![0];
    expect(general.subject).toBe("2 pedidos sin movimiento en 30+ días");
    expect(general.from.name).toBe("Grupo Joper");
    expect(general.html).toContain("MEX-009166");
    expect(general.html).toContain("MEX-338066");
    expect(general.html).not.toContain("MEX-982305");
    expect(general.html).toContain("https://joper.nexxo.com.mx/reports");

    const restricted = mocks.send.mock.calls.find(([p]) => p.to[0].email === "solo-e2@joper.test")![0];
    expect(restricted.subject).toBe("1 pedido sin movimiento en 30+ días");
    expect(restricted.html).not.toContain("MEX-009166");

    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ staleCount: 2, recipientCount: 2, error: null }));
  });

  it("skips the company when today's summary was already claimed", async () => {
    mocks.claim.mockResolvedValue([]);
    await runStaleOrderDigestScheduler(NOW);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("records a failed send without retrying it", async () => {
    mocks.send.mockRejectedValueOnce(new Error("timeout"));
    await runStaleOrderDigestScheduler(NOW);
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ recipientCount: 1, error: expect.stringContaining("timeout") }));
  });
});
