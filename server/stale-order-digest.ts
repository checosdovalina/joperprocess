import { and, eq, sql } from "drizzle-orm";
import { MailerSend, EmailParams, Sender, Recipient } from "mailersend";
import { db } from "./db";
import { tenants, users, staleOrderDigestRuns, UserRole } from "@shared/schema";
import { STALE_ORDER_DAYS, daysWithoutMovement, isStaleOrder } from "@shared/stale-orders";
import { companyEmailBranding } from "./email-branding";

// Local hour (company timezone) from which the daily summary may be sent.
export const STALE_DIGEST_SEND_HOUR = 8;

export interface StaleOrder {
  id: string;
  folio: string;
  customerName: string;
  status: string;
  empresaId: string | null;
  lastMovementAt: Date;
  daysWithoutMovement: number;
}

export interface DigestRecipient {
  email: string;
  name: string;
  empresaId: string | null;
}

const STATUS_LABELS: Record<string, string> = {
  pending: "Pendiente",
  in_production: "En producción",
  ready: "Listo",
  partially_released: "Parcialmente surtido",
  released: "Surtido",
};

function localDateAndHour(now: Date, timeZone: string): { date: string; hour: number } {
  const date = now.toLocaleDateString("en-CA", { timeZone });
  // en-US with hour12:false can return 24 at midnight; normalize to 0–23.
  const hour = parseInt(now.toLocaleString("en-US", { timeZone, hour: "numeric", hour12: false }), 10) % 24;
  return { date, hour };
}

function safeTimeZone(tz: string | null | undefined): string {
  const candidate = tz || "America/Mexico_City";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return candidate;
  } catch {
    return "America/Mexico_City";
  }
}

/** Open orders of one company with no recorded activity for STALE_ORDER_DAYS or more. */
export async function findStaleOrders(tenantId: string, now: Date = new Date()): Promise<StaleOrder[]> {
  const result = await db.execute(sql`
    SELECT o.id, o.status, o.release_status, o.empresa_id, q.folio, c.name AS customer_name,
      GREATEST(
        o.created_at,
        o.updated_at,
        COALESCE((SELECT max(r.created_at) FROM order_releases r WHERE r.order_id = o.id), o.created_at),
        COALESCE((SELECT max(s.created_at) FROM shipments s WHERE s.order_id = o.id), o.created_at)
      ) AS last_movement_at
    FROM orders o
    JOIN quotations q ON q.id = o.quotation_id
    JOIN customers c ON c.id = q.customer_id
    WHERE o.tenant_id = ${tenantId}
      AND o.status NOT IN ('shipped', 'delivered', 'closed', 'cancelled')
      AND o.release_status NOT IN ('rejected', 'closed')
  `);

  const stale: StaleOrder[] = [];
  for (const row of result.rows as any[]) {
    const lastMovementAt = new Date(row.last_movement_at);
    const days = daysWithoutMovement(lastMovementAt, now);
    if (!isStaleOrder({ status: row.status, releaseStatus: row.release_status, daysWithoutMovement: days })) continue;
    stale.push({
      id: row.id,
      folio: row.folio,
      customerName: row.customer_name,
      status: row.status,
      empresaId: row.empresa_id ?? null,
      lastMovementAt,
      daysWithoutMovement: days!,
    });
  }
  return stale.sort((a, b) => b.daysWithoutMovement - a.daysWithoutMovement);
}

/** Active administrators of the company who have email notifications enabled. */
async function getDigestRecipients(tenantId: string): Promise<DigestRecipient[]> {
  const rows = await db
    .select({ email: users.email, fullName: users.fullName, username: users.username, empresaId: users.empresaId })
    .from(users)
    .where(and(
      eq(users.tenantId, tenantId),
      eq(users.active, true),
      eq(users.receiveEmailNotifications, true),
      eq(users.role, UserRole.ADMIN),
    ));

  const seen = new Set<string>();
  const recipients: DigestRecipient[] = [];
  for (const row of rows) {
    const email = row.email?.trim().toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || seen.has(email)) continue;
    seen.add(email);
    recipients.push({ email, name: row.fullName || row.username, empresaId: row.empresaId ?? null });
  }
  return recipients;
}

/** Admins restricted to one empresa only see that empresa's orders. */
export function ordersForRecipient(orders: StaleOrder[], recipient: DigestRecipient): StaleOrder[] {
  return recipient.empresaId ? orders.filter(o => o.empresaId === recipient.empresaId) : orders;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export function buildStaleOrderDigestHtml(params: {
  recipientName: string;
  companyName: string;
  orders: StaleOrder[];
  reportUrl: string | null;
  timeZone: string;
}): string {
  const company = companyEmailBranding(params.companyName);
  const rows = params.orders.map(o => `
    <tr>
      <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;font-weight:600">${escapeHtml(o.folio)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb">${escapeHtml(o.customerName)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb">${escapeHtml(STATUS_LABELS[o.status] ?? o.status)}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;white-space:nowrap">${o.lastMovementAt.toLocaleDateString("es-MX", { timeZone: params.timeZone, day: "2-digit", month: "2-digit", year: "numeric" })}</td>
      <td style="padding:6px 8px;border-bottom:1px solid #e5e7eb;text-align:right;color:#b91c1c;font-weight:600">${o.daysWithoutMovement}</td>
    </tr>`).join("");

  return `
    <!DOCTYPE html>
    <html lang="es">
      <head><meta charset="utf-8"><title>Pedidos sin movimiento</title></head>
      <body style="font-family:Arial,sans-serif;line-height:1.5;color:#1f2937;max-width:720px;margin:0 auto;padding:24px">
        <div style="background:#b91c1c;color:white;padding:18px 20px;border-radius:8px 8px 0 0">
          <h1 style="margin:0;font-size:20px">Pedidos sin movimiento</h1>
        </div>
        <div style="border:1px solid #e5e7eb;border-top:0;padding:20px;border-radius:0 0 8px 8px">
          <p>Hola ${escapeHtml(params.recipientName)},</p>
          <p>Estos <strong>${params.orders.length}</strong> pedidos siguen abiertos y no han tenido ningún cambio, liberación ni embarque en <strong>${STALE_ORDER_DAYS} días o más</strong>. Revisa si ya se enviaron o cancelaron fuera de Nexxo y actualízalos.</p>
          <table style="width:100%;border-collapse:collapse;font-size:13px;margin-top:12px">
            <thead>
              <tr style="background:#f3f4f6;text-align:left">
                <th style="padding:6px 8px">Folio</th>
                <th style="padding:6px 8px">Cliente</th>
                <th style="padding:6px 8px">Estado</th>
                <th style="padding:6px 8px">Último movimiento</th>
                <th style="padding:6px 8px;text-align:right">Días</th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
          ${params.reportUrl ? `<p style="margin-top:20px"><a href="${escapeHtml(params.reportUrl)}" style="background:#1d4ed8;color:white;padding:10px 16px;border-radius:6px;text-decoration:none">Abrir reporte de pedidos</a></p>` : ""}
          <p style="color:#6b7280;font-size:12px;margin-top:24px">${company.htmlName} · Resumen automático diario para administradores. Puedes desactivar los correos de notificación desde el menú lateral de Nexxo.</p>
        </div>
      </body>
    </html>`;
}

async function sendDigestEmail(to: DigestRecipient, companyName: string, subject: string, html: string): Promise<void> {
  const apiKey = process.env.MAILERSEND_API_KEY;
  if (!apiKey) throw new Error("MAILERSEND_API_KEY no está configurado");
  const company = companyEmailBranding(companyName);
  const email = new EmailParams()
    .setFrom(new Sender("noreply@nexxo.com.mx", company.name))
    .setTo([new Recipient(to.email, to.name)])
    .setSubject(subject)
    .setHtml(html);
  await new MailerSend({ apiKey }).email.send(email);
}

/**
 * Sends, once per company and local day (from STALE_DIGEST_SEND_HOUR), a summary
 * of open orders without movement to that company's administrators.
 */
export async function runStaleOrderDigestScheduler(now: Date = new Date()): Promise<void> {
  const activeTenants = await db.query.tenants.findMany({
    where: eq(tenants.active, true),
    columns: { id: true, name: true, subdomain: true, timezone: true },
  });

  for (const tenant of activeTenants) {
    const timeZone = safeTimeZone(tenant.timezone);
    const { date, hour } = localDateAndHour(now, timeZone);
    if (hour < STALE_DIGEST_SEND_HOUR) continue;

    // Claim the day before doing any work so overlapping ticks or restarts never resend.
    const claimed = await db.insert(staleOrderDigestRuns)
      .values({ tenantId: tenant.id, runDate: date })
      .onConflictDoNothing()
      .returning({ tenantId: staleOrderDigestRuns.tenantId });
    if (claimed.length === 0) continue;

    try {
      const staleOrders = await findStaleOrders(tenant.id, now);
      const recipients = staleOrders.length ? await getDigestRecipients(tenant.id) : [];
      const reportUrl = tenant.subdomain ? `https://${tenant.subdomain}.nexxo.com.mx/reports` : null;
      let sent = 0;
      const failures: string[] = [];

      for (const recipient of recipients) {
        const own = ordersForRecipient(staleOrders, recipient);
        if (own.length === 0) continue;
        const subject = `${own.length} pedido${own.length === 1 ? "" : "s"} sin movimiento en ${STALE_ORDER_DAYS}+ días`;
        const html = buildStaleOrderDigestHtml({ recipientName: recipient.name, companyName: tenant.name, orders: own, reportUrl, timeZone });
        try {
          await sendDigestEmail(recipient, tenant.name, subject, html);
          sent++;
        } catch (error) {
          // Not retried automatically: a timeout may still have been delivered.
          failures.push(`${recipient.email}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      await db.update(staleOrderDigestRuns)
        .set({ staleCount: staleOrders.length, recipientCount: sent, error: failures.length ? failures.join("; ").slice(0, 2000) : null })
        .where(and(eq(staleOrderDigestRuns.tenantId, tenant.id), eq(staleOrderDigestRuns.runDate, date)));
      if (staleOrders.length) {
        console.log(`[StaleOrders] ${tenant.name}: ${staleOrders.length} stale orders, ${sent} emails sent${failures.length ? `, ${failures.length} failed` : ""}`);
      }
    } catch (error) {
      console.error(`[StaleOrders] Failed for tenant ${tenant.id}:`, error);
      await db.update(staleOrderDigestRuns)
        .set({ error: (error instanceof Error ? error.message : String(error)).slice(0, 2000) })
        .where(and(eq(staleOrderDigestRuns.tenantId, tenant.id), eq(staleOrderDigestRuns.runDate, date)))
        .catch(() => {});
    }
  }
}
