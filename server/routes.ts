import type { Express } from "express";
import { createServer, type Server } from "http";
import { randomUUID } from "node:crypto";
import { storage, createTenantScopedStorage } from "./storage";
import { setupAuth, isAuthenticated, hasRole } from "./auth";
import { registerQuotationLogoRoutes } from "./quotation-logo-routes";
import { registerQuotationBankRoutes } from "./quotation-bank-routes";
import { db } from "./db";
import { z } from "zod";
import { ObjectStorageService, ObjectNotFoundError } from "./objectStorage";
import { localStorageService, LocalStorageService } from "./localStorage";
import { getProductImageExtension, MAX_PRODUCT_IMAGE_BYTES } from "./product-images";
import { requireAccountStatementReadAccess } from "./account-statement-access";
import { registerClaudeMcpRoutes } from "./claude-mcp";

// Parse a potentially multi-value email field (values separated by ; or ,)
// Returns an array of trimmed, non-empty, valid-looking email addresses.
function parseEmailList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;,]/)
    .map((e) => e.trim())
    .filter((e) => e.length > 0 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
}

function getStatementRecipientEmails(customer: { email?: string | null; statementEmails?: string[] | null; statementEmailsConfigured?: boolean }): string[] {
  const registered = parseEmailList(customer.email).map((email) => email.toLowerCase());
  const selected = (customer.statementEmails ?? [])
    .map((email) => email.trim().toLowerCase())
    .filter((email) => registered.includes(email));
  return Array.from(new Set(customer.statementEmailsConfigured ? selected : registered));
}

// Helper to determine if we should use server-side direct upload (instead of GCS presigned URL).
// In development, always use direct upload (GCS presigned URLs are blocked/CORS-restricted).
function useLocalStorage(): boolean {
  return process.env.USE_LOCAL_STORAGE === "true" || 
         process.env.NODE_ENV !== "production" ||
         (process.env.NODE_ENV === "production" && !process.env.PRIVATE_OBJECT_DIR);
}

// Product images are uploaded through the server, so no browser CORS workaround
// is needed. Prefer durable object storage in development as well as production.
function useProductImageLocalStorage(): boolean {
  return process.env.USE_LOCAL_STORAGE === "true" || !process.env.PRIVATE_OBJECT_DIR;
}

// Internal notifications are tenant-scoped and can be disabled per user.
// The preference defaults to true for existing behavior, while allowing an
// admin account to keep access without receiving automatic emails.
async function getTenantEmailUsers(tenantId: string, roles?: string[]) {
  const conditions = [
    eq(users.tenantId, tenantId),
    eq(users.active, true),
    eq(users.receiveEmailNotifications, true),
  ];
  if (roles?.length) {
    conditions.push(inArray(users.role, roles));
  }

  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      fullName: users.fullName,
      username: users.username,
      role: users.role,
    })
    .from(users)
    .where(and(...conditions));

  // A user can be represented more than once with the same mailbox
  // (for example, a legacy duplicate account). Never send the same automatic
  // notification twice to one normalized address.
  const seenEmails = new Set<string>();
  return rows.filter((user) => {
    const normalizedEmail = user.email.trim().toLowerCase();
    if (!normalizedEmail || seenEmails.has(normalizedEmail)) return false;
    seenEmails.add(normalizedEmail);
    return true;
  });
}

import { ObjectPermission, setObjectAclPolicy, getObjectAclPolicy } from "./objectAcl";
import { sendCheckoutEmail } from "./email-service";
import { format } from "date-fns";
import { es } from "date-fns/locale";
import OpenAI from "openai";
import { tenants, insertTenantSchema, empresas, insertEmpresaSchema } from "@shared/schema";
import { getAccessibleTenantIds, getTenantById } from "./tenant";
import { 
  insertCustomerSchema,
  updateCustomerSchema,
  insertCheckinSchema,
  insertScheduledVisitSchema,
  updateScheduledVisitSchema,
  insertQuotationSchema,
  insertQuotationItemSchema,
  insertCreditAuthorizationSchema,
  insertOrderSchema,
  insertOrderReleaseSchema,
  insertShipmentSchema,
  insertShipmentProductInstanceSchema,
  insertInvoiceSchema,
  insertPaymentSchema,
  insertPendingUploadSchema,
  insertDocumentSchema,
  insertProductCategorySchema,
  insertProductSchema,
  updateProductSchema,
  insertCustomerProductPriceSchema,
  type InsertCustomer,
  type InsertCheckin,
  UserRole,
  QuotationStatus,
  CreditAuthStatus,
  OrderStatus,
  OrderReleaseStatus,
  ShipmentStatus,
  InvoiceStatus,
  ScheduledVisitStatus,
  MeetingType,
  IncidentType,
  IncidentStatus,
  IncidentUrgency,
  CommentVisibility,
  insertIncidentSchema,
  insertIncidentCommentSchema,
  insertIncidentAttachmentSchema,
} from "@shared/schema";
import { customers, quotations, quotationItems, checkins, checkinUpdates, FollowUpStatus, FollowUpOutcome, scheduledVisits, users, orders, orderReleases, creditAuthorizations, creditAuthorizationComments, shipments, shipmentProductInstances, invoices, payments, pendingUploads, products, productCategories, incidents, incidentComments, incidentAttachments, incidentActivities, microsipConfigs, microsipSyncLogs, microsipSellerZones, insertMicrosipConfigSchema, updateMicrosipConfigSchema } from "@shared/schema";
import { createMicrosipSyncService } from "./microsip-sync";
import { allocateManualTaxToLines, calculateQuotationTotals, ManualTaxRateValidationError, validateManualTaxRate } from "@shared/quotation-calculations";
import { logSystemActivity } from "./system-log";
import { randomBytes } from "crypto";
import { eq, and, sql, gte, lt, gt, isNull, isNotNull, or, aliasedTable, desc, inArray, ilike, notInArray } from "drizzle-orm";
import type { Request, Response, NextFunction } from "express";
import { latestMovement, daysWithoutMovement, isStaleOrder } from "@shared/stale-orders";

// Helper to get effective tenantId for data filtering
// Returns null only if superadmin on main domain (can see all data)
// Returns tenantId for all other users (data isolation)
function getEffectiveTenantId(req: Request): string | null {
  const user = req.user;
  const tenant = req.tenant;
  
  // SuperAdmin on main domain can access all data
  if (user?.isSuperAdmin && (!tenant || !tenant.subdomain)) {
    return null; // No tenant filtering
  }
  
  // If on a specific subdomain, use the tenant from the subdomain
  if (tenant?.id) {
    return tenant.id;
  }
  
  // Return user's tenantId for data isolation
  return user?.tenantId || null;
}

// Helper to require tenantId - throws if not available
function requireTenantId(req: Request): string {
  const tenantId = getEffectiveTenantId(req);
  
  // If we have a tenant from subdomain or user, use it
  if (tenantId) {
    return tenantId;
  }
  
  // For SuperAdmin, check if they have a tenantId or are on a subdomain
  if (req.user?.isSuperAdmin) {
    // Check subdomain first
    if (req.tenant?.id) {
      return req.tenant.id;
    }
    // Then user's tenantId
    if (req.user.tenantId) {
      return req.user.tenantId;
    }
    // SuperAdmin on main domain without specific tenant - throw error for tenant-specific operations
    throw new Error("SuperAdmin must access via subdomain for tenant-specific operations");
  }
  
  // Non-superadmin users must have a tenantId
  if (!req.user?.tenantId) {
    throw new Error("User has no tenant assignment");
  }
  
  return req.user.tenantId;
}

// Options for the shared by-ID isolation guard (assertTenantScope).
interface TenantScopeOptions {
  // Message returned on 404 (record missing, or belongs to another tenant).
  notFoundMessage?: string;
  // Message returned on 403 (record belongs to another empresa). Defaults to notFoundMessage.
  forbiddenMessage?: string;
  // JSON key for the message ("error" by default; a few endpoints use "message").
  messageKey?: "error" | "message";
  // When true, also enforce empresa (marca comercial) isolation via getRestrictedEmpresaId().
  // Only enable for records that carry an empresaId column (quotations/orders/shipments);
  // leaving it off preserves behavior for tenant-only records (products, invoices, users…).
  checkEmpresa?: boolean;
}

// Reusable tenant + empresa isolation guard for by-ID handlers. Fetch the record by raw ID,
// then call this to verify it belongs to the caller's effective tenant AND (for empresa-scoped
// documents) the caller's restricted empresa. It writes the appropriate 404/403 response and
// returns false when the record is out of scope, so the safe path is a single line:
//     if (!assertTenantScope(req, res, record, { notFoundMessage: "..." })) return;
// This keeps the guard the default and makes a forgotten guard on a new endpoint obvious in review.
// See .agents/memory/empresa-tenant-isolation.md for the two-axis isolation rules.
function assertTenantScope<T extends { tenantId?: string | null; empresaId?: string | null }>(
  req: Request,
  res: Response,
  record: T | null | undefined,
  options: TenantScopeOptions = {},
): record is T {
  const key = options.messageKey ?? "error";
  const notFoundMessage = options.notFoundMessage ?? "Not found";
  const forbiddenMessage = options.forbiddenMessage ?? notFoundMessage;

  if (!record) {
    res.status(404).json({ [key]: notFoundMessage });
    return false;
  }

  // Tenant axis: 404 (never reveal existence of another tenant's record). The guard only
  // fires when effectiveTenantId is non-null, so superadmin-global access still works.
  const effectiveTenantId = getEffectiveTenantId(req);
  if (!effectiveTenantId && !req.user?.isSuperAdmin) {
    res.status(404).json({ [key]: notFoundMessage });
    return false;
  }
  if (effectiveTenantId && record.tenantId !== effectiveTenantId) {
    res.status(404).json({ [key]: notFoundMessage });
    return false;
  }

  // Empresa axis: 403 for a restricted vendedor reaching another empresa's document.
  if (options.checkEmpresa) {
    const restrictedEmpresaId = createTenantScopedStorage(req).getRestrictedEmpresaId();
    if (restrictedEmpresaId && record.empresaId !== restrictedEmpresaId) {
      res.status(403).json({ [key]: forbiddenMessage });
      return false;
    }
  }

  return true;
}

async function getValidAssignedSeller(req: Request, sellerId: string | null | undefined) {
  const effectiveSellerId = sellerId || req.user!.id;
  const seller = await db.query.users.findFirst({ where: eq(users.id, effectiveSellerId) });
  const tenantId = getEffectiveTenantId(req);
  if (!seller || !seller.active || (tenantId && seller.tenantId !== tenantId)) return null;
  if (![UserRole.VENDEDOR, UserRole.ADMIN, UserRole.CREDITO_COBRANZA].includes(seller.role as any)) return null;

  const restrictedEmpresaId = createTenantScopedStorage(req).getRestrictedEmpresaId();
  if (restrictedEmpresaId && seller.empresaId && seller.empresaId !== restrictedEmpresaId) return null;

  const mayAssignOthers = [UserRole.ADMIN, UserRole.CREDITO_COBRANZA].includes(req.user!.role as any);
  if (!mayAssignOthers && seller.id !== req.user!.id) return null;
  return seller;
}

function sellerOwnsAssignedRecord(
  req: Request,
  record: { userId: string; salesPersonId?: string | null },
): boolean {
  return record.salesPersonId === req.user!.id ||
    (record.salesPersonId == null && record.userId === req.user!.id);
}

function canAccessAssignedRecord(
  req: Request,
  record: { userId: string; salesPersonId?: string | null },
): boolean {
  if (req.user!.role === UserRole.ADMIN || req.user!.isSuperAdmin) return true;
  if (req.user!.role === UserRole.VENDEDOR) return sellerOwnsAssignedRecord(req, record);
  return record.userId === req.user!.id;
}

// Company hierarchy (Opción B): a company ADMIN may "switch into" a descendant company
// via the X-Selected-Tenant-Id header. This middleware validates the selected company is a
// descendant of the admin's own company and, if so, OVERWRITES req.tenant with that child's
// context. Because getTenantContext()/getEffectiveTenantId() prioritize req.tenant.id, all
// downstream scoping (reads, writes, IDOR guards) automatically applies to the child company
// — sibling companies stay isolated. Only ADMINs (never vendedores) can switch; superadmins
// keep their own existing selection mechanism untouched.
async function companyHierarchyMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    const user = req.user;
    if (!user || user.isSuperAdmin) return next();

    const homeTenantId = user.tenantId;
    if (!homeTenantId) {
      return res.status(403).json({ error: "Tenant context required" });
    }

    let accessible = [homeTenantId];
    if (user.role === UserRole.ADMIN) {
      accessible = await getAccessibleTenantIds(homeTenantId);
    }

    // A hostname/subdomain may resolve a tenant before authentication. Bind that
    // context to the authenticated user's company (or an allowed child company).
    if (req.tenant?.id && !accessible.includes(req.tenant.id)) {
      return res.status(403).json({ error: "Compañía no accesible" });
    }

    const selectedTenantId = req.headers["x-selected-tenant-id"] as string | undefined;
    if (!selectedTenantId || selectedTenantId === homeTenantId) return next();

    // Only administrators may switch into an explicitly allowed child tenant.
    if (user.role !== UserRole.ADMIN) {
      return res.status(403).json({ error: "Compañía no accesible" });
    }
    if (!accessible.includes(selectedTenantId)) {
      return res.status(403).json({ error: "Compañía no accesible" });
    }
    const childTenant = await getTenantById(selectedTenantId);
    if (childTenant && childTenant.active) {
      req.tenant = childTenant;
    }
    return next();
  } catch (error) {
    console.error("companyHierarchyMiddleware error:", error);
    return res.status(500).json({ error: "Error validating company access" });
  }
}

export async function registerRoutes(app: Express): Promise<Server> {
  // Setup authentication routes
  setupAuth(app);

  // Allow company admins to operate inside a descendant company (validated server-side).
  app.use(companyHierarchyMiddleware);
  registerClaudeMcpRoutes(app);

  // ==================== TENANT ENDPOINTS ====================
  
  // Get current tenant configuration (for branding)
  app.get("/api/tenant-config", async (req, res) => {
    if (!req.tenant) {
      return res.status(404).json({ message: "No tenant context" });
    }
    
    // When accessed via an empresa (brand) subdomain (e.g. jmobil.nexxo.com.mx),
    // show the brand's own name/colors/logo but keep the parent company id.
    const empresa = req.empresa;
    res.json({
      id: req.tenant.id,
      name: empresa?.name ?? req.tenant.name,
      subdomain: req.tenant.subdomain,
      logoUrl: empresa?.logoUrl ?? req.tenant.logoUrl,
      primaryColor: empresa?.primaryColor ?? req.tenant.primaryColor,
      secondaryColor: empresa?.secondaryColor ?? req.tenant.secondaryColor,
      timezone: (req.tenant as any).timezone || "America/Mexico_City",
      locale: (req.tenant as any).locale || "es",
      empresaId: empresa?.id ?? null,
      empresaName: empresa?.name ?? null,
      sellerCanDownloadStatements: req.tenant.sellerCanDownloadStatements === true,
      quotationFolioPrefix: req.tenant.quotationFolioPrefix ?? null,
    });
  });

  // Get all tenants (superadmin only, main domain only)
  // ==================== PIPELINE / ADMIN BOARD ENDPOINT ====================

  app.get("/api/pipeline", isAuthenticated, async (req, res) => {
    try {
      let tenantId = getEffectiveTenantId(req);
      // Company selector: ADMINs can view one specific accessible company (parent or hija).
      const requestedCompanyId = typeof req.query.tenantId === "string" && req.query.tenantId ? req.query.tenantId : null;
      if (requestedCompanyId && req.user?.role === UserRole.ADMIN && !req.user?.isSuperAdmin && req.user?.tenantId) {
        const accessible = await getAccessibleTenantIds(req.user.tenantId);
        if (!accessible.includes(requestedCompanyId)) {
          return res.status(403).json({ error: "Compañía no accesible" });
        }
        tenantId = requestedCompanyId;
      }
      // scope=all: Company ADMINs can view data from all accessible child companies at once.
      const scopeAll = req.query.scope === "all" && req.user?.role === UserRole.ADMIN && !req.user?.isSuperAdmin;
      let accessibleTenantIds: string[] = [];
      const tenantNameMap = new Map<string, string>();
      if (scopeAll && req.user?.tenantId) {
        accessibleTenantIds = await getAccessibleTenantIds(req.user.tenantId);
        if (accessibleTenantIds.length > 1) {
          const tenantRows = await db.select({ id: tenants.id, name: tenants.name })
            .from(tenants).where(inArray(tenants.id, accessibleTenantIds));
          tenantRows.forEach(t => tenantNameMap.set(t.id, t.name));
        } else {
          accessibleTenantIds = []; // single tenant — fall back to normal mode
        }
      }
      const useAllTenants = scopeAll && accessibleTenantIds.length > 0;

      // Empresa isolation: vendedores bound to an empresa only see their empresa's documents.
      const restrictedEmpresaId = createTenantScopedStorage(req).getRestrictedEmpresaId();
      // Optional empresa selector for non-restricted roles (e.g. Producción viewing
      // one empresa at a time). Restricted vendedores always keep their own empresa;
      // the selected value is ignored for them. The tenant filter still applies, so a
      // foreign empresaId simply returns no rows (no cross-tenant leak).
      // When scope=all, empresa selector is ignored (cross-tenant empresa filtering is undefined).
      const selectedEmpresaId = !useAllTenants && typeof req.query.empresaId === "string" && req.query.empresaId
        ? req.query.empresaId
        : null;
      const empresaId = useAllTenants ? null : (restrictedEmpresaId ?? selectedEmpresaId);
      const quotEmpresaFilter = empresaId ? eq(quotations.empresaId, empresaId) : undefined;
      const orderEmpresaFilter = empresaId ? eq(orders.empresaId, empresaId) : undefined;
      const shipmentEmpresaFilter = empresaId ? eq(shipments.empresaId, empresaId) : undefined;
      const tenantFilter = useAllTenants
        ? inArray(quotations.tenantId, accessibleTenantIds)
        : (tenantId
            ? (quotEmpresaFilter ? and(eq(quotations.tenantId, tenantId), quotEmpresaFilter) : eq(quotations.tenantId, tenantId))
            : quotEmpresaFilter);
      const orderTenantFilter = useAllTenants
        ? inArray(orders.tenantId, accessibleTenantIds)
        : (tenantId
            ? (orderEmpresaFilter ? and(eq(orders.tenantId, tenantId), orderEmpresaFilter) : eq(orders.tenantId, tenantId))
            : orderEmpresaFilter);
      const shipmentTenantFilter = useAllTenants
        ? inArray(shipments.tenantId, accessibleTenantIds)
        : (tenantId
            ? (shipmentEmpresaFilter ? and(eq(shipments.tenantId, tenantId), shipmentEmpresaFilter) : eq(shipments.tenantId, tenantId))
            : shipmentEmpresaFilter);

      // Quotations with customer and seller
      const quotRows = await db.select({
        q: quotations,
        customerName: customers.name,
        sellerName: users.fullName,
      })
        .from(quotations)
        .leftJoin(customers, eq(quotations.customerId, customers.id))
        .leftJoin(users, eq(quotations.userId, users.id))
        .where(tenantFilter)
        .orderBy(sql`${quotations.createdAt} DESC`)
        .limit(200);

      // Orders with quotation → customer info + seller
      const sellerAlias = aliasedTable(users, "seller");
      const orderRows = await db.select({
        o: orders,
        quotFolio: quotations.folio,
        quotTotal: quotations.total,
        quotCurrency: quotations.currency,
        customerName: customers.name,
        sellerName: sellerAlias.fullName,
        estimatedDelivery: orders.estimatedDelivery,
      })
        .from(orders)
        .leftJoin(quotations, eq(orders.quotationId, quotations.id))
        .leftJoin(customers, eq(quotations.customerId, customers.id))
        .leftJoin(sellerAlias, eq(quotations.userId, sellerAlias.id))
        .where(orderTenantFilter ? and(orderTenantFilter, eq(orders.releaseStatus, "approved")) : eq(orders.releaseStatus, "approved"))
        .orderBy(sql`${orders.createdAt} DESC`)
        .limit(200);

      // Shipments with order → quotation → customer info + seller
      const sellerAlias2 = aliasedTable(users, "seller2");
      const shipmentRows = await db.select({
        s: shipments,
        quotFolio: quotations.folio,
        customerName: customers.name,
        sellerName: sellerAlias2.fullName,
        orderId: orders.id,
      })
        .from(shipments)
        .leftJoin(orders, eq(shipments.orderId, orders.id))
        .leftJoin(quotations, eq(orders.quotationId, quotations.id))
        .leftJoin(customers, eq(quotations.customerId, customers.id))
        .leftJoin(sellerAlias2, eq(quotations.userId, sellerAlias2.id))
        .where(shipmentTenantFilter)
        .orderBy(sql`${shipments.createdAt} DESC`)
        .limit(200);

      // Credit authorizations with quotation → customer info + seller
      const sellerAlias3 = aliasedTable(users, "seller3");
      const authRows = await db.select({
        a: creditAuthorizations,
        quotFolio: quotations.folio,
        quotTotal: quotations.total,
        quotCurrency: quotations.currency,
        quotTenantId: quotations.tenantId,
        quotEmpresaId: quotations.empresaId,
        customerName: customers.name,
        sellerName: sellerAlias3.fullName,
      })
        .from(creditAuthorizations)
        .leftJoin(quotations, eq(creditAuthorizations.quotationId, quotations.id))
        .leftJoin(customers, eq(quotations.customerId, customers.id))
        .leftJoin(sellerAlias3, eq(quotations.userId, sellerAlias3.id))
        .where(tenantFilter)
        .orderBy(sql`${creditAuthorizations.createdAt} DESC`)
        .limit(200);

      // Empresa (brand) names so the board can label which empresa each document belongs to.
      const empresaNameMap = new Map<string, string>();
      {
        const empresaRows = await db.select({ id: empresas.id, name: empresas.name }).from(empresas);
        empresaRows.forEach(e => empresaNameMap.set(e.id, e.name));
      }
      const empresaName = (id: string | null | undefined) => (id ? empresaNameMap.get(id) ?? null : null);

      res.json({
        quotations: quotRows.map(r => ({ ...r.q, customerName: r.customerName, sellerName: r.sellerName, tenantName: tenantNameMap.get(r.q.tenantId ?? "") ?? null, empresaName: empresaName(r.q.empresaId) })),
        orders: orderRows.map(r => ({ ...r.o, quotFolio: r.quotFolio, quotTotal: r.quotTotal, quotCurrency: r.quotCurrency, customerName: r.customerName, sellerName: r.sellerName, tenantName: tenantNameMap.get(r.o.tenantId ?? "") ?? null, empresaName: empresaName(r.o.empresaId) })),
        shipments: shipmentRows.map(r => ({ ...r.s, quotFolio: r.quotFolio, customerName: r.customerName, sellerName: r.sellerName, tenantName: tenantNameMap.get(r.s.tenantId ?? "") ?? null, empresaName: empresaName(r.s.empresaId) })),
        creditAuths: authRows.map(r => ({ ...r.a, quotFolio: r.quotFolio, quotTotal: r.quotTotal, quotCurrency: r.quotCurrency, customerName: r.customerName, sellerName: r.sellerName, tenantName: tenantNameMap.get(r.quotTenantId ?? "") ?? null, empresaName: empresaName(r.quotEmpresaId) })),
      });
    } catch (error) {
      console.error("Error fetching pipeline data:", error);
      res.status(500).json({ error: "Error fetching pipeline data" });
    }
  });

  // Pipeline items detail endpoint
  app.get("/api/pipeline/items", isAuthenticated, async (req, res) => {
    try {
      const { type, id } = req.query as { type: string; id: string };
      if (!type || !id) return res.status(400).json({ error: "Missing type or id" });

      // Empresa isolation: vendedores bound to an empresa only see their empresa's documents.
      // Tenant isolation: never expose a record from another tenant, even by direct ID.
      const restrictedEmpresaId = createTenantScopedStorage(req).getRestrictedEmpresaId();
      const effectiveTenantId = getEffectiveTenantId(req);
      // ADMINs viewing the pipeline across companies (scope=all or a specific hija
      // via the company selector) may expand cards from any accessible company.
      let allowedTenantIds: string[] | null = effectiveTenantId ? [effectiveTenantId] : null;
      if (req.user?.role === UserRole.ADMIN && !req.user?.isSuperAdmin && req.user?.tenantId) {
        allowedTenantIds = await getAccessibleTenantIds(req.user.tenantId);
      }
      const tenantAllowed = (recordTenantId: string | null | undefined) =>
        !allowedTenantIds || (!!recordTenantId && allowedTenantIds.includes(recordTenantId));

      if (type === "quotation") {
        const q = await db.query.quotations.findFirst({ where: eq(quotations.id, id), columns: { tenantId: true, empresaId: true } });
        if (!q) return res.json([]);
        if (!tenantAllowed(q.tenantId)) return res.json([]);
        if (restrictedEmpresaId && q.empresaId !== restrictedEmpresaId) return res.json([]);
        const items = await db.query.quotationItems.findMany({
          where: eq(quotationItems.quotationId, id),
          with: { product: { columns: { name: true, code: true, unitOfMeasure: true } } },
          orderBy: (qi, { asc }) => [asc(qi.position)],
        });
        return res.json(items.map(i => ({
          id: i.id,
          productCode: i.product?.code ?? "",
          description: i.product?.name ?? i.description ?? "",
          qty: i.quantity,
          unit: i.unitOfMeasure ?? i.product?.unitOfMeasure,
          unitPrice: i.unitPrice,
          discount: i.discountAmount,
          total: i.total,
        })));
      }

      if (type === "order") {
        const order = await db.query.orders.findFirst({
          where: eq(orders.id, id),
          with: {
            quotation: {
              with: {
                items: {
                  with: { product: { columns: { name: true, code: true, unitOfMeasure: true } } },
                  orderBy: (qi, { asc }) => [asc(qi.position)],
                },
              },
            },
          },
        });
        if (!order?.quotation) return res.json([]);
        if (!tenantAllowed(order.tenantId)) return res.json([]);
        if (restrictedEmpresaId && order.empresaId !== restrictedEmpresaId) return res.json([]);
        return res.json(order.quotation.items.map(i => ({
          id: i.id,
          productCode: i.product?.code ?? "",
          description: i.product?.name ?? i.description ?? "",
          qty: i.quantity,
          unit: i.unitOfMeasure ?? i.product?.unitOfMeasure,
          unitPrice: i.unitPrice,
          discount: i.discountAmount,
          total: i.total,
        })));
      }

      if (type === "creditAuth") {
        const auth = await db.query.creditAuthorizations.findFirst({
          where: eq(creditAuthorizations.id, id),
          with: {
            quotation: {
              with: {
                items: {
                  with: { product: { columns: { name: true, code: true, unitOfMeasure: true } } },
                  orderBy: (qi, { asc }) => [asc(qi.position)],
                },
              },
            },
          },
        });
        if (!auth?.quotation) return res.json([]);
        if (!tenantAllowed(auth.quotation.tenantId)) return res.json([]);
        if (restrictedEmpresaId && auth.quotation.empresaId !== restrictedEmpresaId) return res.json([]);
        return res.json(auth.quotation.items.map(i => ({
          id: i.id,
          productCode: i.product?.code ?? "",
          description: i.product?.name ?? i.description ?? "",
          qty: i.quantity,
          unit: i.unitOfMeasure ?? i.product?.unitOfMeasure,
          unitPrice: i.unitPrice,
          discount: i.discountAmount,
          total: i.total,
        })));
      }

      if (type === "shipment") {
        const s = await db.query.shipments.findFirst({ where: eq(shipments.id, id), columns: { tenantId: true, empresaId: true } });
        if (!s) return res.json([]);
        if (!tenantAllowed(s.tenantId)) return res.json([]);
        if (restrictedEmpresaId && s.empresaId !== restrictedEmpresaId) return res.json([]);
        const instances = await db.query.shipmentProductInstances.findMany({
          where: eq(shipmentProductInstances.shipmentId, id),
          with: { product: { columns: { name: true, code: true, unitOfMeasure: true } } },
        });
        return res.json(instances.map(i => ({
          id: i.id,
          productCode: i.product?.code ?? "",
          description: i.product?.name ?? "",
          qty: 1,
          unit: i.product?.unitOfMeasure ?? "Pza",
          unitPrice: null,
          discount: null,
          total: null,
        })));
      }

      res.status(400).json({ error: "Invalid type" });
    } catch (error) {
      console.error("Error fetching pipeline items:", error);
      res.status(500).json({ error: "Error fetching pipeline items" });
    }
  });

  // ==================== END PIPELINE ====================

  app.get("/api/tenants", isAuthenticated, async (req, res) => {
    try {
      if (!req.user?.isSuperAdmin) {
        return res.status(403).json({ error: "Only super admins can access tenants" });
      }
      
      // Only allow from main domain (no tenant subdomain)
      if (req.tenant && req.tenant.subdomain) {
        return res.status(403).json({ error: "Tenant management only available on main domain" });
      }
      
      const allTenants = await db.select().from(tenants);
      res.json(allTenants);
    } catch (error) {
      console.error("Error fetching tenants:", error);
      res.status(500).json({ error: "Error fetching tenants" });
    }
  });

  // Create new tenant (superadmin only, main domain only)
  app.post("/api/tenants", isAuthenticated, async (req, res) => {
    try {
      if (!req.user?.isSuperAdmin) {
        return res.status(403).json({ error: "Only super admins can create tenants" });
      }
      
      // Only allow from main domain (no tenant subdomain)
      if (req.tenant && req.tenant.subdomain) {
        return res.status(403).json({ error: "Tenant management only available on main domain" });
      }
      
      const validationResult = insertTenantSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Invalid data",
          details: validationResult.error.errors,
        });
      }
      
      // Optional parent company (compañía padre). insertTenantSchema omits parentId,
      // so it is validated separately here. Only superadmins reach this point.
      const parentId = typeof req.body?.parentId === "string" && req.body.parentId.trim()
        ? req.body.parentId.trim()
        : null;
      const inheritMicrosip = req.body?.inheritMicrosip === true;

      const result = await db.transaction(async (tx) => {
        if (parentId) {
          const [parent] = await tx
            .select({ id: tenants.id })
            .from(tenants)
            .where(eq(tenants.id, parentId));
          if (!parent) {
            throw Object.assign(new Error("La compañía padre seleccionada no existe"), { code: "PARENT_NOT_FOUND" });
          }
        }

        const [newTenant] = await tx
          .insert(tenants)
          .values({ ...validationResult.data, parentId })
          .returning();

        let microsipConfigInherited = false;
        if (inheritMicrosip && parentId) {
          const [parentConfig] = await tx
            .select()
            .from(microsipConfigs)
            .where(eq(microsipConfigs.tenantId, parentId));

          if (parentConfig) {
            // Copy connection/settings, but start disabled so the child admin
            // can test its independent connection before any background sync.
            await tx.insert(microsipConfigs).values({
              tenantId: newTenant.id,
              inheritedFromTenantId: parentId,
              host: parentConfig.host,
              port: parentConfig.port,
              database: parentConfig.database,
              cxcDatabase: parentConfig.cxcDatabase,
              username: parentConfig.username,
              password: parentConfig.password,
              enabled: false,
              syncCustomers: parentConfig.syncCustomers,
              syncProducts: parentConfig.syncProducts,
              syncCategories: parentConfig.syncCategories,
              syncInvoices: parentConfig.syncInvoices,
              syncPayments: parentConfig.syncPayments,
              masterDataInterval: parentConfig.masterDataInterval,
              transactionalInterval: parentConfig.transactionalInterval,
            });
            microsipConfigInherited = true;
          }
        }

        return { newTenant, microsipConfigInherited };
      });

      res.status(201).json({
        ...result.newTenant,
        microsipConfigInherited: result.microsipConfigInherited,
      });
    } catch (error: any) {
      if (error.code === "PARENT_NOT_FOUND") {
        return res.status(400).json({ error: error.message });
      }
      if (error.code === '23505') {
        return res.status(400).json({ error: "Subdomain already exists" });
      }
      console.error("Error creating tenant:", error);
      res.status(500).json({ error: "Error creating tenant" });
    }
  });

  // Update tenant (superadmin only, main domain only)
  app.patch("/api/tenants/:id", isAuthenticated, async (req, res) => {
    try {
      if (!req.user?.isSuperAdmin) {
        return res.status(403).json({ error: "Only super admins can update tenants" });
      }
      
      // Only allow from main domain (no tenant subdomain)
      if (req.tenant && req.tenant.subdomain) {
        return res.status(403).json({ error: "Tenant management only available on main domain" });
      }
      
      const { id } = req.params;
      const updateSchema = insertTenantSchema.partial();
      const validationResult = updateSchema.safeParse(req.body);
      
      if (!validationResult.success) {
        return res.status(400).json({ 
          error: "Invalid data",
          details: validationResult.error.errors,
        });
      }
      
      // Optional parent company change (compañía padre). Guard against self-parenting
      // and cycles (a company cannot be a child of one of its own descendants).
      let parentUpdate: { parentId?: string | null } = {};
      if (req.body && Object.prototype.hasOwnProperty.call(req.body, "parentId")) {
        const parentId = typeof req.body.parentId === "string" && req.body.parentId.trim()
          ? req.body.parentId.trim()
          : null;
        if (parentId) {
          if (parentId === id) {
            return res.status(400).json({ error: "Una compañía no puede ser su propia compañía padre" });
          }
          const parent = await getTenantById(parentId);
          if (!parent) {
            return res.status(400).json({ error: "La compañía padre seleccionada no existe" });
          }
          const descendants = await getAccessibleTenantIds(id); // includes id + all descendants
          if (descendants.includes(parentId)) {
            return res.status(400).json({ error: "No puedes asignar como padre a una de sus propias compañías hijas" });
          }
        }
        parentUpdate = { parentId };
      }

      const [updatedTenant] = await db
        .update(tenants)
        .set({ ...validationResult.data, ...parentUpdate, updatedAt: new Date() })
        .where(eq(tenants.id, id))
        .returning();
      
      if (!updatedTenant) {
        return res.status(404).json({ error: "Tenant not found" });
      }
      
      res.json(updatedTenant);
    } catch (error: any) {
      if (error.code === '23505') {
        return res.status(400).json({ error: "Subdomain already exists" });
      }
      console.error("Error updating tenant:", error);
      res.status(500).json({ error: "Error updating tenant" });
    }
  });

  // ==================== COMPANY HIERARCHY (compañías hijas) ENDPOINTS ====================
  // Unlike /api/tenants (superadmin + main-domain only), these work on any subdomain and
  // let a company ADMIN manage their own company plus descendant companies (Opción B).

  // List the admin's company plus all descendant companies (tree data).
  app.get("/api/companies", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const homeTenantId = req.user!.tenantId;
      if (!homeTenantId) {
        return res.status(400).json({ error: "Usuario sin compañía asignada" });
      }
      const accessibleIds = await getAccessibleTenantIds(homeTenantId);
      const companies = await db
        .select({
          id: tenants.id,
          name: tenants.name,
          subdomain: tenants.subdomain,
          parentId: tenants.parentId,
          logoUrl: tenants.logoUrl,
          primaryColor: tenants.primaryColor,
          secondaryColor: tenants.secondaryColor,
          active: tenants.active,
        })
        .from(tenants)
        .where(inArray(tenants.id, accessibleIds));
      res.json(companies);
    } catch (error) {
      console.error("Error fetching companies:", error);
      res.status(500).json({ error: "Error al obtener las compañías" });
    }
  });

  // Soft-delete a child company (deactivate). Admins can deactivate child companies
  // within their accessible tree, but never their own home company.
  app.delete("/api/companies/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const homeTenantId = req.user!.tenantId;
      if (!homeTenantId) return res.status(400).json({ error: "Usuario sin compañía asignada" });
      if (id === homeTenantId) return res.status(400).json({ error: "No puedes eliminar tu compañía principal" });
      const accessible = await getAccessibleTenantIds(homeTenantId);
      if (!accessible.includes(id)) return res.status(403).json({ error: "No tienes acceso a esta compañía" });
      await db.update(tenants).set({ active: false }).where(eq(tenants.id, id));
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting company:", error);
      res.status(500).json({ error: "Error al eliminar la compañía" });
    }
  });

  // NOTE: Company/empresa structural configuration (creating and nesting companies) is
  // handled exclusively by the platform superadmin (Nexxo) via /api/tenants. Company
  // admins can only VIEW their tree (GET /api/companies above) and operate inside a
  // descendant via the company switcher — they cannot create or restructure companies.

  // ==================== END TENANT ENDPOINTS ====================

  // ==================== EMPRESAS (marcas comerciales) ENDPOINTS ====================

  // List empresas for the current tenant (any authenticated user, used by pickers/filters)
  app.get("/api/empresas", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const list = await scopedStorage.getAllEmpresas();
      res.json(list);
    } catch (error) {
      console.error("Error fetching empresas:", error);
      res.status(500).json({ error: "Error fetching empresas" });
    }
  });

  // Create empresa (admin only)
  app.post("/api/empresas", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    if (!req.user?.isSuperAdmin) return res.status(403).json({ error: "Solo el superadmin puede crear marcas" });
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const tenantId = scopedStorage.getTenantId();
      if (!tenantId) {
        return res.status(400).json({ error: "No hay contexto de empresa (tenant)" });
      }
      const validationResult = insertEmpresaSchema.omit({ tenantId: true }).safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({
          error: "Datos inválidos",
          details: validationResult.error.errors,
        });
      }
      const newEmpresa = await scopedStorage.createEmpresa({ ...validationResult.data, tenantId });
      res.status(201).json(newEmpresa);
    } catch (error: any) {
      if (error.code === '23505') {
        return res.status(400).json({ error: "El subdominio ya existe" });
      }
      console.error("Error creating empresa:", error);
      res.status(500).json({ error: "Error creating empresa" });
    }
  });

  // Delete empresa (superadmin only)
  app.delete("/api/empresas/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    if (!req.user?.isSuperAdmin) return res.status(403).json({ error: "Solo el superadmin puede eliminar marcas" });
    try {
      const { id } = req.params;
      const scopedStorage = createTenantScopedStorage(req);
      const existing = await scopedStorage.getEmpresa(id);
      if (!existing) {
        return res.status(404).json({ error: "Empresa no encontrada" });
      }
      const deleted = await scopedStorage.deleteEmpresa(id);
      if (!deleted) {
        return res.status(404).json({ error: "Empresa no encontrada" });
      }
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting empresa:", error);
      res.status(500).json({ error: "Error al eliminar la empresa" });
    }
  });

  // Update empresa (superadmin only)
  app.patch("/api/empresas/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    if (!req.user?.isSuperAdmin) return res.status(403).json({ error: "Solo el superadmin puede editar marcas" });
    try {
      const { id } = req.params;
      const scopedStorage = createTenantScopedStorage(req);
      const updateSchema = insertEmpresaSchema.omit({ tenantId: true }).partial();
      const validationResult = updateSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({
          error: "Datos inválidos",
          details: validationResult.error.errors,
        });
      }
      const updated = await scopedStorage.updateEmpresa(id, validationResult.data);
      if (!updated) {
        return res.status(404).json({ error: "Empresa no encontrada" });
      }
      res.json(updated);
    } catch (error: any) {
      if (error.code === '23505') {
        return res.status(400).json({ error: "El subdominio ya existe" });
      }
      console.error("Error updating empresa:", error);
      res.status(500).json({ error: "Error updating empresa" });
    }
  });

  // ==================== END EMPRESAS ENDPOINTS ====================

  // ==================== COMPANY SETTINGS ENDPOINTS ====================
  
  // Get current tenant company settings (for tenant admins)
  registerQuotationLogoRoutes(app, getEffectiveTenantId);
  registerQuotationBankRoutes(app, getEffectiveTenantId);
  app.get("/api/company-settings", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) {
        return res.status(400).json({ error: "No tenant context" });
      }
      
      const tenant = await db.query.tenants.findFirst({
        where: eq(tenants.id, tenantId),
      });
      
      if (!tenant) {
        return res.status(404).json({ error: "Tenant not found" });
      }
      
      res.json(tenant);
    } catch (error) {
      console.error("Error fetching company settings:", error);
      res.status(500).json({ error: "Error fetching company settings" });
    }
  });
  
  // Update current tenant company settings (for tenant admins)
  app.patch("/api/company-settings", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) {
        return res.status(400).json({ error: "No tenant context" });
      }
      
      const allowedFields = [
        'name', 'legalName', 'rfc', 'website', 'email', 'phone', 
        'address', 'city', 'state', 'zipCode', 'country',
        'primaryColor', 'secondaryColor', 'timezone', 'locale'
      ];
      
      const updateData: Record<string, any> = {};
      for (const field of allowedFields) {
        if (req.body[field] !== undefined) {
          updateData[field] = req.body[field];
        }
      }
      
      if (Object.keys(updateData).length === 0) {
        return res.status(400).json({ error: "No valid fields to update" });
      }
      
      updateData.updatedAt = new Date();
      
      const [updatedTenant] = await db
        .update(tenants)
        .set(updateData)
        .where(eq(tenants.id, tenantId))
        .returning();
      
      if (!updatedTenant) {
        return res.status(404).json({ error: "Tenant not found" });
      }
      
      res.json(updatedTenant);
    } catch (error) {
      console.error("Error updating company settings:", error);
      res.status(500).json({ error: "Error updating company settings" });
    }
  });
  
  // Upload company logo (for tenant admins)
  app.post("/api/company-settings/logo", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) {
        return res.status(400).json({ error: "No tenant context" });
      }
      
      const contentType = req.headers['content-type'] || 'image/png';
      if (!contentType.startsWith('image/')) {
        return res.status(400).json({ error: "Solo se permiten imágenes" });
      }
      
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', async () => {
        try {
          const buffer = Buffer.concat(chunks);
          
          if (buffer.length > 5 * 1024 * 1024) {
            return res.status(400).json({ error: "La imagen no puede superar 5MB" });
          }
          
          const ext = contentType.split('/')[1] || 'png';
          const storagePath = await localStorageService.uploadLogo(buffer, tenantId, ext);
          // Convert storage path (logos/filename) to API URL (/api/logos/filename)
          const filename = storagePath.replace('logos/', '');
          const logoUrl = `/api/logos/${filename}`;
          
          const [updatedTenant] = await db
            .update(tenants)
            .set({ logoUrl: logoUrl, updatedAt: new Date() })
            .where(eq(tenants.id, tenantId))
            .returning();
          
          console.log(`✅ Logo uploaded for tenant ${tenantId}: ${logoUrl}`);
          res.json({ logoUrl: logoUrl, tenant: updatedTenant });
        } catch (error) {
          console.error("Error saving logo:", error);
          res.status(500).json({ error: "Error al guardar el logo" });
        }
      });
    } catch (error) {
      console.error("Error uploading logo:", error);
      res.status(500).json({ error: "Error al subir el logo" });
    }
  });
  
  // Serve logo files
  app.get("/api/logos/:filename", async (req, res) => {
    try {
      const { filename } = req.params;
      const success = await localStorageService.streamFile(`logos/${filename}`, res);
      if (!success) {
        return res.status(404).json({ error: "Logo not found" });
      }
    } catch (error) {
      console.error("Error serving logo:", error);
      res.status(500).json({ error: "Error serving logo" });
    }
  });
  
  // ─── DANGER ZONE: Reset tenant data ──────────────────────────────────────────
  app.post("/api/admin/reset-tenant-data", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { confirmPhrase } = req.body;

      if (confirmPhrase !== "CONFIRMAR RESET") {
        return res.status(400).json({ error: "Frase de confirmación incorrecta" });
      }

      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) {
        return res.status(403).json({ error: "Operación no permitida sin contexto de empresa" });
      }

      // Execute deletes in FK-safe order using individual statements (Neon doesn't support
      // parameterized queries inside PL/pgSQL DO blocks)

      // Incident sub-tables (no tenant_id, join via incidents)
      await db.execute(sql`DELETE FROM incident_activities WHERE incident_id IN (SELECT id FROM incidents WHERE tenant_id = ${tenantId})`);
      await db.execute(sql`DELETE FROM incident_attachments WHERE incident_id IN (SELECT id FROM incidents WHERE tenant_id = ${tenantId})`);
      await db.execute(sql`DELETE FROM incident_comments WHERE incident_id IN (SELECT id FROM incidents WHERE tenant_id = ${tenantId})`);
      await db.execute(sql`DELETE FROM incidents WHERE tenant_id = ${tenantId}`);

      // Shipment sub-tables (no tenant_id, join via shipments)
      await db.execute(sql`DELETE FROM shipment_product_instances WHERE shipment_id IN (SELECT id FROM shipments WHERE tenant_id = ${tenantId})`);

      // Order releases (no tenant_id, join via orders)
      await db.execute(sql`DELETE FROM order_releases WHERE order_id IN (SELECT id FROM orders WHERE tenant_id = ${tenantId})`);

      // Payments, invoices, shipments, orders
      await db.execute(sql`DELETE FROM payments WHERE tenant_id = ${tenantId}`);
      await db.execute(sql`DELETE FROM invoices WHERE tenant_id = ${tenantId}`);
      await db.execute(sql`DELETE FROM shipments WHERE tenant_id = ${tenantId}`);
      await db.execute(sql`DELETE FROM orders WHERE tenant_id = ${tenantId}`);

      // Credit auth — no tienen tenant_id, se accede via quotation_id → quotations
      await db.execute(sql`DELETE FROM credit_authorization_comments WHERE credit_authorization_id IN (SELECT ca.id FROM credit_authorizations ca JOIN quotations q ON q.id = ca.quotation_id WHERE q.tenant_id = ${tenantId})`);
      await db.execute(sql`DELETE FROM credit_authorizations WHERE quotation_id IN (SELECT id FROM quotations WHERE tenant_id = ${tenantId})`);

      // Quotation items (no tenant_id, join via quotations)
      await db.execute(sql`DELETE FROM quotation_items WHERE quotation_id IN (SELECT id FROM quotations WHERE tenant_id = ${tenantId})`);
      await db.execute(sql`DELETE FROM quotations WHERE tenant_id = ${tenantId}`);

      // Scheduled visits primero (FK a checkins)
      await db.execute(sql`DELETE FROM scheduled_visits WHERE tenant_id = ${tenantId}`);

      // Pending uploads (no tenant_id, references checkins — delete before checkins)
      await db.execute(sql`DELETE FROM pending_uploads WHERE checkin_id IN (SELECT id FROM checkins WHERE tenant_id = ${tenantId})`);

      // Check-ins
      await db.execute(sql`DELETE FROM checkins WHERE tenant_id = ${tenantId}`);

      // Customer sub-tables (no tenant_id, join via customers)
      await db.execute(sql`DELETE FROM customer_product_prices WHERE customer_id IN (SELECT id FROM customers WHERE tenant_id = ${tenantId})`);
      await db.execute(sql`DELETE FROM customer_locations WHERE customer_id IN (SELECT id FROM customers WHERE tenant_id = ${tenantId})`);
      await db.execute(sql`DELETE FROM customers WHERE tenant_id = ${tenantId}`);

      // Products and categories
      await db.execute(sql`DELETE FROM products WHERE tenant_id = ${tenantId}`);
      await db.execute(sql`DELETE FROM product_categories WHERE tenant_id = ${tenantId}`);

      // Microsip (sync_logs sí tienen tenant_id directo)
      await db.execute(sql`DELETE FROM microsip_sync_logs WHERE tenant_id = ${tenantId}`);
      await db.execute(sql`DELETE FROM microsip_configs WHERE tenant_id = ${tenantId}`);

      console.log(`[ADMIN] Tenant data reset by user ${req.user?.id} for tenant ${tenantId}`);
      res.json({ success: true, message: "Datos eliminados correctamente. Solo quedan los usuarios." });
    } catch (error) {
      console.error("Error resetting tenant data:", error);
      res.status(500).json({ error: "Error al eliminar los datos" });
    }
  });

  // ==================== END COMPANY SETTINGS ENDPOINTS ====================

  // Dashboard stats
  app.get("/api/dashboard/stats", isAuthenticated, async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      
      // Build queries with tenant filtering
      const pendingQuotations = tenantId 
        ? await db.select({ count: sql<number>`count(*)` }).from(quotations).where(and(eq(quotations.tenantId, tenantId), sql`status IN ('draft', 'sent')`))
        : await db.select({ count: sql<number>`count(*)` }).from(quotations).where(sql`status IN ('draft', 'sent')`);
      
      const activeOrders = tenantId
        ? await db.select({ count: sql<number>`count(*)` }).from(orders).where(and(eq(orders.tenantId, tenantId), sql`status IN ('pending', 'in_production')`))
        : await db.select({ count: sql<number>`count(*)` }).from(orders).where(sql`status IN ('pending', 'in_production')`);
      
      const overdueInvoices = tenantId
        ? await db.select({ count: sql<number>`count(*)` }).from(invoices).where(and(eq(invoices.tenantId, tenantId), sql`due_date < NOW() AND status != 'paid'`))
        : await db.select({ count: sql<number>`count(*)` }).from(invoices).where(sql`due_date < NOW() AND status != 'paid'`);
      
      const monthlyRevenue = tenantId
        ? await db.select({ sum: sql<number>`COALESCE(SUM(total::numeric), 0)` }).from(invoices).where(and(eq(invoices.tenantId, tenantId), sql`EXTRACT(MONTH FROM issued_at) = EXTRACT(MONTH FROM NOW())`))
        : await db.select({ sum: sql<number>`COALESCE(SUM(total::numeric), 0)` }).from(invoices).where(sql`EXTRACT(MONTH FROM issued_at) = EXTRACT(MONTH FROM NOW())`);
      
      const todayCheckins = tenantId
        ? await db.select({ count: sql<number>`count(*)` }).from(checkins).where(and(eq(checkins.tenantId, tenantId), sql`DATE(checkin_at) = CURRENT_DATE`))
        : await db.select({ count: sql<number>`count(*)` }).from(checkins).where(sql`DATE(checkin_at) = CURRENT_DATE`);
      
      const pendingShipments = tenantId
        ? await db.select({ count: sql<number>`count(*)` }).from(shipments).where(and(eq(shipments.tenantId, tenantId), eq(shipments.status, 'pending')))
        : await db.select({ count: sql<number>`count(*)` }).from(shipments).where(eq(shipments.status, 'pending'));
      
      const pendingCreditAuth = tenantId
        ? await db.select({ count: sql<number>`count(*)` }).from(creditAuthorizations).where(and(
            sql`${creditAuthorizations.quotationId} IN (SELECT id FROM quotations WHERE tenant_id = ${tenantId})`,
            eq(creditAuthorizations.status, 'pending')
          ))
        : await db.select({ count: sql<number>`count(*)` }).from(creditAuthorizations).where(eq(creditAuthorizations.status, 'pending'));
      
      const ordersReady = tenantId
        ? await db.select({ count: sql<number>`count(*)` }).from(orders).where(and(eq(orders.tenantId, tenantId), sql`status IN ('ready', 'partially_released')`))
        : await db.select({ count: sql<number>`count(*)` }).from(orders).where(sql`status IN ('ready', 'partially_released')`);
      
      const annualSales = tenantId
        ? await db.select({ sum: sql<number>`COALESCE(SUM(total::numeric), 0)` }).from(invoices).where(and(eq(invoices.tenantId, tenantId), sql`EXTRACT(YEAR FROM issued_at) = EXTRACT(YEAR FROM NOW())`))
        : await db.select({ sum: sql<number>`COALESCE(SUM(total::numeric), 0)` }).from(invoices).where(sql`EXTRACT(YEAR FROM issued_at) = EXTRACT(YEAR FROM NOW())`);

      res.json({
        pendingQuotations: pendingQuotations[0]?.count || 0,
        activeOrders: activeOrders[0]?.count || 0,
        overdueInvoices: overdueInvoices[0]?.count || 0,
        totalRevenue: monthlyRevenue[0]?.sum || 0,
        todayCheckins: todayCheckins[0]?.count || 0,
        pendingShipments: pendingShipments[0]?.count || 0,
        pendingCreditAuth: pendingCreditAuth[0]?.count || 0,
        ordersReadyToDeliver: ordersReady[0]?.count || 0,
        annualSales: annualSales[0]?.sum || 0,
      });
    } catch (error) {
      console.error("Error fetching dashboard stats:", error);
      res.status(500).json({ error: "Error fetching dashboard statistics" });
    }
  });
  
  // Sales by category for dashboard
  app.get("/api/dashboard/sales-by-category", isAuthenticated, async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) {
        return res.json([]);
      }
      
      // Get sales grouped by product category for the current year
      const result = await db.execute(sql`
        SELECT 
          pc.id,
          pc.name as category_name,
          COALESCE(SUM(qi.quantity * qi.unit_price), 0) as total_sales,
          COUNT(DISTINCT q.id) as order_count
        FROM ${productCategories} pc
        LEFT JOIN ${products} p ON p.category_id = pc.id AND p.tenant_id = ${tenantId}
        LEFT JOIN ${quotationItems} qi ON qi.product_id = p.id
        LEFT JOIN ${quotations} q ON q.id = qi.quotation_id 
          AND q.status IN ('approved', 'converted')
          AND EXTRACT(YEAR FROM q.created_at) = EXTRACT(YEAR FROM NOW())
        WHERE pc.tenant_id = ${tenantId}
        GROUP BY pc.id, pc.name
        ORDER BY total_sales DESC
        LIMIT 10
      `);
      
      res.json(result.rows);
    } catch (error) {
      console.error("Error fetching sales by category:", error);
      res.status(500).json({ error: "Error fetching sales by category" });
    }
  });
  
  // Recent customer contacts for salesperson dashboard
  app.get("/api/dashboard/recent-contacts", isAuthenticated, async (req, res) => {
    try {
      const user = req.user!;
      const tenantId = getEffectiveTenantId(req);
      
      if (!tenantId) {
        return res.json([]);
      }
      
      // Get recent check-ins with customer info
      const recentCheckins = await db
        .select({
          id: checkins.id,
          customerId: checkins.customerId,
          customerName: customers.name,
          contactName: customers.contactName,
          contactPhone: customers.phone,
          contactEmail: customers.email,
          checkinAt: checkins.checkinAt,
          notes: checkins.notes,
        })
        .from(checkins)
        .innerJoin(customers, eq(checkins.customerId, customers.id))
        .where(
          and(
            eq(checkins.tenantId, tenantId),
            or(
              eq(checkins.salesPersonId, user.id),
              and(isNull(checkins.salesPersonId), eq(checkins.userId, user.id)),
            )!,
            sql`${checkins.checkinAt} >= NOW() - INTERVAL '30 days'`
          )
        )
        .orderBy(sql`${checkins.checkinAt} DESC`)
        .limit(10);
      
      res.json(recentCheckins);
    } catch (error) {
      console.error("Error fetching recent contacts:", error);
      res.status(500).json({ error: "Error fetching recent contacts" });
    }
  });

  // Seller-specific dashboard stats (own data only)
  app.get("/api/dashboard/seller-stats", isAuthenticated, async (req, res) => {
    try {
      const user = req.user!;
      const tenantId = getEffectiveTenantId(req);
      const userId = user.id;

      // My pending quotations (draft or sent)
      const myPendingQ = await db
        .select({ count: sql<number>`count(*)` })
        .from(quotations)
        .where(
          and(
            tenantId ? eq(quotations.tenantId, tenantId) : sql`1=1`,
            eq(quotations.userId, userId),
            sql`${quotations.status} IN ('draft', 'sent')`
          )
        );

      // My check-ins today
      const myCheckins = await db
        .select({ count: sql<number>`count(*)` })
        .from(checkins)
        .where(
          and(
            tenantId ? eq(checkins.tenantId, tenantId) : sql`1=1`,
            or(
              eq(checkins.salesPersonId, userId),
              and(isNull(checkins.salesPersonId), eq(checkins.userId, userId)),
            )!,
            sql`DATE(${checkins.checkinAt}) = CURRENT_DATE`
          )
        );

      // My orders ready to deliver (via quotation link)
      const myOrdersReady = await db.execute(sql`
        SELECT COUNT(*) as count
        FROM ${orders} o
        JOIN ${quotations} q ON q.id = o.quotation_id
        WHERE o.status IN ('ready', 'partially_released')
          ${tenantId ? sql`AND o.tenant_id = ${tenantId}` : sql``}
          AND q.user_id = ${userId}
      `);

      // My monthly sales: sum of quotation totals approved/converted this month
      const myMonthlySales = await db.execute(sql`
        SELECT COALESCE(SUM(total::numeric), 0) as sum
        FROM ${quotations}
        WHERE user_id = ${userId}
          ${tenantId ? sql`AND tenant_id = ${tenantId}` : sql``}
          AND status IN ('approved', 'converted')
          AND EXTRACT(MONTH FROM created_at) = EXTRACT(MONTH FROM NOW())
          AND EXTRACT(YEAR FROM created_at) = EXTRACT(YEAR FROM NOW())
      `);

      // My recent quotations (last 5)
      const myRecentQuotations = await db
        .select({
          id: quotations.id,
          folio: quotations.folio,
          status: quotations.status,
          total: quotations.total,
          createdAt: quotations.createdAt,
          customerName: customers.name,
        })
        .from(quotations)
        .leftJoin(customers, eq(quotations.customerId, customers.id))
        .where(
          and(
            tenantId ? eq(quotations.tenantId, tenantId) : sql`1=1`,
            eq(quotations.userId, userId)
          )
        )
        .orderBy(sql`${quotations.createdAt} DESC`)
        .limit(5);

      res.json({
        myPendingQuotations: Number(myPendingQ[0]?.count || 0),
        myTodayCheckins: Number(myCheckins[0]?.count || 0),
        myOrdersReady: Number((myOrdersReady.rows[0] as any)?.count || 0),
        myMonthlySales: Number((myMonthlySales.rows[0] as any)?.sum || 0),
        myRecentQuotations,
      });
    } catch (error) {
      console.error("Error fetching seller stats:", error);
      res.status(500).json({ error: "Error fetching seller statistics" });
    }
  });

  // Users endpoints (Admin only)
  app.get("/api/users", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      let allUsers;
      
      if (tenantId) {
        // Filter by tenant
        allUsers = await db.select().from(users)
          .where(eq(users.tenantId, tenantId))
          .orderBy(users.createdAt);
      } else {
        // SuperAdmin on main domain - see all
        allUsers = await storage.getAllUsers();
      }
      
      res.json(allUsers);
    } catch (error) {
      console.error("Error fetching users:", error);
      res.status(500).json({ error: "Error fetching users" });
    }
  });

  app.patch("/api/users/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      
      // Only allow updating specific safe fields
      const updateSchema = z.object({
        active: z.boolean().optional(),
        role: z.enum([
          UserRole.ADMIN,
          UserRole.VENDEDOR,
          UserRole.CREDITO_COBRANZA,
          UserRole.VENTAS_LOGISTICA,
          UserRole.FABRICA,
          UserRole.EMBARQUES,
          UserRole.FACTURACION,
        ]).optional(),
        fullName: z.string().optional(),
        email: z.string().email().optional(),
        password: z.string().min(6).optional(),
        empresaId: z.string().nullable().optional(),
        receiveEmailNotifications: z.boolean().optional(),
      });
      
      const validated = updateSchema.parse(req.body);

      // Enforce tenant ownership of the target user (prevent cross-tenant IDOR).
      // Non-superadmin admins (or superadmin on a subdomain) may only edit users within
      // their own tenant. SuperAdmin on the main domain (null effective tenant) may edit any user.
      const targetUser = await storage.getUser(id);
      if (!assertTenantScope(req, res, targetUser, { notFoundMessage: "User not found" })) {
        return;
      }

      // If an empresa is assigned, it must belong to the same tenant as the user.
      if (validated.empresaId) {
        const scopedStorage = createTenantScopedStorage(req);
        const empresa = await scopedStorage.getEmpresa(validated.empresaId);
        if (!empresa || (targetUser.tenantId && empresa.tenantId !== targetUser.tenantId)) {
          return res.status(400).json({ error: "Empresa inválida para este tenant" });
        }
      }

      // Hash new password if provided
      let updateData: Omit<typeof validated, 'password'> & { password?: string } = { ...validated };
      if (validated.password) {
        const { hashPassword } = await import("./auth");
        updateData = { ...validated, password: await hashPassword(validated.password) };
      }
      
      const updatedUser = await storage.updateUser(id, updateData);
      if (!updatedUser) {
        return res.status(404).json({ error: "User not found" });
      }
      res.json(updatedUser);
    } catch (error) {
      console.error("Error updating user:", error);
      res.status(400).json({ error: "Error updating user" });
    }
  });

  app.get("/api/sellers", isAuthenticated, async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.json([]);
      const conditions = [
        eq(users.tenantId, tenantId),
        eq(users.active, true),
        inArray(users.role, [UserRole.VENDEDOR, UserRole.ADMIN, UserRole.CREDITO_COBRANZA]),
      ];
      if (req.user!.role === UserRole.VENDEDOR) {
        conditions.push(eq(users.id, req.user!.id));
      }
      const restrictedEmpresaId = createTenantScopedStorage(req).getRestrictedEmpresaId();
      if (restrictedEmpresaId) {
        conditions.push(or(eq(users.empresaId, restrictedEmpresaId), isNull(users.empresaId))!);
      }
      const sellers = await db.select({
        id: users.id,
        fullName: users.fullName,
        username: users.username,
        email: users.email,
        role: users.role,
        empresaId: users.empresaId,
      }).from(users).where(and(...conditions)).orderBy(users.fullName);
      res.json(sellers);
    } catch (error) {
      console.error("Error fetching sellers:", error);
      res.status(500).json({ error: "Error fetching sellers" });
    }
  });

  app.patch("/api/me/email-notifications", isAuthenticated, async (req, res) => {
    try {
      const input = z.object({ receiveEmailNotifications: z.boolean() }).parse(req.body);
      const [updated] = await db.update(users)
        .set({ receiveEmailNotifications: input.receiveEmailNotifications })
        .where(eq(users.id, req.user!.id))
        .returning({ receiveEmailNotifications: users.receiveEmailNotifications });
      res.json(updated);
    } catch (error) {
      res.status(400).json({ error: "Preferencia inválida" });
    }
  });

  // Customers endpoints
  app.get("/api/customers", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const allCustomers = await scopedStorage.getAllCustomers();
      res.json(allCustomers);
    } catch (error) {
      console.error("Error fetching customers:", error);
      res.status(500).json({ error: "Error fetching customers" });
    }
  });

  app.post("/api/customers", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const user = req.user!;
      
      // tenantId priority: user's tenant > selected tenant header (superadmin only) > subdomain context
      let tenantId = user.tenantId;
      if (!tenantId && user.isSuperAdmin) {
        // SuperAdmin - check selected tenant header or subdomain context
        const selectedTenantId = req.headers['x-selected-tenant-id'] as string | undefined;
        if (selectedTenantId) {
          // Validate that the selected tenant exists
          const tenant = await db.query.tenants.findFirst({
            where: eq(tenants.id, selectedTenantId),
          });
          if (!tenant) {
            return res.status(400).json({ error: "El tenant seleccionado no existe." });
          }
          tenantId = selectedTenantId;
        } else if (req.tenant) {
          tenantId = req.tenant.id;
        }
      }
      
      if (!tenantId) {
        return res.status(400).json({ error: "Seleccione una empresa antes de crear clientes." });
      }
      
      // Validate with tenantId added server-side
      const bodyWithTenant = { ...req.body, tenantId };
      const validated = insertCustomerSchema.parse(bodyWithTenant);
      const customer = await scopedStorage.createCustomer(validated);
      res.status(201).json(customer);
    } catch (error) {
      console.error("Error creating customer:", error);
      res.status(400).json({ error: "Error creating customer" });
    }
  });

  app.put("/api/customers/:id", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const validated = updateCustomerSchema.parse(req.body);
      
      // Filter out undefined values to prevent NULL assignments
      const updateData: Partial<InsertCustomer> = {};
      Object.keys(validated).forEach(key => {
        const value = validated[key as keyof typeof validated];
        if (value !== undefined) {
          (updateData as any)[key] = value;
        }
      });
      
      const customer = await scopedStorage.updateCustomer(id, updateData);
      if (!customer) {
        return res.status(404).json({ error: "Customer not found" });
      }
      res.json(customer);
    } catch (error) {
      console.error("Error updating customer:", error);
      res.status(400).json({ error: "Error updating customer" });
    }
  });

  app.get("/api/customers/:id", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const customer = await scopedStorage.getCustomer(id);
      if (!customer) {
        return res.status(404).json({ error: "Customer not found" });
      }
      res.json(customer);
    } catch (error) {
      console.error("Error fetching customer:", error);
      res.status(500).json({ error: "Error fetching customer" });
    }
  });

  app.patch("/api/customers/:id/statement-seller", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const customer = await createTenantScopedStorage(req).getCustomer(req.params.id);
      if (!customer) return res.status(404).json({ error: "Cliente no encontrado" });
      const { userId } = z.object({ userId: z.string().min(1).nullable() }).parse(req.body);
      if (userId !== null) {
        const [seller] = await db.select({ id: users.id, email: users.email }).from(users)
          .where(and(eq(users.id, userId), eq(users.tenantId, customer.tenantId), eq(users.active, true)));
        if (!seller || parseEmailList(seller.email).length === 0) {
          return res.status(400).json({ error: "Selecciona un usuario activo con correo de esta empresa" });
        }
      }
      const [updated] = await db.update(customers).set({ statementSellerUserId: userId })
        .where(and(eq(customers.id, customer.id), eq(customers.tenantId, customer.tenantId))).returning();
      accountStatementsCache.delete(customer.tenantId);
      res.json(updated);
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Asignación inválida" });
    }
  });

  app.patch("/api/customers/:id/statement-email-settings", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const customer = await scopedStorage.getCustomer(req.params.id);
      if (!customer) return res.status(404).json({ error: "Cliente no encontrado" });

      const input = z.object({
        statementEmails: z.array(z.string().email()).default([]),
        skipStatementEmail: z.boolean(),
      }).parse(req.body);
      const registered = parseEmailList(customer.email).map((email) => email.toLowerCase());
      const selected = Array.from(new Set(input.statementEmails.map((email) => email.toLowerCase())));
      if (selected.some((email) => !registered.includes(email))) {
        return res.status(400).json({ error: "Solo se pueden seleccionar correos registrados en el cliente" });
      }
      if (!input.skipStatementEmail && registered.length > 0 && selected.length === 0) {
        return res.status(400).json({ error: "Selecciona al menos un correo o desactiva el envío automático" });
      }

      const [updated] = await db.update(customers).set({
        statementEmails: selected,
        statementEmailsConfigured: true,
        skipStatementEmail: input.skipStatementEmail,
      }).where(and(eq(customers.id, customer.id), eq(customers.tenantId, customer.tenantId))).returning();
      accountStatementsCache.delete(customer.tenantId);
      res.json(updated);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Configuración inválida";
      res.status(400).json({ error: message });
    }
  });

  // Delete a customer (admin only)
  app.delete("/api/customers/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const user = req.user!;

      if (user.role !== UserRole.ADMIN) {
        return res.status(403).json({ error: "Solo administradores pueden eliminar clientes" });
      }

      const scopedStorage = createTenantScopedStorage(req);
      const customer = await scopedStorage.getCustomer(id);
      if (!customer) {
        return res.status(404).json({ error: "Cliente no encontrado" });
      }

      // Helper: run SQL and ignore errors from missing tables (production DB may lag schema)
      const tryExec = async (query: any) => {
        try { await db.execute(query); } catch { /* table may not exist in prod */ }
      };

      // Delete dependent records first (no tenant_id, joined via customer_id)
      await tryExec(sql`DELETE FROM pending_uploads WHERE checkin_id IN (SELECT id FROM checkins WHERE customer_id = ${id})`);
      await tryExec(sql`DELETE FROM checkins WHERE customer_id = ${id}`);
      await tryExec(sql`DELETE FROM customer_locations WHERE customer_id = ${id}`);
      await tryExec(sql`DELETE FROM customer_product_prices WHERE customer_id = ${id}`);
      // Nullify FK references in other tables instead of cascading delete
      await tryExec(sql`UPDATE quotations SET customer_id = NULL WHERE customer_id = ${id}`);
      await tryExec(sql`UPDATE orders SET customer_id = NULL WHERE customer_id = ${id}`);
      await tryExec(sql`UPDATE invoices SET customer_id = NULL WHERE customer_id = ${id}`);
      await tryExec(sql`UPDATE payments SET customer_id = NULL WHERE customer_id = ${id}`);
      await tryExec(sql`UPDATE incidents SET customer_id = NULL WHERE customer_id = ${id}`);
      await tryExec(sql`UPDATE scheduled_visits SET customer_id = NULL WHERE customer_id = ${id}`);

      await db.execute(sql`DELETE FROM customers WHERE id = ${id}`);

      res.status(200).json({ success: true });
    } catch (error) {
      console.error("Error deleting customer:", error);
      res.status(500).json({ error: "Error al eliminar el cliente" });
    }
  });

  // Customer summary for check-in (facturas vencidas, pedidos pendientes, historial)
  app.get("/api/customers/:id/summary", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      
      // Verify customer exists
      const customer = await scopedStorage.getCustomer(id);
      if (!customer) {
        return res.status(404).json({ error: "Customer not found" });
      }

      // Empresa isolation: vendedores bound to an empresa only see their empresa's commercial history
      const restrictedEmpresaId = scopedStorage.getRestrictedEmpresaId();

      // Get pending/overdue invoices (accounts receivable)
      const pendingInvoices = await scopedStorage.getPendingInvoicesByCustomer(id);
      
      const overdueInvoices = pendingInvoices.filter(inv => 
        inv.dueDate && new Date(inv.dueDate) < new Date()
      );
      
      const upcomingInvoices = pendingInvoices.filter(inv =>
        !inv.dueDate || new Date(inv.dueDate) >= new Date()
      );

      // Calculate total balance due
      const totalBalanceDue = pendingInvoices.reduce((sum, inv) => {
        const balance = parseFloat(inv.balanceDue || inv.total || '0');
        return sum + (Number.isFinite(balance) ? balance : 0);
      }, 0);

      // Get customer's quotation IDs first
      const customerQuotations = await db.query.quotations.findMany({
        where: restrictedEmpresaId
          ? and(eq(quotations.customerId, id), eq(quotations.empresaId, restrictedEmpresaId))
          : eq(quotations.customerId, id),
        columns: { id: true },
      });
      const quotationIds = customerQuotations.map(q => q.id);
      
      // Get pending orders for this customer's quotations
      let pendingOrders: any[] = [];
      if (quotationIds.length > 0) {
        pendingOrders = await db.query.orders.findMany({
          where: and(
            sql`${orders.quotationId} IN (${sql.join(quotationIds.map(id => sql`${id}`), sql`, `)})`,
            sql`${orders.status} IN ('pending', 'in_production')`
          ),
          with: {
            quotation: {
              columns: {
                id: true,
                customerId: true,
                folio: true,
                total: true,
              },
            },
          },
          orderBy: (orders, { desc }) => [desc(orders.createdAt)],
          limit: 10,
        });
      }

      // Get recent quotations (last 6 months)
      const recentQuotations = await db.query.quotations.findMany({
        where: restrictedEmpresaId
          ? and(
              eq(quotations.customerId, id),
              eq(quotations.empresaId, restrictedEmpresaId),
              sql`${quotations.createdAt} > NOW() - INTERVAL '6 months'`
            )
          : and(
              eq(quotations.customerId, id),
              sql`${quotations.createdAt} > NOW() - INTERVAL '6 months'`
            ),
        orderBy: (quotations, { desc }) => [desc(quotations.createdAt)],
        limit: 10,
      });

      // Get recent check-ins
      const recentCheckins = await db.query.checkins.findMany({
        where: and(
          eq(checkins.customerId, id),
          eq(checkins.tenantId, customer.tenantId),
          ...(req.user!.role === UserRole.VENDEDOR
            ? [or(
                eq(checkins.salesPersonId, req.user!.id),
                and(isNull(checkins.salesPersonId), eq(checkins.userId, req.user!.id)),
              )!]
            : []),
        ),
        with: {
          user: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          salesPerson: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
        },
        orderBy: (checkins, { desc }) => [desc(checkins.checkinAt)],
        limit: 5,
      });

      // Get customer locations
      const locations = await scopedStorage.getCustomerLocationsByCustomerId(id);

      // Calculate credit usage based on UNPAID INVOICES (pending_payment status)
      // Use balanceDue (outstanding balance) instead of total to account for partial payments
      // Credit Used = Sum of all outstanding balances on pending invoices
      let creditUsed = pendingInvoices.reduce((sum, inv) => {
        // Use balanceDue if available, otherwise fall back to total
        const balance = parseFloat(inv.balanceDue || inv.total || '0');
        return sum + (Number.isFinite(balance) ? balance : 0);
      }, 0);
      creditUsed = Number.isFinite(creditUsed) ? creditUsed : 0;
      
      // Calculate overdue and upcoming totals separately (using outstanding balance)
      const overdueTotal = overdueInvoices.reduce((sum, inv) => {
        const balance = parseFloat(inv.balanceDue || inv.total || '0');
        return sum + (Number.isFinite(balance) ? balance : 0);
      }, 0);
      
      const upcomingTotal = upcomingInvoices.reduce((sum, inv) => {
        const balance = parseFloat(inv.balanceDue || inv.total || '0');
        return sum + (Number.isFinite(balance) ? balance : 0);
      }, 0);
      
      // Sanitize credit values to prevent NaN
      let creditLimitNum = parseFloat(customer.creditLimit || '0');
      creditLimitNum = Number.isFinite(creditLimitNum) ? creditLimitNum : 0;
      
      // Available Credit = Credit Limit - Credit Used (unpaid invoices)
      let creditAvailable = creditLimitNum - creditUsed;
      creditAvailable = Number.isFinite(creditAvailable) ? creditAvailable : 0;

      res.json({
        customer,
        overdueInvoices,
        upcomingInvoices,
        pendingInvoices,
        hasPendingReceivables: pendingInvoices.length > 0,
        totalBalanceDue: parseFloat(totalBalanceDue.toFixed(2)),
        pendingOrders,
        recentQuotations,
        recentCheckins,
        locations,
        creditSummary: {
          creditLimit: parseFloat(creditLimitNum.toFixed(2)),
          creditUsed: parseFloat(creditUsed.toFixed(2)),
          creditAvailable: parseFloat(Math.max(0, creditAvailable).toFixed(2)),
          overdueCount: overdueInvoices.length,
          overdueTotal: parseFloat(overdueTotal.toFixed(2)),
          upcomingCount: upcomingInvoices.length,
          upcomingTotal: parseFloat(upcomingTotal.toFixed(2)),
        },
      });
    } catch (error) {
      console.error("Error fetching customer summary:", error);
      res.status(500).json({ error: "Error fetching customer summary" });
    }
  });

  // Check-ins endpoints
  app.get("/api/checkins/activity", isAuthenticated, async (req, res) => {
    try {
      const querySchema = z.object({
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
        customerId: z.string().uuid().optional(),
        meetingType: z.enum([MeetingType.LLAMADA, MeetingType.VISITA, MeetingType.VIDEOLLAMADA]).optional(),
        sellerId: z.string().uuid().optional(),
        status: z.enum(["active", "done"]).optional(),
        timezoneOffsetMinutes: z.coerce.number().int().min(-840).max(840).default(0),
      }).refine(({ from, to }) => !from || !to || new Date(from) <= new Date(to), {
        message: "El rango de fechas no es válido",
      });
      const parsed = querySchema.safeParse(req.query);
      if (!parsed.success) {
        return res.status(400).json({ error: "Filtros inválidos", details: parsed.error.flatten() });
      }

      const tenantId = getEffectiveTenantId(req);
      if (!tenantId && !req.user!.isSuperAdmin) {
        return res.status(403).json({ error: "Tenant context required" });
      }

      const { from, to, customerId, meetingType, sellerId, status, timezoneOffsetMinutes } = parsed.data;
      const conditions = [];
      if (tenantId) conditions.push(eq(checkins.tenantId, tenantId));
      if (from) conditions.push(gte(checkins.checkinAt, new Date(from)));
      if (to) conditions.push(lt(checkins.checkinAt, new Date(to)));
      if (customerId) conditions.push(eq(checkins.customerId, customerId));
      if (meetingType) conditions.push(eq(checkins.meetingType, meetingType));
      if (status === "active") conditions.push(isNull(checkins.checkoutAt));
      if (status === "done") conditions.push(isNotNull(checkins.checkoutAt));

      if (req.user!.role === UserRole.VENDEDOR) {
        if (sellerId && sellerId !== req.user!.id) {
          return res.status(403).json({ error: "No puedes consultar la actividad de otro vendedor" });
        }
        conditions.push(or(
          eq(checkins.salesPersonId, req.user!.id),
          and(isNull(checkins.salesPersonId), eq(checkins.userId, req.user!.id)),
        )!);
      } else if (sellerId) {
        if (tenantId) {
          const seller = await db.query.users.findFirst({
            where: and(eq(users.id, sellerId), eq(users.tenantId, tenantId), eq(users.active, true)),
            columns: { id: true },
          });
          if (!seller) return res.status(400).json({ error: "Vendedor inválido para este tenant" });
        }
        conditions.push(or(
          eq(checkins.salesPersonId, sellerId),
          and(isNull(checkins.salesPersonId), eq(checkins.userId, sellerId)),
        )!);
      }

      const items = await db.query.checkins.findMany({
        where: conditions.length ? and(...conditions) : undefined,
        orderBy: [desc(checkins.checkinAt)],
        with: {
          customer: true,
          user: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          salesPerson: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
        },
      });
      const counts = new Map<string, { count: number; prospectCount: number }>();
      for (const item of items) {
        const localTime = new Date(item.checkinAt.getTime() - timezoneOffsetMinutes * 60_000);
        const day = localTime.toISOString().slice(0, 10);
        const current = counts.get(day) ?? { count: 0, prospectCount: 0 };
        current.count += 1;
        if (item.wasProspect) current.prospectCount += 1;
        counts.set(day, current);
      }
      const dailySummary = Array.from(counts, ([date, totals]) => ({ date, ...totals }))
        .sort((a, b) => b.date.localeCompare(a.date));

      res.json({
        items,
        dailySummary,
        total: items.length,
        prospectVisits: items.filter(item => item.wasProspect).length,
      });
    } catch (error) {
      console.error("Error fetching check-in activity:", error);
      res.status(500).json({ error: "Error fetching check-in activity" });
    }
  });

  const commercialResultsQuerySchema = z.object({
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    customerId: z.string().uuid().optional(),
    meetingType: z.enum([MeetingType.LLAMADA, MeetingType.VISITA, MeetingType.VIDEOLLAMADA]).optional(),
    sellerId: z.string().uuid().optional(),
    audience: z.enum(["all", "prospects", "customers"]).default("all"),
    timezoneOffsetMinutes: z.coerce.number().int().min(-840).max(840).default(0),
  }).refine(({ from, to }) => !from || !to || new Date(from) <= new Date(to), {
    message: "El rango de fechas no es válido",
  });

  async function loadCommercialResults(req: Request) {
    const parsed = commercialResultsQuerySchema.parse(req.query);
    const tenantId = getEffectiveTenantId(req);
    if (!tenantId && !req.user!.isSuperAdmin) throw new Error("TENANT_REQUIRED");
    const toDate = parsed.to ? new Date(parsed.to) : new Date();
    const fromDate = parsed.from ? new Date(parsed.from) : new Date(toDate.getTime() - 30 * 24 * 60 * 60 * 1000);
    if (toDate.getTime() - fromDate.getTime() > 366 * 24 * 60 * 60 * 1000) {
      throw new Error("RANGE_TOO_LARGE");
    }
    const parentConditions = [];
    if (tenantId) parentConditions.push(eq(checkins.tenantId, tenantId));
    if (parsed.customerId) parentConditions.push(eq(checkins.customerId, parsed.customerId));
    if (parsed.audience === "prospects") parentConditions.push(eq(checkins.wasProspect, true));
    if (parsed.audience === "customers") parentConditions.push(eq(checkins.wasProspect, false));

    if (req.user!.role === UserRole.VENDEDOR) {
      if (parsed.sellerId && parsed.sellerId !== req.user!.id) throw new Error("SELLER_FORBIDDEN");
      parentConditions.push(or(
        eq(checkins.salesPersonId, req.user!.id),
        and(isNull(checkins.salesPersonId), eq(checkins.userId, req.user!.id)),
      )!);
    } else if (parsed.sellerId) {
      const seller = tenantId
        ? await db.query.users.findFirst({
            where: and(eq(users.id, parsed.sellerId), eq(users.tenantId, tenantId), eq(users.active, true)),
            columns: { id: true },
          })
        : await db.query.users.findFirst({ where: and(eq(users.id, parsed.sellerId), eq(users.active, true)), columns: { id: true } });
      if (!seller) throw new Error("INVALID_SELLER");
      parentConditions.push(or(
        eq(checkins.salesPersonId, parsed.sellerId),
        and(isNull(checkins.salesPersonId), eq(checkins.userId, parsed.sellerId)),
      )!);
    }

    const initialConditions = [
      ...parentConditions,
      gte(checkins.checkinAt, fromDate),
      lt(checkins.checkinAt, toDate),
    ];
    if (parsed.meetingType) initialConditions.push(eq(checkins.meetingType, parsed.meetingType));
    const rows = await db.query.checkins.findMany({
      where: and(...initialConditions),
      orderBy: [desc(checkins.checkinAt)],
      limit: 20_001,
      with: {
        customer: { columns: { id: true, name: true, contactName: true } },
        user: { columns: { id: true, fullName: true, username: true } },
        salesPerson: { columns: { id: true, fullName: true, username: true } },
      },
    });
    if (rows.length > 20_000) throw new Error("TOO_MANY_RESULTS");

    const updateConditions = [
      gte(checkinUpdates.createdAt, fromDate),
      lt(checkinUpdates.createdAt, toDate),
    ];
    if (tenantId) updateConditions.push(eq(checkinUpdates.tenantId, tenantId));
    const updateRows = await db.query.checkinUpdates.findMany({
      where: and(...updateConditions),
      orderBy: [desc(checkinUpdates.createdAt)],
      limit: 20_001,
      with: {
        checkin: {
          with: {
            customer: { columns: { id: true, name: true, contactName: true } },
            user: { columns: { id: true, fullName: true, username: true } },
            salesPerson: { columns: { id: true, fullName: true, username: true } },
          },
        },
      },
    });
    const visibleUpdates = updateRows.filter((update) => {
      const parent = update.checkin;
      if (!parent) return false;
      if (tenantId && parent.tenantId !== tenantId) return false;
      const assignedSellerId = parent.salesPersonId ?? parent.userId;
      if (parsed.customerId && parent.customerId !== parsed.customerId) return false;
      if (parsed.meetingType && update.meetingType !== parsed.meetingType) return false;
      if (parsed.audience === "prospects" && !parent.wasProspect) return false;
      if (parsed.audience === "customers" && parent.wasProspect) return false;
      if (req.user!.role === UserRole.VENDEDOR && assignedSellerId !== req.user!.id) return false;
      if (parsed.sellerId && assignedSellerId !== parsed.sellerId) return false;
      return true;
    });
    if (rows.length + visibleUpdates.length > 20_000) throw new Error("TOO_MANY_RESULTS");

    const items = [
      ...rows.map(row => ({
      id: row.id,
      followUpId: row.id,
      followUpStatus: row.followUpStatus,
      followUpOutcome: row.followUpOutcome,
      checkinAt: row.checkinAt,
      checkoutAt: row.followUpClosedAt ?? row.checkoutAt,
      meetingType: row.meetingType,
      wasProspect: row.wasProspect,
      agreements: row.checkoutNotes ?? row.notes,
      internalNotes: row.internalNotes,
      photosCount: 0,
      customer: row.customer,
      seller: {
        id: row.salesPerson?.id ?? row.user.id,
        name: row.salesPerson?.fullName || row.salesPerson?.username || row.user.fullName || row.user.username,
      },
      })),
      ...visibleUpdates.map(update => {
        const parent = update.checkin!;
        const creator = parent.salesPerson ?? parent.user;
        return {
          id: update.id,
          followUpId: parent.id,
          followUpStatus: parent.followUpStatus,
          followUpOutcome: parent.followUpOutcome,
          checkinAt: update.createdAt,
          checkoutAt: parent.followUpClosedAt ?? parent.checkoutAt,
          meetingType: update.meetingType,
          wasProspect: parent.wasProspect,
          agreements: update.agreements,
          internalNotes: update.internalNotes,
          photosCount: update.photos.length,
          customer: parent.customer,
          seller: {
            id: parent.salesPerson?.id ?? parent.user.id,
            name: parent.salesPerson?.fullName || parent.salesPerson?.username || parent.user.fullName || parent.user.username,
          },
        };
      }),
    ].sort((a, b) => new Date(b.checkinAt).getTime() - new Date(a.checkinAt).getTime());
    // Query closure events independently: a September visit may close in October.
    // Never derive outcomes by counting the repeated parent outcome on contact rows.
    const closedAt = sql<Date>`coalesce(${checkins.followUpClosedAt}, ${checkins.checkoutAt})`;
    const closureRows = await db.query.checkins.findMany({
      where: and(
        ...parentConditions,
        eq(checkins.followUpStatus, FollowUpStatus.CLOSED),
        gte(closedAt, fromDate),
        lt(closedAt, toDate),
      ),
      orderBy: [desc(checkins.followUpClosedAt)],
      limit: 20_001,
      with: {
        customer: { columns: { id: true, name: true } },
        user: { columns: { id: true, fullName: true, username: true } },
        salesPerson: { columns: { id: true, fullName: true, username: true } },
      },
    });
    if (closureRows.length > 20_000) throw new Error("TOO_MANY_RESULTS");
    const closures = closureRows.map(row => ({
      id: row.id,
      closedAt: (row.followUpClosedAt ?? row.checkoutAt)!,
      outcome: row.followUpOutcome,
      wasProspect: row.wasProspect,
      customer: row.customer,
      seller: {
        id: row.salesPerson?.id ?? row.user.id,
        name: row.salesPerson?.fullName || row.salesPerson?.username || row.user.fullName || row.user.username,
      },
    }));
    const tenantBranding = tenantId ? await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) }) : null;
    const { summarizeCommercialActivity, resolveCommercialTimezone } = await import("./commercial-results");
    const timezone = resolveCommercialTimezone(tenantBranding?.timezone, tenantBranding?.locale);
    return {
      results: summarizeCommercialActivity(items, parsed.timezoneOffsetMinutes, timezone, closures, { from: fromDate, to: toDate }),
      parsed, tenantId, tenantBranding,
    };
  }

  app.get("/api/commercial-results", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.VENDEDOR, UserRole.VENTAS_LOGISTICA), async (req, res) => {
    try {
      const { results } = await loadCommercialResults(req);
      const { items: _items, closures: _closures, ...dashboardResults } = results;
      res.json(dashboardResults);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Filtros inválidos", details: error.flatten() });
      if (error instanceof Error && error.message === "SELLER_FORBIDDEN") return res.status(403).json({ error: "No puedes consultar resultados de otro vendedor" });
      if (error instanceof Error && error.message === "INVALID_SELLER") return res.status(400).json({ error: "Vendedor inválido para este tenant" });
      if (error instanceof Error && error.message === "TENANT_REQUIRED") return res.status(403).json({ error: "Tenant context required" });
      if (error instanceof Error && error.message === "RANGE_TOO_LARGE") return res.status(400).json({ error: "El periodo máximo permitido es de 366 días" });
      if (error instanceof Error && error.message === "TOO_MANY_RESULTS") return res.status(413).json({ error: "El reporte contiene demasiados registros; selecciona un periodo menor" });
      console.error("Error fetching commercial results:", error);
      res.status(500).json({ error: "Error al consultar resultados comerciales" });
    }
  });

  app.get("/api/commercial-results/export/:format", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.VENDEDOR, UserRole.VENTAS_LOGISTICA), async (req, res) => {
    try {
      if (req.params.format !== "pdf" && req.params.format !== "xlsx") return res.status(404).json({ error: "Formato no disponible" });
      const { results, parsed, tenantBranding } = await loadCommercialResults(req);
      const report = await import("./commercial-results");
      const reportTimezone = report.resolveCommercialTimezone(tenantBranding?.timezone, tenantBranding?.locale);
      if (req.params.format === "pdf" && results.items.length > 2_000) {
        return res.status(413).json({ error: "El PDF contiene demasiados registros; selecciona un periodo menor o descarga Excel" });
      }
      const english = tenantBranding?.locale?.toLowerCase().startsWith("en") ?? false;
      const meetingTypeLabel = parsed.meetingType === "visita"
        ? (english ? "Visit" : "Visita")
        : parsed.meetingType === "llamada"
          ? (english ? "Call" : "Llamada")
          : parsed.meetingType === "videollamada"
            ? (english ? "Video call" : "Videollamada")
            : null;
      const selectedCustomer = parsed.customerId
        ? results.byCustomer.find(row => row.id === parsed.customerId)?.name
          ?? results.closures.find(row => row.customer.id === parsed.customerId)?.customer.name
        : null;
      const selectedSeller = parsed.sellerId
        ? results.bySeller.find(row => row.id === parsed.sellerId)?.name
          ?? results.comparison.bySeller.find(row => row.id === parsed.sellerId)?.name
        : null;
      const filters = [
        parsed.from ? `${english ? "From" : "Desde"} ${parsed.from.slice(0, 10)}` : null,
        parsed.to ? `${english ? "To" : "Hasta"} ${parsed.to.slice(0, 10)}` : null,
        parsed.audience === "prospects"
          ? (english ? "Prospects only" : "Solo prospectos")
          : parsed.audience === "customers"
            ? (english ? "Customers only" : "Solo clientes")
            : (english ? "All contacts" : "Todos los contactos"),
        parsed.customerId ? `${english ? "Customer" : "Cliente"}: ${selectedCustomer || (english ? "Selected" : "Seleccionado")}` : null,
        parsed.sellerId ? `${english ? "Seller" : "Vendedor"}: ${selectedSeller || (english ? "Selected" : "Seleccionado")}` : null,
        meetingTypeLabel ? `${english ? "Type" : "Tipo"}: ${meetingTypeLabel}` : null,
      ].filter(Boolean).join(" · ");
      const context = {
        companyName: tenantBranding?.name || "Nexxo",
        filtersLabel: filters,
        tenantBranding: tenantBranding ? { ...tenantBranding, timezone: reportTimezone } : tenantBranding,
      };

      if (req.params.format === "pdf") {
        const stream = await report.generateCommercialResultsPdf(results, context);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="resultados-comerciales-${Date.now()}.pdf"`);
        return stream.pipe(res);
      }
      const buffer = await report.generateCommercialResultsExcel(results, context);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="resultados-comerciales-${Date.now()}.xlsx"`);
      res.send(buffer);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Filtros inválidos", details: error.flatten() });
      if (error instanceof Error && error.message === "SELLER_FORBIDDEN") return res.status(403).json({ error: "No puedes consultar resultados de otro vendedor" });
      if (error instanceof Error && error.message === "INVALID_SELLER") return res.status(400).json({ error: "Vendedor inválido para este tenant" });
      if (error instanceof Error && error.message === "RANGE_TOO_LARGE") return res.status(400).json({ error: "El periodo máximo permitido es de 366 días" });
      if (error instanceof Error && error.message === "TOO_MANY_RESULTS") return res.status(413).json({ error: "El reporte contiene demasiados registros; selecciona un periodo menor" });
      console.error("Error exporting commercial results:", error);
      res.status(500).json({ error: "Error al generar el reporte" });
    }
  });

  const prospectOpportunitiesExportSchema = z.object({
    title: z.string().min(1).max(100),
    period: z.string().max(100),
    filters: z.array(z.string().max(200)).max(10),
    summary: z.array(z.object({
      label: z.string().max(100),
      value: z.string().max(200),
    })).max(8),
    headers: z.array(z.string().min(1).max(80)).min(1).max(12),
    rows: z.array(z.array(z.string().max(1000)).max(12)).max(5_000),
  }).refine(payload => payload.rows.every(row => row.length === payload.headers.length), {
    message: "Las filas no coinciden con las columnas del reporte",
  });

  app.post("/api/prospect-opportunities/export/:format", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.VENDEDOR, UserRole.VENTAS_LOGISTICA), async (req, res) => {
    try {
      if (req.params.format !== "pdf" && req.params.format !== "xlsx") {
        return res.status(404).json({ error: "Formato no disponible" });
      }
      const payload = prospectOpportunitiesExportSchema.parse(req.body);
      if (req.params.format === "pdf" && payload.rows.length > 2_000) {
        return res.status(413).json({ error: "El PDF contiene demasiados registros; aplica filtros o descarga Excel" });
      }
      const report = await import("./prospect-opportunities-export");
      if (req.params.format === "pdf") {
        const buffer = await report.generateProspectOpportunitiesPdf(payload);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="prospectos-oportunidades-${Date.now()}.pdf"`);
        return res.send(buffer);
      }
      const buffer = await report.generateProspectOpportunitiesExcel(payload);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="prospectos-oportunidades-${Date.now()}.xlsx"`);
      return res.send(buffer);
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Datos del reporte inválidos", details: error.flatten() });
      console.error("Error exporting prospect and opportunity report:", error);
      return res.status(500).json({ error: "Error al generar el reporte" });
    }
  });

  app.get("/api/checkins", isAuthenticated, async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId && !req.user!.isSuperAdmin) {
        return res.status(403).json({ error: "Tenant context required" });
      }
      const conditions = [];
      if (tenantId) conditions.push(eq(checkins.tenantId, tenantId));
      if (req.user!.role === UserRole.VENDEDOR) {
        conditions.push(or(
          eq(checkins.salesPersonId, req.user!.id),
          and(isNull(checkins.salesPersonId), eq(checkins.userId, req.user!.id)),
        )!);
      }

      const allCheckins = await db.query.checkins.findMany({
        where: conditions.length ? and(...conditions) : undefined,
        orderBy: [desc(checkins.checkinAt)],
        with: {
          customer: true,
          user: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          salesPerson: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
        },
      });
      res.json(allCheckins);
    } catch (error) {
      console.error("Error fetching checkins:", error);
      res.status(500).json({ error: "Error fetching checkins" });
    }
  });

  app.get("/api/checkins/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const checkin = await db.query.checkins.findFirst({
        where: eq(checkins.id, id),
        with: {
          customer: true,
          user: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          salesPerson: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
        },
      });

      if (!assertTenantScope(req, res, checkin, { notFoundMessage: "Check-in not found" })) return;
      if (!canAccessAssignedRecord(req, checkin)) {
        return res.status(404).json({ error: "Check-in not found" });
      }

      const updates = await db.query.checkinUpdates.findMany({
        where: eq(checkinUpdates.checkinId, id),
        orderBy: [desc(checkinUpdates.createdAt)],
        with: {
          user: { columns: { id: true, fullName: true, username: true } },
        },
      });
      res.json({ ...checkin, updates });
    } catch (error) {
      console.error("Error fetching check-in:", error);
      res.status(500).json({ error: "Error fetching check-in" });
    }
  });

  app.post("/api/checkins", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);

      // Sanitize: empty strings for decimal columns must become undefined, not ""
      const body = {
        ...req.body,
        userId: req.user!.id,
        salesPersonId: req.body.salesPersonId || req.user!.id,
        checkoutAt: null,
        followUpStatus: FollowUpStatus.OPEN,
        followUpOutcome: null,
        followUpClosedAt: null,
        followUpClosedById: null,
        followUpReason: null,
        latitude:  req.body.latitude  === "" ? undefined : req.body.latitude,
        longitude: req.body.longitude === "" ? undefined : req.body.longitude,
        locationAccuracyMeters: req.body.locationAccuracyMeters === "" ? undefined : req.body.locationAccuracyMeters,
      };

      const validated = insertCheckinSchema.parse(body);
      const hasCoordinates = validated.latitude != null && validated.longitude != null;
      const customer = await scopedStorage.getCustomer(validated.customerId);
      if (!customer) return res.status(400).json({ error: "Cliente inválido para este tenant" });
      validated.wasProspect = customer.isProspect;
      const seller = await getValidAssignedSeller(req, validated.salesPersonId);
      if (!seller) return res.status(400).json({ error: "Vendedor asignado inválido" });
      validated.salesPersonId = seller.id;

      // Validate that customerLocationId belongs to the specified customerId
      if (validated.customerLocationId) {
        const location = await scopedStorage.getCustomerLocation(validated.customerLocationId);
        if (!location) {
          return res.status(400).json({ error: "Customer location not found" });
        }
        if (location.customerId !== validated.customerId) {
          return res.status(400).json({ error: "Customer location does not belong to the specified customer" });
        }
      }

      const checkin = await scopedStorage.createCheckin({
        ...validated,
        locationCapturedAt: hasCoordinates ? new Date() : null,
      });
      const checkinWithCustomer = await db.query.checkins.findFirst({
        where: eq(checkins.id, checkin.id),
        with: {
          customer: true,
          user: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          salesPerson: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
        },
      });
      res.status(201).json(checkinWithCustomer || checkin);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error("Error creating checkin:", error);
      res.status(400).json({ error: "Error creating checkin", detail: message });
    }
  });

  app.post("/api/checkins/prospect", isAuthenticated, async (req, res) => {
    try {
      const inputSchema = z.object({
        prospect: z.object({
          name: z.string().trim().min(1, "El nombre es obligatorio"),
          contactName: z.string().trim().min(1, "El nombre del contacto es obligatorio"),
        }),
        checkin: insertCheckinSchema.omit({ customerId: true, wasProspect: true, customerLocationId: true }),
      });
      const input = inputSchema.parse(req.body);
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.status(400).json({ error: "Seleccione una empresa." });
      const seller = await getValidAssignedSeller(req, input.checkin.salesPersonId || req.user!.id);
      if (!seller) return res.status(400).json({ error: "Vendedor asignado inválido" });

      const checkinId = await db.transaction(async (tx) => {
        const [prospect] = await tx.insert(customers).values({
          tenantId,
          name: input.prospect.name,
          contactName: input.prospect.contactName,
          isProspect: true,
        }).returning({ id: customers.id });
        const [created] = await tx.insert(checkins).values({
          ...input.checkin,
          tenantId,
          userId: req.user!.id,
          customerId: prospect.id,
          salesPersonId: seller.id,
          wasProspect: true,
          checkoutAt: null,
          followUpStatus: FollowUpStatus.OPEN,
          followUpOutcome: null,
          followUpClosedAt: null,
          followUpClosedById: null,
          followUpReason: null,
          latitude: input.checkin.latitude === "" ? null : input.checkin.latitude,
          longitude: input.checkin.longitude === "" ? null : input.checkin.longitude,
          locationCapturedAt: input.checkin.latitude != null && input.checkin.longitude != null ? new Date() : null,
        }).returning({ id: checkins.id });
        return created.id;
      });

      const result = await db.query.checkins.findFirst({
        where: eq(checkins.id, checkinId),
        with: {
          customer: true,
          user: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          salesPerson: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
        },
      });
      res.status(201).json(result);
    } catch (error) {
      console.error("Error creating prospect check-in:", error);
      res.status(400).json({
        error: error instanceof z.ZodError
          ? error.issues[0]?.message
          : "Error al registrar prospecto y check-in",
      });
    }
  });

  // Update check-in (only allowed for in-progress check-ins, by owner or admin)
  app.patch("/api/checkins/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const user = req.user!;

      // Validate request body with Zod schema
      const updateCheckinSchema = z.object({
        meetingType: z.enum([MeetingType.LLAMADA, MeetingType.VISITA, MeetingType.VIDEOLLAMADA]).optional(),
        checkoutNotes: z.string().optional(),
        internalNotes: z.string().optional(),
        salesPersonId: z.string().optional(),
      }).refine(d => d.meetingType !== undefined || d.checkoutNotes !== undefined || d.internalNotes !== undefined || d.salesPersonId !== undefined, {
        message: "Se requiere al menos un campo para actualizar",
      });

      const validationResult = updateCheckinSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({ error: "Datos inválidos", details: validationResult.error.flatten() });
      }

      const { meetingType, checkoutNotes, internalNotes, salesPersonId } = validationResult.data;

      // Fetch the existing check-in
      const existingCheckin = await db.query.checkins.findFirst({
        where: eq(checkins.id, id),
      });

      if (!assertTenantScope(req, res, existingCheckin, { notFoundMessage: "Check-in no encontrado" })) return;

      // Check ownership or admin role
      const isAdmin = user.role === UserRole.ADMIN;
      if (!isAdmin && !canAccessAssignedRecord(req, existingCheckin)) {
        return res.status(403).json({ error: "No tienes permiso para editar este check-in" });
      }

      // Follow-up notes remain editable until the commercial follow-up is explicitly closed.
      if (existingCheckin.followUpStatus !== FollowUpStatus.OPEN) {
        return res.status(400).json({ error: "No se pueden editar las notas de un seguimiento cerrado" });
      }

      // Build update payload (only fields present in request)
      const updatePayload: Record<string, unknown> = {};
      if (meetingType !== undefined) updatePayload.meetingType = meetingType;
      if (checkoutNotes !== undefined) updatePayload.checkoutNotes = checkoutNotes;
      if (internalNotes !== undefined) updatePayload.internalNotes = internalNotes;
      if (salesPersonId !== undefined) {
        const seller = await getValidAssignedSeller(req, salesPersonId);
        if (!seller) return res.status(400).json({ error: "Vendedor asignado inválido" });
        updatePayload.salesPersonId = seller.id;
      }

      // Update the check-in
      const [updated] = await db
        .update(checkins)
        .set(updatePayload)
        .where(eq(checkins.id, id))
        .returning();

      res.json(updated);
    } catch (error) {
      console.error("Error updating check-in:", error);
      res.status(500).json({ error: "Error al actualizar el check-in" });
    }
  });

  // Delete a check-in (admin only)
  app.delete("/api/checkins/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const user = req.user!;

      if (user.role !== UserRole.ADMIN) {
        return res.status(403).json({ error: "Solo administradores pueden eliminar check-ins" });
      }

      const scopedStorage = createTenantScopedStorage(req);
      const checkin = await scopedStorage.getCheckin(id);
      if (!checkin) {
        return res.status(404).json({ error: "Check-in no encontrado" });
      }

      // Nullify FK on scheduled_visits (nullable FK, not CASCADE)
      await db.execute(sql`UPDATE scheduled_visits SET checkin_id = NULL WHERE checkin_id = ${id}`);
      // Delete associated pending_uploads first
      await db.execute(sql`DELETE FROM pending_uploads WHERE checkin_id = ${id}`);
      await db.delete(checkins).where(eq(checkins.id, id));

      res.status(200).json({ success: true });
    } catch (error) {
      console.error("Error deleting check-in:", error);
      res.status(500).json({ error: "Error al eliminar el check-in" });
    }
  });

  // Scheduled visits endpoints
  app.get("/api/scheduled-visits", isAuthenticated, async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId && !req.user!.isSuperAdmin) {
        return res.status(403).json({ error: "Tenant context required" });
      }
      const conditions = [];
      if (tenantId) conditions.push(eq(scheduledVisits.tenantId, tenantId));
      if (req.user!.role === UserRole.VENDEDOR) {
        conditions.push(or(
          eq(scheduledVisits.salesPersonId, req.user!.id),
          and(isNull(scheduledVisits.salesPersonId), eq(scheduledVisits.userId, req.user!.id)),
        )!);
      }
      const allVisits = await db.query.scheduledVisits.findMany({
        where: conditions.length ? and(...conditions) : undefined,
        with: {
          customer: true,
          user: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          salesPerson: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          customerLocation: true,
        },
        orderBy: (visit, { desc }) => [desc(visit.scheduledDate)],
      });
      res.json(allVisits);
    } catch (error) {
      console.error("Error fetching scheduled visits:", error);
      res.status(500).json({ error: "Error fetching scheduled visits" });
    }
  });

  app.get("/api/scheduled-visits/today", isAuthenticated, async (req, res) => {
    try {
      const userId = req.user!.id;
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId && !req.user!.isSuperAdmin) {
        return res.status(403).json({ error: "Tenant context required" });
      }
      // Prefer the browser's local-day boundaries. The server may run in UTC,
      // which otherwise moves Monterrey evening visits into the following day.
      const range = z.object({
        start: z.coerce.date().optional(),
        end: z.coerce.date().optional(),
      }).parse(req.query);
      const now = new Date();
      const startOfDay = range.start ?? new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const endOfDay = range.end ?? new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      if (endOfDay <= startOfDay) {
        return res.status(400).json({ error: "Rango de fecha inválido" });
      }

      const conditions = [
          eq(scheduledVisits.status, ScheduledVisitStatus.SCHEDULED),
          gte(scheduledVisits.scheduledDate, startOfDay),
          lt(scheduledVisits.scheduledDate, endOfDay),
      ];
      if (tenantId) conditions.push(eq(scheduledVisits.tenantId, tenantId));
      if (req.user!.role === UserRole.VENDEDOR) {
        conditions.push(or(
          eq(scheduledVisits.salesPersonId, userId),
          and(isNull(scheduledVisits.salesPersonId), eq(scheduledVisits.userId, userId)),
        )!);
      }

      const todayVisits = await db.query.scheduledVisits.findMany({
        where: and(...conditions),
        with: {
          customer: true,
          customerLocation: true,
          salesPerson: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
        },
        orderBy: (scheduledVisits, { asc }) => [asc(scheduledVisits.scheduledDate)],
      });
      res.json(todayVisits);
    } catch (error) {
      console.error("Error fetching today's visits:", error);
      res.status(500).json({ error: "Error fetching today's visits" });
    }
  });

  app.get("/api/scheduled-visits/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const visit = await db.query.scheduledVisits.findFirst({
        where: eq(scheduledVisits.id, id),
        with: {
          customer: true,
          user: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          salesPerson: { columns: { id: true, fullName: true, username: true, email: true, role: true } },
          customerLocation: true,
        },
      });

      // Tenant isolation: never expose a visit from another tenant, even by direct ID.
      if (!assertTenantScope(req, res, visit, { notFoundMessage: "Scheduled visit not found" })) {
        return;
      }
      if (!canAccessAssignedRecord(req, visit)) {
        return res.status(404).json({ error: "Scheduled visit not found" });
      }

      res.json(visit);
    } catch (error) {
      console.error("Error fetching scheduled visit:", error);
      res.status(500).json({ error: "Error fetching scheduled visit" });
    }
  });

  app.post("/api/scheduled-visits", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const tenantId = scopedStorage.getTenantId();
      
      if (!tenantId) {
        return res.status(400).json({ error: "Tenant context required" });
      }
      
      // Validate without tenantId (it's omitted from schema)
      const validated = insertScheduledVisitSchema.parse({
        ...req.body,
        userId: req.user!.id, // Set userId from authenticated user
        salesPersonId: req.body.salesPersonId || req.user!.id,
      });
      const customer = await scopedStorage.getCustomer(validated.customerId);
      if (!customer) return res.status(400).json({ error: "Cliente inválido para este tenant" });
      const seller = await getValidAssignedSeller(req, validated.salesPersonId);
      if (!seller) return res.status(400).json({ error: "Vendedor asignado inválido" });
      validated.salesPersonId = seller.id;

      // customerLocationId is optional - only validate if provided
      if (validated.customerLocationId) {
        const location = await scopedStorage.getCustomerLocation(validated.customerLocationId);
        if (!location) {
          return res.status(400).json({ error: "Customer location not found" });
        }
        if (location.customerId !== validated.customerId) {
          return res.status(400).json({ error: "Customer location does not belong to the specified customer" });
        }
      }

      if (validated.reminderMinutes > 0) {
        const reminderSeller = await db.query.users.findFirst({
          where: eq(users.id, seller.id),
          columns: { email: true },
        });
        if (!reminderSeller?.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reminderSeller.email)) {
          return res.status(400).json({ error: "Agrega un correo válido a tu usuario para activar recordatorios" });
        }
      }

      // Insert with tenantId added separately
      const [visit] = await db.insert(scheduledVisits).values({
        ...validated,
        tenantId,
      } as typeof scheduledVisits.$inferInsert).returning();
      res.status(201).json(visit);
    } catch (error) {
      console.error("Error creating scheduled visit:", error);
      res.status(400).json({ error: "Error creating scheduled visit" });
    }
  });

  app.patch("/api/scheduled-visits/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user!.id;

      // Check if visit exists and user owns it
      const visit = await db.query.scheduledVisits.findFirst({
        where: eq(scheduledVisits.id, id),
      });

      // Tenant isolation: never mutate a visit from another tenant, even by direct ID.
      if (!assertTenantScope(req, res, visit, { notFoundMessage: "Scheduled visit not found" })) {
        return;
      }

      // Only owner or admin can update
      if (!canAccessAssignedRecord(req, visit)) {
        return res.status(403).json({ error: "Not authorized to update this visit" });
      }

      const validated = updateScheduledVisitSchema.parse(req.body);
      if (validated.salesPersonId !== undefined) {
        const seller = await getValidAssignedSeller(req, validated.salesPersonId);
        if (!seller) return res.status(400).json({ error: "Vendedor asignado inválido" });
        validated.salesPersonId = seller.id;
      }
      if (validated.reminderMinutes && validated.reminderMinutes > 0) {
        const seller = await db.query.users.findFirst({
          where: eq(users.id, validated.salesPersonId || visit.salesPersonId || visit.userId),
          columns: { email: true },
        });
        if (!seller?.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(seller.email)) {
          return res.status(400).json({ error: "El vendedor asignado no tiene un correo válido para recibir recordatorios" });
        }
      }
      const reminderChanged =
        Object.prototype.hasOwnProperty.call(req.body, "scheduledDate") ||
        Object.prototype.hasOwnProperty.call(req.body, "reminderMinutes") ||
        Object.prototype.hasOwnProperty.call(req.body, "salesPersonId");
      const [updatedVisit] = await db
        .update(scheduledVisits)
        .set({
          ...validated,
          ...(reminderChanged ? { reminderSentAt: null } : {}),
          updatedAt: new Date(),
        })
        .where(eq(scheduledVisits.id, id))
        .returning();

      res.json(updatedVisit);
    } catch (error) {
      console.error("Error updating scheduled visit:", error);
      res.status(400).json({ error: "Error updating scheduled visit" });
    }
  });

  app.delete("/api/scheduled-visits/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user!.id;

      // Check if visit exists and user owns it
      const visit = await db.query.scheduledVisits.findFirst({
        where: eq(scheduledVisits.id, id),
      });

      // Tenant isolation: never mutate a visit from another tenant, even by direct ID.
      if (!assertTenantScope(req, res, visit, { notFoundMessage: "Scheduled visit not found" })) {
        return;
      }

      // Only owner or admin can delete
      if (!canAccessAssignedRecord(req, visit)) {
        return res.status(403).json({ error: "Not authorized to delete this visit" });
      }

      // Mark as cancelled instead of deleting
      await db
        .update(scheduledVisits)
        .set({ status: ScheduledVisitStatus.CANCELLED, updatedAt: new Date() })
        .where(eq(scheduledVisits.id, id));

      res.status(204).send();
    } catch (error) {
      console.error("Error cancelling scheduled visit:", error);
      res.status(500).json({ error: "Error cancelling scheduled visit" });
    }
  });

  app.post("/api/scheduled-visits/:id/convert", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user!.id;

      // Validate GPS coordinates are provided (allow 0 values)
      if (req.body.latitude == null || req.body.longitude == null) {
        return res.status(400).json({ error: "GPS coordinates are required to start check-in" });
      }

      // Get scheduled visit
      const visit = await db.query.scheduledVisits.findFirst({
        where: eq(scheduledVisits.id, id),
      });

      // Tenant isolation: never convert a visit from another tenant, even by direct ID.
      if (!assertTenantScope(req, res, visit, { notFoundMessage: "Scheduled visit not found" })) {
        return;
      }

      // Only the assigned seller (or an administrator) can convert.
      if (!canAccessAssignedRecord(req, visit)) {
        return res.status(403).json({ error: "Not authorized to convert this visit" });
      }

      if (visit.status !== ScheduledVisitStatus.SCHEDULED) {
        return res.status(400).json({ error: "Visit already completed or cancelled" });
      }

      // Create checkin from scheduled visit with GPS coordinates
      const checkinData: InsertCheckin = {
        userId: visit.userId,
        salesPersonId: visit.salesPersonId || visit.userId,
        customerId: visit.customerId,
        customerLocationId: visit.customerLocationId,
        wasProspect: (await createTenantScopedStorage(req).getCustomer(visit.customerId))?.isProspect ?? false,
        latitude: req.body.latitude,
        longitude: req.body.longitude,
        locationAccuracyMeters: req.body.locationAccuracyMeters == null ? null : String(req.body.locationAccuracyMeters),
        locationCapturedAt: new Date(),
        topics: visit.topics || [],
        notes: visit.notes || "",
        photos: [],
      };

      const scopedStorage = createTenantScopedStorage(req);
      const checkin = await scopedStorage.createCheckin(checkinData);

      // Update scheduled visit to completed
      await db
        .update(scheduledVisits)
        .set({ 
          status: ScheduledVisitStatus.COMPLETED, 
          checkinId: checkin.id,
          updatedAt: new Date() 
        })
        .where(eq(scheduledVisits.id, id));

      res.status(201).json(checkin);
    } catch (error) {
      console.error("Error converting scheduled visit to checkin:", error);
      res.status(400).json({ error: "Error converting scheduled visit" });
    }
  });

  // Product Categories endpoints
  app.get("/api/product-categories", isAuthenticated, async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      let categories;
      
      if (tenantId) {
        categories = await db.select().from(productCategories)
          .where(eq(productCategories.tenantId, tenantId))
          .orderBy(productCategories.name);
      } else {
        categories = await storage.getAllProductCategories();
      }
      
      res.json(categories);
    } catch (error) {
      console.error("Error fetching product categories:", error);
      res.status(500).json({ error: "Error fetching product categories" });
    }
  });

  app.post("/api/product-categories", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const tenantId = scopedStorage.getTenantId();
      
      if (!tenantId) {
        return res.status(400).json({ error: "Tenant context required" });
      }
      
      const validated = insertProductCategorySchema.parse(req.body);
      const categoryData = { ...validated, tenantId };
      const category = await scopedStorage.createProductCategory(categoryData);
      res.status(201).json(category);
    } catch (error) {
      console.error("Error creating product category:", error);
      res.status(400).json({ error: "Error creating product category" });
    }
  });

  app.patch("/api/product-categories/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const category = await scopedStorage.updateProductCategory(id, req.body);
      if (!category) {
        return res.status(404).json({ error: "Category not found" });
      }
      res.json(category);
    } catch (error) {
      console.error("Error updating product category:", error);
      res.status(500).json({ error: "Error updating product category" });
    }
  });

  // Products endpoints
  app.get("/api/products", isAuthenticated, async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      const q = typeof req.query.q === "string" ? req.query.q.trim().slice(0, 100) : "";
      const categoryId = typeof req.query.categoryId === "string" ? req.query.categoryId : "";
      const requestedIds = typeof req.query.ids === "string"
        ? req.query.ids.split(",").filter(id => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 200)
        : [];
      const requestedLimit = Number(req.query.limit);
      const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), 500)
        : undefined;
      const activeCategoryIds = db
        .select({ id: productCategories.id })
        .from(productCategories)
        .where(and(
          eq(productCategories.tenantId, tenantId),
          eq(productCategories.active, true),
        ));
      const productConditions = requestedIds.length
        ? [
            eq(products.tenantId, tenantId),
            inArray(products.id, requestedIds),
          ]
        : [
            eq(products.tenantId, tenantId),
            eq(products.active, true),
            categoryId
              ? and(eq(products.categoryId, categoryId), inArray(products.categoryId, activeCategoryIds))
              : or(isNull(products.categoryId), inArray(products.categoryId, activeCategoryIds)),
            q
              ? or(
                  ilike(products.code, `%${q}%`),
                  ilike(products.name, `%${q}%`),
                  ilike(products.brand, `%${q}%`),
                )
              : undefined,
          ];
      
      // Show only active products (from list 42)
      // Order by: products with price first, then products without price
      let productsData = await db.query.products.findMany({
        where: and(...productConditions),
        with: {
          category: true,
        },
        orderBy: (products, { desc, asc }) => [desc(products.listPrice), asc(products.name)],
        limit: requestedIds.length ? undefined : limit,
      });

      res.json(productsData);
    } catch (error) {
      console.error("Error fetching products:", error);
      res.status(500).json({ error: "Error fetching products" });
    }
  });

  app.get("/api/products/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const product = await db.query.products.findFirst({
        where: eq(products.id, id),
        with: {
          category: true,
          customerPrices: true,
        },
      });
      
      // Tenant isolation: never expose a product from another tenant, even by direct ID.
      if (!assertTenantScope(req, res, product, { notFoundMessage: "Product not found" })) {
        return;
      }
      
      res.json(product);
    } catch (error) {
      console.error("Error fetching product:", error);
      res.status(500).json({ error: "Error fetching product" });
    }
  });

  app.post("/api/products", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const validated = insertProductSchema.parse(req.body);
      
      // Check if code already exists
      const existing = await scopedStorage.getProductByCode(validated.code);
      if (existing) {
        return res.status(400).json({ error: "El código del producto ya existe" });
      }

      // Validate category exists if provided
      if (validated.categoryId) {
        const category = await scopedStorage.getProductCategory(validated.categoryId);
        if (!category) {
          return res.status(400).json({ error: "La categoría seleccionada no existe. Por favor, crea la categoría primero." });
        }
      }
      
      const product = await scopedStorage.createProduct(validated);
      res.status(201).json(product);
    } catch (error: any) {
      console.error("Error creating product:", error);
      if (error.name === 'ZodError') {
        return res.status(400).json({ error: "Datos inválidos: " + error.errors?.map((e: any) => e.message).join(', ') });
      }
      res.status(400).json({ error: error.message || "Error al crear producto" });
    }
  });

  app.post("/api/products/image-upload", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.status(400).json({ error: "No hay un tenant seleccionado" });
      const contentType = (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const contentLength = Number(req.headers["content-length"] || 0);
      if (contentLength > MAX_PRODUCT_IMAGE_BYTES) {
        return res.status(413).json({ error: "La imagen no puede superar 5 MB" });
      }
      if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(contentType)) {
        return res.status(400).json({ error: "Selecciona una imagen JPG, PNG, WEBP o GIF" });
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const buffer = Buffer.from(chunk);
        size += buffer.length;
        if (size > MAX_PRODUCT_IMAGE_BYTES) {
          return res.status(413).json({ error: "La imagen no puede superar 5 MB" });
        }
        chunks.push(buffer);
      }
      const imageBuffer = Buffer.concat(chunks);
      const extension = getProductImageExtension(imageBuffer, contentType);
      if (!extension) return res.status(400).json({ error: "El archivo no es una imagen válida" });

      const filename = `${randomUUID()}.${extension}`;
      const imageUrl = `/api/product-images/${tenantId}/${filename}`;
      if (useProductImageLocalStorage()) {
        await localStorageService.uploadProductImage(imageBuffer, tenantId, filename);
      } else {
        await new ObjectStorageService().uploadProductImage(
          imageBuffer, tenantId, filename, contentType, req.user!.id,
        );
      }
      return res.status(201).json({ imageUrl });
    } catch (error) {
      console.error("Error uploading product image:", error);
      return res.status(500).json({ error: "No se pudo guardar la imagen del producto" });
    }
  });

  app.get("/api/product-images/:tenantId/:filename", isAuthenticated, async (req, res) => {
    try {
      const { tenantId, filename } = req.params;
      const filenamePattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(jpg|png|webp|gif)$/i;
      const effectiveTenantId = getEffectiveTenantId(req);
      if (!filenamePattern.test(filename) || (effectiveTenantId && effectiveTenantId !== tenantId) ||
          (!effectiveTenantId && !req.user!.isSuperAdmin)) {
        return res.sendStatus(404);
      }
      const imageUrl = `/api/product-images/${tenantId}/${filename}`;
      const product = await db.query.products.findFirst({
        where: and(eq(products.tenantId, tenantId), eq(products.imageUrl, imageUrl)),
        columns: { id: true },
      });
      if (!product) return res.sendStatus(404);

      if (useProductImageLocalStorage()) {
        const found = await localStorageService.streamFile(`product-images/${tenantId}/${filename}`, res);
        if (!found) return res.sendStatus(404);
        return;
      }
      const objectStorageService = new ObjectStorageService();
      const image = await objectStorageService.getObjectEntityFile(`product-images/${tenantId}/${filename}`);
      return await objectStorageService.downloadObject(image, res);
    } catch (error) {
      if (error instanceof ObjectNotFoundError) return res.sendStatus(404);
      console.error("Error serving product image:", error);
      return res.sendStatus(500);
    }
  });

  app.patch("/api/products/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const validated = updateProductSchema.parse(req.body);
      
      // Check if code already exists for another product
      if (validated.code) {
        const existing = await scopedStorage.getProductByCode(validated.code);
        if (existing && existing.id !== id) {
          return res.status(400).json({ error: "Product code already exists" });
        }
      }
      
      const product = await scopedStorage.updateProduct(id, validated);
      if (!product) {
        return res.status(404).json({ error: "Product not found" });
      }
      
      res.json(product);
    } catch (error) {
      console.error("Error updating product:", error);
      res.status(500).json({ error: "Error updating product" });
    }
  });

  // Bulk-apply max discount to products (global or by category)
  app.post("/api/products/bulk-discount", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      const { discount, categoryId } = z.object({
        discount: z.number().min(0).max(100),
        categoryId: z.string().optional(),
      }).parse(req.body);

      const discountStr = discount.toFixed(2);

      // Build where clause
      const conditions = [eq(products.tenantId, tenantId)];
      if (categoryId) {
        conditions.push(eq(products.categoryId, categoryId));
      }

      // Update products
      const updatedProducts = await db
        .update(products)
        .set({ maxDiscount: discountStr })
        .where(and(...conditions))
        .returning({ id: products.id });

      // If scoped to a category, also update that category's maxDiscount
      if (categoryId) {
        await db
          .update(productCategories)
          .set({ maxDiscount: discountStr } as any)
          .where(and(eq(productCategories.id, categoryId), eq(productCategories.tenantId, tenantId)));
      }

      res.json({ updated: updatedProducts.length, discount: discountStr });
    } catch (error) {
      console.error("Error applying bulk discount:", error);
      res.status(500).json({ error: "Error applying bulk discount" });
    }
  });

  // Set max discount at category level only (without touching products)
  app.post("/api/product-categories/bulk-discount", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      const rows = z.array(z.object({
        categoryId: z.string(),
        discount: z.number().min(0).max(100),
      })).parse(req.body);

      for (const row of rows) {
        await db
          .update(productCategories)
          .set({ maxDiscount: row.discount.toFixed(2) } as any)
          .where(and(eq(productCategories.id, row.categoryId), eq(productCategories.tenantId, tenantId)));
      }

      res.json({ updated: rows.length });
    } catch (error) {
      console.error("Error applying category discounts:", error);
      res.status(500).json({ error: "Error applying category discounts" });
    }
  });

  // Customer Product Prices endpoints
  app.get("/api/customers/:customerId/product-prices", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { customerId } = req.params;
      const prices = await scopedStorage.getCustomerProductPrices(customerId);
      res.json(prices);
    } catch (error) {
      console.error("Error fetching customer product prices:", error);
      res.status(500).json({ error: "Error fetching customer product prices" });
    }
  });

  app.post("/api/customer-product-prices", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const validated = insertCustomerProductPriceSchema.parse(req.body);
      const price = await scopedStorage.createCustomerProductPrice(validated);
      res.status(201).json(price);
    } catch (error) {
      console.error("Error creating customer product price:", error);
      res.status(400).json({ error: "Error creating customer product price" });
    }
  });

  // Quotations endpoints
  app.get("/api/quotations", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const allQuotations = await scopedStorage.getAllQuotations();
      res.json(allQuotations);
    } catch (error) {
      console.error("Error fetching quotations:", error);
      res.status(500).json({ error: "Error fetching quotations" });
    }
  });

  app.post("/api/quotations", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { items, ...quotationData } = req.body;
      const isEnglishTenant = req.tenant?.locale?.toLowerCase().startsWith("en") ?? false;
      const manualTaxRate = isEnglishTenant
        ? validateManualTaxRate(quotationData.taxRate ?? 0)
        : null;
      if (isEnglishTenant) {
        quotationData.currency ??= "USD";
        quotationData.taxRate = String(manualTaxRate);
        quotationData.requiresPallet ??= true;
      }
      
      // Convert validUntil from string to Date if present
      if (quotationData.validUntil && typeof quotationData.validUntil === 'string') {
        quotationData.validUntil = new Date(quotationData.validUntil);
      }
      
      // Quotations always start as DRAFT - they go through the approval workflow:
      // 1. If shippingHandledByJoper: Admin approves shipping first
      // 2. Then sent to customer for approval
      // 3. When customer approves, credit authorization is created
      const validated = insertQuotationSchema.parse({
        ...quotationData,
        userId: req.user!.id,
        status: QuotationStatus.DRAFT,
      });

      const quotation = await scopedStorage.createQuotation(validated);

      // Create quotation items if provided
      if (items && Array.isArray(items)) {
        for (const item of items) {
          const validatedItem = insertQuotationItemSchema.parse({
            ...item,
            quotationId: quotation.id,
            ...(isEnglishTenant ? {
              taxRate: String(manualTaxRate),
            } : {}),
          });
          await scopedStorage.createQuotationItem(validatedItem);
        }
        if (isEnglishTenant) {
          const createdItems = await db.query.quotationItems.findMany({ where: eq(quotationItems.quotationId, quotation.id) });
          const allocation = allocateManualTaxToLines(
            createdItems.map((item) => Number(item.subtotal || 0)),
            manualTaxRate!,
            Number(quotation.globalDiscount || 0),
          );
          await Promise.all(createdItems.map((item, index) => db.update(quotationItems).set({
            taxRate: String(manualTaxRate),
            taxAmount: allocation.lines[index].taxAmount.toFixed(2),
            total: allocation.lines[index].total.toFixed(2),
          }).where(eq(quotationItems.id, item.id))));
          const totals = calculateQuotationTotals({
            subtotal: allocation.totals.subtotal,
            globalDiscount: Number(quotation.globalDiscount || 0),
            manualTaxRate,
            shippingCost: Number(quotation.shippingCost || 0),
          });
          await db.update(quotations).set({
            subtotal: totals.subtotal.toFixed(2),
            tax: totals.tax.toFixed(2),
            total: totals.total.toFixed(2),
          }).where(eq(quotations.id, quotation.id));
        }
      }

      // Notify admin users if shipping is handled by Joper (fire-and-forget)
      if (validated.shippingHandledByJoper && quotation.tenantId) {
        (async () => {
          try {
            console.log(`[ShippingEmail] Quotation ${quotation.folio} requires shipping approval — looking for admins in tenant ${quotation.tenantId}`);

            // Find all admin users for this tenant
            const adminUsers = await getTenantEmailUsers(quotation.tenantId, [UserRole.ADMIN]);
            console.log(`[ShippingEmail] Found ${adminUsers.length} admin user(s):`, adminUsers.map(u => u.email));

            const adminEmails = adminUsers
              .filter((u) => u.email && u.email.includes("@"))
              .map((u) => ({ email: u.email!, name: u.fullName || u.username }));

            if (adminEmails.length === 0) {
              console.error(`[ShippingEmail] No admin users with email found for tenant ${quotation.tenantId} — skipping notification`);
              return;
            }

            const tenant = await db.query.tenants.findFirst({
              where: eq(tenants.id, quotation.tenantId),
            });
            const customer = await db.query.customers.findFirst({
              where: eq(customers.id, quotation.customerId),
            });

            const host = req.get("host") || "localhost:5000";
            const protocol = req.protocol || "https";
            const quotationUrl = `${protocol}://${host}/quotations`;

            // Generate a shipping approval token for one-click email approve/reject
            const crypto = await import("crypto");
            const shippingToken = crypto.randomBytes(32).toString("hex");
            await db.update(quotations)
              .set({ shippingApprovalToken: shippingToken })
              .where(eq(quotations.id, quotation.id));
            const approveUrl = `${protocol}://${host}/autorizar-envio/${shippingToken}`;
            const rejectUrl = `${protocol}://${host}/autorizar-envio/${shippingToken}`;

            const { sendShippingApprovalRequestEmail } = await import("./quotation-email-service");
            await sendShippingApprovalRequestEmail({
              adminEmails,
              quotationData: {
                folio: quotation.folio,
                customerName: customer?.name || quotation.customerId,
                vendedorName: req.user!.fullName || req.user!.username,
                total: parseFloat(quotation.total).toLocaleString("es-MX", { minimumFractionDigits: 2 }),
                currency: quotation.currency || "MXN",
                itemsCount: items?.length || 0,
                shippingMethod: (validated as any).shippingMethod || "truck",
              },
              quotationUrl,
              tenantName: tenant?.name || "Nexxo",
              approveUrl,
              rejectUrl,
            });
            console.log(`[ShippingEmail] Notification sent to: ${adminEmails.map(a => a.email).join(", ")}`);
          } catch (emailErr: any) {
            console.error("[ShippingEmail] Notification failed:", emailErr.message || emailErr);
          }
        })();
      }

      res.status(201).json(quotation);
    } catch (error) {
      console.error("Error creating quotation:", error);
      const msg = error instanceof Error ? error.message : String(error);
      res.status(400).json({ error: `Error creating quotation: ${msg}` });
    }
  });

  // Get single quotation with all details
  app.get("/api/quotations/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user!.id;
      const userRole = req.user!.role;

      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.id, id),
        with: { customer: true, user: true },
      });

      // Tenant + empresa isolation: never expose another tenant's/empresa's record by direct ID.
      if (!assertTenantScope(req, res, quotation, {
        notFoundMessage: "Quotation not found",
        forbiddenMessage: "No autorizado para acceder a esta cotización",
        checkEmpresa: true,
      })) {
        return;
      }

      // Authorization check: user must own the quotation or have authorized role
      // Vendedores can view all quotations for sales follow-up purposes
      const allowedRoles = [UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.VENTAS_LOGISTICA, UserRole.VENDEDOR];
      if (quotation.userId !== userId && !allowedRoles.includes(userRole as any)) {
        return res.status(403).json({ error: "No autorizado para acceder a esta cotización" });
      }

      // Get items
      const items = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, id),
        orderBy: (items, { asc }) => [asc(items.position)],
      });

      res.json({ ...quotation, items });
    } catch (error) {
      console.error("Error fetching quotation:", error);
      res.status(500).json({ error: "Error fetching quotation" });
    }
  });

  app.patch("/api/quotations/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user!.id;
      const userRole = req.user!.role;

      // Check quotation exists and user has permission
      const existingQuotation = await db.query.quotations.findFirst({
        where: eq(quotations.id, id),
      });

      // Tenant + empresa isolation: never mutate another tenant's/empresa's record by direct ID.
      if (!assertTenantScope(req, res, existingQuotation, {
        notFoundMessage: "Quotation not found",
        forbiddenMessage: "No autorizado para editar esta cotización",
        checkEmpresa: true,
      })) {
        return;
      }

      // Authorization check
      const allowedRoles = [UserRole.ADMIN, UserRole.VENTAS_LOGISTICA];
      if (existingQuotation.userId !== userId && !allowedRoles.includes(userRole as any)) {
        return res.status(403).json({ error: "No autorizado para editar esta cotización" });
      }

      // Allow editing DRAFT, SENT, and PENDING_APPROVAL quotations.
      // ADMIN and VENTAS_LOGISTICA can also edit quotations in any status (e.g. order-release adjustments).
      const EDITABLE_STATUSES = [QuotationStatus.DRAFT, QuotationStatus.SENT, QuotationStatus.PENDING_APPROVAL];
      const isPrivilegedRole = [UserRole.ADMIN, UserRole.VENTAS_LOGISTICA].includes(userRole as any);
      if (!EDITABLE_STATUSES.includes(existingQuotation.status as any) && !isPrivilegedRole) {
        return res.status(400).json({ error: "Solo se pueden editar cotizaciones en estado Borrador, Enviada o Pendiente de Aprobación" });
      }

      const { items, ...quotationData } = req.body;
      const tenantRecord = existingQuotation.tenantId
        ? await db.query.tenants.findFirst({ where: eq(tenants.id, existingQuotation.tenantId) })
        : null;
      const isEnglishTenant = tenantRecord?.locale?.toLowerCase().startsWith("en") ?? false;
      const manualTaxRate = isEnglishTenant
        ? validateManualTaxRate(quotationData.taxRate ?? existingQuotation.taxRate ?? 0)
        : null;
      if (isEnglishTenant) {
        quotationData.currency ??= existingQuotation.currency || "USD";
        quotationData.taxRate = String(manualTaxRate);
      }
      // empresaId is an immutable inherited invariant; never allow reassignment via update.
      delete quotationData.empresaId;

      // Capture the vendor's intended status BEFORE any internal overrides.
      // This is the signal that distinguishes "Enviar a Autorización" from "Guardar Borrador".
      const requestedStatus: string = quotationData.status || QuotationStatus.DRAFT;

      // If editing a non-DRAFT quotation, reset it to DRAFT and clear the approval token
      // so the customer link is invalidated and a new one must be sent.
      // Exception: privileged roles (ADMIN/VENTAS_LOGISTICA) doing order-release adjustments
      // send the original status back — preserve it so the quotation stays in its current workflow state.
      const isStatusPreserved = isPrivilegedRole && requestedStatus === existingQuotation.status;
      if (existingQuotation.status !== QuotationStatus.DRAFT && !isStatusPreserved) {
        quotationData.status = QuotationStatus.DRAFT;
        quotationData.approvalToken = null;
        quotationData.approvedAt = null;
      }

      // Convert date strings to Date objects for Drizzle
      if (quotationData.validUntil && typeof quotationData.validUntil === 'string') {
        quotationData.validUntil = new Date(quotationData.validUntil);
      }
      if (quotationData.shippingApprovedAt && typeof quotationData.shippingApprovedAt === 'string') {
        quotationData.shippingApprovedAt = new Date(quotationData.shippingApprovedAt);
      }

      // Update quotation data
      const scopedStorage = createTenantScopedStorage(req);
      const updatedQuotation = await scopedStorage.updateQuotation(id, quotationData);
      // Fail fast if the scoped update denied access (out of tenant/empresa scope);
      // never proceed to mutate items for a record we could not update.
      if (!updatedQuotation) {
        return res.status(404).json({ error: "Quotation not found" });
      }

      // Update items if provided
      if (items && Array.isArray(items)) {
        // Delete existing items
        await db.delete(quotationItems).where(eq(quotationItems.quotationId, id));

        // Create new items
        for (const item of items) {
          const validatedItem = insertQuotationItemSchema.parse({
            ...item,
            quotationId: id,
            ...(isEnglishTenant ? {
              taxRate: String(manualTaxRate),
            } : {}),
          });
          await scopedStorage.createQuotationItem(validatedItem);
        }
      }

      // Fetch updated quotation with items
      const finalQuotation = await db.query.quotations.findFirst({
        where: eq(quotations.id, id),
        with: { customer: true, user: true },
      });
      let finalItems = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, id),
        orderBy: (items, { asc }) => [asc(items.position)],
      });
      if (isEnglishTenant && finalQuotation) {
        // A quote-level sales tax is authoritative for USA quotations. The
        // same quote-level rounding rule is allocated back to every line.
        const allocation = allocateManualTaxToLines(
          finalItems.map((item) => Number(item.subtotal || 0)),
          manualTaxRate!,
          Number(finalQuotation.globalDiscount || 0),
        );
        finalItems = await Promise.all(finalItems.map(async (item, index) => {
          const line = allocation.lines[index];
          await db.update(quotationItems).set({
            taxRate: String(manualTaxRate),
            taxAmount: line.taxAmount.toFixed(2),
            total: line.total.toFixed(2),
          }).where(eq(quotationItems.id, item.id));
          return {
            ...item,
            taxRate: String(manualTaxRate),
            taxAmount: line.taxAmount.toFixed(2),
            total: line.total.toFixed(2),
          };
        }));
        const totals = calculateQuotationTotals({
          subtotal: finalItems.reduce((sum, item) => sum + Number(item.subtotal || 0), 0),
          globalDiscount: Number(finalQuotation.globalDiscount || 0),
          manualTaxRate: Number(finalQuotation.taxRate || 0),
          shippingCost: Number(finalQuotation.shippingCost || 0),
        });
        await db.update(quotations).set({
          subtotal: totals.subtotal.toFixed(2),
          tax: totals.tax.toFixed(2),
          total: totals.total.toFixed(2),
        }).where(eq(quotations.id, id));
        finalQuotation.subtotal = totals.subtotal.toFixed(2);
        finalQuotation.tax = totals.tax.toFixed(2);
        finalQuotation.total = totals.total.toFixed(2);
      }

      // Send shipping approval email when the vendor explicitly clicked "Enviar a Autorización"
      // (requestedStatus === PENDING_APPROVAL) and the quotation has shipping handled by Joper.
      // We use requestedStatus (captured before any internal reset) rather than quotationData.status
      // because our reset code always forces the DB status back to DRAFT on edit.
      const needsShippingEmail =
        requestedStatus === QuotationStatus.PENDING_APPROVAL &&
        finalQuotation?.shippingHandledByJoper &&
        finalQuotation?.tenantId;

      if (needsShippingEmail) {
        (async () => {
          try {
            console.log(`[ShippingEmail] PATCH: quotation ${finalQuotation!.folio} requires shipping approval — notifying admins`);
            const adminUsers = await getTenantEmailUsers(finalQuotation!.tenantId!, [UserRole.ADMIN]);
            console.log(`[ShippingEmail] Found ${adminUsers.length} admin(s):`, adminUsers.map(u => u.email));
            const adminEmails = adminUsers
              .filter((u) => u.email && u.email.includes("@"))
              .map((u) => ({ email: u.email!, name: u.fullName || u.username }));

            if (adminEmails.length === 0) {
              console.error(`[ShippingEmail] No admin emails found — skipping`);
              return;
            }
            const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, finalQuotation!.tenantId!) });
            const customer = await db.query.customers.findFirst({ where: eq(customers.id, finalQuotation!.customerId) });

            const host = req.get("host") || "localhost:5000";
            const protocol = req.protocol || "https";
            const quotationUrl = `${protocol}://${host}/quotations`;

            // Generate / regenerate shipping approval token for one-click approve/reject
            const crypto = await import("crypto");
            const shippingToken = crypto.randomBytes(32).toString("hex");
            await db.update(quotations)
              .set({ shippingApprovalToken: shippingToken })
              .where(eq(quotations.id, finalQuotation!.id));
            const approveUrl = `${protocol}://${host}/autorizar-envio/${shippingToken}`;
            const rejectUrl = `${protocol}://${host}/autorizar-envio/${shippingToken}`;

            const { sendShippingApprovalRequestEmail } = await import("./quotation-email-service");
            await sendShippingApprovalRequestEmail({
              adminEmails,
              quotationData: {
                folio: finalQuotation!.folio,
                customerName: customer?.name || finalQuotation!.customerId,
                vendedorName: req.user!.fullName || req.user!.username,
                total: parseFloat(finalQuotation!.total).toLocaleString("es-MX", { minimumFractionDigits: 2 }),
                currency: finalQuotation!.currency || "MXN",
                itemsCount: finalItems.length,
                shippingMethod: (quotationData as any).shippingMethod || "truck",
              },
              quotationUrl,
              tenantName: tenant?.name || "Nexxo",
              approveUrl,
              rejectUrl,
            });
            console.log(`[ShippingEmail] PATCH notification sent to: ${adminEmails.map(a => a.email).join(", ")}`);
          } catch (emailErr: any) {
            console.error("[ShippingEmail] PATCH notification failed:", emailErr.message || emailErr);
          }
        })();
      }

      res.json({ ...finalQuotation, items: finalItems });
    } catch (error) {
      console.error("Error updating quotation:", error);
      if (error instanceof ManualTaxRateValidationError) {
        return res.status(400).json({ error: error.message });
      }
      res.status(500).json({ error: "Error updating quotation" });
    }
  });

  // Delete quotation (admin only)
  app.delete("/api/quotations/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;

      const existing = await db.query.quotations.findFirst({
        where: eq(quotations.id, id),
      });

      if (!existing) {
        return res.status(404).json({ error: "Cotización no encontrada" });
      }

      // Scope the entire cascade before reading or deleting any linked record.
      // An administrator on one tenant must never be able to use a guessed
      // quotation ID to remove a different tenant's order, shipment, credit
      // authorization, or quotation.
      if (!assertTenantScope(req, res, existing, {
        notFoundMessage: "Cotización no encontrada",
        forbiddenMessage: "No autorizado para eliminar esta cotización",
        checkEmpresa: true,
      })) {
        return;
      }

      // Full cascade delete — handle linked order if it exists
      const linkedOrder = await db.query.orders.findFirst({
        where: eq(orders.quotationId, id),
      });

      if (linkedOrder) {
        const orderId = linkedOrder.id;
        // 1. shipmentProductInstances (references both shipments and orders)
        await db.delete(shipmentProductInstances).where(eq(shipmentProductInstances.orderId, orderId));
        // 2. shipments (references orders)
        await db.delete(shipments).where(eq(shipments.orderId, orderId));
        // 3. orderReleases (references orders)
        await db.delete(orderReleases).where(eq(orderReleases.orderId, orderId));
        // 4. Nullify nullable FKs in invoices and incidents
        await db.update(invoices).set({ orderId: null }).where(eq(invoices.orderId, orderId));
        await db.update(incidents).set({ orderId: null }).where(eq(incidents.orderId, orderId));
        // 5. Delete the order itself
        await db.delete(orders).where(eq(orders.id, orderId));
      }

      // Delete credit authorization comments and credit authorizations
      // (quotation_items are deleted automatically via onDelete: cascade on the FK)
      const linkedAuths = await db.query.creditAuthorizations.findMany({
        where: eq(creditAuthorizations.quotationId, id),
      });
      for (const auth of linkedAuths) {
        await db.delete(creditAuthorizationComments).where(eq(creditAuthorizationComments.creditAuthorizationId, auth.id));
      }
      await db.delete(creditAuthorizations).where(eq(creditAuthorizations.quotationId, id));
      await db.delete(quotations).where(eq(quotations.id, id));

      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting quotation:", error);
      res.status(500).json({ error: "Error al eliminar la cotización" });
    }
  });

  // Generate and download quotation PDF
  app.get("/api/quotations/:id/pdf", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const userId = req.user!.id;
      const userRole = req.user!.role;
      
      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.id, id),
        with: { customer: true, user: true },
      });

      // Tenant + empresa isolation: never expose another tenant's/empresa's record by direct ID.
      if (!assertTenantScope(req, res, quotation, {
        notFoundMessage: "Quotation not found",
        forbiddenMessage: "No autorizado para acceder a esta cotización",
        checkEmpresa: true,
      })) {
        return;
      }

      // Authorization check: user must own the quotation or be admin/credit/sales role
      const allowedRoles = [UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.VENTAS_LOGISTICA, UserRole.VENDEDOR];
      if (quotation.userId !== userId && !allowedRoles.includes(userRole as any)) {
        return res.status(403).json({ error: "No autorizado para acceder a esta cotización" });
      }

      const items = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, id),
        orderBy: (items, { asc }) => [asc(items.position)],
      });

      // Get tenant branding for PDF
      const tenant = quotation.tenantId 
        ? await db.query.tenants.findFirst({ where: eq(tenants.id, quotation.tenantId) })
        : null;

      const hideDiscount = req.query.hideDiscount === "1";
      const { generateQuotationPDFStream } = await import("./quotation-pdf-generator");
      const pdfStream = await generateQuotationPDFStream({
        quotation,
        items,
        customer: quotation.customer,
        user: quotation.user,
        tenant,
        hideDiscount,
      });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="cotizacion-${quotation.folio}.pdf"`);

      pdfStream.pipe(res);
    } catch (error) {
      console.error("Error generating quotation PDF:", error);
      res.status(500).json({ error: "Error generating PDF" });
    }
  });

  // Send quotation by email
  app.post("/api/quotations/:id/send-email", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const { additionalEmails = [], emails = [] } = req.body;
      const userId = req.user!.id;
      const userRole = req.user!.role;

      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.id, id),
        with: { customer: true, user: true },
      });

      // Tenant + empresa isolation: never expose another tenant's/empresa's record by direct ID.
      if (!assertTenantScope(req, res, quotation, {
        notFoundMessage: "Quotation not found",
        forbiddenMessage: "No autorizado para enviar esta cotización",
        checkEmpresa: true,
      })) {
        return;
      }

      // Authorization check: user must own the quotation or be admin
      const allowedRoles = [UserRole.ADMIN, UserRole.VENTAS_LOGISTICA];
      if (quotation.userId !== userId && !allowedRoles.includes(userRole as any)) {
        return res.status(403).json({ error: "No autorizado para enviar esta cotización" });
      }

      // Block email if shipping is handled by Joper and still pending admin approval
      if (
        (quotation as any).shippingHandledByJoper &&
        (quotation as any).shippingApprovalStatus === "pending"
      ) {
        return res.status(403).json({
          error: "Esta cotización tiene un envío a cargo de la empresa pendiente de aprobación. Espera a que el administrador apruebe o rechace el envío antes de enviar la cotización al cliente.",
          code: "SHIPPING_APPROVAL_PENDING",
        });
      }

      const items = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, id),
      });

      // Preserve existing approval token so previously sent links remain valid.
      // Only generate a new token if the quotation doesn't have one yet.
      const crypto = await import("crypto");
      const approvalToken = quotation.approvalToken || crypto.randomBytes(32).toString("hex");

      // Get tenant branding for PDF
      const tenant = quotation.tenantId 
        ? await db.query.tenants.findFirst({ where: eq(tenants.id, quotation.tenantId) })
        : null;

      // Generate PDF and upload to storage
      const { generateQuotationPDFStream } = await import("./quotation-pdf-generator");
      const pdfStream = await generateQuotationPDFStream({
        quotation,
        items,
        customer: quotation.customer,
        user: quotation.user,
        tenant,
      });

      let pdfPath: string;
      
      if (useLocalStorage()) {
        // Save PDF locally using the local storage service
        pdfPath = await localStorageService.uploadQuotationPdfToStorage(
          pdfStream,
          quotation.folio,
          userId
        );
      } else {
        const objectStorageService = new ObjectStorageService();
        pdfPath = await objectStorageService.uploadQuotationPdfToStorage(
          pdfStream,
          quotation.folio,
          userId
        );
      }

      // Update quotation with PDF path and approval token
      const scopedStorage = createTenantScopedStorage(req);
      await scopedStorage.updateQuotation(id, { pdfPath, approvalToken });

      // Collect recipients from the emails array sent by the frontend
      const recipients: string[] = [];

      if (emails && emails.length > 0) {
        // Use the emails explicitly selected by the user
        for (const email of emails) {
          if (email && typeof email === "string" && email.includes("@") && !recipients.includes(email)) {
            recipients.push(email.trim().toLowerCase());
          }
        }
      } else {
        // Fallback: use customer email if frontend sent nothing
        if (quotation.customer.email) {
          recipients.push(quotation.customer.email);
        }
      }

      if (recipients.length === 0) {
        return res.status(400).json({ error: "Debes agregar al menos un correo destinatario" });
      }

      // Build approval URL
      const host = req.get("host") || "localhost:5000";
      const protocol = req.protocol || "https";
      const approvalUrl = `${protocol}://${host}/aprobar-cotizacion/${approvalToken}`;

      // Try to send email, but don't fail if email service has issues
      let emailSent = false;
      let emailError = null;
      try {
        const { sendQuotationEmail } = await import("./quotation-email-service");
        await sendQuotationEmail({
          to: recipients,
          tenantName: tenant?.name || "Nexxo",
          quotationData: {
            folio: quotation.folio,
            customerName: quotation.customer.name,
            vendedorName: quotation.user.fullName,
            total: parseFloat(quotation.total).toLocaleString("es-MX", { minimumFractionDigits: 2 }),
            currency: quotation.currency || "MXN",
            validUntil: quotation.validUntil ? new Date(quotation.validUntil).toLocaleDateString("es-MX") : undefined,
            itemsCount: items.length,
          },
          pdfPath,
          approvalUrl,
        });
        emailSent = true;
      } catch (err: any) {
        console.warn("Email send failed, but continuing with approval link generation:", err.message || err);
        emailError = err.message || "Error del servicio de correo";
      }

      // Update quotation status to pending customer approval
      await scopedStorage.updateQuotation(id, { 
        status: QuotationStatus.PENDING_APPROVAL,
        sentAt: new Date(),
        sentMethod: emailSent ? "email" : "manual",
      });

      if (emailSent) {
        res.json({ 
          success: true, 
          message: `Cotización enviada a: ${recipients.join(", ")}. Esperando aprobación del cliente.`,
          recipients,
          approvalUrl,
        });
      } else {
        // Email failed but we still have the approval URL
        res.json({ 
          success: true, 
          message: `El correo no pudo enviarse, pero el enlace de aprobación está listo. Copia y comparte el enlace con el cliente.`,
          approvalUrl,
          emailError,
          warning: "El servicio de correo tuvo problemas. Comparte el enlace manualmente.",
        });
      }
    } catch (error) {
      console.error("Error sending quotation email:", error);
      res.status(500).json({ error: "Error al enviar el correo" });
    }
  });

  // ─── Public shipping approval/rejection via email token ─────────────────────

  // GET /api/public/shipping-approval/:token — returns quotation info for the public page
  app.get("/api/public/shipping-approval/:token", async (req, res) => {
    try {
      const { token } = req.params;
      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.shippingApprovalToken, token),
        with: { customer: true, user: true },
      });
      if (!quotation) return res.status(404).json({ error: "Token de autorización no válido o ya expiró" });

      const items = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, quotation.id),
      });
      const tenant = quotation.tenantId
        ? await db.query.tenants.findFirst({ where: eq(tenants.id, quotation.tenantId) })
        : null;

      const alreadyProcessed = quotation.shippingApprovalStatus !== "pending";
      const decision = quotation.shippingApprovalStatus === "approved"
        ? "approved"
        : quotation.shippingApprovalStatus === "rejected"
          ? "rejected"
          : undefined;

      res.json({
        id: quotation.id,
        folio: quotation.folio,
        currency: quotation.currency,
        total: quotation.total,
        shippingMethod: quotation.shippingMethod,
        shippingApprovalStatus: quotation.shippingApprovalStatus,
        alreadyProcessed,
        decision,
        rejectionReason: quotation.shippingRejectionReason,
        customer: quotation.customer ? { name: quotation.customer.name } : undefined,
        user: quotation.user ? { fullName: quotation.user.fullName || quotation.user.username } : undefined,
        itemsCount: items.length,
        tenantName: tenant?.name || "Nexxo Sistema Comercial",
      });
    } catch (error) {
      console.error("Error fetching public shipping approval:", error);
      res.status(500).json({ error: "Error al cargar la solicitud" });
    }
  });

  // POST /api/public/shipping-approve/:token — approve via email link (no auth required)
  app.post("/api/public/shipping-approve/:token", async (req, res) => {
    try {
      const { token } = req.params;
      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.shippingApprovalToken, token),
        with: { customer: true, user: true },
      });
      if (!quotation) return res.status(404).json({ error: "Token no válido" });
      if (!quotation.shippingHandledByJoper) return res.status(400).json({ error: "Esta cotización no tiene envío por Joper" });
      if (quotation.shippingApprovalStatus !== "pending") {
        return res.status(400).json({ error: "Esta solicitud ya fue procesada" });
      }

      // Run the same approval logic as the authenticated endpoint
      await db.update(quotations)
        .set({
          shippingApprovalStatus: "approved",
          shippingApprovedAt: new Date(),
          status: QuotationStatus.SENT,
        })
        .where(eq(quotations.id, quotation.id));

      // Persist the approvalToken immediately so the link always exists,
      // even if PDF generation fails later (fire-and-forget).
      const cryptoMod = await import("crypto");
      const approvalTokenPublic = quotation.approvalToken || cryptoMod.randomBytes(32).toString("hex");
      if (!quotation.approvalToken) {
        await db.update(quotations)
          .set({ approvalToken: approvalTokenPublic })
          .where(eq(quotations.id, quotation.id));
      }

      // Generate PDF and send to customer (fire-and-forget)
      (async () => {
        try {
          const approvalToken = approvalTokenPublic;
          const tenant = quotation.tenantId
            ? await db.query.tenants.findFirst({ where: eq(tenants.id, quotation.tenantId) })
            : null;
          const items = await db.query.quotationItems.findMany({
            where: eq(quotationItems.quotationId, quotation.id),
          });
          const { generateQuotationPDFStream } = await import("./quotation-pdf-generator");
          const pdfStream = await generateQuotationPDFStream({
            quotation: { ...quotation, shippingApprovalStatus: "approved" },
            items,
            customer: quotation.customer,
            user: quotation.user,
            tenant,
          });
          let pdfPath: string;
          if (useLocalStorage()) {
            pdfPath = await localStorageService.uploadQuotationPdfToStorage(pdfStream, quotation.folio, "token-approval");
          } else {
            const objectStorageService = new ObjectStorageService();
            pdfPath = await objectStorageService.uploadQuotationPdfToStorage(pdfStream, quotation.folio, "token-approval");
          }
          // Update only pdfPath — token was already saved above
          await db.update(quotations)
            .set({ pdfPath })
            .where(eq(quotations.id, quotation.id));

          const recipients: string[] = [];
          if (quotation.customer?.email) recipients.push(quotation.customer.email);
          if (quotation.user?.email) recipients.push(quotation.user.email);
          if (recipients.length > 0) {
            const host = req.get("host") || "localhost:5000";
            const protocol = req.protocol || "https";
            const approvalUrl = `${protocol}://${host}/aprobar-cotizacion/${approvalToken}`;
            const { sendQuotationEmail } = await import("./quotation-email-service");
            await sendQuotationEmail({
              to: recipients,
              tenantName: tenant?.name || "Nexxo",
              quotationData: {
                folio: quotation.folio,
                customerName: quotation.customer.name,
                vendedorName: quotation.user.fullName,
                total: parseFloat(quotation.total).toLocaleString("es-MX", { minimumFractionDigits: 2 }),
                currency: quotation.currency || "MXN",
                itemsCount: items.length,
              },
              pdfPath,
              approvalUrl,
            });
          }
        } catch (err: any) {
          console.warn("[PublicShippingApprove] PDF/email failed:", err.message || err);
        }
      })();

      console.log(`[PublicShippingApprove] Quotation ${quotation.folio} approved via email token`);
      res.json({ success: true, message: "Envío aprobado. La cotización será enviada al cliente." });
    } catch (error) {
      console.error("Error in public shipping approve:", error);
      res.status(500).json({ error: "Error al aprobar el envío" });
    }
  });

  // POST /api/public/shipping-reject/:token — reject via email link (no auth required)
  app.post("/api/public/shipping-reject/:token", async (req, res) => {
    try {
      const { token } = req.params;
      const { reason } = req.body;
      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.shippingApprovalToken, token),
        with: { customer: true, user: true },
      });
      if (!quotation) return res.status(404).json({ error: "Token no válido" });
      if (!quotation.shippingHandledByJoper) return res.status(400).json({ error: "Esta cotización no tiene envío por Joper" });
      if (quotation.shippingApprovalStatus !== "pending") {
        return res.status(400).json({ error: "Esta solicitud ya fue procesada" });
      }

      await db.update(quotations)
        .set({
          shippingApprovalStatus: "rejected",
          shippingRejectedAt: new Date(),
          shippingRejectionReason: reason || "No se proporcionó motivo",
          status: QuotationStatus.DRAFT,
        })
        .where(eq(quotations.id, quotation.id));

      // Notify the seller (fire-and-forget)
      (async () => {
        try {
           if (quotation.user?.email && quotation.user.receiveEmailNotifications !== false) {
            const tenant = quotation.tenantId
              ? await db.query.tenants.findFirst({ where: eq(tenants.id, quotation.tenantId) })
              : null;
            const { sendShippingRejectionEmail } = await import("./quotation-email-service");
            await sendShippingRejectionEmail({
              sellerEmail: quotation.user.email,
              sellerName: quotation.user.fullName || quotation.user.username,
              quotationFolio: quotation.folio,
              customerName: quotation.customer?.name || "Cliente",
              rejectionReason: reason || "No se proporcionó motivo",
              tenantName: tenant?.name || "Nexxo Sistema Comercial",
            });
          }
        } catch (err: any) {
          console.warn("[PublicShippingReject] Seller notification failed:", err.message || err);
        }
      })();

      console.log(`[PublicShippingReject] Quotation ${quotation.folio} rejected via email token`);
      res.json({ success: true, message: "Envío rechazado. El vendedor será notificado." });
    } catch (error) {
      console.error("Error in public shipping reject:", error);
      res.status(500).json({ error: "Error al rechazar el envío" });
    }
  });

  // Approve free shipping for a quotation (Admin only)
  app.post("/api/quotations/:id/approve-shipping", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const adminId = req.user!.id;

      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.id, id),
        with: { customer: true, user: true },
      });

      if (!quotation) {
        return res.status(404).json({ error: "Cotización no encontrada" });
      }

      if (!quotation.shippingHandledByJoper) {
        return res.status(400).json({ error: "Esta cotización no tiene envío por cuenta de Joper" });
      }

      if (quotation.shippingApprovalStatus !== "pending") {
        return res.status(400).json({ error: "Esta cotización no está pendiente de aprobación de envío" });
      }

      // Update quotation with shipping approval - change to SENT status so customer can approve
      // After customer approves, it will go to credit authorization
      const scopedStorage = createTenantScopedStorage(req);
      await scopedStorage.updateQuotation(id, {
        shippingApprovalStatus: "approved",
        shippingApprovedBy: adminId,
        shippingApprovedAt: new Date(),
        status: QuotationStatus.SENT,
      });

      // Get quotation items for email
      const items = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, id),
      });

      // Persist the approvalToken immediately so the link always exists,
      // even if PDF generation fails later.
      const crypto = await import("crypto");
      const approvalToken = quotation.approvalToken || crypto.randomBytes(32).toString("hex");
      if (!quotation.approvalToken) {
        await scopedStorage.updateQuotation(id, { approvalToken });
      }

      // Generate PDF and send to customer for approval
      try {
        // Get tenant branding for PDF
        const tenant = quotation.tenantId 
          ? await db.query.tenants.findFirst({ where: eq(tenants.id, quotation.tenantId) })
          : null;
        
        const { generateQuotationPDFStream } = await import("./quotation-pdf-generator");
        const pdfStream = await generateQuotationPDFStream({
          quotation: { ...quotation, shippingApprovalStatus: "approved" },
          items,
          customer: quotation.customer,
          user: quotation.user,
          tenant,
        });

        let pdfPath: string;
        
        if (useLocalStorage()) {
          pdfPath = await localStorageService.uploadQuotationPdfToStorage(
            pdfStream,
            quotation.folio,
            adminId
          );
        } else {
          const objectStorageService = new ObjectStorageService();
          pdfPath = await objectStorageService.uploadQuotationPdfToStorage(
            pdfStream,
            quotation.folio,
            adminId
          );
        }

        // Update PDF path (token already saved above)
        await scopedStorage.updateQuotation(id, { pdfPath });

        // Send email to customer and salesperson with approval link
        const recipients: string[] = [];
        if (quotation.customer.email) recipients.push(quotation.customer.email);
        if (quotation.user.email) recipients.push(quotation.user.email);

        if (recipients.length > 0) {
          const host = req.get("host") || "localhost:5000";
          const protocol = req.protocol || "https";
          const approvalUrl = `${protocol}://${host}/aprobar-cotizacion/${approvalToken}`;

          try {
            const { sendQuotationEmail } = await import("./quotation-email-service");
            await sendQuotationEmail({
              to: recipients,
              tenantName: tenant?.name || "Nexxo",
              quotationData: {
                folio: quotation.folio,
                customerName: quotation.customer.name,
                vendedorName: quotation.user.fullName,
                total: parseFloat(quotation.total).toLocaleString("es-MX", { minimumFractionDigits: 2 }),
                currency: quotation.currency || "MXN",
                validUntil: quotation.validUntil ? new Date(quotation.validUntil).toLocaleDateString("es-MX") : undefined,
                itemsCount: items.length,
              },
              pdfPath,
              approvalUrl,
            });
          } catch (emailErr: any) {
            console.warn("Email send failed:", emailErr.message || emailErr);
          }
        }
      } catch (emailError: any) {
        console.warn("PDF/Email failed after shipping approval:", emailError.message || emailError);
      }

      res.json({ 
        success: true, 
        message: "Envío gratuito aprobado. La cotización ha sido enviada al cliente para su aprobación." 
      });
    } catch (error) {
      console.error("Error approving shipping:", error);
      res.status(500).json({ error: "Error al aprobar el envío" });
    }
  });

  // Reject free shipping for a quotation (Admin only)
  app.post("/api/quotations/:id/reject-shipping", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const { reason } = req.body;
      const adminId = req.user!.id;

      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.id, id),
        with: { customer: true, user: true },
      });

      if (!quotation) {
        return res.status(404).json({ error: "Cotización no encontrada" });
      }

      if (!quotation.shippingHandledByJoper) {
        return res.status(400).json({ error: "Esta cotización no tiene envío por cuenta de Joper" });
      }

      if (quotation.shippingApprovalStatus !== "pending") {
        return res.status(400).json({ error: "Esta cotización no está pendiente de aprobación de envío" });
      }

      // Update quotation with shipping rejection
      const scopedStorage = createTenantScopedStorage(req);
      await scopedStorage.updateQuotation(id, {
        shippingApprovalStatus: "rejected",
        shippingRejectedBy: adminId,
        shippingRejectedAt: new Date(),
        shippingRejectionReason: reason || "No se proporcionó motivo",
        status: QuotationStatus.DRAFT, // Return to draft for vendor to modify
      });

      // Send notification email to seller via MailerSend
      try {
         if (quotation.user?.email && quotation.user.receiveEmailNotifications !== false) {
          // Get tenant name for the email
          const tenantRecord = quotation.tenantId
            ? await db.query.tenants.findFirst({ where: eq(tenants.id, quotation.tenantId) })
            : null;
          const tenantName = tenantRecord?.name || "Nexxo Sistema Comercial";

          const { sendShippingRejectionEmail } = await import("./quotation-email-service");
          await sendShippingRejectionEmail({
            sellerEmail: quotation.user.email,
            sellerName: quotation.user.fullName || quotation.user.username,
            quotationFolio: quotation.folio,
            customerName: quotation.customer?.name || "Cliente",
            rejectionReason: reason || "No se proporcionó motivo",
            tenantName,
          });
        } else {
          console.warn(`Seller has no email — skipping rejection notification for quotation ${quotation.folio}`);
        }
      } catch (emailError: any) {
        console.warn("Email notification failed after shipping rejection:", emailError.message || emailError);
      }

      res.json({ 
        success: true, 
        message: "Envío sin costo rechazado. Se ha notificado al vendedor." 
      });
    } catch (error) {
      console.error("Error rejecting shipping:", error);
      res.status(500).json({ error: "Error al rechazar el envío" });
    }
  });

  // Credit Authorizations endpoints
  app.get("/api/credit-authorizations", isAuthenticated, async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      const restrictedEmpresaId = createTenantScopedStorage(req).getRestrictedEmpresaId();
      const quotationScope = tenantId
        ? (restrictedEmpresaId
            ? and(eq(quotations.tenantId, tenantId), eq(quotations.empresaId, restrictedEmpresaId))
            : eq(quotations.tenantId, tenantId))
        : undefined;
      const allAuths = await db.query.creditAuthorizations.findMany({
        where: quotationScope
          ? inArray(
              creditAuthorizations.quotationId,
              db.select({ id: quotations.id }).from(quotations).where(quotationScope)
            )
          : undefined,
        with: {
          quotation: {
            with: {
              customer: true,
            },
          },
          user: true,
        },
        orderBy: (creditAuthorizations, { desc }) => [desc(creditAuthorizations.createdAt)],
      });
      res.json(allAuths);
    } catch (error) {
      console.error("Error fetching credit authorizations:", error);
      res.status(500).json({ error: "Error fetching credit authorizations" });
    }
  });

  app.post("/api/credit-authorizations", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const validated = insertCreditAuthorizationSchema.parse({
        ...req.body,
        userId: req.user!.id,
        status: CreditAuthStatus.PENDING,
      });
      const auth = await scopedStorage.createCreditAuthorization(validated);
      res.status(201).json(auth);

      // Fire-and-forget: notify CREDITO_COBRANZA users of new credit auth request
      (async () => {
        try {
          const tenantId = (req.user as any)?.tenantId;
          if (!tenantId) return;

          const quotForAuth = auth.quotationId
            ? await db.query.quotations.findFirst({
                where: eq(quotations.id, auth.quotationId),
                with: { customer: true, user: true },
              })
            : null;

          const tenantRecord = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
          const tenantName = tenantRecord?.name || "Nexxo Sistema Comercial";

           const creditoUsers = await getTenantEmailUsers(tenantId, [UserRole.CREDITO_COBRANZA]);

          if (creditoUsers.length === 0 || !quotForAuth) return;

          const rawCurrency = quotForAuth.currency;
          const safeCurrency = rawCurrency && /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : "MXN";
          const totalDisplay = new Intl.NumberFormat("es-MX", { style: "currency", currency: safeCurrency })
            .format(parseFloat(quotForAuth.total || "0"));

          const fmt = (val: string | null | undefined) =>
            val ? `$${parseFloat(val).toLocaleString("es-MX", { minimumFractionDigits: 2 })}` : "$0.00";

          const { sendCreditAuthNewRequestEmail } = await import("./quotation-email-service");
          await sendCreditAuthNewRequestEmail({
            quotationFolio: quotForAuth.folio,
            customerName: quotForAuth.customer?.name || "—",
            quotationTotal: totalDisplay,
            vendedorName: (quotForAuth.user as any)?.fullName || "—",
            creditAvailable: fmt(auth.creditAvailable),
            creditUsed: fmt(auth.creditUsed),
            overdueBalance: fmt(auth.overdueBalance),
            tenantName,
            tenantSubdomain: tenantRecord?.subdomain || undefined,
            recipients: creditoUsers.filter(u => u.email).map(u => ({ email: u.email!, name: u.fullName })),
          });
        } catch (err) {
          console.warn("[CreditAuth] New request notification email failed:", err);
        }
      })();
    } catch (error) {
      console.error("Error creating credit authorization:", error);
      res.status(400).json({ error: "Error creating credit authorization" });
    }
  });

  app.patch("/api/credit-authorizations/:id", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA), async (req, res) => {
    try {
      const { id } = req.params;
      const { status, notes, approvalSignature, rejectionNotes } = req.body;
      
      // Require signature for approval
      if (status === CreditAuthStatus.APPROVED && !approvalSignature) {
        return res.status(400).json({ error: "Se requiere firma digital para aprobar" });
      }

      const updateData: any = {
        status,
        notes,
      };

      if (status === CreditAuthStatus.APPROVED) {
        updateData.authorizedAt = new Date();
        updateData.approvedById = req.user!.id;
        updateData.approvalSignature = approvalSignature;
        updateData.approvalSignedAt = new Date();
      } else if (status === CreditAuthStatus.REJECTED) {
        updateData.rejectedById = req.user!.id;
        updateData.rejectionNotes = rejectionNotes;
      }

      const scopedStorage = createTenantScopedStorage(req);
      let updatedAuth: any;
      let order: any = undefined;

      // If approved, create the order once. A reauthorization must reopen the
      // existing order instead of creating a duplicate that splits one MEX
      // across the pending and rejected queues.
      if (status === CreditAuthStatus.APPROVED) {
        const result = await db.transaction(async (tx) => {
          const currentAuth = await tx.query.creditAuthorizations.findFirst({
            where: eq(creditAuthorizations.id, id),
            with: { quotation: true },
          });
          if (!currentAuth?.quotation) throw new Error("Credit authorization not found");

          const effectiveTenantId = getEffectiveTenantId(req);
          if (effectiveTenantId && currentAuth.quotation.tenantId !== effectiveTenantId) {
            throw new Error("Credit authorization not found");
          }

          // Serialize the full authorization/order transition. This makes retries
          // idempotent and prevents two simultaneous approvals from creating two
          // orders for the same quotation.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${currentAuth.quotationId}))`);

          const quotation = await tx.query.quotations.findFirst({
            where: eq(quotations.id, currentAuth.quotationId),
          });
          if (!quotation) throw new Error("Quotation not found for approved authorization");

          const existingOrders = await tx.query.orders.findMany({
            where: and(
              eq(orders.quotationId, currentAuth.quotationId),
              eq(orders.tenantId, quotation.tenantId),
            ),
            orderBy: (orderRows, { desc }) => [desc(orderRows.createdAt)],
          });
          const linkedOrder = quotation.convertedToOrderId
            ? existingOrders.find(existingOrder => existingOrder.id === quotation.convertedToOrderId)
            : undefined;
          let resolvedOrder = linkedOrder ?? existingOrders[0];

          const finalOrderStatuses = [
            OrderStatus.CLOSED,
            OrderStatus.CANCELLED,
            OrderStatus.SHIPPED,
            OrderStatus.DELIVERED,
          ];
          if (resolvedOrder && (
            resolvedOrder.releaseStatus === OrderReleaseStatus.CLOSED
            || finalOrderStatuses.includes(resolvedOrder.status as any)
          )) {
            throw new Error("El pedido ya está cerrado o finalizado y no puede reabrirse automáticamente");
          }

          if (resolvedOrder?.releaseStatus === OrderReleaseStatus.REJECTED) {
            const reopenableStatuses = [OrderStatus.PENDING, OrderStatus.IN_PRODUCTION, OrderStatus.READY];
            if (!reopenableStatuses.includes(resolvedOrder.status as any)) {
              throw new Error("El pedido rechazado ya avanzó y no puede reabrirse automáticamente");
            }
            const [reopenedOrder] = await tx.update(orders).set({
              releaseStatus: OrderReleaseStatus.PENDING,
              releaseNotes: null,
              releasedById: null,
              releasedAt: null,
              updatedAt: new Date(),
              lastUpdatedBy: req.user!.id,
            }).where(eq(orders.id, resolvedOrder.id)).returning();
            resolvedOrder = reopenedOrder;
          } else if (!resolvedOrder) {
            const [createdOrder] = await tx.insert(orders).values({
              tenantId: quotation.tenantId,
              empresaId: quotation.empresaId,
              quotationId: currentAuth.quotationId,
              status: OrderStatus.PENDING,
            }).returning();
            resolvedOrder = createdOrder;
          }

          const [approvedAuth] = await tx.update(creditAuthorizations).set(updateData)
            .where(eq(creditAuthorizations.id, id))
            .returning();
          if (!approvedAuth) throw new Error("Credit authorization not found");

          await tx.update(quotations).set({
            status: QuotationStatus.CONVERTED,
            authorizedBy: req.user!.id,
            authorizedAt: new Date(),
            convertedToOrderId: resolvedOrder.id,
            updatedAt: new Date(),
          }).where(and(
            eq(quotations.id, currentAuth.quotationId),
            eq(quotations.tenantId, quotation.tenantId),
          ));

          return { auth: approvedAuth, order: resolvedOrder };
        });
        updatedAuth = result.auth;
        order = result.order;
      } else {
        updatedAuth = await scopedStorage.updateCreditAuthorization(id, updateData);
        if (!updatedAuth) {
          return res.status(404).json({ error: "Credit authorization not found" });
        }
      }

      if (status === CreditAuthStatus.APPROVED) {
        // Notify admins that a new order is pending release (fire and forget)
        (async () => {
          try {
            const { sendOrderReleasePendingEmail } = await import("./quotation-email-service");
            const quotForRelease = await db.query.quotations.findFirst({
              where: eq(quotations.id, updatedAuth.quotationId),
              with: { customer: true, user: true },
            });
            if (!quotForRelease) return;

            const tenantRecord = quotForRelease.tenantId
              ? await db.query.tenants.findFirst({ where: eq(tenants.id, quotForRelease.tenantId) })
              : null;
            const tenantName = tenantRecord?.name || "Nexxo Sistema Comercial";

             const adminUsers = quotForRelease.tenantId
               ? await getTenantEmailUsers(quotForRelease.tenantId, [UserRole.ADMIN, UserRole.VENTAS_LOGISTICA])
               : [];

            const rawCurrency = quotForRelease.currency;
            const safeCurrency = rawCurrency && /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : "MXN";
            const totalDisplay = new Intl.NumberFormat("es-MX", { style: "currency", currency: safeCurrency })
              .format(parseFloat(quotForRelease.total || "0"));

            await sendOrderReleasePendingEmail({
              orderFolio: quotForRelease.folio,
              customerName: quotForRelease.customer?.name || "—",
              quotationTotal: totalDisplay,
              vendedorName: (quotForRelease.user as any)?.fullName || "—",
              tenantName,
              tenantSubdomain: tenantRecord?.subdomain || undefined,
              adminRecipients: adminUsers.filter(u => u.email).map(u => ({ email: u.email!, name: u.fullName })),
            });
          } catch (err) {
            console.warn("[OrderRelease] Pending notification email failed:", err);
          }
        })();
      }

      // Send email notifications to seller, customer, and admins
      try {
        const authWithDetails = await db.query.creditAuthorizations.findFirst({
          where: eq(creditAuthorizations.id, id),
          with: {
            quotation: {
              with: {
                customer: true,
                user: true,
              },
            },
          },
        });

        if (authWithDetails?.quotation) {
          const q = authWithDetails.quotation;
          const tenantId = q.tenantId;

          // Fetch tenant name
          const tenantRecord = tenantId
            ? await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) })
            : null;
          const tenantName = tenantRecord?.name || "Nexxo Sistema Comercial";

          // Fetch admin users for this tenant with email
           const adminUsers = tenantId
             ? await getTenantEmailUsers(tenantId, [UserRole.ADMIN])
             : [];

          // Fetch CREDITO_COBRANZA users for this tenant
           const creditoUsers = tenantId
             ? await getTenantEmailUsers(tenantId, [UserRole.CREDITO_COBRANZA])
             : [];

          // Build recipient list (deduplicated by email)
          const emailMap = new Map<string, string>();

          // Seller
          if (q.user?.email) emailMap.set(q.user.email, q.user.fullName || q.user.username);

          // Customer
          if (q.customer?.email) emailMap.set(q.customer.email, q.customer.name);

          // Admins
          for (const admin of adminUsers) {
            if (admin.email) emailMap.set(admin.email, admin.fullName);
          }

          // Crédito y Cobranza
          for (const cu of creditoUsers) {
            if (cu.email) emailMap.set(cu.email, cu.fullName);
          }

          // Format total
          const totalVal = parseFloat(q.total || "0");
          const totalDisplay = `$${totalVal.toLocaleString("es-MX", { minimumFractionDigits: 2 })} MXN`;

          const recipientList = Array.from(emailMap.entries()).map(([email, name]) => ({ email, name }));

          const { sendCreditAuthStatusEmail } = await import("./quotation-email-service");
          await sendCreditAuthStatusEmail({
            status: updatedAuth.status === CreditAuthStatus.APPROVED ? "approved" : "rejected",
            quotationFolio: q.folio,
            customerName: q.customer?.name || "Cliente",
            quotationTotal: totalDisplay,
            rejectionNotes: rejectionNotes,
            tenantName,
            recipients: recipientList,
          });
        }
      } catch (emailError: any) {
        console.warn("Email notification failed for credit auth:", emailError.message || emailError);
      }

      if (order) return res.json({ ...updatedAuth, order });
      res.json(updatedAuth);
    } catch (error) {
      console.error("Error updating credit authorization:", error);
      res.status(500).json({ error: "Error updating credit authorization" });
    }
  });

  // Get comments for a credit authorization
  app.get("/api/credit-authorizations/:id/comments", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      // Tenant + empresa isolation: scope the auth via its quotation before exposing comments.
      const scopedAuth = await createTenantScopedStorage(req).getCreditAuthorization(id);
      if (!scopedAuth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }
      const comments = await db.query.creditAuthorizationComments.findMany({
        where: eq(creditAuthorizationComments.creditAuthorizationId, id),
        with: {
          user: true,
        },
        orderBy: (comments, { desc }) => [desc(comments.createdAt)],
      });
      res.json(comments);
    } catch (error) {
      console.error("Error fetching comments:", error);
      res.status(500).json({ error: "Error fetching comments" });
    }
  });

  // Add comment to credit authorization
  app.post("/api/credit-authorizations/:id/comments", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const { content } = req.body;

      if (!content || content.trim() === "") {
        return res.status(400).json({ error: "El contenido del comentario es requerido" });
      }

      // Tenant + empresa isolation: scope the auth via its quotation before adding a comment.
      const scopedAuth = await createTenantScopedStorage(req).getCreditAuthorization(id);
      if (!scopedAuth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }

      const [comment] = await db.insert(creditAuthorizationComments).values({
        creditAuthorizationId: id,
        userId: req.user!.id,
        content: content.trim(),
      }).returning();

      // Fetch the comment with user info
      const commentWithUser = await db.query.creditAuthorizationComments.findFirst({
        where: eq(creditAuthorizationComments.id, comment.id),
        with: {
          user: true,
        },
      });

      res.status(201).json(commentWithUser);
    } catch (error) {
      console.error("Error adding comment:", error);
      res.status(500).json({ error: "Error adding comment" });
    }
  });

  // Download credit authorization as PDF
  app.get("/api/credit-authorizations/:id/pdf", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;

      const auth = await db.query.creditAuthorizations.findFirst({
        where: eq(creditAuthorizations.id, id),
        with: {
          quotation: {
            with: {
              customer: true,
            },
          },
          user: true,
        },
      });

      if (!auth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }

      // Tenant + empresa isolation: scope the auth via its quotation before exposing the PDF.
      const scopedAuth = await createTenantScopedStorage(req).getCreditAuthorization(id);
      if (!scopedAuth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }

      // Get approved by user if exists
      let approvedBy = null;
      if (auth.approvedById) {
        approvedBy = await db.query.users.findFirst({
          where: eq(users.id, auth.approvedById),
        });
      }

      // Get tenant branding for PDF
      const tenantForPdf = auth.quotation.tenantId
        ? await db.query.tenants.findFirst({ where: eq(tenants.id, auth.quotation.tenantId) })
        : null;

      const { generateCreditAuthPDFStream } = await import("./credit-auth-pdf-generator");
      
      const pdfStream = await generateCreditAuthPDFStream({
        authorization: auth,
        quotation: auth.quotation,
        customer: auth.quotation.customer,
        requestedBy: auth.user,
        approvedBy,
        tenant: tenantForPdf,
      });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="autorizacion-credito-${auth.quotation.folio}.pdf"`);
      
      pdfStream.pipe(res);
    } catch (error) {
      console.error("Error generating credit authorization PDF:", error);
      res.status(500).json({ error: "Error al generar el PDF" });
    }
  });

  // Update credit authorization (edit notes/details while pending)
  app.put("/api/credit-authorizations/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const { notes, creditAvailable, creditUsed, overdueBalance } = req.body;

      // Check if authorization exists and is pending
      const auth = await db.query.creditAuthorizations.findFirst({
        where: eq(creditAuthorizations.id, id),
      });

      if (!auth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }

      // Tenant + empresa isolation: scope the auth via its quotation before mutating.
      const scopedAuth = await createTenantScopedStorage(req).getCreditAuthorization(id);
      if (!scopedAuth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }

      if (auth.status !== CreditAuthStatus.PENDING) {
        return res.status(400).json({ error: "Solo se pueden editar autorizaciones pendientes" });
      }

      // Only admin, credit/collection, or the requester can edit
      if (req.user!.role !== UserRole.ADMIN && 
          req.user!.role !== UserRole.CREDITO_COBRANZA && 
          req.user!.id !== auth.userId) {
        return res.status(403).json({ error: "No tiene permisos para editar esta autorización" });
      }

      const [updated] = await db.update(creditAuthorizations)
        .set({
          notes,
          creditAvailable,
          creditUsed,
          overdueBalance,
          lastEditedById: req.user!.id,
          lastEditedAt: new Date(),
        })
        .where(eq(creditAuthorizations.id, id))
        .returning();

      res.json(updated);
    } catch (error) {
      console.error("Error updating credit authorization:", error);
      res.status(500).json({ error: "Error updating credit authorization" });
    }
  });

  // Rule-based Credit Analysis endpoint (free, instant)
  app.get("/api/credit-authorizations/:id/analyze-rules", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA), async (req, res) => {
    try {
      const { id } = req.params;

      const auth = await db.query.creditAuthorizations.findFirst({
        where: eq(creditAuthorizations.id, id),
        with: {
          quotation: {
            with: {
              customer: true,
            },
          },
          user: true,
        },
      });

      if (!auth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }

      // Tenant + empresa isolation: scope the auth via its quotation before analyzing.
      const scopedAuth = await createTenantScopedStorage(req).getCreditAuthorization(id);
      if (!scopedAuth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }

      const customer = auth.quotation.customer;
      const quotation = auth.quotation;

      // Get customer's invoice history
      const customerInvoices = await db.query.invoices.findMany({
        where: eq(invoices.customerId, customer.id),
        orderBy: (invoices, { desc }) => [desc(invoices.issuedAt)],
        limit: 50,
      });

      // Get customer's payment history
      const customerPayments = await db.query.payments.findMany({
        where: eq(payments.customerId, customer.id),
        orderBy: (payments, { desc }) => [desc(payments.paymentDate)],
        limit: 50,
      });

      // Calculate metrics
      const totalInvoices = customerInvoices.length;
      const overdueInvoices = customerInvoices.filter(inv => 
        inv.dueDate && new Date(inv.dueDate) < new Date() && parseFloat(inv.balanceDue || "0") > 0
      );
      const overdueAmount = overdueInvoices.reduce((sum, inv) => sum + parseFloat(inv.balanceDue || "0"), 0);
      const totalPaid = customerPayments.reduce((sum, pay) => sum + parseFloat(pay.amount || "0"), 0);
      const paidInvoices = customerInvoices.filter(inv => parseFloat(inv.balanceDue || "0") === 0);
      
      const creditLimit = parseFloat(customer.creditLimit || "0");
      const creditUsed = parseFloat(auth.creditUsed || "0");
      const creditAvailable = parseFloat(auth.creditAvailable || "0");
      const quotationTotal = parseFloat(quotation.total || "0");

      // Rule-based scoring system
      let score = 100;
      const positiveFactors: string[] = [];
      const negativeFactors: string[] = [];
      const conditions: string[] = [];

      // Rule 1: Credit limit check (-30 points if exceeds)
      const exceedsCreditLimit = quotationTotal > creditAvailable;
      if (exceedsCreditLimit) {
        score -= 30;
        negativeFactors.push(`El monto ($${quotationTotal.toLocaleString("es-MX")}) excede el crédito disponible ($${creditAvailable.toLocaleString("es-MX")})`);
        conditions.push("Solicitar anticipo o pago parcial");
      } else {
        positiveFactors.push("El monto está dentro del límite de crédito disponible");
      }

      // Rule 2: Overdue invoices (-25 points if has overdue)
      const hasOverdueBalance = overdueAmount > 0;
      if (hasOverdueBalance) {
        score -= 25;
        negativeFactors.push(`Tiene ${overdueInvoices.length} factura(s) vencida(s) por $${overdueAmount.toLocaleString("es-MX")}`);
        conditions.push("Regularizar saldos vencidos antes de autorizar");
      } else if (totalInvoices > 0) {
        positiveFactors.push("Sin facturas vencidas");
      }

      // Rule 3: Credit utilization (-15 points if over 80%)
      const creditUtilization = creditLimit > 0 ? (creditUsed / creditLimit) * 100 : 0;
      if (creditUtilization > 80) {
        score -= 15;
        negativeFactors.push(`Alta utilización de crédito (${creditUtilization.toFixed(1)}%)`);
        conditions.push("Considerar aumentar límite de crédito");
      } else if (creditUtilization > 50) {
        score -= 5;
        negativeFactors.push(`Utilización de crédito moderada (${creditUtilization.toFixed(1)}%)`);
      } else if (creditLimit > 0) {
        positiveFactors.push(`Baja utilización de crédito (${creditUtilization.toFixed(1)}%)`);
      }

      // Rule 4: Payment history (+10 if good history)
      if (paidInvoices.length >= 3) {
        positiveFactors.push(`Historial de pago con ${paidInvoices.length} facturas liquidadas`);
        score = Math.min(100, score + 10);
      } else if (totalInvoices === 0) {
        negativeFactors.push("Sin historial de crédito previo");
        score -= 10;
        conditions.push("Considerar crédito reducido para primera compra");
      }

      // Rule 5: Customer approved the quotation (+5)
      if (quotation.customerApprovedAt) {
        positiveFactors.push("Cotización aprobada formalmente por el cliente");
        score = Math.min(100, score + 5);
      }

      // Rule 6: Recent payments (+5)
      const recentPayments = customerPayments.filter(p => {
        const paymentDate = new Date(p.paymentDate);
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        return paymentDate >= thirtyDaysAgo;
      });
      if (recentPayments.length > 0) {
        positiveFactors.push(`${recentPayments.length} pago(s) registrado(s) en los últimos 30 días`);
        score = Math.min(100, score + 5);
      }

      // Ensure score is between 0 and 100
      score = Math.max(0, Math.min(100, score));

      // Determine risk level and recommendation
      let riskLevel: string;
      let recommendation: string;

      if (score >= 80) {
        riskLevel = "bajo";
        recommendation = "aprobar";
      } else if (score >= 60) {
        riskLevel = "medio";
        recommendation = conditions.length > 0 ? "aprobar_con_condiciones" : "aprobar";
      } else if (score >= 40) {
        riskLevel = "alto";
        recommendation = "revisar_manualmente";
      } else {
        riskLevel = "muy_alto";
        recommendation = "rechazar";
      }

      // Generate summary
      let summary = "";
      if (recommendation === "aprobar") {
        summary = `Cliente con buen perfil crediticio. Score ${score}/100 indica bajo riesgo.`;
      } else if (recommendation === "aprobar_con_condiciones") {
        summary = `Se puede aprobar con condiciones. Score ${score}/100 indica riesgo moderado.`;
      } else if (recommendation === "revisar_manualmente") {
        summary = `Requiere revisión manual. Score ${score}/100 indica factores de riesgo importantes.`;
      } else {
        summary = `Se recomienda rechazar. Score ${score}/100 indica alto riesgo de incumplimiento.`;
      }

      const analysis = {
        riskLevel,
        recommendation,
        score,
        summary,
        factors: {
          positive: positiveFactors,
          negative: negativeFactors,
        },
        conditions,
        reasoning: `Análisis automático basado en: límite de crédito, saldos vencidos, utilización de crédito, e historial de pagos.`,
      };

      const analysisContext = {
        customer: {
          name: customer.name,
          rfc: customer.rfc,
          creditLimit,
          creditUsed,
          creditAvailable,
          paymentTerms: (customer as any).paymentTerms || "Contado",
          createdAt: customer.createdAt,
        },
        quotation: {
          folio: quotation.folio,
          total: quotationTotal,
          validUntil: quotation.validUntil,
          customerApprovedAt: quotation.customerApprovedAt,
        },
        history: {
          totalInvoices,
          overdueInvoicesCount: overdueInvoices.length,
          overdueAmount,
          totalPaid,
          recentPaymentsCount: customerPayments.length,
        },
        analysis: {
          exceedsCreditLimit,
          creditUtilization: creditUtilization.toFixed(1),
          hasOverdueBalance,
        },
      };

      res.json({
        success: true,
        analysis,
        context: analysisContext,
        type: "rules",
      });
    } catch (error) {
      console.error("Error in rule-based credit analysis:", error);
      res.status(500).json({ error: "Error al analizar la solicitud de crédito" });
    }
  });

  // AI Credit Analysis endpoint (optional, uses credits)
  app.post("/api/credit-authorizations/:id/analyze", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA), async (req, res) => {
    try {
      const { id } = req.params;

      // Get the credit authorization with all related data
      const auth = await db.query.creditAuthorizations.findFirst({
        where: eq(creditAuthorizations.id, id),
        with: {
          quotation: {
            with: {
              customer: true,
            },
          },
          user: true,
        },
      });

      if (!auth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }

      // Tenant + empresa isolation: scope the auth via its quotation before analyzing.
      const scopedAuth = await createTenantScopedStorage(req).getCreditAuthorization(id);
      if (!scopedAuth) {
        return res.status(404).json({ error: "Autorización no encontrada" });
      }

      const customer = auth.quotation.customer;
      const quotation = auth.quotation;

      // Get customer's invoice history
      const customerInvoices = await db.query.invoices.findMany({
        where: eq(invoices.customerId, customer.id),
        orderBy: (invoices, { desc }) => [desc(invoices.issuedAt)],
        limit: 20,
      });

      // Get customer's payment history
      const customerPayments = await db.query.payments.findMany({
        where: eq(payments.customerId, customer.id),
        orderBy: (payments, { desc }) => [desc(payments.paymentDate)],
        limit: 20,
      });

      // Calculate metrics
      const totalInvoices = customerInvoices.length;
      const overdueInvoices = customerInvoices.filter(inv => 
        inv.dueDate && new Date(inv.dueDate) < new Date() && parseFloat(inv.balanceDue || "0") > 0
      );
      const overdueAmount = overdueInvoices.reduce((sum, inv) => sum + parseFloat(inv.balanceDue || "0"), 0);
      const totalPaid = customerPayments.reduce((sum, pay) => sum + parseFloat(pay.amount || "0"), 0);
      
      const creditLimit = parseFloat(customer.creditLimit || "0");
      const creditUsed = parseFloat(auth.creditUsed || "0");
      const creditAvailable = parseFloat(auth.creditAvailable || "0");
      const quotationTotal = parseFloat(quotation.total || "0");

      // Prepare context for AI analysis
      const analysisContext = {
        customer: {
          name: customer.name,
          rfc: customer.rfc,
          creditLimit,
          creditUsed,
          creditAvailable,
          paymentTerms: (customer as any).paymentTerms || "Contado",
          createdAt: customer.createdAt,
        },
        quotation: {
          folio: quotation.folio,
          total: quotationTotal,
          validUntil: quotation.validUntil,
          customerApprovedAt: quotation.customerApprovedAt,
        },
        history: {
          totalInvoices,
          overdueInvoicesCount: overdueInvoices.length,
          overdueAmount,
          totalPaid,
          recentPaymentsCount: customerPayments.length,
        },
        analysis: {
          exceedsCreditLimit: quotationTotal > creditAvailable,
          creditUtilization: creditLimit > 0 ? ((creditUsed / creditLimit) * 100).toFixed(1) : "N/A",
          hasOverdueBalance: overdueAmount > 0,
        },
      };

      // Initialize OpenAI client with Replit AI Integrations
      const openai = new OpenAI({
        apiKey: process.env.AI_INTEGRATIONS_OPENAI_API_KEY,
        baseURL: process.env.AI_INTEGRATIONS_OPENAI_BASE_URL,
      });

      const prompt = `Eres un analista de crédito experto para una empresa comercial mexicana. Analiza la siguiente solicitud de autorización de crédito y proporciona una evaluación detallada con recomendación.

DATOS DEL CLIENTE:
- Nombre: ${analysisContext.customer.name}
- RFC: ${analysisContext.customer.rfc}
- Límite de crédito: $${creditLimit.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
- Crédito utilizado: $${creditUsed.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
- Crédito disponible: $${creditAvailable.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
- Condiciones de pago: ${analysisContext.customer.paymentTerms}
- Cliente desde: ${format(new Date(analysisContext.customer.createdAt), "PP", { locale: es })}

COTIZACIÓN SOLICITADA:
- Folio: ${analysisContext.quotation.folio}
- Monto: $${quotationTotal.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
- Aprobada por cliente: ${analysisContext.quotation.customerApprovedAt ? "Sí" : "No"}

HISTORIAL:
- Total de facturas: ${totalInvoices}
- Facturas vencidas: ${overdueInvoices.length}
- Monto vencido: $${overdueAmount.toLocaleString("es-MX", { minimumFractionDigits: 2 })}
- Total pagado históricamente: $${totalPaid.toLocaleString("es-MX", { minimumFractionDigits: 2 })}

ANÁLISIS PRELIMINAR:
- Excede límite de crédito: ${analysisContext.analysis.exceedsCreditLimit ? "SÍ" : "NO"}
- Utilización del crédito: ${analysisContext.analysis.creditUtilization}%
- Tiene saldo vencido: ${analysisContext.analysis.hasOverdueBalance ? "SÍ" : "NO"}

Proporciona tu análisis en el siguiente formato JSON:
{
  "riskLevel": "bajo|medio|alto|muy_alto",
  "recommendation": "aprobar|aprobar_con_condiciones|rechazar|revisar_manualmente",
  "score": (número del 0 al 100 indicando la probabilidad de pago),
  "summary": "Resumen ejecutivo de 2-3 oraciones",
  "factors": {
    "positive": ["lista de factores positivos"],
    "negative": ["lista de factores negativos"]
  },
  "conditions": ["condiciones recomendadas si aplica"],
  "reasoning": "Explicación detallada del análisis"
}`;

      const completion = await openai.chat.completions.create({
        model: "gpt-4o-mini",
        messages: [
          {
            role: "system",
            content: "Eres un analista de crédito experto. Responde únicamente con JSON válido, sin markdown ni texto adicional.",
          },
          {
            role: "user",
            content: prompt,
          },
        ],
        temperature: 0.3,
        max_tokens: 1000,
      });

      const responseText = completion.choices[0]?.message?.content || "";
      
      // Parse the JSON response
      let analysis;
      try {
        // Remove potential markdown code blocks
        const jsonStr = responseText.replace(/```json\n?|\n?```/g, "").trim();
        analysis = JSON.parse(jsonStr);
      } catch (parseError) {
        console.error("Error parsing AI response:", parseError, responseText);
        analysis = {
          riskLevel: "revisar",
          recommendation: "revisar_manualmente",
          score: 50,
          summary: "No se pudo completar el análisis automático. Se requiere revisión manual.",
          factors: { positive: [], negative: ["Error en análisis automático"] },
          conditions: [],
          reasoning: responseText,
        };
      }

      res.json({
        success: true,
        analysis,
        context: analysisContext,
      });
    } catch (error) {
      console.error("Error analyzing credit authorization:", error);
      res.status(500).json({ error: "Error al analizar la solicitud de crédito" });
    }
  });

  // Orders endpoints
  app.get("/api/orders", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const allOrders = await scopedStorage.getAllOrders();
      res.json(allOrders);
    } catch (error) {
      console.error("Error fetching orders:", error);
      res.status(500).json({ error: "Error fetching orders" });
    }
  });

  app.post("/api/orders", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const validated = insertOrderSchema.parse({
        ...req.body,
        status: OrderStatus.PENDING,
      });
      const order = await scopedStorage.createOrder(validated);

      // Update quotation status to converted
      await scopedStorage.updateQuotation(validated.quotationId, {
        status: QuotationStatus.CONVERTED,
      });

      res.status(201).json(order);
    } catch (error) {
      console.error("Error creating order:", error);
      res.status(400).json({ error: "Error creating order" });
    }
  });

  app.patch("/api/orders/:id", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const currentOrder = await scopedStorage.getOrder(id);
      if (!currentOrder) return res.status(404).json({ error: "Order not found" });
      if ([OrderStatus.CANCELLED, OrderStatus.CLOSED].includes(currentOrder.status as any) && req.body?.status) {
        return res.status(409).json({ error: "No se puede reactivar un pedido finalizado" });
      }
      const updateData = { ...req.body };
      // empresaId is an immutable inherited invariant; never allow reassignment via update.
      delete updateData.empresaId;

      // Terminal statuses must go through their dedicated admin-only endpoints
      // (POST /close, POST /cancel). Block them here to prevent bypassing role checks.
      if (updateData.status === OrderStatus.CLOSED || updateData.status === OrderStatus.CANCELLED) {
        return res.status(403).json({ error: "Usa la opción de Cerrar o Cancelar pedido (solo administradores)" });
      }

      // Convert estimatedDelivery string to Date object if present
      if (updateData.estimatedDelivery) {
        updateData.estimatedDelivery = new Date(updateData.estimatedDelivery);
      }
      
      const [updatedOrder] = await db.update(orders).set({
        ...updateData,
        lastUpdatedBy: req.user!.id,
        updatedAt: new Date(),
      }).where(and(
        eq(orders.id, id),
        eq(orders.tenantId, currentOrder.tenantId),
        ...(updateData.status ? [notInArray(orders.status, [OrderStatus.CANCELLED, OrderStatus.CLOSED])] : []),
      )).returning();
      if (!updatedOrder) {
        return res.status(409).json({ error: "El pedido fue finalizado mientras se editaba" });
      }
      res.json(updatedOrder);
    } catch (error) {
      console.error("Error updating order:", error);
      res.status(500).json({ error: "Error updating order" });
    }
  });

  // Cancel only the unfulfilled remainder; existing releases and financial documents stay intact.
  app.post("/api/orders/:id/cancel", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const { reason } = z.object({ reason: z.string().trim().max(1000).default("") }).parse(req.body ?? {});
      const stamp = format(new Date(), "dd/MM/yyyy");

      const existing = await scopedStorage.getOrder(id);
      if (!existing) {
        return res.status(404).json({ error: "Order not found" });
      }
      if ([OrderStatus.CANCELLED, OrderStatus.CLOSED, OrderStatus.DELIVERED].includes(existing.status as any)) {
        return res.status(409).json({ error: "El pedido ya está finalizado" });
      }

      const updatedOrder = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(orders)
          .where(and(eq(orders.id, id), eq(orders.tenantId, existing.tenantId)))
          .for("update");
        if (!locked || [OrderStatus.CANCELLED, OrderStatus.CLOSED, OrderStatus.DELIVERED].includes(locked.status as any)) {
          throw new Error("El pedido ya está finalizado");
        }
        const items = await tx.query.quotationItems.findMany({
          where: eq(quotationItems.quotationId, locked.quotationId),
        });
        const releases = await tx.query.orderReleases.findMany({
          where: eq(orderReleases.orderId, id),
        });
        const releasedByItem = new Map<string, number>();
        for (const release of releases) {
          releasedByItem.set(release.quotationItemId,
            (releasedByItem.get(release.quotationItemId) ?? 0) + Number(release.quantityReleased));
        }
        const pendingItems = items.map(item => ({
          item,
          remaining: Math.max(0, Math.round((Number(item.quantity) - (releasedByItem.get(item.id) ?? 0)) * 100) / 100),
        })).filter(({ remaining }) => remaining > 0);
        if (!pendingItems.length) throw new Error("No hay equipos pendientes por cancelar");

        const cancelledLines = pendingItems.map(({ item, remaining }) =>
          `${remaining} ${item.unitOfMeasure} ${item.productCode || item.productName} — ${(remaining * Number(item.unitPrice)).toFixed(2)} ${item.currency}`);
        const cancelNote = [
          `[Resto cancelado ${stamp} por ${req.user!.fullName || req.user!.username}]`,
          ...(reason ? [`Motivo: ${reason}`] : []),
          ...cancelledLines,
          "Valores pendientes antes de impuestos. Las liberaciones, facturas y embarques existentes se conservan.",
        ].join("\n");
        const [updated] = await tx.update(orders).set({
          status: OrderStatus.CANCELLED,
          factoryNotes: locked.factoryNotes ? `${locked.factoryNotes}\n${cancelNote}` : cancelNote,
          lastUpdatedBy: req.user!.id,
          updatedAt: new Date(),
        }).where(eq(orders.id, id)).returning();
        return updated;
      });
      res.json(updatedOrder);

      // Notify admin users about the cancellation (fire-and-forget)
      if (existing.tenantId) {
        const cancelledByName = req.user!.fullName || req.user!.username;
        const protocol = req.protocol || "https";
        const host = req.get("host") || "localhost:5000";
        (async () => {
          try {
            const adminUsers = await getTenantEmailUsers(existing.tenantId, [UserRole.ADMIN]);
            const adminEmails = adminUsers
              .filter((u) => u.email && u.email.includes("@"))
              .map((u) => ({ email: u.email!, name: u.fullName || u.username }));
            if (adminEmails.length === 0) {
              console.warn(`[CancelEmail] No admin emails found for tenant ${existing.tenantId}`);
              return;
            }

            const quotation = await db.query.quotations.findFirst({
              where: eq(quotations.id, existing.quotationId),
            });
            const customer = quotation
              ? await db.query.customers.findFirst({ where: eq(customers.id, quotation.customerId) })
              : undefined;
            const tenant = await db.query.tenants.findFirst({
              where: eq(tenants.id, existing.tenantId),
            });

            const { sendOrderCancellationEmail } = await import("./email-service");
            await sendOrderCancellationEmail({
              to: adminEmails,
              orderData: {
                folio: quotation?.folio || existing.id,
                customerName: customer?.name || "Cliente",
                cancelledBy: cancelledByName,
                cancelDate: stamp,
                reason,
              },
              orderUrl: `${protocol}://${host}/orders`,
              tenantName: tenant?.name || "Nexxo",
            });
          } catch (emailErr: any) {
            console.error("[CancelEmail] Notification failed:", emailErr?.message || emailErr);
          }
        })();
      }
    } catch (error) {
      console.error("Error cancelling order:", error);
      if (error instanceof z.ZodError) return res.status(400).json({ error: "Motivo inválido" });
      if (error instanceof Error && (
        error.message === "No hay equipos pendientes por cancelar"
        || error.message === "El pedido ya está finalizado"
      )) return res.status(409).json({ error: error.message });
      res.status(500).json({ error: "Error cancelling order" });
    }
  });

  app.post("/api/orders/:id/close", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;

      const existing = await scopedStorage.getOrder(id);
      if (!existing) {
        return res.status(404).json({ error: "Order not found" });
      }
      if (existing.status === OrderStatus.CLOSED) {
        return res.status(400).json({ error: "El pedido ya está cerrado" });
      }
      if (existing.status === OrderStatus.CANCELLED) {
        return res.status(400).json({ error: "No se puede cerrar un pedido cancelado" });
      }
      // Admins can close any non-terminal order (any status except already closed/cancelled)

      const stamp = format(new Date(), "dd/MM/yyyy");
      const closeNote = `[Cerrado ${stamp} por ${req.user!.fullName || req.user!.username}]`;
      const factoryNotes = existing.factoryNotes ? `${existing.factoryNotes}\n${closeNote}` : closeNote;

      const [updatedOrder] = await db.update(orders).set({
        status: OrderStatus.CLOSED,
        factoryNotes,
        lastUpdatedBy: req.user!.id,
        updatedAt: new Date(),
      }).where(and(
        eq(orders.id, id),
        eq(orders.tenantId, existing.tenantId),
        notInArray(orders.status, [OrderStatus.CANCELLED, OrderStatus.CLOSED]),
      )).returning();
      if (!updatedOrder) {
        return res.status(409).json({ error: "El pedido ya está finalizado" });
      }
      res.json(updatedOrder);
    } catch (error) {
      console.error("Error closing order:", error);
      res.status(500).json({ error: "Error closing order" });
    }
  });

  // Get order with full details including quotation items and releases
  app.get("/api/orders/:id/details", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const order = await db.query.orders.findFirst({
        where: eq(orders.id, id),
        with: {
          quotation: {
            with: {
              customer: true,
              items: {
                with: {
                  product: true,
                },
              },
            },
          },
        },
      });

      // Tenant + empresa isolation: never expose another tenant's/empresa's order by direct ID.
      if (!assertTenantScope(req, res, order, {
        notFoundMessage: "Order not found",
        forbiddenMessage: "No autorizado para acceder a este pedido",
        checkEmpresa: true,
      })) {
        return;
      }

      // Get all releases for this order
      const scopedStorage = createTenantScopedStorage(req);
      const releases = await scopedStorage.getOrderReleases(id);

      res.json({ ...order, releases });
    } catch (error) {
      console.error("Error fetching order details:", error);
      res.status(500).json({ error: "Error fetching order details" });
    }
  });

  // Modify the equipment list of an order before any release exists.
  // This is deliberately separate from the general quotation editor: once a
  // quotation is an order, only an administrator may change its equipment.
  app.put("/api/orders/:id/equipment", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const payload = z.object({
        items: z.array(z.object({
          id: z.string().min(1).optional(),
          productId: z.string().min(1),
          quantity: z.coerce.number().positive().max(999999),
          unitPrice: z.coerce.number().finite().min(0).max(999999999),
        })).min(1, "El pedido debe conservar al menos un equipo"),
        comment: z.string().trim().max(2000, "El comentario no puede exceder 2000 caracteres").optional().default(""),
      }).parse(req.body);
      const requestedItems = payload.items;

      const scopedStorage = createTenantScopedStorage(req);
      const order = await scopedStorage.getOrder(id);
      if (!order) {
        return res.status(404).json({ error: "Pedido no encontrado" });
      }

      const editableStatuses = [OrderStatus.PENDING, OrderStatus.IN_PRODUCTION, OrderStatus.READY];
      if (!editableStatuses.includes(order.status as any)) {
        return res.status(400).json({ error: "Los equipos solo se pueden modificar antes de liberar o embarcar el pedido" });
      }

      const releases = await scopedStorage.getOrderReleases(id);
      if (releases.length > 0) {
        return res.status(400).json({ error: "No se pueden modificar los equipos porque el pedido ya tiene liberaciones" });
      }

      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.id, order.quotationId),
      });
      if (!quotation || quotation.tenantId !== order.tenantId || quotation.empresaId !== order.empresaId) {
        return res.status(404).json({ error: "Cotización del pedido no encontrada" });
      }

      const existingItems = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, quotation.id),
      });
      const existingById = new Map(existingItems.map(item => [item.id, item]));
      const requestedExistingIds = requestedItems.flatMap(item => item.id ? [item.id] : []);
      if (new Set(requestedExistingIds).size !== requestedExistingIds.length) {
        return res.status(400).json({ error: "La lista contiene equipos duplicados" });
      }
      for (const item of requestedItems) {
        if (item.id) {
          const existing = existingById.get(item.id);
          if (!existing || existing.productId !== item.productId) {
            return res.status(400).json({ error: "Uno de los equipos no pertenece a este pedido" });
          }
        }
      }

      // Preserve duplicate product rows that already exist in legacy orders so
      // admins can still edit their quantities. New rows may not duplicate an
      // existing product, and may not duplicate each other.
      const existingProductIds = new Set(
        requestedItems
          .filter(item => item.id)
          .map(item => existingById.get(item.id!)?.productId)
          .filter((productId): productId is string => Boolean(productId)),
      );
      const newProductIds = requestedItems.filter(item => !item.id).map(item => item.productId);
      if (
        new Set(newProductIds).size !== newProductIds.length
        || newProductIds.some(productId => existingProductIds.has(productId))
      ) {
        return res.status(400).json({ error: "Un producto nuevo no puede repetirse en el pedido" });
      }

      const productIds = [...new Set(requestedItems.map(item => item.productId))];
      const selectedProducts = await db.query.products.findMany({
        where: and(
          inArray(products.id, productIds),
          eq(products.tenantId, order.tenantId),
        ),
      });
      const productsById = new Map(selectedProducts.map(product => [product.id, product]));
      if (selectedProducts.length !== productIds.length) {
        return res.status(400).json({ error: "Uno de los productos no está disponible para esta compañía" });
      }

      const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, order.tenantId) });
      const isEnglishTenant = tenant?.locale?.toLowerCase().startsWith("en") ?? false;
      const quoteTaxRate = Number(quotation.taxRate || 0);

      await db.transaction(async (tx) => {
        const keepIds = new Set(requestedExistingIds);
        const deleteIds = existingItems.filter(item => !keepIds.has(item.id)).map(item => item.id);
        if (deleteIds.length > 0) {
          await tx.delete(quotationItems).where(inArray(quotationItems.id, deleteIds));
        }

        for (const [position, requested] of requestedItems.entries()) {
          const product = productsById.get(requested.productId)!;
          const existing = requested.id ? existingById.get(requested.id) : undefined;
          const unitPrice = requested.unitPrice;
          const listPrice = Number(existing?.listPrice ?? product.listPrice);
          const taxRate = isEnglishTenant ? quoteTaxRate : Number(existing?.taxRate ?? product.taxRate);
          const subtotal = requested.quantity * unitPrice;
          const taxAmount = subtotal * taxRate / 100;
          const discountAmount = Math.max(listPrice - unitPrice, 0);
          const discountPercent = listPrice > 0 ? discountAmount / listPrice * 100 : 0;
          const values = {
            quantity: requested.quantity.toFixed(2),
            unitPrice: unitPrice.toFixed(2),
            discountPercent: discountPercent.toFixed(2),
            discountAmount: discountAmount.toFixed(2),
            position,
            subtotal: subtotal.toFixed(2),
            taxRate: taxRate.toFixed(2),
            taxAmount: taxAmount.toFixed(2),
            total: (subtotal + taxAmount).toFixed(2),
          };

          if (existing) {
            await tx.update(quotationItems).set(values).where(eq(quotationItems.id, existing.id));
          } else {
            await tx.insert(quotationItems).values({
              quotationId: quotation.id,
              productId: product.id,
              productCode: product.code,
              productName: product.name,
              description: product.description,
              unitOfMeasure: product.unitOfMeasure,
              listPrice: listPrice.toFixed(2),
              exceedsMaxDiscount: false,
              currency: product.currency,
              ...values,
            });
          }
        }

        let finalItems = await tx.query.quotationItems.findMany({
          where: eq(quotationItems.quotationId, quotation.id),
          orderBy: (items, { asc }) => [asc(items.position)],
        });

        if (isEnglishTenant) {
          const allocation = allocateManualTaxToLines(
            finalItems.map(item => Number(item.subtotal || 0)),
            quoteTaxRate,
            Number(quotation.globalDiscount || 0),
          );
          await Promise.all(finalItems.map((item, index) => tx.update(quotationItems).set({
            taxRate: quoteTaxRate.toFixed(2),
            taxAmount: allocation.lines[index].taxAmount.toFixed(2),
            total: allocation.lines[index].total.toFixed(2),
          }).where(eq(quotationItems.id, item.id))));
          await tx.update(quotations).set({
            subtotal: allocation.totals.subtotal.toFixed(2),
            tax: allocation.totals.tax.toFixed(2),
            total: (allocation.totals.total + Number(quotation.shippingCost || 0)).toFixed(2),
          }).where(eq(quotations.id, quotation.id));
        } else {
          const exchangeRate = Math.max(Number(quotation.exchangeRate) || 18, 0.0001);
          const quoteCurrency = quotation.currency || "AMBAS";
          const toQuoteCurrency = (amount: number, itemCurrency: string) => {
            if (quoteCurrency === "AMBAS") return itemCurrency === "USD" ? amount * exchangeRate : amount;
            if (itemCurrency === quoteCurrency) return amount;
            if (itemCurrency === "USD" && quoteCurrency === "MXN") return amount * exchangeRate;
            if (itemCurrency === "MXN" && quoteCurrency === "USD") return amount / exchangeRate;
            return amount;
          };
          const subtotal = finalItems.reduce((sum, item) =>
            sum + toQuoteCurrency(Number(item.subtotal || 0), item.currency), 0);
          const rawTax = finalItems.reduce((sum, item) =>
            sum + toQuoteCurrency(Number(item.taxAmount || 0), item.currency), 0);
          const totals = calculateQuotationTotals({
            subtotal,
            globalDiscount: Number(quotation.globalDiscount || 0),
            automaticTaxRate: subtotal > 0 ? rawTax / subtotal * 100 : 0,
            shippingCost: Number(quotation.shippingCost || 0),
          });
          const totalSavings = finalItems.reduce((sum, item) =>
            sum + toQuoteCurrency(
              Number(item.quantity || 0) * Number(item.discountAmount || 0),
              item.currency,
            ), 0) + totals.discount;
          await tx.update(quotations).set({
            subtotal: totals.subtotal.toFixed(2),
            tax: totals.tax.toFixed(2),
            total: totals.total.toFixed(2),
            totalSavings: totalSavings.toFixed(2),
          }).where(eq(quotations.id, quotation.id));
        }

        if (payload.comment) {
          const factoryNotes = order.factoryNotes
            ? `${order.factoryNotes}\n${payload.comment}`
            : payload.comment;
          await tx.update(orders).set({
            factoryNotes,
            lastUpdatedBy: req.user!.id,
            updatedAt: new Date(),
          }).where(eq(orders.id, order.id));
        }
      });

      const updatedItems = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, quotation.id),
        with: { product: true },
        orderBy: (items, { asc }) => [asc(items.position)],
      });
      res.json({ items: updatedItems });
    } catch (error) {
      console.error("Error updating order equipment:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.issues[0]?.message || "Lista de equipos inválida" });
      }
      res.status(500).json({ error: "Error al modificar los equipos del pedido" });
    }
  });

  // Get order releases
  app.get("/api/orders/:id/releases", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const releases = await scopedStorage.getOrderReleases(id);
      res.json(releases);
    } catch (error) {
      console.error("Error fetching order releases:", error);
      res.status(500).json({ error: "Error fetching order releases" });
    }
  });

  // Create order release (partial or total release of products)
  // Roles allowed: ADMIN, VENTAS_LOGISTICA, EMBARQUES
  app.post("/api/orders/:id/releases", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.VENTAS_LOGISTICA, UserRole.EMBARQUES), async (req, res) => {
    try {
      const { id } = req.params;
      const { createInvoice, createShipment, shipmentData, ...releaseData } = req.body;
      
      // Validate shipmentData if createShipment is requested
      if (createShipment && shipmentData) {
        const validTransportTypes = ["propio", "paqueteria"];
        if (shipmentData.transportType && !validTransportTypes.includes(shipmentData.transportType)) {
          return res.status(400).json({ error: "Tipo de transporte inválido. Debe ser 'propio' o 'paqueteria'" });
        }
      }
      
      const order = await db.query.orders.findFirst({
        where: eq(orders.id, id),
        with: {
          quotation: {
            with: {
              customer: true,
              items: {
                with: {
                  product: true,
                },
              },
            },
          },
        },
      });

      if (!order) {
        return res.status(404).json({ error: "Order not found" });
      }
      if (!assertTenantScope(req, res, order, {
        notFoundMessage: "Order not found",
        forbiddenMessage: "No autorizado para acceder a este pedido",
        checkEmpresa: true,
      })) return;
      if ([OrderStatus.CANCELLED, OrderStatus.CLOSED, OrderStatus.DELIVERED].includes(order.status as any)) {
        return res.status(409).json({ error: "No se pueden liberar equipos de un pedido finalizado" });
      }

      // VALIDATE FIRST before creating any records to prevent orphaned invoices/shipments
      const quotationItem = order.quotation.items.find(i => i.id === releaseData.quotationItemId);
      if (!quotationItem) {
        return res.status(400).json({ error: "Producto no encontrado en la cotización" });
      }

      // Validate quantity
      const quantityToRelease = Number(releaseData.quantityReleased);
      if (!Number.isFinite(quantityToRelease) || quantityToRelease <= 0) {
        return res.status(400).json({ error: "Cantidad inválida" });
      }
      // Pre-validate release data schema (without invoice/shipment IDs for now)
      insertOrderReleaseSchema.parse({
        quotationItemId: releaseData.quotationItemId,
        quantityReleased: String(releaseData.quantityReleased),
        orderId: id,
        releasedById: req.user!.id,
        notes: releaseData.notes,
      });

      // Lock the same order row as cancellation. The balance check, documents,
      // release and status change commit together, so neither action can pass
      // validation against a stale order or leave orphan financial documents.
      const created = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(orders).where(eq(orders.id, id)).for("update");
        if (!locked || [OrderStatus.CANCELLED, OrderStatus.CLOSED, OrderStatus.DELIVERED].includes(locked.status as any)) {
          throw new Error("No se pueden liberar equipos de un pedido finalizado");
        }
        const currentItems = await tx.query.quotationItems.findMany({
          where: eq(quotationItems.quotationId, locked.quotationId),
        });
        const currentItem = currentItems.find(item => item.id === releaseData.quotationItemId);
        if (!currentItem) throw new Error("Producto no encontrado en el pedido");
        const previousReleases = await tx.query.orderReleases.findMany({
          where: eq(orderReleases.orderId, id),
        });
        const releasedByItem = new Map<string, number>();
        for (const previous of previousReleases) {
          releasedByItem.set(previous.quotationItemId,
            (releasedByItem.get(previous.quotationItemId) ?? 0) + Number(previous.quantityReleased));
        }
        if (quantityToRelease > Number(currentItem.quantity) - (releasedByItem.get(currentItem.id) ?? 0) + 0.00001) {
          throw new Error("La cantidad supera el saldo pendiente de este equipo");
        }

        let invoiceId: string | undefined;
        let shipmentId: string | undefined;
        if (createInvoice) {
          const subtotal = Number(currentItem.unitPrice) * quantityToRelease;
          const customerRfc = order.quotation.customer?.rfc ?? "";
          const tenant = await tx.query.tenants.findFirst({ where: eq(tenants.id, order.quotation.tenantId) });
          const isEnglishTenant = tenant?.locale?.toLowerCase().startsWith("en") ?? false;
          const itemTaxRate = isEnglishTenant
            ? Number(order.quotation.taxRate ?? 0) / 100
            : customerRfc === "XEXX010101000" ? 0 : Number(currentItem.taxRate ?? 16) / 100;
          const tax = subtotal * itemTaxRate;
          const [invoice] = await tx.insert(invoices).values({
            tenantId: locked.tenantId,
            orderId: id,
            customerId: order.quotation.customerId,
            serie: "A",
            folio: `INV-${Date.now()}`,
            subtotal: subtotal.toFixed(2),
            tax: tax.toFixed(2),
            total: (subtotal + tax).toFixed(2),
            balanceDue: (subtotal + tax).toFixed(2),
            currency: order.quotation.currency || (isEnglishTenant ? "USD" : "MXN"),
          }).returning();
          invoiceId = invoice.id;
        }
        if (createShipment && shipmentData) {
          const existingPending = await tx.query.shipments.findFirst({
            where: and(eq(shipments.orderId, id), eq(shipments.status, "pending")),
            orderBy: (s, { asc }) => [asc(s.createdAt)],
          });
          if (existingPending) {
            shipmentId = existingPending.id;
          } else {
            const [shipment] = await tx.insert(shipments).values({
              tenantId: locked.tenantId,
              empresaId: locked.empresaId,
              orderId: id,
              transporter: shipmentData.transporter || "Por definir",
              transportType: shipmentData.transportType || "propio",
              trackingNumber: shipmentData.trackingNumber,
              driverName: shipmentData.driverName,
              vehiclePlates: shipmentData.vehiclePlates,
            }).returning();
            shipmentId = shipment.id;
          }
        }
        const [release] = await tx.insert(orderReleases).values({
          quotationItemId: currentItem.id,
          quantityReleased: String(releaseData.quantityReleased),
          orderId: id,
          releasedById: req.user!.id,
          notes: releaseData.notes,
          invoiceId,
          shipmentId,
        }).returning();
        releasedByItem.set(currentItem.id, (releasedByItem.get(currentItem.id) ?? 0) + quantityToRelease);
        const allFullyReleased = currentItems.every(item =>
          (releasedByItem.get(item.id) ?? 0) >= Number(item.quantity) - 0.00001);
        await tx.update(orders).set({
          status: allFullyReleased ? OrderStatus.SHIPPED : OrderStatus.PARTIALLY_RELEASED,
          updatedAt: new Date(),
        }).where(eq(orders.id, id));
        return { release, invoiceId, shipmentId };
      });

      res.status(201).json(created);
    } catch (error: any) {
      console.error("Error creating order release:", error);
      res.status(400).json({ error: error.message || "Error creating order release" });
    }
  });

  // ─── ORDER RELEASE ──────────────────────────────────────────────────────────

  const releaseActionSchema = z.object({
    releaseNotes: z.string().trim().max(10000).optional(),
  });

  app.get("/api/order-release", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { status } = req.query as { status?: string };
      const resolvedTenantId = req.tenant?.id || req.user?.tenantId || null;

      const orderRows = await db.query.orders.findMany({
        where: resolvedTenantId ? eq(orders.tenantId, resolvedTenantId) : undefined,
        with: {
          quotation: {
            with: {
              customer: true,
              items: true,
              user: true,
            },
          },
        },
        orderBy: (o, { desc }) => [desc(o.createdAt)],
      });

      // Get shipments for shipping dates
      const allShipments = await db.query.shipments.findMany({
        where: resolvedTenantId ? eq(shipments.tenantId, resolvedTenantId) : undefined,
      });
      const shipmentByOrder = new Map(allShipments.map(s => [s.orderId, s]));

      // Get credit authorizations for release dates
      const allCreditAuths = await db.query.creditAuthorizations.findMany({
        where: resolvedTenantId
          ? sql`${creditAuthorizations.quotationId} IN (SELECT id FROM quotations WHERE tenant_id = ${resolvedTenantId})`
          : undefined,
      });
      const creditAuthByQuotation = new Map(allCreditAuths.map(c => [c.quotationId, c]));

      // Get releasedBy user names
      const releasedByIds = [...new Set(orderRows.map(o => o.releasedById).filter(Boolean))] as string[];
      const releasedByUsers = releasedByIds.length > 0
        ? await db.query.users.findMany({ where: sql`${users.id} = ANY(${sql.raw(`ARRAY['${releasedByIds.join("','")}']::varchar[]`)})` })
        : [];
      const releasedByMap = new Map(releasedByUsers.map(u => [u.id, u]));

      let filtered = orderRows;
      if (status === "pending") {
        filtered = orderRows.filter(o => o.releaseStatus === "pending" &&
          ![OrderStatus.CANCELLED, OrderStatus.CLOSED].includes(o.status as any));
      } else if (status === "history") {
        filtered = orderRows.filter(o => o.releaseStatus === "approved" || o.releaseStatus === "rejected" || o.releaseStatus === "closed");
      }

      // Empresa (brand) names so the release page can label each order.
      const releaseEmpresaMap = new Map<string, string>();
      {
        const empresaRows = await db.select({ id: empresas.id, name: empresas.name }).from(empresas)
          .where(resolvedTenantId ? eq(empresas.tenantId, resolvedTenantId) : undefined);
        empresaRows.forEach(e => releaseEmpresaMap.set(e.id, e.name));
      }

      const result = filtered.map(o => {
        const shipment = shipmentByOrder.get(o.id);
        const creditAuth = creditAuthByQuotation.get(o.quotationId);
        const releasedBy = o.releasedById ? releasedByMap.get(o.releasedById) : null;
        const quotation = o.quotation as any;
        const vendedor = quotation?.user;
        const rawCurrency = quotation?.currency;
        const safeCurrency = rawCurrency && /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : "MXN";
        return {
          id: o.id,
          folio: quotation?.folio || o.id.substring(0, 8),
          empresaId: o.empresaId ?? null,
          empresaName: o.empresaId ? releaseEmpresaMap.get(o.empresaId) ?? null : null,
          customerName: quotation?.customer?.name || "—",
          customerRfc: quotation?.customer?.rfc || null,
          vendedorName: vendedor?.fullName || "—",
          vendedorEmail: vendedor?.email || null,
          purchaseOrder: quotation?.purchaseOrder || null,
          quotationTotal: quotation?.total || "0",
          currency: safeCurrency,
          creditReleaseDate: creditAuth?.authorizedAt || null,
          shippingDate: shipment?.shippedAt || null,
          notes: quotation?.notes || null,
          releaseStatus: o.releaseStatus,
          releaseNotes: o.releaseNotes || null,
          releasedAt: o.releasedAt || null,
          releasedByName: releasedBy?.fullName || null,
          createdAt: o.createdAt,
          paymentTerms: quotation?.paymentTerms || null,
          deliveryTime: quotation?.deliveryTime || null,
          conditions: quotation?.conditions || null,
          subtotal: quotation?.subtotal || "0",
          globalDiscount: quotation?.globalDiscount || "0",
          tax: quotation?.tax || "0",
          exchangeRate: quotation?.exchangeRate || null,
          shippingHandledByJoper: quotation?.shippingHandledByJoper || false,
          shippingMethod: quotation?.shippingMethod || null,
          shippingCost: quotation?.shippingCost || "0",
          quotationId: o.quotationId,
          items: (quotation?.items || []).map((item: any) => ({
            id: item.id,
            productCode: item.productCode || null,
            productName: item.productName,
            quantity: item.quantity,
            unitOfMeasure: item.unitOfMeasure,
            unitPrice: item.unitPrice || "0",
            discountPercent: item.discountPercent || "0",
            subtotal: item.subtotal || "0",
            currency: item.currency || safeCurrency,
          })),
        };
      });

      res.json(result);
    } catch (error) {
      console.error("Error fetching order release list:", error);
      res.status(500).json({ error: "Error fetching orders" });
    }
  });

  app.post("/api/order-release/:id/approve", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const parsed = releaseActionSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: "Comentarios inválidos: usa texto de hasta 10,000 caracteres" });
      const resolvedTenantId = req.tenant?.id || req.user?.tenantId || null;

      const order = await db.query.orders.findFirst({
        where: and(eq(orders.id, id), resolvedTenantId ? eq(orders.tenantId, resolvedTenantId) : undefined),
        with: {
          quotation: {
            with: { customer: true, user: true },
          },
        },
      });

      if (!order) return res.status(404).json({ error: "Pedido no encontrado en la compañía seleccionada" });
      if (order.releaseStatus !== "pending") return res.status(409).json({ error: "El pedido ya no está pendiente de liberación. Actualiza la lista" });
      if ([OrderStatus.CANCELLED, OrderStatus.CLOSED].includes(order.status as any)) {
        return res.status(409).json({ error: "El pedido ya está finalizado" });
      }

      const approveNotes = parsed.data.releaseNotes;
      const [approved] = await db.update(orders).set({
        releaseStatus: OrderReleaseStatus.APPROVED,
        releasedById: req.user!.id,
        releasedAt: new Date(),
        updatedAt: new Date(),
        ...(approveNotes?.trim() && { releaseNotes: approveNotes.trim() }),
      }).where(and(
        eq(orders.id, id),
        eq(orders.tenantId, order.tenantId),
        eq(orders.releaseStatus, OrderReleaseStatus.PENDING),
        notInArray(orders.status, [OrderStatus.CANCELLED, OrderStatus.CLOSED]),
      )).returning({ id: orders.id });
      if (!approved) return res.status(409).json({ error: "El pedido ya fue procesado o finalizado. Actualiza la lista" });

      // Skip email if the order is already past the initial stage (in production,
      // shipped, delivered, etc.) — avoids spam when approving backlog orders.
      const ADVANCED_STATUSES = [
        OrderStatus.IN_PRODUCTION,
        OrderStatus.READY,
        OrderStatus.PARTIALLY_RELEASED,
        OrderStatus.RELEASED,
        OrderStatus.SHIPPED,
        OrderStatus.DELIVERED,
      ];
      const skipEmail = ADVANCED_STATUSES.includes(order.status as any);

      if (!skipEmail) {
        // Send email notifications (fire and forget)
        (async () => {
          try {
            const { sendOrderReleaseEmail } = await import("./quotation-email-service");
            const quotation = order.quotation as any;
            const company = await db.query.tenants.findFirst({ where: eq(tenants.id, order.tenantId), columns: { name: true } });
            const tenantName = company?.name || "Nexxo";
            const releasedByName = req.user!.fullName;

            // Collect recipients: vendedor + C&C + admins (not the customer)
            const allUsers = await getTenantEmailUsers(order.tenantId);
            const recipients = allUsers
              .filter(u => [UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.VENTAS_LOGISTICA].includes(u.role as any) || u.id === quotation?.userId)
              .filter(u => u.email)
              .map(u => ({ email: u.email!, name: u.fullName }));

            const uniqueRecipients = [...new Map(recipients.map(r => [r.email, r])).values()];

            const total = new Intl.NumberFormat("es-MX", {
              style: "currency",
              currency: quotation?.currency || "MXN",
            }).format(parseFloat(quotation?.total || "0"));

            await sendOrderReleaseEmail({
              status: "approved",
              orderFolio: quotation?.folio || id,
              customerName: quotation?.customer?.name || "—",
              quotationTotal: total,
              tenantName,
              releasedByName,
              recipients: uniqueRecipients,
            });
          } catch (emailErr) {
            console.warn("[OrderRelease] Approve email failed:", emailErr);
          }
        })();
      }

      res.json({ success: true });
    } catch (error) {
      console.error("Error approving order release:", error);
      res.status(500).json({ error: "No se pudo guardar la liberación del pedido. Revisa el registro de errores del servidor" });
    }
  });

  app.post("/api/order-release/:id/reject", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const parsed = releaseActionSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: "Comentarios inválidos: usa texto de hasta 10,000 caracteres" });
      const { releaseNotes } = parsed.data;
      if (!releaseNotes?.trim()) return res.status(400).json({ error: "Motivo de rechazo requerido" });

      const resolvedTenantId = req.tenant?.id || req.user?.tenantId || null;

      const order = await db.query.orders.findFirst({
        where: and(eq(orders.id, id), resolvedTenantId ? eq(orders.tenantId, resolvedTenantId) : undefined),
        with: {
          quotation: {
            with: { customer: true, user: true },
          },
        },
      });

      if (!order) return res.status(404).json({ error: "Pedido no encontrado en la compañía seleccionada" });
      if (order.releaseStatus !== "pending") return res.status(409).json({ error: "El pedido ya no está pendiente de liberación. Actualiza la lista" });
      if ([OrderStatus.CANCELLED, OrderStatus.CLOSED].includes(order.status as any)) {
        return res.status(409).json({ error: "El pedido ya está finalizado" });
      }

      const [rejected] = await db.update(orders).set({
        releaseStatus: OrderReleaseStatus.REJECTED,
        releaseNotes: releaseNotes.trim(),
        releasedById: req.user!.id,
        releasedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(
        eq(orders.id, id),
        eq(orders.tenantId, order.tenantId),
        eq(orders.releaseStatus, OrderReleaseStatus.PENDING),
        notInArray(orders.status, [OrderStatus.CANCELLED, OrderStatus.CLOSED]),
      )).returning({ id: orders.id });
      if (!rejected) return res.status(409).json({ error: "El pedido ya fue procesado o finalizado. Actualiza la lista" });

      // Send email notifications (fire and forget)
      (async () => {
        try {
          const { sendOrderReleaseEmail } = await import("./quotation-email-service");
          const quotation = order.quotation as any;
          const company = await db.query.tenants.findFirst({ where: eq(tenants.id, order.tenantId), columns: { name: true } });
          const tenantName = company?.name || "Nexxo";
          const releasedByName = req.user!.fullName;

          const allUsers = await getTenantEmailUsers(order.tenantId);
          const recipients = allUsers
            .filter(u => [UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.VENTAS_LOGISTICA].includes(u.role as any) || u.id === quotation?.userId)
            .filter(u => u.email)
            .map(u => ({ email: u.email!, name: u.fullName }));

          const uniqueRecipients = [...new Map(recipients.map(r => [r.email, r])).values()];

          const total = new Intl.NumberFormat("es-MX", {
            style: "currency",
            currency: quotation?.currency || "MXN",
          }).format(parseFloat(quotation?.total || "0"));

          await sendOrderReleaseEmail({
            status: "rejected",
            orderFolio: quotation?.folio || id,
            customerName: quotation?.customer?.name || "—",
            quotationTotal: total,
            releaseNotes: releaseNotes.trim(),
            tenantName,
            releasedByName,
            recipients: uniqueRecipients,
          });
        } catch (emailErr) {
          console.warn("[OrderRelease] Reject email failed:", emailErr);
        }
      })();

      res.json({ success: true });
    } catch (error) {
      console.error("Error rejecting order release:", error);
      res.status(500).json({ error: "No se pudo guardar el rechazo del pedido. Revisa el registro de errores del servidor" });
    }
  });

  // Close a pending order administratively (e.g. customer no longer continues).
  // Unlike reject, this does NOT send any email notifications and marks the
  // order as CLOSED so it leaves both the release queue and active order views.
  app.post("/api/order-release/:id/close", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const parsed = releaseActionSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: "Comentarios inválidos: usa texto de hasta 10,000 caracteres" });
      const { releaseNotes } = parsed.data;

      const resolvedTenantId = req.tenant?.id || req.user?.tenantId || null;

      const order = await db.query.orders.findFirst({
        where: and(eq(orders.id, id), resolvedTenantId ? eq(orders.tenantId, resolvedTenantId) : undefined),
      });

      if (!order) return res.status(404).json({ error: "Pedido no encontrado en la compañía seleccionada" });
      if (order.releaseStatus !== "pending") return res.status(409).json({ error: "El pedido ya no está pendiente de liberación. Actualiza la lista" });

      const [closed] = await db.update(orders).set({
        releaseStatus: OrderReleaseStatus.CLOSED,
        status: OrderStatus.CLOSED,
        releaseNotes: releaseNotes?.trim() || null,
        releasedById: req.user!.id,
        releasedAt: new Date(),
        updatedAt: new Date(),
      }).where(and(
        eq(orders.id, id),
        ...(resolvedTenantId ? [eq(orders.tenantId, resolvedTenantId)] : []),
        eq(orders.releaseStatus, OrderReleaseStatus.PENDING),
        notInArray(orders.status, [OrderStatus.CANCELLED, OrderStatus.CLOSED]),
      )).returning();
      if (!closed) return res.status(409).json({ error: "El pedido ya no está pendiente o fue cancelado" });

      res.json({ success: true });
    } catch (error) {
      console.error("Error closing order release:", error);
      res.status(500).json({ error: "No se pudo guardar el cierre del pedido. Revisa el registro de errores del servidor" });
    }
  });

  app.patch("/api/order-release/:id/adjust", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const { items, notes, conditions } = req.body as {
        items?: { id: string; quantity: number; unitPrice: number; discountPercent: number }[];
        notes?: string;
        conditions?: string;
      };

      const resolvedTenantId = req.tenant?.id || req.user?.tenantId || null;

      const order = await db.query.orders.findFirst({
        where: and(eq(orders.id, id), resolvedTenantId ? eq(orders.tenantId, resolvedTenantId) : undefined),
        with: { quotation: { with: { items: true } } },
      });

      if (!order) return res.status(404).json({ error: "Pedido no encontrado" });
      if (order.releaseStatus !== "pending") return res.status(400).json({ error: "Solo se pueden ajustar pedidos pendientes de liberación" });

      const quotation = order.quotation as any;
      if (!quotation) return res.status(400).json({ error: "Cotización no encontrada" });

      // Update each item
      if (items && items.length > 0) {
        for (const adj of items) {
          const qty = Math.max(0.01, adj.quantity);
          const price = Math.max(0, adj.unitPrice);
          const disc = Math.min(100, Math.max(0, adj.discountPercent));
          const subtotal = qty * price * (1 - disc / 100);
          const taxRate = 16;
          const taxAmount = subtotal * (taxRate / 100);
          const total = subtotal + taxAmount;
          await db.update(quotationItems).set({
            quantity: String(qty),
            unitPrice: String(price),
            discountPercent: String(disc),
            discountAmount: String(qty * price * (disc / 100)),
            subtotal: String(subtotal),
            taxAmount: String(taxAmount),
            total: String(total),
          }).where(eq(quotationItems.id, adj.id));
        }
      }

      // Recalculate quotation totals from all current items
      const updatedItems = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, quotation.id),
      });
      const newSubtotal = updatedItems.reduce((sum, i) => sum + parseFloat(i.subtotal || "0"), 0);
      const globalDiscountPct = parseFloat(quotation.globalDiscount || "0");
      const discountAmt = newSubtotal * (globalDiscountPct / 100);
      const shippingCost = parseFloat(quotation.shippingCost || "0");
      const taxableBase = newSubtotal - discountAmt;
      const newTax = taxableBase * 0.16;
      const newTotal = taxableBase + newTax + shippingCost;

      const quotationUpdate: Record<string, any> = {
        subtotal: String(newSubtotal),
        tax: String(newTax),
        total: String(newTotal),
        updatedAt: new Date(),
      };
      if (notes !== undefined) quotationUpdate.notes = notes;
      if (conditions !== undefined) quotationUpdate.conditions = conditions;

      await db.update(quotations).set(quotationUpdate).where(eq(quotations.id, quotation.id));

      res.json({ success: true, newTotal: String(newTotal) });
    } catch (error) {
      console.error("Error adjusting order:", error);
      res.status(500).json({ error: "Error al ajustar el pedido" });
    }
  });

  // ─── REPORTS ────────────────────────────────────────────────────────────────

  app.get("/api/reports/orders", isAuthenticated, async (req, res) => {
    try {
      // Resolve tenantId using same priority as TenantScopedStorage:
      // 1. Subdomain tenant, 2. User's tenantId, 3. SuperAdmin global (no filter)
      const resolvedTenantId = req.tenant?.id || req.user?.tenantId || null;
      const isSuperAdminGlobal = req.user?.isSuperAdmin && !resolvedTenantId;
      // Empresa isolation: vendedores bound to an empresa only see their empresa's orders
      const restrictedEmpresaId = createTenantScopedStorage(req).getRestrictedEmpresaId();
      const { dateFrom, dateTo, customerId, status, activeOnly } = req.query as Record<string, string>;

      const tenantWhere = (!isSuperAdminGlobal && resolvedTenantId)
        ? eq(orders.tenantId, resolvedTenantId)
        : undefined;

      const orderRows = await db.query.orders.findMany({
        where: tenantWhere,
        with: {
          quotation: {
            with: {
              customer: true,
              items: true,
            },
          },
        },
        orderBy: (o, { desc }) => [desc(o.createdAt)],
      });

      // Get shipments
      const shipmentWhere = (!isSuperAdminGlobal && resolvedTenantId)
        ? eq(shipments.tenantId, resolvedTenantId)
        : undefined;
      const allShipments = await db.query.shipments.findMany({
        where: shipmentWhere,
      });
      const shipmentByOrder = new Map(allShipments.map(s => [s.orderId, s]));

      // Get credit authorizations to show release date
      const allCreditAuths = await db.query.creditAuthorizations.findMany({
        where: (!isSuperAdminGlobal && resolvedTenantId)
          ? sql`${creditAuthorizations.quotationId} IN (SELECT id FROM quotations WHERE tenant_id = ${resolvedTenantId})`
          : undefined,
      });
      const creditAuthByQuotation = new Map(allCreditAuths.map(c => [c.quotationId, c]));

      let filtered = orderRows;

      // Empresa isolation
      if (restrictedEmpresaId) {
        filtered = filtered.filter(o => o.empresaId === restrictedEmpresaId);
      }

      // By default only show active (non-shipped, non-delivered) orders
      // Pass activeOnly=false to see all
      const showActiveOnly = activeOnly !== "false";
      if (showActiveOnly && (!status || status === "all")) {
        filtered = filtered.filter(o =>
          o.status !== "shipped" && o.status !== "delivered" && o.status !== "closed" && o.status !== "cancelled" &&
          // Orders rejected or closed at the release stage are also no longer active
          o.releaseStatus !== "rejected" && o.releaseStatus !== "closed"
        );
      }

      // Filter by status
      if (status && status !== "all") {
        filtered = filtered.filter(o => o.status === status);
      }

      // Filter by customerId
      if (customerId) {
        filtered = filtered.filter(o => o.quotation?.customerId === customerId);
      }

      // Filter by date range (using createdAt)
      if (dateFrom) {
        const from = new Date(dateFrom);
        filtered = filtered.filter(o => {
          const d = o.createdAt;
          return d && new Date(d) >= from;
        });
      }
      if (dateTo) {
        const to = new Date(dateTo);
        to.setHours(23, 59, 59, 999);
        filtered = filtered.filter(o => {
          const d = o.createdAt;
          return d && new Date(d) <= to;
        });
      }

      // Load releases so partially-released orders report only what's still owed
      const filteredOrderIds = filtered.map(o => o.id);
      const releasesRows = filteredOrderIds.length > 0
        ? await db.query.orderReleases.findMany({ where: inArray(orderReleases.orderId, filteredOrderIds) })
        : [];
      const releasedByItemId: Record<string, number> = {};
      for (const rel of releasesRows) {
        if (!rel.quotationItemId) continue;
        releasedByItemId[rel.quotationItemId] = (releasedByItemId[rel.quotationItemId] ?? 0) + parseFloat(rel.quantityReleased ?? "0");
      }

      const lastReleaseByOrder = new Map<string, Date>();
      for (const rel of releasesRows) {
        const prev = lastReleaseByOrder.get(rel.orderId);
        if (!prev || rel.createdAt > prev) lastReleaseByOrder.set(rel.orderId, rel.createdAt);
      }
      const lastShipmentByOrder = new Map<string, Date>();
      for (const s of allShipments) {
        const prev = lastShipmentByOrder.get(s.orderId);
        if (!prev || s.createdAt > prev) lastShipmentByOrder.set(s.orderId, s.createdAt);
      }
      const reportNow = new Date();

      const result = filtered.map(o => {
        const shipment = shipmentByOrder.get(o.id);
        const creditAuth = creditAuthByQuotation.get(o.quotationId);
        const lastMovementAt = latestMovement(o.createdAt, o.updatedAt, lastReleaseByOrder.get(o.id), lastShipmentByOrder.get(o.id));
        const idleDays = daysWithoutMovement(lastMovementAt, reportNow);
        return {
          id: o.id,
          folio: o.quotation?.folio || o.id.substring(0, 8),
          customerName: o.quotation?.customer?.name || "—",
          customerRfc: o.quotation?.customer?.rfc || null,
          purchaseOrder: (o.quotation as any)?.purchaseOrder || null,
          closeDate: o.quotation?.customerApprovedAt || null,
          shippingDate: shipment?.shippedAt || null,
          creditReleaseDate: creditAuth?.authorizedAt || null,
          comments: o.factoryNotes || null,
          notes: o.quotation?.notes || null,
          status: o.status,
          createdAt: o.createdAt,
          lastMovementAt,
          daysWithoutMovement: idleDays,
          isStale: isStaleOrder({ status: o.status, releaseStatus: o.releaseStatus, daysWithoutMovement: idleDays }),
          items: (o.quotation?.items || [])
            .map(item => {
              const total = parseFloat(item.quantity ?? "0");
              const released = releasedByItemId[item.id] ?? 0;
              const pending = Math.max(total - released, 0);
              return {
                productCode: item.productCode || null,
                productName: item.productName,
                // Active orders show what is owed; cancelled orders show the
                // original quantity with released/cancelled portions explicitly.
                quantity: o.status === OrderStatus.CANCELLED
                  ? item.quantity
                  : released > 0 ? String(pending) : item.quantity,
                totalQuantity: item.quantity,
                releasedQuantity: String(released),
                cancelledQuantity: o.status === OrderStatus.CANCELLED ? String(pending) : "0",
                unitOfMeasure: item.unitOfMeasure,
                unitPrice: item.unitPrice ?? null,
              };
            })
            // Hide items already fully released/shipped on active orders only.
            .filter(it => parseFloat(it.quantity ?? "0") > 0),
        };
      });

      res.json(result);
    } catch (error) {
      console.error("Error fetching orders report:", error);
      res.status(500).json({ error: "Error generating report" });
    }
  });

  // POST /api/reports/incidents/pdf — download PDF of active (vigentes) incidents
  app.post("/api/reports/incidents/pdf", isAuthenticated, async (req, res) => {
    try {
      const { incidents: incidentData } = req.body;

      // Load the FULL tenant record so the PDF header shows complete company
      // branding (RFC, address, phone, etc.). req.tenant only carries a partial
      // context (name/logo/colors), which is why it was missing fiscal data.
      const tenantId = getEffectiveTenantId(req);
      const tenantBranding = tenantId
        ? await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) }) ?? null
        : null;

      const cutoffDate = new Date();

      const { generateIncidentsReportPDF } = await import("./reports-pdf-generator");
      const pdfStream = await generateIncidentsReportPDF({
        incidents: incidentData,
        tenant: tenantBranding,
        cutoffDate,
      });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="reporte-incidentes-${Date.now()}.pdf"`);
      pdfStream.pipe(res);
    } catch (error) {
      console.error("Error generating incidents PDF:", error);
      res.status(500).json({ error: "Error al generar el PDF" });
    }
  });

  app.post("/api/reports/orders/pdf", isAuthenticated, async (req, res) => {
    try {
      const { filters = {}, orders: orderData } = req.body;

      // Load the FULL tenant record (req.tenant only has name/logo/colors)
      const tenantId = getEffectiveTenantId(req);
      const tenantBranding = tenantId
        ? await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) }) ?? null
        : null;

      const { generateOrdersReportPDF } = await import("./reports-pdf-generator");
      const pdfStream = await generateOrdersReportPDF({
        orders: orderData,
        tenant: tenantBranding,
        filters,
      });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="reporte-pedidos-${Date.now()}.pdf"`);
      pdfStream.pipe(res);
    } catch (error) {
      console.error("Error generating orders PDF:", error);
      res.status(500).json({ error: "Error generating PDF" });
    }
  });

  // ─── PRODUCTION BOARD ────────────────────────────────────────────────────────

  app.get("/api/board/orders", isAuthenticated, async (req, res) => {
    try {
      const resolvedTenantId = req.tenant?.id || req.user?.tenantId || null;
      const isSuperAdminGlobal = req.user?.isSuperAdmin && !resolvedTenantId;
      // Empresa isolation: vendedores bound to an empresa only see their empresa's orders
      const restrictedEmpresaId = createTenantScopedStorage(req).getRestrictedEmpresaId();
      const boardTenantConds = [
        (!isSuperAdminGlobal && resolvedTenantId) ? eq(orders.tenantId, resolvedTenantId) : undefined,
        restrictedEmpresaId ? eq(orders.empresaId, restrictedEmpresaId) : undefined,
      ].filter(Boolean) as any[];
      const boardTenantWhere = boardTenantConds.length > 0 ? and(...boardTenantConds) : undefined;

      const orderRows = await db.query.orders.findMany({
        where: boardTenantWhere,
        with: {
          quotation: {
            with: {
              customer: true,
              items: { with: { product: true } },
            },
          },
        },
        orderBy: (o, { asc, desc }) => [asc(o.estimatedDelivery), desc(o.createdAt)],
      });

      // Filter: active orders (not delivered) + delivered in last 7 days
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const filtered = orderRows.filter(o => {
        if (o.status === "delivered") {
          const deliveredAt = o.actualDelivery ? new Date(o.actualDelivery) : new Date(o.updatedAt);
          return deliveredAt >= sevenDaysAgo;
        }
        if (o.status === "shipped") {
          return true;
        }
        return true; // all active statuses
      });

      // Empresa (brand) names so the board can label which empresa each order belongs to.
      const boardEmpresaMap = new Map<string, string>();
      {
        const empresaRows = await db.select({ id: empresas.id, name: empresas.name }).from(empresas)
          .where((!isSuperAdminGlobal && resolvedTenantId) ? eq(empresas.tenantId, resolvedTenantId) : undefined);
        empresaRows.forEach(e => boardEmpresaMap.set(e.id, e.name));
      }

      const result = filtered.map(o => {
        const q = o.quotation as any;
        const now = new Date();
        const estimatedDelivery = o.estimatedDelivery ? new Date(o.estimatedDelivery) : null;
        const daysRemaining = estimatedDelivery
          ? Math.ceil((estimatedDelivery.getTime() - now.getTime()) / (1000 * 60 * 60 * 24))
          : null;

        return {
          id: o.id,
          folio: q?.folio || "—",
          status: o.status,
          productionProgress: o.productionProgress,
          estimatedDelivery: o.estimatedDelivery,
          actualDelivery: o.actualDelivery,
          factoryNotes: o.factoryNotes,
          createdAt: o.createdAt,
          updatedAt: o.updatedAt,
          daysRemaining,
          empresaId: o.empresaId ?? null,
          empresaName: o.empresaId ? boardEmpresaMap.get(o.empresaId) ?? null : null,
          customerName: q?.customer?.name || "—",
          customerCity: q?.customer?.city || null,
          purchaseOrder: q?.purchaseOrder || null,
          deliveryTime: q?.deliveryTime || null,
          shippingNotes: q?.shippingNotes || null,
          itemCount: q?.items?.length || 0,
          items: (q?.items || []).map((item: any) => ({
            productCode: item.productCode,
            productName: item.productName,
            quantity: item.quantity,
            unitOfMeasure: item.unitOfMeasure,
          })),
        };
      });

      res.json(result);
    } catch (error) {
      console.error("Error fetching board orders:", error);
      res.status(500).json({ error: "Error fetching board orders" });
    }
  });

  // Shipments endpoints
  app.get("/api/shipments", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const allShipments = await scopedStorage.getAllShipments();
      res.json(allShipments);
    } catch (error) {
      console.error("Error fetching shipments:", error);
      res.status(500).json({ error: "Error fetching shipments" });
    }
  });

  app.post("/api/shipments", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const validated = insertShipmentSchema.parse(req.body);
      if (!validated.orderId) return res.status(400).json({ error: "Se requiere un pedido" });
      const order = await scopedStorage.getOrder(validated.orderId);
      if (!order) return res.status(404).json({ error: "Order not found" });

      const shipment = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(orders)
          .where(and(eq(orders.id, order.id), eq(orders.tenantId, order.tenantId))).for("update");
        if (!locked || [OrderStatus.CANCELLED, OrderStatus.CLOSED, OrderStatus.DELIVERED].includes(locked.status as any)) {
          throw new Error("No se puede embarcar un pedido finalizado");
        }
        const existing = await tx.query.shipments.findFirst({
          where: eq(shipments.orderId, locked.id),
        });
        if (existing) throw new Error("Ya existe un embarque para este pedido");
        const [created] = await tx.insert(shipments).values({
          ...validated,
          tenantId: locked.tenantId,
          empresaId: locked.empresaId,
        }).returning();
        await tx.update(orders).set({ status: OrderStatus.SHIPPED }).where(eq(orders.id, locked.id));
        return created;
      });

      res.status(201).json(shipment);
    } catch (error) {
      console.error("Error creating shipment:", error);
      if (error instanceof Error && (
        error.message === "No se puede embarcar un pedido finalizado"
        || error.message === "Ya existe un embarque para este pedido"
      )) return res.status(409).json({ error: error.message });
      res.status(400).json({ error: "Error creating shipment" });
    }
  });

  app.patch("/api/shipments/:id", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;

      // Guard: validate status transitions
      if (req.body.status) {
        const current = await scopedStorage.getShipment(id);
        if (!current) return res.status(404).json({ error: "Shipment not found" });
        const order = [ShipmentStatus.PENDING, ShipmentStatus.IN_TRANSIT, ShipmentStatus.DELIVERED];
        const currentIdx = order.indexOf(current.status as any);
        const newIdx = order.indexOf(req.body.status);
        if (newIdx <= currentIdx) {
          return res.status(409).json({ error: "El embarque ya tiene ese estado o uno posterior" });
        }
      }

      const data = { ...req.body };
      // empresaId is an immutable inherited invariant; never allow reassignment via update.
      delete data.empresaId;
      if (data.shippedAt && typeof data.shippedAt === "string") {
        data.shippedAt = new Date(data.shippedAt);
      }
      if (data.deliveredAt && typeof data.deliveredAt === "string") {
        data.deliveredAt = new Date(data.deliveredAt);
      }
      const updatedShipment = await scopedStorage.updateShipment(id, data);
      if (!updatedShipment) {
        return res.status(404).json({ error: "Shipment not found" });
      }
      res.json(updatedShipment);
    } catch (error) {
      console.error("Error updating shipment:", error);
      res.status(500).json({ error: "Error updating shipment" });
    }
  });

  // Delete a shipment (admin only). Removes its serial-number instances and
  // unlinks any order releases pointing at it, then deletes the shipment.
  app.delete("/api/shipments/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;

      // Tenant/empresa-scoped lookup: never delete another tenant's shipment by direct ID.
      const shipment = await scopedStorage.getShipment(id);
      if (!shipment) {
        return res.status(404).json({ error: "Embarque no encontrado" });
      }

      // All-or-nothing: remove serials, unlink releases, delete the shipment and
      // reconcile the order status in one transaction. The order row is locked
      // first so a concurrent shipment creation can't interleave with the
      // remaining-shipments check.
      await db.transaction(async (tx) => {
        if (shipment.orderId) {
          await tx.execute(sql`SELECT id FROM orders WHERE id = ${shipment.orderId} FOR UPDATE`);
        }
        await tx.delete(shipmentProductInstances).where(eq(shipmentProductInstances.shipmentId, id));
        await tx.update(orderReleases).set({ shipmentId: null }).where(eq(orderReleases.shipmentId, id));
        await tx.delete(shipments).where(eq(shipments.id, id));

        // If the order has no remaining shipments and was marked SHIPPED, revert it
        // to RELEASED so it reappears as pending-to-ship in production.
        if (shipment.orderId) {
          const [remaining] = await tx.select({ id: shipments.id }).from(shipments).where(eq(shipments.orderId, shipment.orderId)).limit(1);
          if (!remaining) {
            await tx.update(orders)
              .set({ status: OrderStatus.RELEASED })
              .where(and(eq(orders.id, shipment.orderId), eq(orders.status, OrderStatus.SHIPPED)));
          }
        }
      });

      // Logging must never turn a committed deletion into a reported failure.
      logSystemActivity({
        tenantId: shipment.tenantId,
        category: "system",
        action: "delete",
        message: `Embarque eliminado (pedido ${shipment.orderId}) por ${req.user!.username}`,
        details: { shipmentId: id, orderId: shipment.orderId },
      }).catch((e) => console.error("Error logging shipment deletion:", e));

      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting shipment:", error);
      res.status(500).json({ error: "Error al eliminar el embarque" });
    }
  });

  // Shipment Remisión de Salida PDF
  app.get("/api/shipments/:id/remision", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const tenantId = getEffectiveTenantId(req);

      // Load shipment with full relations
      const shipment = await db.query.shipments.findFirst({
        where: eq(shipments.id, id),
        with: {
          productInstances: { with: { product: true } },
        },
      });
      // Tenant + empresa isolation: never expose another tenant's/empresa's shipment by direct ID.
      if (!assertTenantScope(req, res, shipment, {
        notFoundMessage: "Embarque no encontrado",
        forbiddenMessage: "No autorizado para acceder a este embarque",
        checkEmpresa: true,
      })) {
        return;
      }

      // Load order → quotation → items → customer
      const order = await db.query.orders.findFirst({
        where: eq(orders.id, shipment.orderId),
        with: {
          quotation: {
            with: {
              customer: true,
              items: { with: { product: true } },
            },
          },
        },
      });
      if (!order) return res.status(404).json({ error: "Pedido no encontrado" });

      const customer = order.quotation.customer;

      // Load tenant branding
      let tenantBranding = null;
      if (tenantId) {
        tenantBranding = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
      }

      // Build products list grouped by productId, attaching serial numbers from productInstances
      const instancesByProduct: Record<string, string[]> = {};
      for (const inst of shipment.productInstances ?? []) {
        if (!instancesByProduct[inst.productId]) instancesByProduct[inst.productId] = [];
        instancesByProduct[inst.productId].push(inst.serialNumber);
      }

      // If this shipment came from partial releases, print only the released
      // quantities tied to THIS shipment; otherwise fall back to the full order.
      const shipmentReleases = await db.query.orderReleases.findMany({
        where: eq(orderReleases.shipmentId, shipment.id),
      });
      const releasedByItem: Record<string, number> = {};
      for (const rel of shipmentReleases) {
        if (!rel.quotationItemId) continue;
        releasedByItem[rel.quotationItemId] = (releasedByItem[rel.quotationItemId] ?? 0) + parseFloat(rel.quantityReleased ?? "0");
      }
      const hasReleases = shipmentReleases.length > 0;

      const isEnglishPdf = tenantBranding?.locale?.toLowerCase().startsWith("en");
      const desdeLabel = tenantBranding?.city
        ? `${tenantBranding.city}/${isEnglishPdf ? "Outbound" : "Salida"}`
        : (isEnglishPdf ? "Warehouse/Outbound" : "Almacén/Salida");
      const remisionProducts = order.quotation.items
        .filter(item =>
          // Always keep items whose product has serials captured on this shipment
          (instancesByProduct[item.productId ?? ""]?.length ?? 0) > 0 ||
          !hasReleases || (releasedByItem[item.id] ?? 0) > 0
        )
        .map(item => ({
          name: item.product?.name ?? item.description ?? (isEnglishPdf ? "Product" : "Producto"),
          quantity: (hasReleases && (releasedByItem[item.id] ?? 0) > 0)
            ? releasedByItem[item.id]
            : parseFloat(item.quantity ?? "1"),
          unitOfMeasure: item.product?.unitOfMeasure ?? (isEnglishPdf ? "Units" : "Unidades"),
          desde: desdeLabel,
          serialNumbers: instancesByProduct[item.productId ?? ""] ?? [],
        }));

      // Safety net: serials captured for products that don't match any quotation
      // item (e.g. product changed after quoting) must still appear on the salida.
      const coveredProductIds = new Set(order.quotation.items.map(i => i.productId).filter(Boolean));
      for (const [productId, serials] of Object.entries(instancesByProduct)) {
        if (coveredProductIds.has(productId)) continue;
        const prod = await db.query.products.findFirst({ where: eq(products.id, productId) });
        remisionProducts.push({
          name: prod?.name ?? (isEnglishPdf ? "Product" : "Producto"),
          quantity: serials.length,
          unitOfMeasure: prod?.unitOfMeasure ?? (isEnglishPdf ? "Units" : "Unidades"),
          desde: desdeLabel,
          serialNumbers: serials,
        });
      }

      const { generateShipmentRemisionPDF } = await import("./shipment-remision-pdf-generator.js");

      const stream = await generateShipmentRemisionPDF({
        folio: order.quotation.folio,
        orderStatus: order.status,
        scheduledDate: order.estimatedDelivery ? order.estimatedDelivery.toString() : null,
        customerName: customer.name,
        customerAddress: [customer.city, customer.state].filter(Boolean).join(", ") || null,
        transporter: shipment.transporter,
        transportType: shipment.transportType,
        driverName: shipment.driverName,
        vehiclePlates: shipment.vehiclePlates,
        trackingNumber: shipment.trackingNumber,
        shippedAt: shipment.shippedAt ? shipment.shippedAt.toString() : null,
        invoiceNumber: (shipment as any).invoiceNumber || null,
        products: remisionProducts,
        tenant: tenantBranding,
      });

      const safeCustomer = customer.name.replace(/[^a-zA-Z0-9_\-]/g, "_").substring(0, 30);
      const safeOrder = order.quotation.folio.replace(/[^a-zA-Z0-9_\-]/g, "_");
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="remision-${safeOrder}-${safeCustomer}.pdf"`);
      stream.pipe(res);
    } catch (error) {
      console.error("Error generating shipment remision PDF:", error);
      res.status(500).json({ error: "Error al generar la remisión" });
    }
  });

  // Product Instances (Serial Numbers) endpoints
  app.get("/api/product-instances", isAuthenticated, async (req, res) => {
    try {
      const { customerId, shipmentId, productId } = req.query;
      const instances = await db.query.shipmentProductInstances.findMany({
        where: and(
          customerId ? eq(shipmentProductInstances.customerId, customerId as string) : undefined,
          shipmentId ? eq(shipmentProductInstances.shipmentId, shipmentId as string) : undefined,
          productId ? eq(shipmentProductInstances.productId, productId as string) : undefined,
        ),
        with: {
          product: true,
          shipment: true,
          customer: true,
        },
        orderBy: (instances, { desc }) => [desc(instances.createdAt)],
      });
      res.json(instances);
    } catch (error) {
      console.error("Error fetching product instances:", error);
      res.status(500).json({ error: "Error fetching product instances" });
    }
  });

  app.get("/api/product-instances/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const instance = await db.query.shipmentProductInstances.findFirst({
        where: eq(shipmentProductInstances.id, id),
        with: {
          product: true,
          shipment: true,
          customer: true,
        },
      });
      if (!instance) {
        return res.status(404).json({ error: "Product instance not found" });
      }
      // Tenant + empresa isolation: scope via the parent shipment.
      const scopedShipment = await createTenantScopedStorage(req).getShipment(instance.shipmentId);
      if (!scopedShipment) {
        return res.status(404).json({ error: "Product instance not found" });
      }
      res.json(instance);
    } catch (error) {
      console.error("Error fetching product instance:", error);
      res.status(500).json({ error: "Error fetching product instance" });
    }
  });

  app.post("/api/product-instances", isAuthenticated, async (req, res) => {
    try {
      const validated = insertShipmentProductInstanceSchema.parse(req.body);
      const [instance] = await db.insert(shipmentProductInstances).values(validated).returning();
      res.status(201).json(instance);
    } catch (error: any) {
      console.error("Error creating product instance:", error);
      if (error?.code === '23505') {
        return res.status(400).json({ error: "El número de serie ya existe" });
      }
      res.status(400).json({ error: "Error creating product instance" });
    }
  });

  app.post("/api/product-instances/bulk", isAuthenticated, async (req, res) => {
    try {
      const { instances } = req.body;
      if (!Array.isArray(instances) || instances.length === 0) {
        return res.status(400).json({ error: "Se requiere un arreglo de instancias" });
      }
      const validated = instances.map(i => insertShipmentProductInstanceSchema.parse(i));
      const created = await db.insert(shipmentProductInstances).values(validated).returning();
      res.status(201).json(created);
    } catch (error: any) {
      console.error("Error creating product instances:", error);
      if (error?.code === '23505') {
        return res.status(400).json({ error: "Uno o más números de serie ya existen" });
      }
      res.status(400).json({ error: "Error creating product instances" });
    }
  });

  app.patch("/api/product-instances/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const { status, notes, deliveredAt, serialNumber } = req.body;
      // Tenant + empresa isolation: scope via the parent shipment before mutating.
      const targetInstance = await db.query.shipmentProductInstances.findFirst({
        where: eq(shipmentProductInstances.id, id),
        columns: { shipmentId: true },
      });
      if (!targetInstance) {
        return res.status(404).json({ error: "Product instance not found" });
      }
      const scopedShipment = await createTenantScopedStorage(req).getShipment(targetInstance.shipmentId);
      if (!scopedShipment) {
        return res.status(404).json({ error: "Product instance not found" });
      }
      if (serialNumber !== undefined) {
        const existing = await db.query.shipmentProductInstances.findFirst({
          where: and(
            eq(shipmentProductInstances.serialNumber, serialNumber),
            sql`${shipmentProductInstances.id} != ${id}`
          ),
        });
        if (existing) {
          return res.status(400).json({ error: "El número de serie ya existe en otro producto" });
        }
      }
      const [updated] = await db
        .update(shipmentProductInstances)
        .set({ ...(status !== undefined && { status }), ...(notes !== undefined && { notes }), ...(deliveredAt !== undefined && { deliveredAt }), ...(serialNumber !== undefined && { serialNumber }) })
        .where(eq(shipmentProductInstances.id, id))
        .returning();
      if (!updated) {
        return res.status(404).json({ error: "Product instance not found" });
      }
      res.json(updated);
    } catch (error) {
      console.error("Error updating product instance:", error);
      res.status(500).json({ error: "Error updating product instance" });
    }
  });

  app.delete("/api/product-instances/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      // Tenant + empresa isolation: scope via the parent shipment before deleting.
      const targetInstance = await db.query.shipmentProductInstances.findFirst({
        where: eq(shipmentProductInstances.id, id),
        columns: { shipmentId: true },
      });
      if (!targetInstance) {
        return res.status(404).json({ error: "Product instance not found" });
      }
      const scopedShipment = await createTenantScopedStorage(req).getShipment(targetInstance.shipmentId);
      if (!scopedShipment) {
        return res.status(404).json({ error: "Product instance not found" });
      }
      const [deleted] = await db
        .delete(shipmentProductInstances)
        .where(eq(shipmentProductInstances.id, id))
        .returning();
      if (!deleted) {
        return res.status(404).json({ error: "Product instance not found" });
      }
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting product instance:", error);
      res.status(500).json({ error: "Error deleting product instance" });
    }
  });

  // Invoices endpoints
  app.get("/api/invoices", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const allInvoices = await scopedStorage.getAllInvoices();
      res.json(allInvoices);
    } catch (error) {
      console.error("Error fetching invoices:", error);
      res.status(500).json({ error: "Error fetching invoices" });
    }
  });

  app.post("/api/invoices", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const validated = insertInvoiceSchema.parse(req.body);
      const invoice = await scopedStorage.createInvoice(validated);
      res.status(201).json(invoice);
    } catch (error) {
      console.error("Error creating invoice:", error);
      res.status(400).json({ error: "Error creating invoice" });
    }
  });

  app.patch("/api/invoices/:id", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const updatedInvoice = await scopedStorage.updateInvoice(id, req.body);
      if (!updatedInvoice) {
        return res.status(404).json({ error: "Invoice not found" });
      }
      res.json(updatedInvoice);
    } catch (error) {
      console.error("Error updating invoice:", error);
      res.status(500).json({ error: "Error updating invoice" });
    }
  });

  // Get single invoice with details
  app.get("/api/invoices/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const invoice = await db.query.invoices.findFirst({
        where: eq(invoices.id, id),
        with: { customer: true, order: true },
      });

      // Tenant isolation: never expose an invoice from another tenant, even by direct ID.
      if (!assertTenantScope(req, res, invoice, { notFoundMessage: "Invoice not found" })) {
        return;
      }

      res.json(invoice);
    } catch (error) {
      console.error("Error fetching invoice:", error);
      res.status(500).json({ error: "Error fetching invoice" });
    }
  });

  // Generate and download invoice PDF
  app.get("/api/invoices/:id/pdf", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const invoice = await db.query.invoices.findFirst({
        where: eq(invoices.id, id),
        with: { customer: true, order: true },
      });

      // Tenant isolation: never expose an invoice from another tenant, even by direct ID.
      if (!assertTenantScope(req, res, invoice, { notFoundMessage: "Invoice not found" })) {
        return;
      }

      const tenantForPdf = invoice.tenantId
        ? await db.query.tenants.findFirst({ where: eq(tenants.id, invoice.tenantId) })
        : null;

      const { generateInvoicePDFStream } = await import("./invoice-pdf-generator");
      const pdfStream = await generateInvoicePDFStream({ invoice, customer: invoice.customer, tenant: tenantForPdf });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="factura-${invoice.serie}-${invoice.folio}.pdf"`);

      pdfStream.pipe(res);
    } catch (error) {
      console.error("Error generating invoice PDF:", error);
      res.status(500).json({ error: "Error generating PDF" });
    }
  });

  // Send invoice by email
  app.post("/api/invoices/:id/send-email", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const invoice = await db.query.invoices.findFirst({
        where: eq(invoices.id, id),
        with: { customer: true },
      });

      // Tenant isolation: never expose an invoice from another tenant, even by direct ID.
      if (!assertTenantScope(req, res, invoice, { notFoundMessage: "Invoice not found" })) {
        return;
      }

      if (!invoice.customer.email) {
        return res.status(400).json({ error: "El cliente no tiene correo electrónico configurado" });
      }

      const emailTenant = await db.query.tenants.findFirst({
        where: eq(tenants.id, invoice.tenantId),
        columns: { name: true },
      });
      const { sendInvoiceEmail } = await import("./invoice-email-service");
      await sendInvoiceEmail({
        tenantName: emailTenant?.name || "Nexxo",
        invoice,
        customer: invoice.customer,
        recipientEmail: invoice.customer.email,
        ccEmails: req.user?.email ? [req.user.email] : [],
      });

      res.json({ 
        success: true, 
        message: `Factura ${invoice.serie}-${invoice.folio} enviada exitosamente` 
      });
    } catch (error) {
      console.error("Error sending invoice email:", error);
      res.status(500).json({ error: "Error al enviar la factura por correo" });
    }
  });

  // ─── ACCOUNT STATEMENTS ────────────────────────────────────────────────────

  // In-memory cache for account-statements to protect Firebird from repeated
  // auto-refresh/multi-user load. Keyed by tenantId, short TTL. The manual
  // "Actualizar" button bypasses it via ?force=1.
  const accountStatementsCache = new Map<string, { at: number; data: any[] }>();
  const ACCOUNT_STATEMENTS_TTL_MS = 60_000;

  // GET /api/account-statements — returns all customers with their outstanding balance summary
  app.get("/api/account-statements", isAuthenticated, requireAccountStatementReadAccess, async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.status(400).json({ error: "Tenant no encontrado" });

      const forceRefresh = req.query.force === "1" || req.query.force === "true";
      const cachedStmt = accountStatementsCache.get(tenantId);
      if (!forceRefresh && cachedStmt && Date.now() - cachedStmt.at < ACCOUNT_STATEMENTS_TTL_MS) {
        res.setHeader("X-Cache", "HIT");
        return res.json(cachedStmt.data);
      }
      res.setHeader("X-Cache", forceRefresh ? "BYPASS" : "MISS");

      // --- Live Microsip CXC path ---
      // If the tenant has Microsip configured, query DOCTOS_CC directly from Firebird.
      // This uses the CXC (accounts receivable) module which correctly reflects credits
      // and payments applied in Microsip. Old pre-lookback debt is included in the
      // total balance but is NOT individually flagged as overdue (it becomes saldo anterior).
      const microsipCfg = await db.select().from(microsipConfigs).where(eq(microsipConfigs.tenantId, tenantId)).limit(1);
      if (microsipCfg.length > 0) {
        try {
          const service = await createMicrosipSyncService(tenantId);
          const cxcBalances = await service.queryLiveAccountStatements(3);

          // Build a map from Microsip CLIENTE_ID → Nexxo customer
          const tenantCustomers = await db.select().from(customers).where(
            and(eq(customers.tenantId, tenantId), isNotNull(customers.microsipId))
          );
          const customerByMicrosipId = new Map<number, typeof tenantCustomers[0]>();
          for (const c of tenantCustomers) {
            if (c.microsipId) customerByMicrosipId.set(c.microsipId, c);
          }

          const result = cxcBalances
            .flatMap(bal => {
              const customer = customerByMicrosipId.get(bal.CLIENTE_ID);
              if (!customer) return [];
              const totalBalance = Number(bal.SALDO_TOTAL) || 0;
              if (totalBalance <= 0) return [];
              return [{
                customer: {
                  id: customer.id,
                  name: customer.name,
                  email: customer.email,
                  statementEmails: customer.statementEmails,
                  statementEmailsConfigured: customer.statementEmailsConfigured,
                  skipStatementEmail: customer.skipStatementEmail,
                  rfc: customer.rfc,
                  phone: customer.phone,
                },
                totalBalance,
                overdueBalance: Math.max(0, Number(bal.SALDO_VENCIDO) || 0),
                invoiceCount: Number(bal.INVOICE_COUNT) || 0,
                oldestDueDate: bal.OLDEST_DUE ? (bal.OLDEST_DUE instanceof Date ? bal.OLDEST_DUE.toISOString() : String(bal.OLDEST_DUE)) : null,
                currency: Number(bal.IS_USD) === 1 ? "USD" : "MXN",
              }];
            })
            .sort((a, b) => b.overdueBalance - a.overdueBalance || b.totalBalance - a.totalBalance);

          accountStatementsCache.set(tenantId, { at: Date.now(), data: result });
          return res.json(result);
        } catch (msErr) {
          console.error("[account-statements] Microsip live query failed, falling back to local DB:", msErr);
          // Fall through to local DB path
        }
      }

      // --- Fallback: local PostgreSQL DB ---
      const allInvoices = await db.query.invoices.findMany({
        where: and(
          eq(invoices.tenantId, tenantId),
          or(
            eq(invoices.status, "pending_payment"),
            eq(invoices.status, "partially_paid")
          )
        ),
        with: { customer: true },
        orderBy: (invoices, { desc }) => [desc(invoices.issuedAt)],
      });

      const byCustomer = new Map<string, {
        customer: any;
        totalBalance: number;
        overdueBalance: number;
        invoiceCount: number;
        oldestDueDate: Date | null;
      }>();

      const now = new Date();
      for (const inv of allInvoices) {
        const bal = parseFloat(inv.balanceDue ?? inv.total ?? "0");
        if (!Number.isFinite(bal) || bal <= 0) continue;
        const existing = byCustomer.get(inv.customerId) ?? {
          customer: inv.customer,
          totalBalance: 0,
          overdueBalance: 0,
          invoiceCount: 0,
          oldestDueDate: null,
        };
        existing.totalBalance += bal;
        existing.invoiceCount += 1;
        if (inv.dueDate && new Date(inv.dueDate) < now) {
          existing.overdueBalance += bal;
          const d = new Date(inv.dueDate);
          if (!existing.oldestDueDate || d < existing.oldestDueDate) existing.oldestDueDate = d;
        }
        byCustomer.set(inv.customerId, existing);
      }

      const result = Array.from(byCustomer.values()).sort((a, b) => b.overdueBalance - a.overdueBalance || b.totalBalance - a.totalBalance);
      accountStatementsCache.set(tenantId, { at: Date.now(), data: result });
      res.json(result);
    } catch (error) {
      console.error("Error fetching account statements:", error);
      res.status(500).json({ error: "Error al obtener estados de cuenta" });
    }
  });

  // POST /api/customers/:id/send-account-statement — send statement to a single customer
  app.post("/api/customers/:id/send-account-statement", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const { additionalEmails = [] } = req.body;

      const customer = await scopedStorage.getCustomer(id);
      if (!customer) return res.status(404).json({ error: "Cliente no encontrado" });

      const recipientEmails: string[] = getStatementRecipientEmails(customer);
      for (const e of additionalEmails) {
        if (e && typeof e === "string" && e.includes("@") && !recipientEmails.includes(e.toLowerCase())) {
          recipientEmails.push(e.toLowerCase());
        }
      }

      if (recipientEmails.length === 0) {
        return res.status(400).json({ error: "El cliente no tiene correo electrónico configurado" });
      }

      const [custInvoices, custPayments] = await Promise.all([
        scopedStorage.getInvoicesByCustomer(id),
        scopedStorage.getPaymentsByCustomer(id),
      ]);

      // Fetch tenant name for branding
      const tenantId = getEffectiveTenantId(req);
      let tenantName = "Nexxo";
      if (tenantId) {
        const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
        if (tenant?.name) tenantName = tenant.name;
      }

      // Live CXC data from Microsip for accurate real-time balances.
      // If Microsip is configured for this customer but unavailable, FAIL instead of
      // silently sending stale local data to the customer.
      let liveData: { invoices: any[]; payments: any[] } | undefined;
      if (tenantId && customer.microsipId) {
        const hasMicrosip = (await db.select().from(microsipConfigs).where(eq(microsipConfigs.tenantId, tenantId)).limit(1)).length > 0;
        if (hasMicrosip) {
          try {
            const msService = await createMicrosipSyncService(tenantId);
            liveData = await msService.queryLiveCxcStatementForCustomer(customer.microsipId);
          } catch (_e) {
            console.warn("[account-statement] Live CXC fetch failed:", (_e as any)?.message);
            return res.status(502).json({ error: "No se pudo consultar Microsip para obtener el saldo actualizado. El envío se canceló para no mandar datos incorrectos. Intenta de nuevo." });
          }
        }
      }

      const { sendAccountStatementEmail } = await import("./account-statement-email-service");
      await sendAccountStatementEmail({
        customer,
        invoices: custInvoices,
        payments: custPayments,
        recipientEmails,
        tenantName,
        liveData,
      });

      if (tenantId) {
        await logSystemActivity({
          tenantId,
          category: "account_statement",
          action: "manual_send",
          level: "info",
          message: `Estado de cuenta enviado manualmente a ${customer.name} (${recipientEmails.join(", ")}).`,
          details: { customerId: customer.id, recipientEmails, usedLiveData: !!liveData, sentBy: (req.user as any)?.fullName ?? null },
        });
      }

      res.json({ success: true, message: `Estado de cuenta enviado a ${recipientEmails.join(", ")}` });
    } catch (error: any) {
      console.error("Error sending account statement:", error);
      res.status(500).json({ error: error.message ?? "Error al enviar estado de cuenta" });
    }
  });

  // POST /api/account-statements/send-bulk — send statement to multiple customers
  app.post("/api/account-statements/send-bulk", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { customerIds = [] } = req.body as { customerIds: string[] };
      if (!Array.isArray(customerIds) || customerIds.length === 0) {
        return res.status(400).json({ error: "Se requiere al menos un cliente" });
      }

      const tenantId = getEffectiveTenantId(req);
      let tenantName = "Nexxo";
      if (tenantId) {
        const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
        if (tenant?.name) tenantName = tenant.name;
      }

      const { sendAccountStatementEmail } = await import("./account-statement-email-service");
      const results: { customerId: string; name: string; success: boolean; error?: string }[] = [];

      // One Microsip service for the whole batch (if configured). If Microsip is
      // configured but the service cannot start, abort: sending local fallback data
      // would deliver stale statements to customers.
      let msService: Awaited<ReturnType<typeof createMicrosipSyncService>> | null = null;
      if (tenantId) {
        const hasMicrosip = (await db.select().from(microsipConfigs).where(eq(microsipConfigs.tenantId, tenantId)).limit(1)).length > 0;
        if (hasMicrosip) {
          try {
            msService = await createMicrosipSyncService(tenantId);
          } catch (initErr: any) {
            console.error("[send-bulk] Microsip service init failed:", initErr?.message);
            return res.status(502).json({ error: "No se pudo conectar con Microsip. El envío masivo se canceló para no mandar datos desactualizados." });
          }
        }
      }

      for (const custId of customerIds) {
        try {
          const customer = await scopedStorage.getCustomer(custId);
          if (!customer) { results.push({ customerId: custId, name: "?", success: false, error: "No encontrado" }); continue; }

          const recipientEmails = getStatementRecipientEmails(customer);

          if (recipientEmails.length === 0) {
            results.push({ customerId: custId, name: customer.name, success: false, error: "Sin correo" });
            continue;
          }

          const [custInvoices, custPayments] = await Promise.all([
            scopedStorage.getInvoicesByCustomer(custId),
            scopedStorage.getPaymentsByCustomer(custId),
          ]);

          // Live CXC data — if Microsip is configured and this customer is linked,
          // require live data; do NOT silently send stale local data.
          let liveData: { invoices: any[]; payments: any[] } | undefined;
          if (msService && customer.microsipId) {
            try {
              liveData = await msService.queryLiveCxcStatementForCustomer(customer.microsipId);
            } catch (liveErr: any) {
              results.push({ customerId: custId, name: customer.name, success: false, error: `Microsip no disponible: ${liveErr?.message ?? "error"}` });
              continue;
            }
          }

          await sendAccountStatementEmail({ customer, invoices: custInvoices, payments: custPayments, recipientEmails, tenantName, liveData });
          results.push({ customerId: custId, name: customer.name, success: true });
          // Pause between sends to stay under the mail provider's rate limit
          await new Promise((r) => setTimeout(r, 2000));
        } catch (e: any) {
          const c = await scopedStorage.getCustomer(custId).catch(() => null);
          results.push({ customerId: custId, name: c?.name ?? custId, success: false, error: e.message });
        }
      }

      const sent = results.filter((r) => r.success).length;
      const failed = results.length - sent;
      if (tenantId) {
        await logSystemActivity({
          tenantId,
          category: "account_statement",
          action: "manual_bulk_send",
          level: failed > 0 ? "warning" : "info",
          message: `Envío masivo manual de estados de cuenta: ${sent} enviados, ${failed} fallidos.`,
          details: { sent, failed, sentBy: (req.user as any)?.fullName ?? null, results },
        });
      }
      res.json({ sent, failed, results });
    } catch (error: any) {
      console.error("Error bulk sending account statements:", error);
      res.status(500).json({ error: error.message ?? "Error al enviar estados de cuenta" });
    }
  });

  // GET /api/system-logs — unified activity log (account-statement events + Microsip syncs)
  app.get("/api/system-logs", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.status(400).json({ error: "Tenant requerido" });

      const allowedCategories = ["all", "account_statement", "microsip_sync", "system"];
      const rawCategory = typeof req.query.category === "string" ? req.query.category : "all";
      const category = allowedCategories.includes(rawCategory) ? rawCategory : "all";
      const parsedLimit = parseInt(String(req.query.limit ?? "200"), 10);
      const limit = Math.min(Math.max(Number.isFinite(parsedLimit) ? parsedLimit : 200, 1), 500);

      const { systemLogs } = await import("@shared/schema");

      const sysRows = await db
        .select()
        .from(systemLogs)
        .where(eq(systemLogs.tenantId, tenantId))
        .orderBy(sql`${systemLogs.createdAt} DESC`)
        .limit(limit);

      const sysNormalized = sysRows.map((r) => ({
        id: r.id,
        source: "system" as const,
        category: r.category,
        level: r.level,
        action: r.action,
        message: r.message,
        details: r.details,
        createdAt: r.createdAt,
      }));

      const msRows = await db
        .select()
        .from(microsipSyncLogs)
        .where(eq(microsipSyncLogs.tenantId, tenantId))
        .orderBy(sql`${microsipSyncLogs.startedAt} DESC`)
        .limit(limit);

      const typeLabels: Record<string, string> = {
        customers: "Clientes", products: "Productos", categories: "Categorías",
        invoices: "Facturas", payments: "Pagos", full: "Completa",
      };
      const msNormalized = msRows.map((r) => {
        const level = r.status === "error" ? "error" : r.status === "started" ? "warning" : "info";
        const typeLabel = typeLabels[r.syncType] ?? r.syncType;
        const statusLabel = r.status === "success" ? "exitosa" : r.status === "error" ? "con error" : "en proceso";
        let message = `Sincronización Microsip (${typeLabel}) ${statusLabel}`;
        if (r.status === "success") {
          message += `: ${r.recordsCreated ?? 0} nuevos, ${r.recordsUpdated ?? 0} actualizados, ${r.recordsSkipped ?? 0} omitidos.`;
        } else if (r.status === "error" && r.errorMessage) {
          message += `: ${r.errorMessage}`;
        }
        return {
          id: r.id,
          source: "microsip" as const,
          category: "microsip_sync",
          level,
          action: r.syncType,
          message,
          details: {
            recordsCreated: r.recordsCreated, recordsUpdated: r.recordsUpdated,
            recordsSkipped: r.recordsSkipped, recordsProcessed: r.recordsProcessed,
            errorMessage: r.errorMessage, errorDetails: r.errorDetails, completedAt: r.completedAt,
          },
          createdAt: r.startedAt,
        };
      });

      let merged = [...sysNormalized, ...msNormalized];
      if (category && category !== "all") merged = merged.filter((m) => m.category === category);
      merged.sort((a, b) => new Date(b.createdAt as any).getTime() - new Date(a.createdAt as any).getTime());
      res.json(merged.slice(0, limit));
    } catch (error) {
      console.error("Error fetching system logs:", error);
      res.status(500).json({ error: "Error al obtener registros de actividad" });
    }
  });

  // GET /api/account-statement-schedule — get schedule config for current tenant
  app.get("/api/account-statement-schedule", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.status(400).json({ error: "Tenant requerido" });
      const { accountStatementSchedules } = await import("@shared/schema");
      const { eq } = await import("drizzle-orm");
      const row = await db.query.accountStatementSchedules.findFirst({
        where: eq(accountStatementSchedules.tenantId, tenantId),
      });
      res.json(row ?? null);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // PUT /api/account-statement-schedule — create or update schedule config
  app.put("/api/account-statement-schedule", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.status(400).json({ error: "Tenant requerido" });

      const { enabled, scheduleDays, sendHour, onlyOverdue, copyUserIds: rawCopyUserIds } = req.body as {
        enabled: boolean;
        scheduleDays: number[];
        sendHour: number;
        onlyOverdue: boolean;
        copyUserIds?: string[] | null;
      };

      // undefined = keep current value; null = legacy default; array = explicit list.
      let copyUserIds: string[] | null | undefined = undefined;
      if (rawCopyUserIds === null) copyUserIds = null;
      else if (rawCopyUserIds !== undefined) {
        if (!Array.isArray(rawCopyUserIds) || rawCopyUserIds.some((id) => typeof id !== "string")) {
          return res.status(400).json({ error: "copyUserIds debe ser una lista de usuarios" });
        }
        const requested = Array.from(new Set(rawCopyUserIds));
        const tenantUsers = requested.length
          ? await db.select({ id: users.id }).from(users)
              .where(and(eq(users.tenantId, tenantId), inArray(users.id, requested)))
          : [];
        if (tenantUsers.length !== requested.length) {
          return res.status(400).json({ error: "Algún usuario seleccionado no pertenece a esta empresa" });
        }
        copyUserIds = requested;
      }

      if (!Array.isArray(scheduleDays) || scheduleDays.length === 0) {
        return res.status(400).json({ error: "scheduleDays debe ser un arreglo con al menos un día" });
      }
      if (typeof sendHour !== "number" || sendHour < 0 || sendHour > 23) {
        return res.status(400).json({ error: "sendHour debe ser entre 0 y 23" });
      }

      const { accountStatementSchedules } = await import("@shared/schema");

      const existing = await db.query.accountStatementSchedules.findFirst({
        where: eq(accountStatementSchedules.tenantId, tenantId),
      });

      const now = new Date();
      if (existing) {
        const [updated] = await db
          .update(accountStatementSchedules)
          .set({ enabled, scheduleDays, sendHour, onlyOverdue, ...(copyUserIds !== undefined ? { copyUserIds } : {}), updatedAt: now })
          .where(eq(accountStatementSchedules.id, existing.id))
          .returning();
        res.json(updated);
      } else {
        const [created] = await db
          .insert(accountStatementSchedules)
          .values({ tenantId, enabled, scheduleDays, sendHour, onlyOverdue, copyUserIds: copyUserIds ?? null })
          .returning();
        res.json(created);
      }
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/account-statement-schedule/copy-candidates — users who can receive the internal copy
  app.get("/api/account-statement-schedule/copy-candidates", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.status(400).json({ error: "Tenant requerido" });
      const rows = await db.select({
        id: users.id, fullName: users.fullName, email: users.email, role: users.role,
        receiveEmailNotifications: users.receiveEmailNotifications,
      }).from(users)
        .where(and(eq(users.tenantId, tenantId), eq(users.active, true)))
        .orderBy(users.fullName);
      res.json(rows.filter((u) => /@/.test(u.email ?? "")));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/microsip-seller-zones — Microsip sales zones and their assigned Nexxo user
  app.get("/api/microsip-seller-zones", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.status(400).json({ error: "Tenant requerido" });
      const zones = await db.select().from(microsipSellerZones)
        .where(eq(microsipSellerZones.tenantId, tenantId)).orderBy(microsipSellerZones.name);
      const counts = await db.select({ vendedorId: customers.microsipVendedorId, n: sql<number>`count(distinct ${customers.microsipId})::int` })
        .from(customers).where(and(eq(customers.tenantId, tenantId), isNotNull(customers.microsipVendedorId)))
        .groupBy(customers.microsipVendedorId);
      const countBy = new Map(counts.map((c) => [c.vendedorId, c.n]));
      res.json(zones.map((z) => ({ id: z.id, vendedorId: z.vendedorId, name: z.name, userId: z.userId, customerCount: countBy.get(z.vendedorId) ?? 0 }))
        .sort((a, b) => b.customerCount - a.customerCount || a.name.localeCompare(b.name)));
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // PUT /api/microsip-seller-zones/:id — assign (or clear) the seller of a zone
  app.put("/api/microsip-seller-zones/:id", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) return res.status(400).json({ error: "Tenant requerido" });
      const { userId } = req.body as { userId?: string | null };
      if (userId != null) {
        if (typeof userId !== "string") return res.status(400).json({ error: "Usuario inválido" });
        const [user] = await db.select({ id: users.id }).from(users)
          .where(and(eq(users.id, userId), eq(users.tenantId, tenantId)));
        if (!user) return res.status(400).json({ error: "El usuario no pertenece a esta empresa" });
      }
      const [updated] = await db.update(microsipSellerZones)
        .set({ userId: userId ?? null, updatedAt: new Date() })
        .where(and(eq(microsipSellerZones.id, req.params.id), eq(microsipSellerZones.tenantId, tenantId)))
        .returning();
      if (!updated) return res.status(404).json({ error: "Zona no encontrada" });
      res.json(updated);
    } catch (err: any) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/customers/:id/account-statement-pdf — download PDF
  app.get("/api/customers/:id/account-statement-pdf", isAuthenticated, requireAccountStatementReadAccess, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const customer = await scopedStorage.getCustomer(id);
      if (!customer) return res.status(404).json({ error: "Cliente no encontrado" });

      const tenantId = getEffectiveTenantId(req);
      let tenant = null;
      if (tenantId) tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });

      // Try to use CXC live data from Microsip (matches Microsip's own figures)
      let cxcData: { invoices: any[]; payments: any[] } | undefined;
      if (tenantId && customer.microsipId) {
        const microsipCfg = await db.select().from(microsipConfigs).where(eq(microsipConfigs.tenantId, tenantId)).limit(1);
        if (microsipCfg.length > 0) {
          try {
            const service = await createMicrosipSyncService(tenantId);
            const raw = await service.queryLiveCxcStatementForCustomer(customer.microsipId);
            const now = new Date();
            cxcData = {
              invoices: raw.invoices.map(inv => ({
                folio: String(inv.FOLIO),
                issueDate: inv.FECHA,
                dueDate: inv.FECHA_VEN ?? null,
                total: Number(inv.IMPORTE_TOTAL) || 0,
                balance: Number(inv.SALDO) || 0,
                currency: (inv.TIPO_CAMBIO && inv.TIPO_CAMBIO > 1.5) ? "USD" : "MXN",
              })),
              payments: raw.payments.map(pay => ({
                reference: String(pay.REFERENCIA),
                date: pay.FECHA,
                amount: Number(pay.IMPORTE) || 0,
                invoiceFolio: pay.FACTURA_FOLIO ? String(pay.FACTURA_FOLIO) : null,
              })),
            };
          } catch (cxcErr) {
            console.warn("[PDF] CXC live query failed, falling back to local DB:", (cxcErr as Error).message);
          }
        }
      }

      // Fallback: load local data (used when Microsip not configured or CXC fails)
      const [custInvoices, custPayments] = cxcData
        ? [[], []]
        : await Promise.all([
            scopedStorage.getInvoicesByCustomer(id),
            scopedStorage.getPaymentsByCustomer(id),
          ]);

      const { generateAccountStatementPDF } = await import("./account-statement-pdf-generator");
      const pdfStream = await generateAccountStatementPDF({
        customer,
        invoices: custInvoices,
        payments: custPayments,
        tenant,
        cxcData,
      });

      const safeName = customer.name.replace(/[^a-zA-Z0-9]/g, "_").substring(0, 40);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="estado-cuenta-${safeName}.pdf"`);
      pdfStream.pipe(res);
    } catch (error: any) {
      console.error("Error generating account statement PDF:", error);
      res.status(500).json({ error: error.message ?? "Error al generar PDF" });
    }
  });

  // GET /api/customers/:id/account-statement-link — generate shareable signed link (7 days)
  app.get("/api/customers/:id/account-statement-link", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.CREDITO_COBRANZA, UserRole.FACTURACION), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const customer = await scopedStorage.getCustomer(id);
      if (!customer) return res.status(404).json({ error: "Cliente no encontrado" });

      const tenantId = getEffectiveTenantId(req);
      const { createHmac } = await import("crypto");
      const secret = process.env.SESSION_SECRET || "nexxo-secret";
      const payload = Buffer.from(JSON.stringify({
        customerId: id,
        tenantId,
        exp: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 days
      })).toString("base64url");
      const sig = createHmac("sha256", secret).update(payload).digest("hex");
      const token = `${payload}.${sig}`;

      res.json({ token, customerName: customer.name });
    } catch (error: any) {
      console.error("Error generating account statement link:", error);
      res.status(500).json({ error: error.message ?? "Error al generar enlace" });
    }
  });

  // GET /api/public/account-statement/:token — public endpoint, no auth required
  app.get("/api/public/account-statement/:token", async (req, res) => {
    try {
      const { token } = req.params;
      const parts = token.split(".");
      if (parts.length < 2) return res.status(400).json({ error: "Token inválido" });

      const sig = parts.pop()!;
      const payload = parts.join(".");
      const { createHmac } = await import("crypto");
      const secret = process.env.SESSION_SECRET || "nexxo-secret";
      const expectedSig = createHmac("sha256", secret).update(payload).digest("hex");
      if (sig !== expectedSig) return res.status(403).json({ error: "Token inválido o expirado" });

      const data = JSON.parse(Buffer.from(payload, "base64url").toString());
      if (data.exp < Date.now()) return res.status(403).json({ error: "El enlace ha expirado" });

      const { customerId, tenantId } = data;
      const customer = await db.query.customers.findFirst({ where: eq(customers.id, customerId) });
      if (!customer || customer.tenantId !== tenantId) return res.status(404).json({ error: "No encontrado" });

      const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });

      const [custInvoices, custPayments] = await Promise.all([
        db.select().from(invoices).where(eq(invoices.customerId, customerId)).orderBy(desc(invoices.issuedAt)),
        db.select().from(payments).where(eq(payments.customerId, customerId)).orderBy(desc(payments.paymentDate)),
      ]);

      res.json({ customer, invoices: custInvoices, payments: custPayments, tenant: tenant ?? null });
    } catch (error: any) {
      console.error("Error fetching public account statement:", error);
      res.status(500).json({ error: "Error al obtener estado de cuenta" });
    }
  });

  // ─── END ACCOUNT STATEMENTS ─────────────────────────────────────────────────

  // Accounts Receivable endpoints (facturas por cobrar)
  app.get("/api/accounts-receivable", isAuthenticated, async (req, res) => {
    try {
      const { customerId, status } = req.query;
      const tenantId = getEffectiveTenantId(req);
      
      if (!tenantId) {
        return res.status(400).json({ error: "Tenant not found" });
      }
      
      let receivables;
      if (customerId) {
        // Fetch with customer data joined
        receivables = await db.query.invoices.findMany({
          where: and(
            eq(invoices.tenantId, tenantId),
            eq(invoices.customerId, customerId as string),
            status === "pending" ? eq(invoices.status, "pending_payment") : undefined
          ),
          with: {
            customer: true,
          },
          orderBy: (invoices, { desc }) => [desc(invoices.dueDate)],
        });
      } else {
        receivables = await db.query.invoices.findMany({
          where: and(
            eq(invoices.tenantId, tenantId),
            status ? eq(invoices.status, status as string) : undefined
          ),
          with: {
            customer: true,
          },
          orderBy: (invoices, { desc }) => [desc(invoices.dueDate)],
        });
      }
      
      res.json(receivables);
    } catch (error) {
      console.error("Error fetching accounts receivable:", error);
      res.status(500).json({ error: "Error fetching accounts receivable" });
    }
  });

  app.get("/api/accounts-receivable/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const invoice = await db.query.invoices.findFirst({
        where: eq(invoices.id, id),
        with: {
          customer: true,
        },
      });
      
      // Tenant isolation: never expose an invoice from another tenant, even by direct ID.
      if (!assertTenantScope(req, res, invoice, { notFoundMessage: "Invoice not found" })) {
        return;
      }
      
      res.json(invoice);
    } catch (error) {
      console.error("Error fetching invoice:", error);
      res.status(500).json({ error: "Error fetching invoice" });
    }
  });

  app.post("/api/accounts-receivable", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.FACTURACION), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const validated = insertInvoiceSchema.parse(req.body);
      
      // Set default values for new receivable
      const invoiceData = {
        ...validated,
        status: validated.status || "pending_payment",
        balanceDue: validated.balanceDue || validated.total, // Initialize balance to total
      };
      
      const invoice = await scopedStorage.createInvoice(invoiceData);
      res.status(201).json(invoice);
    } catch (error) {
      console.error("Error creating account receivable:", error);
      res.status(400).json({ error: "Error creating account receivable" });
    }
  });

  app.patch("/api/accounts-receivable/:id", isAuthenticated, hasRole(UserRole.ADMIN, UserRole.FACTURACION, UserRole.CREDITO_COBRANZA), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const { id } = req.params;
      const updatedInvoice = await scopedStorage.updateInvoice(id, req.body);
      if (!updatedInvoice) {
        return res.status(404).json({ error: "Invoice not found" });
      }
      res.json(updatedInvoice);
    } catch (error) {
      console.error("Error updating account receivable:", error);
      res.status(500).json({ error: "Error updating account receivable" });
    }
  });

  // Payments endpoints
  app.get("/api/payments", isAuthenticated, async (req, res) => {
    try {
      const tenantId = getEffectiveTenantId(req);
      if (!tenantId) {
        return res.status(400).json({ error: "Tenant not found" });
      }
      
      // Fetch payments with customer and invoice relations
      // Only show payments with amount > 0
      const allPayments = await db.query.payments.findMany({
        where: and(
          eq(payments.tenantId, tenantId),
          gt(payments.amount, "0")
        ),
        with: {
          customer: true,
          invoice: true,
        },
        orderBy: (payments, { desc }) => [desc(payments.paymentDate)],
      });
      
      res.json(allPayments);
    } catch (error) {
      console.error("Error fetching payments:", error);
      res.status(500).json({ error: "Error fetching payments" });
    }
  });

  app.post("/api/payments", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const validated = insertPaymentSchema.parse({
        ...req.body,
        registeredBy: req.user!.id,
        paymentDate: new Date(req.body.paymentDate),
      });

      // Get the invoice to update balance
      const invoice = await scopedStorage.getInvoice(validated.invoiceId!);
      if (!invoice) {
        return res.status(404).json({ error: "Factura no encontrada" });
      }

      // Create the payment
      const payment = await scopedStorage.createPayment(validated);

      // Calculate new balance
      const paymentAmount = parseFloat(validated.amount);
      const currentBalance = parseFloat(invoice.balanceDue || invoice.total);
      const newBalance = Math.max(0, currentBalance - paymentAmount);

      // Determine new status
      let newStatus = invoice.status;
      if (newBalance === 0) {
        newStatus = InvoiceStatus.PAID;
      } else if (newBalance < parseFloat(invoice.total)) {
        newStatus = InvoiceStatus.PARTIALLY_PAID;
      }

      // Update invoice balance and status
      await scopedStorage.updateInvoice(invoice.id, {
        balanceDue: newBalance.toFixed(2),
        status: newStatus,
      });

      // Fetch full payment with relations
      const fullPayment = await db.query.payments.findFirst({
        where: eq(payments.id, payment.id),
        with: {
          invoice: true,
          customer: true,
          registeredBy: true,
        },
      });

      res.status(201).json(fullPayment);
    } catch (error) {
      console.error("Error creating payment:", error);
      res.status(400).json({ error: "Error al registrar el pago" });
    }
  });

  // Object Storage endpoints for check-in photos
  app.get("/public-objects/:filePath(*)", async (req, res) => {
    const filePath = req.params.filePath;
    const objectStorageService = new ObjectStorageService();
    try {
      const file = await objectStorageService.searchPublicObject(filePath);
      if (!file) {
        return res.status(404).json({ error: "File not found" });
      }
      objectStorageService.downloadObject(file, res);
    } catch (error) {
      console.error("Error searching for public object:", error);
      return res.status(500).json({ error: "Internal server error" });
    }
  });

  app.get("/objects/:objectPath(*)", isAuthenticated, async (req, res) => {
    const userId = req.user!.id;
    const objectPath = req.params.objectPath;
    const pathSegments = objectPath.split("/").filter(Boolean);
    // Product images must use their tenant-scoped route, not this generic one.
    if (objectPath.includes("\\") || pathSegments.some(segment => segment === ".." || segment === ".") ||
        pathSegments[0] === "product-images") {
      return res.sendStatus(404);
    }
    
    // For local storage, serve files directly from filesystem
    if (useLocalStorage()) {
      try {
        // Local files are stored with pattern: photos/local-xxx.ext
        // The objectPath could be the entityId like "local-1234-abc.png"
        let filePath = objectPath;
        
        // If it doesn't include a directory prefix, assume it's a photo
        if (!filePath.includes('/')) {
          filePath = `photos/${objectPath}`;
        }
        
        // Try with common extensions if no extension provided
        const extensions = ['', '.jpg', '.jpeg', '.png', '.gif', '.webp'];
        let served = false;
        
        for (const ext of extensions) {
          const tryPath = filePath + ext;
          if (await localStorageService.streamFile(tryPath, res)) {
            served = true;
            break;
          }
        }
        
        if (!served) {
          return res.sendStatus(404);
        }
        return;
      } catch (error) {
        console.error("Error serving local file:", error);
        return res.sendStatus(500);
      }
    }
    
    // For GCS storage
    const objectStorageService = new ObjectStorageService();
    try {
      const objectFile = await objectStorageService.getObjectEntityFile(
        objectPath,
      );
      const canAccess = await objectStorageService.canAccessObjectEntity({
        objectFile,
        userId: userId,
        requestedPermission: ObjectPermission.READ,
      });
      if (!canAccess) {
        return res.sendStatus(403);
      }
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error checking object access:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.sendStatus(404);
      }
      return res.sendStatus(500);
    }
  });

  app.post("/api/objects/upload", isAuthenticated, async (req, res) => {
    try {
      const schema = z.object({
        checkinId: z.string().uuid(),
      });

      const { checkinId } = schema.parse(req.body);
      const userId = req.user!.id;

      // Verify checkin exists and user owns it
      const scopedStorage = createTenantScopedStorage(req);
      const checkin = await scopedStorage.getCheckin(checkinId);
      if (!checkin) {
        return res.status(404).json({ error: "Check-in not found" });
      }
      if (!canAccessAssignedRecord(req, checkin)) {
        return res.status(403).json({ error: "Not authorized" });
      }
      if (checkin.followUpStatus !== FollowUpStatus.OPEN) {
        return res.status(409).json({ error: "No se pueden agregar fotos a un seguimiento cerrado." });
      }

      // For local storage, return a special response indicating direct upload
      if (useLocalStorage()) {
        const entityId = `local-${Date.now()}-${Math.random().toString(36).substring(7)}`;
        
        // Create pending upload entry
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
        const validatedUpload = insertPendingUploadSchema.parse({
          entityId,
          userId,
          checkinId,
          used: false,
          expiresAt,
        });
        await db.insert(pendingUploads).values(validatedUpload);
        
        // Return uploadURL pointing to our direct upload endpoint
        return res.json({ 
          uploadURL: `/api/objects/upload-direct/${entityId}`,
          entityId,
          useDirectUpload: true
        });
      }

      const objectStorageService = new ObjectStorageService();
      const { uploadURL, entityId } = await objectStorageService.getObjectEntityUploadURL();

      // Create pending upload entry (expires in 1 hour) with schema validation
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
      const validatedUpload = insertPendingUploadSchema.parse({
        entityId,
        userId,
        checkinId,
        used: false,
        expiresAt,
      });
      await db.insert(pendingUploads).values(validatedUpload);

      res.json({ uploadURL, entityId });
    } catch (error) {
      console.error("Error getting upload URL:", error);
      res.status(500).json({ error: "Error getting upload URL" });
    }
  });
  
  // Direct upload endpoint for local storage
  app.put("/api/objects/upload-direct/:entityId", isAuthenticated, async (req, res) => {
    try {
      const { entityId } = req.params;
      const userId = req.user!.id;
      
      // Verify pending upload exists
      const pendingUpload = await db.query.pendingUploads.findFirst({
        where: and(
          eq(pendingUploads.entityId, entityId),
          eq(pendingUploads.userId, userId),
          eq(pendingUploads.used, false)
        ),
      });
      
      if (!pendingUpload) {
        return res.status(404).json({ error: "Upload not found or expired" });
      }
      
      // Get the raw body as buffer
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks);
      
      if (buffer.length === 0) {
        return res.status(400).json({ error: "No file data received" });
      }
      
      // Determine content type
      const contentType = req.headers['content-type'] || 'image/jpeg';
      const ext = contentType.includes('png') ? 'png' : contentType.includes('gif') ? 'gif' : 'jpg';
      const filename = `${entityId}.${ext}`;
      
      // Save to local storage
      const storagePath = await localStorageService.uploadPhotoToStorage(buffer, filename, contentType);
      
      console.log(`✅ Photo uploaded to local storage: ${storagePath}`);
      res.status(200).json({ success: true, path: storagePath });
    } catch (error) {
      console.error("Error uploading file:", error);
      res.status(500).json({ error: "Error uploading file" });
    }
  });

  app.put("/api/checkin-photos", isAuthenticated, async (req, res) => {
    try {
      const schema = z.object({
        checkinId: z.string().uuid(),
        entityId: z.string().refine(
          (val) => {
            // Prevent path traversal: no ".." or "\\"
            // Allow "/" for valid paths like "uploads/<uuid>"
            return !val.includes("..") && !val.includes("\\");
          },
          { message: "Invalid entityId: path traversal detected" }
        ),
      });

      const { checkinId, entityId } = schema.parse(req.body);
      const userId = req.user!.id;
      const effectiveTenantId = getEffectiveTenantId(req);

      // Pre-verify issuance (outside transaction) to prevent oracle exposure
      const pendingUpload = await db.query.pendingUploads.findFirst({
        where: eq(pendingUploads.entityId, entityId),
      });

      if (!pendingUpload) {
        return res.status(403).json({ error: "Invalid or inaccessible photo" });
      }

      // Verify ownership, checkin match, unused, and not expired
      if (
        pendingUpload.userId !== userId ||
        pendingUpload.checkinId !== checkinId ||
        pendingUpload.used ||
        pendingUpload.expiresAt < new Date()
      ) {
        return res.status(403).json({ error: "Invalid or inaccessible photo" });
      }

      // Transaction 1: verify constraints + mark issuance used
      let checkin;
      let updatedPhotos: string[];
      try {
        checkin = await db.transaction(async (tx) => {
          // Lock checkin row for update to prevent races
          const [locked] = await tx
            .select()
            .from(checkins)
            .where(eq(checkins.id, checkinId))
            .for("update");

          if (!locked) {
            throw new Error("CHECKIN_NOT_FOUND");
          }

          if (
            (effectiveTenantId && locked.tenantId !== effectiveTenantId) ||
            (!effectiveTenantId && !req.user!.isSuperAdmin)
          ) {
            throw new Error("CHECKIN_NOT_FOUND");
          }
          if (locked.followUpStatus !== FollowUpStatus.OPEN) {
            throw new Error("FOLLOWUP_CLOSED");
          }

          if (!canAccessAssignedRecord(req, locked)) {
            throw new Error("NOT_AUTHORIZED");
          }

          const currentPhotos = locked.photos || [];

          // Verify constraints
          if (currentPhotos.includes(entityId)) {
            throw new Error("DUPLICATE_PHOTO");
          }

          if (currentPhotos.length >= 20) {
            throw new Error("MAX_PHOTOS_REACHED");
          }

          // Mark issuance used
          await tx
            .update(pendingUploads)
            .set({ used: true })
            .where(eq(pendingUploads.entityId, entityId));

          return locked;
        });
      } catch (txError: any) {
        if (txError.message === "CHECKIN_NOT_FOUND") {
          return res.status(404).json({ error: "Check-in not found" });
        }
        if (txError.message === "NOT_AUTHORIZED") {
          return res.status(403).json({ error: "Not authorized" });
        }
        if (txError.message === "FOLLOWUP_CLOSED") {
          return res.status(409).json({ error: "No se pueden agregar fotos a un seguimiento cerrado." });
        }
        if (txError.message === "DUPLICATE_PHOTO") {
          return res.status(409).json({ error: "Photo already attached to this check-in" });
        }
        if (txError.message === "MAX_PHOTOS_REACHED") {
          return res.status(409).json({ error: "Maximum 20 photos per check-in" });
        }
        throw txError;
      }

      // Set ACL (after issuance marked, before photos update)
      // Skip ACL for local storage - files are already saved with proper permissions
      if (!useLocalStorage()) {
        const objectStorageService = new ObjectStorageService();
        try {
          const objectFile = await objectStorageService.getObjectEntityFile(entityId);
          await setObjectAclPolicy(objectFile, {
            owner: userId,
            visibility: "private",
          });
        } catch (aclError) {
          // ACL failed - reset used flag and abort
          await db.update(pendingUploads)
            .set({ used: false })
            .where(eq(pendingUploads.entityId, entityId));
          
          console.error("ACL update failed, reset pending upload:", aclError);
          return res.status(500).json({ error: "Failed to set photo permissions" });
        }
      }

      // Transaction 2: update photos (only if ACL succeeded)
      try {
        updatedPhotos = await db.transaction(async (tx) => {
          const [current] = await tx
            .select()
            .from(checkins)
            .where(eq(checkins.id, checkinId));

          const currentPhotos = current.photos || [];
          const newPhotos = [...currentPhotos, entityId];

          await tx
            .update(checkins)
            .set({ photos: newPhotos })
            .where(eq(checkins.id, checkinId));

          return newPhotos;
        });
      } catch (updateError) {
        // Photos update failed - reset used flag
        await db.update(pendingUploads)
          .set({ used: false })
          .where(eq(pendingUploads.entityId, entityId));
        
        console.error("Photos update failed, reset pending upload:", updateError);
        return res.status(500).json({ error: "Failed to update check-in photos" });
      }

      res.status(200).json({
        entityId: entityId,
        photos: updatedPhotos,
      });
    } catch (error) {
      console.error("Error setting check-in photo:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // ==================== DOCUMENTS / MANUALS ====================

  // In-memory registry binding a freshly-issued upload entityId to the user that
  // requested it. Document metadata can only be created for a blob the same user
  // actually just uploaded, preventing an admin from registering someone else's
  // (potentially another tenant's) object by guessing/reusing its identifier.
  const pendingDocumentUploads = new Map<string, { userId: string; expiresAt: number }>();
  const DOCUMENT_UPLOAD_TTL_MS = 30 * 60 * 1000; // 30 minutes
  const cleanupPendingDocumentUploads = () => {
    const now = Date.now();
    Array.from(pendingDocumentUploads.entries()).forEach(([key, val]) => {
      if (val.expiresAt < now) pendingDocumentUploads.delete(key);
    });
  };

  // Request an upload URL for a document (ADMIN only)
  app.post("/api/documents/upload", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const userId = req.user!.id;
      cleanupPendingDocumentUploads();

      // Local storage: return a direct upload endpoint
      if (useLocalStorage()) {
        const entityId = `doc-${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;
        pendingDocumentUploads.set(entityId, { userId, expiresAt: Date.now() + DOCUMENT_UPLOAD_TTL_MS });
        return res.json({
          uploadURL: `/api/documents/upload-direct/${entityId}`,
          entityId,
          useDirectUpload: true,
        });
      }

      const objectStorageService = new ObjectStorageService();
      const { uploadURL, entityId } = await objectStorageService.getObjectEntityUploadURL();
      pendingDocumentUploads.set(entityId, { userId, expiresAt: Date.now() + DOCUMENT_UPLOAD_TTL_MS });
      res.json({ uploadURL, entityId });
    } catch (error) {
      console.error("Error getting document upload URL:", error);
      res.status(500).json({ error: "Error getting upload URL" });
    }
  });

  // Direct upload endpoint for local storage documents (ADMIN only)
  app.put("/api/documents/upload-direct/:entityId", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { entityId } = req.params;

      // Strict entityId validation to prevent path traversal
      if (!/^doc-[0-9]+-[a-z0-9]+$/.test(entityId)) {
        return res.status(400).json({ error: "Invalid document identifier" });
      }

      // Only accept an upload for an entityId this same user just requested
      const pending = pendingDocumentUploads.get(entityId);
      if (!pending || pending.userId !== req.user!.id || pending.expiresAt < Date.now()) {
        return res.status(400).json({ error: "Invalid or expired upload" });
      }

      // Enforce max size (100MB) while streaming to avoid buffering oversized payloads
      const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        const buf = chunk as Buffer;
        totalBytes += buf.length;
        if (totalBytes > MAX_DOCUMENT_BYTES) {
          tooLarge = true;
          break;
        }
        chunks.push(buf);
      }
      if (tooLarge) {
        req.destroy();
        return res.status(413).json({ error: "File too large (max 100MB)" });
      }
      const buffer = Buffer.concat(chunks);

      if (buffer.length === 0) {
        return res.status(400).json({ error: "No file data received" });
      }

      // Enforce PDF magic bytes
      if (buffer.subarray(0, 4).toString("latin1") !== "%PDF") {
        return res.status(400).json({ error: "Only PDF files are allowed" });
      }

      const storagePath = await localStorageService.uploadDocument(buffer, entityId);
      console.log(`✅ Document uploaded to local storage: ${storagePath}`);
      res.status(200).json({ success: true, entityId });
    } catch (error) {
      console.error("Error uploading document file:", error);
      res.status(500).json({ error: "Error uploading document" });
    }
  });

  // Create a document record after the file was uploaded (ADMIN only)
  app.post("/api/documents", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const userId = req.user!.id;
      const schema = insertDocumentSchema.extend({
        fileUrl: z.string().refine(
          (val) => !val.includes("..") && !val.includes("\\"),
          { message: "Invalid file path" }
        ),
      });
      const data = schema.parse(req.body);

      // Only allow registering a blob this same user just uploaded
      const pending = pendingDocumentUploads.get(data.fileUrl);
      if (!pending || pending.userId !== userId || pending.expiresAt < Date.now()) {
        return res.status(400).json({ error: "Archivo de carga no válido o expirado" });
      }

      const scopedStorage = createTenantScopedStorage(req);

      // Validate optional product link belongs to tenant
      if (data.productId) {
        const product = await scopedStorage.getProduct(data.productId);
        if (!product) {
          return res.status(400).json({ error: "Producto no válido" });
        }
      }

      // For GCS, set ACL policy on the uploaded object (private, owned by uploader)
      if (!useLocalStorage()) {
        const objectStorageService = new ObjectStorageService();
        try {
          const objectFile = await objectStorageService.getObjectEntityFile(data.fileUrl);
          await setObjectAclPolicy(objectFile, {
            owner: userId,
            visibility: "private",
          });
        } catch (aclError) {
          console.error("Document ACL update failed:", aclError);
          return res.status(500).json({ error: "No se pudo asegurar el archivo" });
        }
      }

      const document = await scopedStorage.createDocument({
        ...data,
        uploadedBy: userId,
      });
      pendingDocumentUploads.delete(data.fileUrl);
      res.status(201).json(document);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Datos inválidos", details: error.errors });
      }
      console.error("Error creating document:", error);
      res.status(500).json({ error: "Error al crear el documento" });
    }
  });

  // List all documents for the tenant (any authenticated user)
  app.get("/api/documents", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const documentsList = await scopedStorage.getAllDocuments();
      res.json(documentsList);
    } catch (error) {
      console.error("Error listing documents:", error);
      res.status(500).json({ error: "Error al obtener documentos" });
    }
  });

  // Download / view a document (any authenticated user in the tenant)
  app.get("/api/documents/:id/download", isAuthenticated, async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const document = await scopedStorage.getDocument(req.params.id);
      if (!document) {
        return res.status(404).json({ error: "Documento no encontrado" });
      }

      const safeName = (document.fileName || "documento.pdf").replace(/[^a-zA-Z0-9._-]/g, "_");
      const disposition = req.query.download === "1" ? "attachment" : "inline";

      if (useLocalStorage()) {
        const relativePath = `documents/${document.fileUrl}.pdf`;
        res.set({
          "Content-Type": "application/pdf",
          "Content-Disposition": `${disposition}; filename="${safeName}"`,
        });
        const served = await localStorageService.streamFile(relativePath, res);
        if (!served) {
          return res.status(404).json({ error: "Archivo no encontrado" });
        }
        return;
      }

      const objectStorageService = new ObjectStorageService();
      const objectFile = await objectStorageService.getObjectEntityFile(document.fileUrl);
      res.set("Content-Disposition", `${disposition}; filename="${safeName}"`);
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error downloading document:", error);
      if (error instanceof ObjectNotFoundError) {
        return res.status(404).json({ error: "Archivo no encontrado" });
      }
      res.status(500).json({ error: "Error al descargar el documento" });
    }
  });

  // Delete a document (ADMIN only)
  app.delete("/api/documents/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const document = await scopedStorage.getDocument(req.params.id);
      if (!document) {
        return res.status(404).json({ error: "Documento no encontrado" });
      }

      // Best-effort delete of the underlying file
      try {
        if (useLocalStorage()) {
          await localStorageService.deleteFile(`documents/${document.fileUrl}.pdf`);
        } else {
          const objectStorageService = new ObjectStorageService();
          const objectFile = await objectStorageService.getObjectEntityFile(document.fileUrl);
          await objectFile.delete();
        }
      } catch (fileError) {
        console.error("Could not delete document file (continuing):", fileError);
      }

      await scopedStorage.deleteDocument(req.params.id);
      res.status(204).send();
    } catch (error) {
      console.error("Error deleting document:", error);
      res.status(500).json({ error: "Error al eliminar el documento" });
    }
  });

  // Delete a photo from a check-in
  app.delete("/api/checkin-photos", isAuthenticated, async (req, res) => {
    try {
      const schema = z.object({
        checkinId: z.string().uuid(),
        entityId: z.string().refine(
          (val) => !val.includes("..") && !val.includes("\\"),
          { message: "Invalid entityId" }
        ),
      });
      const { checkinId, entityId } = schema.parse(req.body);
      const userId = req.user!.id;
      const isAdmin = req.user!.role === UserRole.ADMIN || req.user!.isSuperAdmin;

      const scopedStorage = createTenantScopedStorage(req);
      const checkin = await scopedStorage.getCheckin(checkinId);
      if (!checkin) return res.status(404).json({ error: "Check-in not found" });
      if (!isAdmin && !canAccessAssignedRecord(req, checkin)) {
        return res.status(403).json({ error: "Not authorized" });
      }

      const currentPhotos = checkin.photos || [];
      if (!currentPhotos.includes(entityId)) {
        return res.status(404).json({ error: "Photo not found in this check-in" });
      }
      const recordedUpdates = await db.query.checkinUpdates.findMany({
        where: eq(checkinUpdates.checkinId, checkinId),
        columns: { photos: true },
      });
      if (recordedUpdates.some((update) => update.photos.includes(entityId))) {
        return res.status(409).json({ error: "Esta foto ya forma parte del historial y no se puede eliminar." });
      }

      // Remove from DB first
      const updatedPhotos = currentPhotos.filter((p) => p !== entityId);
      await db.update(checkins).set({ photos: updatedPhotos }).where(eq(checkins.id, checkinId));

      // Delete from storage (best-effort — don't fail the request if storage delete fails)
      try {
        if (useLocalStorage()) {
          const extensions = [".jpg", ".jpeg", ".png", ".gif", ".webp", ""];
          for (const ext of extensions) {
            try {
              await localStorageService.deleteFile(`photos/${entityId}${ext}`);
            } catch {
              // ignore individual extension misses
            }
          }
        } else {
          const objectStorageService = new ObjectStorageService();
          try {
            const objectFile = await objectStorageService.getObjectEntityFile(entityId);
            await objectFile.delete();
          } catch {
            // Object may not exist in GCS — ignore
          }
        }
      } catch (storageErr) {
        console.warn("Could not delete photo from storage (non-fatal):", storageErr);
      }

      return res.status(200).json({ photos: updatedPhotos });
    } catch (error) {
      console.error("Error deleting check-in photo:", error);
      res.status(500).json({ error: "Internal server error" });
    }
  });

  // Get planned email recipients for a check-in checkout (preview before sending)
  app.get("/api/checkins/:id/email-recipients", isAuthenticated, async (req, res) => {
    const { id: checkinId } = req.params;
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const checkin = await scopedStorage.getCheckin(checkinId);
      if (!checkin) return res.status(404).json({ error: "Check-in not found" });
      if (!canAccessAssignedRecord(req, checkin)) {
        return res.status(404).json({ error: "Check-in not found" });
      }

      const customer = await scopedStorage.getCustomer(checkin.customerId);
      const seller = await storage.getUser(checkin.salesPersonId || checkin.userId);

      const recipients: { email: string; label: string }[] = [];

      if (seller?.email) recipients.push({ email: seller.email, label: `Vendedor — ${seller.fullName}` });
      for (const email of parseEmailList(customer?.email)) {
        recipients.push({ email, label: `Cliente — ${customer!.name}` });
      }

       const admins = checkin.tenantId
         ? await getTenantEmailUsers(checkin.tenantId, [UserRole.ADMIN])
         : [];
      for (const admin of admins) {
        if (admin.email && !recipients.find(r => r.email === admin.email)) {
          recipients.push({ email: admin.email, label: `Admin — ${admin.fullName}` });
        }
      }

      res.json({ recipients });
    } catch (error) {
      console.error("Error fetching email recipients:", error);
      res.status(500).json({ error: "Error fetching recipients" });
    }
  });

  app.post("/api/checkins/:id/checkout", isAuthenticated, async (req, res) => {
    const { id: checkinId } = req.params;
    const userId = req.user!.id;

    try {
      // Store this contact as a history entry. The commercial follow-up remains open.
      // `recipients` is the full list of emails to send to (overrides auto-detection when provided)
      const schema = z.object({
        checkoutNotes: z.string().optional(),
        internalNotes: z.string().optional(),
        meetingType: z.enum([MeetingType.LLAMADA, MeetingType.VISITA, MeetingType.VIDEOLLAMADA]).optional(),
        recipients: z.array(z.string()).optional(),
      });
      const parsed = schema.parse(req.body);
      const { checkoutNotes, internalNotes } = parsed;
      const meetingType = parsed.meetingType ?? MeetingType.VISITA;
      // Sanitize recipients: split any multi-email strings and keep only valid ones
      const overrideRecipients = parsed.recipients
        ? parsed.recipients.flatMap((r) => parseEmailList(r)).filter((e, i, arr) => arr.indexOf(e) === i)
        : undefined;
      const recipientsWereProvided = parsed.recipients !== undefined;

      const scopedStorage = createTenantScopedStorage(req);
      const checkin = await scopedStorage.getCheckin(checkinId);
      if (!checkin) {
        return res.status(404).json({ error: "Check-in not found" });
      }

      // Verify authorization: user must own the check-in, or be ADMIN / VENTAS_LOGISTICA
      const canCheckout =
        canAccessAssignedRecord(req, checkin) ||
        req.user!.role === UserRole.ADMIN ||
        req.user!.role === UserRole.VENTAS_LOGISTICA;
      if (!canCheckout) {
        return res.status(403).json({ error: "Not authorized to checkout this check-in" });
      }

      if (checkin.followUpStatus !== FollowUpStatus.OPEN) {
        return res.status(400).json({ error: "El seguimiento ya está cerrado" });
      }
      // Saved notes are a draft for the next contact. Explicit request values (including
      // empty strings) override the draft; omitted values inherit it into this contact.
      const contactAgreements = checkoutNotes ?? checkin.checkoutNotes ?? undefined;
      const contactInternalNotes = internalNotes ?? checkin.internalNotes ?? undefined;

      const previousUpdates = await db.query.checkinUpdates.findMany({
        where: eq(checkinUpdates.checkinId, checkinId),
        columns: { photos: true },
      });
      const previouslyRecordedPhotos = new Set(previousUpdates.flatMap((update) => update.photos));
      const photosForUpdate = (checkin.photos ?? []).filter((photoId) => !previouslyRecordedPhotos.has(photoId));
      const updateId = randomUUID();
      const updateAt = new Date();

      const customer = checkin.customerId ? await scopedStorage.getCustomer(checkin.customerId) : null;
      if (checkin.customerId && !customer) {
        return res.status(404).json({ error: "Customer not found" });
      }
      // If no customer, create a minimal placeholder for PDF generation
      const effectiveCustomer = customer ?? {
        id: "", name: "Sin cliente", rfc: null, contactName: null, phone: null,
        address: null, city: null, state: null, email: null, tenantId: checkin.tenantId,
        microsipCode: null, microsipId: null, creditLimit: null, creditBalance: null,
        paymentTerms: null, isActive: true, createdAt: new Date(), updatedAt: new Date(),
        secondaryPhone: null, website: null, notes: null, country: null, zipCode: null,
        salesRepId: null,
      } as any;

      const seller = await storage.getUser(checkin.salesPersonId || checkin.userId);
      if (!seller) {
        return res.status(404).json({ error: "User not found" });
      }

      // Get tenant branding for PDF
      const tenant = checkin.tenantId 
        ? await db.query.tenants.findFirst({ where: eq(tenants.id, checkin.tenantId) })
        : null;

      console.log(`Generating and uploading PDF for check-in ${checkinId}...`);
      const { generateMinutePDFStream } = await import("./pdf-generator");
      const updateForPdf = {
        ...checkin,
        checkinAt: updateAt,
        checkoutAt: updateAt,
        meetingType,
        photos: photosForUpdate,
      };
      const pdfStream = await generateMinutePDFStream({ 
        checkin: updateForPdf,
        customer: effectiveCustomer, 
        user: seller,
        checkoutNotes: contactAgreements,
        tenant,
      });

      let pdfPath: string;
      if (useLocalStorage()) {
        console.log("Using local storage for PDF...");
        pdfPath = await localStorageService.uploadPdfStreamToStorage(
          pdfStream,
          updateId,
          userId
        );
      } else {
        const objectStorageService = new ObjectStorageService();
        pdfPath = await objectStorageService.uploadPdfStreamToStorage(
          pdfStream,
          updateId,
          userId
        );
      }

      const [createdUpdate] = await db.insert(checkinUpdates).values({
        id: updateId,
        tenantId: checkin.tenantId,
        checkinId,
        userId,
        meetingType,
        agreements: contactAgreements ?? null,
        internalNotes: contactInternalNotes ?? null,
        photos: photosForUpdate,
        minutePdfPath: pdfPath,
        createdAt: updateAt,
      }).returning();
      await db.update(checkins).set({
        minutePdfPath: pdfPath,
        checkoutNotes: null,
        internalNotes: null,
      }).where(eq(checkins.id, checkinId));

      console.log(`Saved contact update ${updateId} for check-in ${checkinId}.`);

      let emailDelivery: Awaited<ReturnType<typeof sendCheckoutEmail>> = {
        status: "skipped",
        sent: [],
        failed: [],
      };
      // Send email notifications with PDF attachment
      try {
        console.log(`Sending email notifications...`);
        let recipients: string[];

        if (recipientsWereProvided) {
          // Use the list provided by the user (full override — they confirmed who gets it)
          recipients = overrideRecipients ?? [];
        } else {
          // Auto-build the recipient list: salesperson + customer + admins
          recipients = [];
          if (seller.email) recipients.push(seller.email);
          for (const email of parseEmailList(effectiveCustomer.email)) {
            if (!recipients.includes(email)) recipients.push(email);
          }
           const admins = checkin.tenantId
             ? await getTenantEmailUsers(checkin.tenantId, [UserRole.ADMIN])
             : [];
          admins.forEach(admin => {
            if (admin.email && !recipients.includes(admin.email)) recipients.push(admin.email);
          });
        }
        
        if (recipients.length > 0) {
          emailDelivery = await sendCheckoutEmail({
            to: recipients,
            tenantName: tenant?.name || "Nexxo",
            checkinData: {
              customerName: effectiveCustomer.name,
              vendedorName: seller.fullName,
              checkoutDate: format(new Date(), "PPP 'a las' p", { locale: es }),
              notes: contactAgreements,
            },
            pdfPath,
          });
          console.log(`Email delivery result: ${emailDelivery.status}`);
        } else {
          console.warn('⚠️ No recipients found for email notification');
        }
      } catch (emailError) {
        // Log the error but don't fail the checkout
        console.error('❌ Error sending emails:', emailError);
        emailDelivery = {
          status: "failed",
          sent: [],
          failed: [{ email: "", error: emailError instanceof Error ? emailError.message : "Error preparando destinatarios" }],
        };
      }

      res.status(200).json({
        update: createdUpdate,
        pdfPath: pdfPath,
        email: emailDelivery,
      });
    } catch (error) {
      console.error(`Error during checkout for check-in ${checkinId}:`, error);
      res.status(500).json({ error: "Error processing checkout" });
    }
  });

  app.post("/api/checkins/:id/close-followup", isAuthenticated, async (req, res) => {
    const { id } = req.params;
    const user = req.user!;
    const schema = z.object({
      outcome: z.enum([FollowUpOutcome.SALE, FollowUpOutcome.RENTAL, FollowUpOutcome.NOT_CONVERTED]),
      reason: z.string().trim().max(2000).optional(),
    }).superRefine((value, context) => {
      if (value.outcome === FollowUpOutcome.NOT_CONVERTED && !value.reason) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "Indica el motivo por el que no se concretó." });
      }
    });

    try {
      const parsed = schema.parse(req.body);
      const checkin = await db.query.checkins.findFirst({ where: eq(checkins.id, id) });
      if (!assertTenantScope(req, res, checkin, { notFoundMessage: "Seguimiento no encontrado" })) return;
      if (!canAccessAssignedRecord(req, checkin) && user.role !== UserRole.ADMIN && user.role !== UserRole.VENTAS_LOGISTICA) {
        return res.status(403).json({ error: "No tienes permiso para cerrar este seguimiento." });
      }

      const closedAt = new Date();
      const updated = await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(checkins).where(eq(checkins.id, id)).for("update");
        const effectiveTenantId = getEffectiveTenantId(req);
        if (!locked || (effectiveTenantId && locked.tenantId !== effectiveTenantId) || (!effectiveTenantId && !user.isSuperAdmin)) return null;
        if (locked.followUpStatus !== FollowUpStatus.OPEN) throw new Error("FOLLOWUP_ALREADY_CLOSED");

        if (parsed.outcome !== FollowUpOutcome.NOT_CONVERTED) {
          await tx.update(customers)
            .set({ isProspect: false })
            .where(and(eq(customers.id, locked.customerId), eq(customers.tenantId, locked.tenantId)));
        }

        const [result] = await tx.update(checkins)
          .set({
            followUpStatus: FollowUpStatus.CLOSED,
            followUpOutcome: parsed.outcome,
            followUpClosedAt: closedAt,
            followUpClosedById: user.id,
            followUpReason: parsed.reason || null,
            checkoutAt: locked.checkoutAt ?? closedAt,
          })
          .where(and(eq(checkins.id, id), eq(checkins.followUpStatus, FollowUpStatus.OPEN)))
          .returning();
        return result ?? null;
      });

      if (!updated) return res.status(404).json({ error: "Seguimiento no encontrado." });
      res.json(updated);
    } catch (error) {
      if (error instanceof Error && error.message === "FOLLOWUP_ALREADY_CLOSED") {
        return res.status(409).json({ error: "El seguimiento ya está cerrado." });
      }
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: error.issues[0]?.message ?? "Datos inválidos." });
      }
      console.error("Error closing check-in follow-up:", error);
      res.status(500).json({ error: "No se pudo cerrar el seguimiento." });
    }
  });

  app.get("/api/checkins/:id/updates/:updateId/pdf", isAuthenticated, async (req, res) => {
    const { id, updateId } = req.params;
    try {
      const scopedStorage = createTenantScopedStorage(req);
      const checkin = await scopedStorage.getCheckin(id);
      if (!checkin) return res.status(404).json({ error: "Check-in not found" });
      if (!canAccessAssignedRecord(req, checkin)) return res.status(403).json({ error: "Not authorized" });

      const update = await db.query.checkinUpdates.findFirst({
        where: and(
          eq(checkinUpdates.id, updateId),
          eq(checkinUpdates.checkinId, id),
          eq(checkinUpdates.tenantId, checkin.tenantId),
        ),
      });
      if (!update?.minutePdfPath) return res.status(404).json({ error: "PDF not found" });
      if (update.minutePdfPath.includes("..")) return res.status(400).json({ error: "Invalid PDF path" });

      const disposition = req.query.view === "inline" ? "inline" : "attachment";
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Disposition", `${disposition}; filename="minuta-${update.id}.pdf"`);
      if (useLocalStorage()) {
        const success = await localStorageService.streamFile(update.minutePdfPath, res);
        if (!success) {
          res.removeHeader("Content-Disposition");
          return res.status(404).json({ error: "PDF file not found" });
        }
      } else {
        const objectStorageService = new ObjectStorageService();
        await objectStorageService.downloadObjectByPath(update.minutePdfPath, res, {
          isPublic: false,
          contentType: "application/pdf",
          disposition,
          filename: `minuta-${update.id}.pdf`,
        });
      }
    } catch (error) {
      console.error("Error downloading contact update PDF:", error);
      if (!res.headersSent) {
        res.removeHeader("Content-Disposition");
        res.status(500).json({ error: "Error downloading PDF" });
      }
    }
  });

  // Download check-in PDF
  app.get("/api/checkins/:id/pdf", isAuthenticated, async (req, res) => {
    const { id: checkinId } = req.params;

    try {
      const scopedStorage = createTenantScopedStorage(req);
      const checkin = await scopedStorage.getCheckin(checkinId);
      if (!checkin) {
        return res.status(404).json({ error: "Check-in not found" });
      }

      // Verify authorization: user must own the check-in or be an admin
      if (!canAccessAssignedRecord(req, checkin)) {
        return res.status(403).json({ error: "Not authorized to access this PDF" });
      }

      const { resolveCheckinPdf } = await import("./checkin-pdf");
      const resolved = await resolveCheckinPdf(checkin, {
        latestMinute: (record) => db.query.checkinUpdates.findFirst({
          where: and(
            eq(checkinUpdates.checkinId, record.id),
            eq(checkinUpdates.tenantId, record.tenantId!),
            isNotNull(checkinUpdates.minutePdfPath),
          ),
          orderBy: desc(checkinUpdates.createdAt),
          columns: { minutePdfPath: true },
        }),
        customer: (id) => scopedStorage.getCustomer(id),
        seller: (id) => storage.getUser(id),
        tenant: (id) => db.query.tenants.findFirst({ where: eq(tenants.id, id) }),
      });
      const disposition = req.query.view === "inline" ? "inline" : "attachment";
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Disposition", `${disposition}; filename="minuta-${checkinId}.pdf"`);
      if (resolved.data) {
        const { generateMinutePDFStream } = await import("./pdf-generator");
        const stream = await generateMinutePDFStream(resolved.data);
        res.setHeader("Content-Type", "application/pdf");
        stream.on("error", (error) => {
          console.error("Error streaming check-in PDF:", error);
          if (!res.headersSent) res.status(500).end();
          else res.destroy();
        });
        stream.pipe(res);
        return;
      }
      const pdfPath = resolved.path;

      // Validate path to prevent path traversal attacks
      if (pdfPath.includes('..')) {
        console.error("Invalid check-in PDF path detected");
        return res.status(400).json({ error: "Invalid PDF path" });
      }

      // Stream PDF from storage
      if (useLocalStorage()) {
        const success = await localStorageService.streamFile(pdfPath, res);
        if (!success) {
          res.removeHeader("Content-Disposition");
          return res.status(404).json({ error: "PDF file not found" });
        }
      } else {
        const objectStorageService = new ObjectStorageService();
        await objectStorageService.downloadObjectByPath(pdfPath, res, {
          isPublic: false,
          contentType: "application/pdf",
          disposition,
          filename: `minuta-${checkinId}.pdf`,
        });
      }
    } catch (error) {
      console.error(`Error downloading PDF for check-in ${checkinId}:`, error);
      if (!res.headersSent) {
        res.removeHeader("Content-Disposition");
        if (error instanceof Error && error.message === "CHECKIN_PDF_MISSING_PARTICIPANT") {
          return res.status(404).json({ error: "No se encontraron los datos del cliente o del vendedor para generar el PDF." });
        }
        res.status(500).json({ error: "Error downloading PDF" });
      }
    }
  });

  // ==========================================
  // PUBLIC QUOTATION APPROVAL ENDPOINTS
  // These don't require authentication - they use approval tokens
  // ==========================================

  // Get quotation by approval token (public)
  app.get("/api/public/quotations/:token", async (req, res) => {
    try {
      const { token } = req.params;

      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.approvalToken, token),
        with: {
          customer: true,
          user: true,
        },
      });

      if (!quotation) {
        return res.status(404).json({ error: "Cotización no encontrada" });
      }

      // Check if already approved/rejected
      if (quotation.customerApprovedAt) {
        return res.json({
          ...quotation,
          alreadyProcessed: true,
          decision: "approved",
          processedAt: quotation.customerApprovedAt,
        });
      }

      if (quotation.customerRejectedAt) {
        return res.json({
          ...quotation,
          alreadyProcessed: true,
          decision: "rejected",
          processedAt: quotation.customerRejectedAt,
          rejectionReason: quotation.customerRejectionReason,
        });
      }

      // Check if expired — use end of validUntil day in UTC to avoid server-timezone issues
      if (quotation.validUntil) {
        const expiry = new Date(quotation.validUntil);
        expiry.setUTCHours(23, 59, 59, 999);
        if (expiry < new Date()) {
          return res.json({
            ...quotation,
            alreadyProcessed: true,
            decision: "expired",
          });
        }
      }

      // Get items
      const items = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, quotation.id),
        orderBy: (items, { asc }) => [asc(items.position)],
      });

      res.json({
        ...quotation,
        items,
        alreadyProcessed: false,
      });
    } catch (error) {
      console.error("Error fetching quotation by token:", error);
      res.status(500).json({ error: "Error al cargar la cotización" });
    }
  });

  // Customer approves quotation (public)
  app.post("/api/public/quotations/:token/approve", async (req, res) => {
    try {
      const { token } = req.params;

      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.approvalToken, token),
        with: {
          customer: true,
        },
      });

      if (!quotation) {
        return res.status(404).json({ error: "Cotización no encontrada" });
      }

      // Check if already processed
      if (quotation.customerApprovedAt || quotation.customerRejectedAt) {
        return res.status(400).json({ error: "Esta cotización ya fue procesada" });
      }

      // Check if expired — use end of validUntil day in UTC to avoid server-timezone issues
      if (quotation.validUntil) {
        const expiry = new Date(quotation.validUntil);
        expiry.setUTCHours(23, 59, 59, 999);
        if (expiry < new Date()) {
          return res.status(400).json({ error: "Esta cotización ha expirado" });
        }
      }

      const now = new Date();

      // Check if credit authorization already exists (idempotency)
      const existingAuth = await db.query.creditAuthorizations.findFirst({
        where: eq(creditAuthorizations.quotationId, quotation.id),
      });

      if (existingAuth) {
        return res.status(400).json({ error: "Ya existe una solicitud de autorización para esta cotización" });
      }

      // Update quotation: mark as customer approved and move to credit authorization
      const [updated] = await db.update(quotations)
        .set({
          customerApprovedAt: now,
          status: QuotationStatus.PENDING_AUTHORIZATION,
          requiresApproval: true,
          approvalReason: "Aprobada por el cliente - pendiente autorización de crédito",
          updatedAt: now,
        })
        .where(eq(quotations.id, quotation.id))
        .returning();

      // Create credit authorization request automatically
      // Note: userId is the sales rep who created the quotation
      await db.insert(creditAuthorizations).values({
        quotationId: quotation.id,
        userId: quotation.userId,
        status: CreditAuthStatus.PENDING,
        notes: `Solicitud automática: Cliente aprobó cotización ${quotation.folio} - Total: $${quotation.total}`,
      });

      res.json({
        success: true,
        message: "Cotización aprobada exitosamente. Se ha enviado para autorización de crédito.",
        quotation: updated,
      });
    } catch (error) {
      console.error("Error approving quotation:", error);
      res.status(500).json({ error: "Error al aprobar la cotización" });
    }
  });

  // Customer rejects quotation (public)
  app.post("/api/public/quotations/:token/reject", async (req, res) => {
    try {
      const { token } = req.params;
      const { reason } = req.body;

      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.approvalToken, token),
      });

      if (!quotation) {
        return res.status(404).json({ error: "Cotización no encontrada" });
      }

      // Check if already processed
      if (quotation.customerApprovedAt || quotation.customerRejectedAt) {
        return res.status(400).json({ error: "Esta cotización ya fue procesada" });
      }

      const now = new Date();

      // Update quotation: mark as rejected by customer
      const [updated] = await db.update(quotations)
        .set({
          customerRejectedAt: now,
          customerRejectionReason: reason || "Sin razón especificada",
          status: QuotationStatus.REJECTED,
          updatedAt: now,
        })
        .where(eq(quotations.id, quotation.id))
        .returning();

      res.json({
        success: true,
        message: "Cotización rechazada.",
        quotation: updated,
      });
    } catch (error) {
      console.error("Error rejecting quotation:", error);
      res.status(500).json({ error: "Error al rechazar la cotización" });
    }
  });

  // Download quotation PDF by token (public)
  app.get("/api/public/quotations/:token/pdf", async (req, res) => {
    try {
      const { token } = req.params;

      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.approvalToken, token),
      });

      if (!quotation) {
        return res.status(404).json({ error: "Cotización no encontrada" });
      }

      if (!quotation.pdfPath) {
        return res.status(404).json({ error: "PDF no disponible" });
      }

      if (useLocalStorage()) {
        const success = await localStorageService.streamFile(quotation.pdfPath, res);
        if (!success) {
          return res.status(404).json({ error: "PDF no encontrado en almacenamiento local" });
        }
      } else {
        const objectStorageService = new ObjectStorageService();
        await objectStorageService.downloadObjectByPath(quotation.pdfPath, res, {
          isPublic: false,
          contentType: "application/pdf",
          disposition: "inline",
          filename: `cotizacion-${quotation.folio}.pdf`,
        });
      }
    } catch (error) {
      console.error("Error downloading quotation PDF:", error);
      if (!res.headersSent) {
        res.status(500).json({ error: "Error al descargar el PDF" });
      }
    }
  });

  // ========== INCIDENTS MODULE ==========

  // Helper function to generate ticket number (scoped by tenant)
  async function generateTicketNumber(tenantId: string): Promise<string> {
    const year = new Date().getFullYear();
    // Derive the next sequence from the highest existing ticket number for this
    // tenant/year, NOT from COUNT(*). Using COUNT(*)+1 reuses numbers after a
    // deletion (e.g. delete INC-2026-00005 -> count drops -> next would collide),
    // causing a unique-constraint violation on ticket_number.
    const result = await db.execute(sql`
      SELECT COALESCE(MAX(CAST(SUBSTRING(ticket_number FROM 'INC-[0-9]+-([0-9]+)$') AS INTEGER)), 0) AS maxnum
      FROM ${incidents}
      WHERE tenant_id = ${tenantId}
      AND ticket_number LIKE ${`INC-${year}-%`}
    `);
    const next = Number(result.rows[0].maxnum) + 1;
    return `INC-${year}-${String(next).padStart(5, '0')}`;
  }

  // Insert an incident, regenerating the ticket number and retrying if a
  // concurrent create grabbed the same number (unique_violation = 23505).
  async function insertIncidentWithTicket(
    tenantId: string,
    buildValues: (ticketNumber: string) => any
  ): Promise<any> {
    let lastErr: any;
    for (let attempt = 0; attempt < 5; attempt++) {
      const ticketNumber = await generateTicketNumber(tenantId);
      try {
        const [newIncident] = await db.insert(incidents).values(buildValues(ticketNumber)).returning();
        return newIncident;
      } catch (err: any) {
        if (err?.code === '23505' && attempt < 4) { lastErr = err; continue; }
        throw err;
      }
    }
    throw lastErr;
  }

  // Helper function to log incident activity
  async function logIncidentActivity(
    incidentId: string,
    action: string,
    userId: string | null,
    previousValue?: string,
    newValue?: string,
    details?: string,
    isFromCustomer: boolean = false
  ) {
    await db.insert(incidentActivities).values({
      incidentId,
      userId,
      action,
      previousValue,
      newValue,
      details,
      isFromCustomer,
    });
  }

  // Get email addresses of active admin users for a tenant
  async function getTenantAdminEmails(tenantId: string): Promise<string[]> {
    try {
       const admins = await getTenantEmailUsers(tenantId, [UserRole.ADMIN]);
       return admins
         .map((a) => a.email)
         .filter((e): e is string => !!e && e.includes("@"));
    } catch (error) {
      console.error("Error fetching admin emails:", error);
      return [];
    }
  }

  // Send incident notification email to tenant admins (fire-and-forget)
  async function notifyAdminsOfIncident(params: {
    tenantId: string;
    eventType: "created" | "customer_comment" | "status_change";
    incident: any;
    customerName: string;
    extraMessage?: string;
  }) {
    try {
      const { tenantId, eventType, incident, customerName, extraMessage } = params;
      const adminEmails = await getTenantAdminEmails(tenantId);
      if (adminEmails.length === 0) return;

      const tenant = await db.query.tenants.findFirst({
        where: eq(tenants.id, tenantId),
      });

      const { sendIncidentNotificationEmail } = await import("./email-service");
      await sendIncidentNotificationEmail({
        to: adminEmails,
        eventType,
        incident: {
          ticketNumber: incident.ticketNumber,
          customerName,
          type: incident.type,
          urgency: incident.urgency,
          status: incident.status,
          subject: incident.subject,
          description: incident.description,
          contactName: incident.contactName,
          contactEmail: incident.contactEmail,
          contactPhone: incident.contactPhone,
        },
        extraMessage,
        tenantName: tenant?.name || "Nexxo",
      });
    } catch (error) {
      console.error("Error notifying admins of incident:", error);
    }
  }

  // Get all incidents (with filters)
  app.get("/api/incidents", isAuthenticated, async (req, res) => {
    try {
      const { status, type, urgency, customerId, assignedTo, search, fromDate, toDate } = req.query;
      
      const scopedStorage = createTenantScopedStorage(req);
      let allIncidents = await scopedStorage.getAllIncidents();

      // Apply filters
      if (status && typeof status === 'string') {
        allIncidents = allIncidents.filter(i => i.status === status);
      }
      if (type && typeof type === 'string') {
        allIncidents = allIncidents.filter(i => i.type === type);
      }
      if (urgency && typeof urgency === 'string') {
        allIncidents = allIncidents.filter(i => i.urgency === urgency);
      }
      if (customerId && typeof customerId === 'string') {
        allIncidents = allIncidents.filter(i => i.customerId === customerId);
      }
      if (assignedTo && typeof assignedTo === 'string') {
        allIncidents = allIncidents.filter(i => i.assignedTo === assignedTo);
      }
      if (search && typeof search === 'string') {
        const searchLower = search.toLowerCase();
        allIncidents = allIncidents.filter(i => 
          i.ticketNumber.toLowerCase().includes(searchLower) ||
          i.subject.toLowerCase().includes(searchLower) ||
          i.description.toLowerCase().includes(searchLower)
        );
      }
      if (fromDate && typeof fromDate === 'string') {
        const from = new Date(fromDate);
        allIncidents = allIncidents.filter(i => new Date(i.createdAt) >= from);
      }
      if (toDate && typeof toDate === 'string') {
        const to = new Date(toDate);
        allIncidents = allIncidents.filter(i => new Date(i.createdAt) <= to);
      }

      res.json(allIncidents);
    } catch (error) {
      console.error("Error fetching incidents:", error);
      res.status(500).json({ error: "Error al obtener incidentes" });
    }
  });

  // Get single incident with details
  app.get("/api/incidents/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const tenantId = getEffectiveTenantId(req);

      const incident = await db.query.incidents.findFirst({
        where: tenantId 
          ? and(eq(incidents.id, id), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, id),
        with: {
          customer: true,
          assignee: true,
          creator: { columns: { id: true, fullName: true } },
          resolver: true,
          closer: true,
          product: true,
          order: true,
          invoice: true,
          comments: {
            with: { user: true },
            orderBy: (comments, { asc }) => [asc(comments.createdAt)],
          },
          attachments: {
            with: { uploader: true },
            orderBy: (attachments, { desc }) => [desc(attachments.createdAt)],
          },
          activities: {
            with: { user: true },
            orderBy: (activities, { desc }) => [desc(activities.createdAt)],
          },
        },
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      res.json(incident);
    } catch (error) {
      console.error("Error fetching incident:", error);
      res.status(500).json({ error: "Error al obtener el incidente" });
    }
  });

  // Create new incident
  app.post("/api/incidents", isAuthenticated, async (req, res) => {
    try {
      const user = req.user!;
      const userTenantId = user.tenantId;
      const customerId = req.body.customerId;
      
      if (!customerId) {
        return res.status(400).json({ error: "Se requiere un cliente para crear el incidente" });
      }
      
      // Verify customer exists and belongs to user's tenant (or get tenant from customer for superadmin)
      const customer = await db.query.customers.findFirst({
        where: eq(customers.id, customerId),
      });
      
      if (!customer) {
        return res.status(404).json({ error: "Cliente no encontrado" });
      }
      
      // Validate tenant isolation
      let tenantId: string;
      if (userTenantId) {
        // Regular tenant user - customer must belong to their tenant
        if (customer.tenantId !== userTenantId) {
          return res.status(403).json({ error: "No tiene permiso para crear incidentes para este cliente" });
        }
        tenantId = userTenantId;
      } else if (user.isSuperAdmin) {
        // SuperAdmin - use customer's tenant
        tenantId = customer.tenantId;
      } else {
        return res.status(400).json({ error: "No se pudo determinar el tenant para el incidente" });
      }
      
      const accessToken = randomBytes(32).toString('hex');
      const accessTokenExpires = null; // no expiry

      const validated = insertIncidentSchema.parse({
        ...req.body,
        createdBy: user.id,
      });

      const newIncident = await insertIncidentWithTicket(tenantId, (ticketNumber) => ({
        ...validated,
        tenantId,
        ticketNumber,
        accessToken,
        accessTokenExpires,
      }));

      await logIncidentActivity(
        newIncident.id,
        'created',
        user.id,
        undefined,
        undefined,
        `Incidente creado con número ${newIncident.ticketNumber}`
      );

      notifyAdminsOfIncident({
        tenantId,
        eventType: "created",
        incident: newIncident,
        customerName: customer.name,
        extraMessage: `Se ha creado un nuevo incidente (${newIncident.ticketNumber}) por ${user.fullName}.`,
      });

      res.status(201).json(newIncident);
    } catch (error) {
      console.error("Error creating incident:", error);
      res.status(400).json({ error: "Error al crear el incidente" });
    }
  });

  // Update incident
  app.patch("/api/incidents/:id", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const user = req.user!;
      const tenantId = user.tenantId;
      const updates = req.body;

      const existing = await db.query.incidents.findFirst({
        where: tenantId 
          ? and(eq(incidents.id, id), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, id),
      });

      if (!existing) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      // Log changes
      if (updates.status && updates.status !== existing.status) {
        await logIncidentActivity(id, 'status_change', user.id, existing.status, updates.status);
      }
      if (updates.assignedTo && updates.assignedTo !== existing.assignedTo) {
        await logIncidentActivity(id, 'assignment_change', user.id, existing.assignedTo || 'Sin asignar', updates.assignedTo);
        if (updates.status === undefined && existing.status === IncidentStatus.NUEVO) {
          updates.status = IncidentStatus.ASIGNADO;
        }
      }
      if (updates.type && updates.type !== existing.type) {
        await logIncidentActivity(id, 'type_change', user.id, existing.type, updates.type);
      }
      if (updates.urgency && updates.urgency !== existing.urgency) {
        await logIncidentActivity(id, 'urgency_change', user.id, existing.urgency, updates.urgency);
      }

      // Handle resolution
      if (updates.resolution && !existing.resolution) {
        updates.resolvedAt = new Date();
        updates.resolvedBy = user.id;
        if (!updates.status) {
          updates.status = IncidentStatus.RESUELTO;
        }
      }

      // Handle closing
      if (updates.status === IncidentStatus.CERRADO && existing.status !== IncidentStatus.CERRADO) {
        if (!existing.resolution && !updates.resolution) {
          return res.status(400).json({ error: "No se puede cerrar un incidente sin resolución" });
        }
        updates.closedAt = new Date();
        updates.closedBy = user.id;
      }

      const [updated] = await db.update(incidents)
        .set({ ...updates, updatedAt: new Date() })
        .where(eq(incidents.id, id))
        .returning();

      res.json(updated);
    } catch (error) {
      console.error("Error updating incident:", error);
      res.status(500).json({ error: "Error al actualizar el incidente" });
    }
  });

  // Resend shipping approval notification to admins
  app.post("/api/quotations/:id/resend-shipping-notification", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const quotation = await db.query.quotations.findFirst({
        where: eq(quotations.id, id),
        with: { customer: true, user: true },
      });
      if (!quotation) return res.status(404).json({ error: "Cotización no encontrada" });
      if (!quotation.shippingHandledByJoper) return res.status(400).json({ error: "Esta cotización no tiene envío por Joper" });

      const apiKey = process.env.MAILERSEND_API_KEY;
      if (!apiKey) return res.status(503).json({ error: "MAILERSEND_API_KEY no configurado en el servidor" });

      const tenantId = quotation.tenantId;
       const adminUsers = await getTenantEmailUsers(tenantId, [UserRole.ADMIN]);
      console.log(`[ResendShippingEmail] Admins found (${adminUsers.length}):`, adminUsers.map(u => `${u.fullName} <${u.email}>`));

      const adminEmails = adminUsers
        .filter((u) => u.email && u.email.includes("@"))
        .map((u) => ({ email: u.email!, name: u.fullName || u.username }));

      if (adminEmails.length === 0) {
        return res.status(400).json({ error: "No se encontraron usuarios administradores con correo en este tenant" });
      }

      const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, tenantId) });
      const host = req.get("host") || "localhost:5000";
      const protocol = req.protocol || "https";
      const quotationUrl = `${protocol}://${host}/quotations`;

      const items = await db.query.quotationItems.findMany({
        where: eq(quotationItems.quotationId, id),
      });

      // Generate / regenerate shipping approval token for one-click approve/reject
      const crypto = await import("crypto");
      const shippingToken = crypto.randomBytes(32).toString("hex");
      await db.update(quotations)
        .set({ shippingApprovalToken: shippingToken })
        .where(eq(quotations.id, id));
      const approveUrl = `${protocol}://${host}/autorizar-envio/${shippingToken}`;
      const rejectUrl = `${protocol}://${host}/autorizar-envio/${shippingToken}`;

      const { sendShippingApprovalRequestEmail } = await import("./quotation-email-service");
      await sendShippingApprovalRequestEmail({
        adminEmails,
        quotationData: {
          folio: quotation.folio,
          customerName: quotation.customer?.name || quotation.customerId,
          vendedorName: quotation.user?.fullName || quotation.userId,
          total: parseFloat(quotation.total).toLocaleString("es-MX", { minimumFractionDigits: 2 }),
          currency: quotation.currency || "MXN",
          itemsCount: items.length,
          shippingMethod: (quotation as any).shippingMethod || "truck",
        },
        quotationUrl,
        tenantName: tenant?.name || "Nexxo",
        approveUrl,
        rejectUrl,
      });

      console.log(`[ResendShippingEmail] Sent to: ${adminEmails.map(a => a.email).join(", ")}`);
      res.json({ success: true, sentTo: adminEmails.map(a => a.email) });
    } catch (error: any) {
      console.error("[ResendShippingEmail] Error:", error.message || error);
      res.status(500).json({ error: error.message || "Error al reenviar la notificación" });
    }
  });

  // Renew access token for incident (resets expiry)
  app.post("/api/incidents/:id/renew-token", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const user = req.user!;
      const tenantId = user.tenantId;

      const existing = await db.query.incidents.findFirst({
        where: tenantId
          ? and(eq(incidents.id, id), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, id),
      });

      if (!existing) return res.status(404).json({ error: "Incidente no encontrado" });

      const newToken = randomBytes(32).toString('hex');
      const [updated] = await db.update(incidents)
        .set({ accessToken: newToken, accessTokenExpires: null })
        .where(eq(incidents.id, id))
        .returning();

      res.json({ accessToken: updated.accessToken });
    } catch (error) {
      console.error("Error renewing incident token:", error);
      res.status(500).json({ error: "Error al renovar el enlace" });
    }
  });

  // Add comment to incident
  app.post("/api/incidents/:id/comments", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const user = req.user!;
      const tenantId = user.tenantId;

      const incident = await db.query.incidents.findFirst({
        where: tenantId 
          ? and(eq(incidents.id, id), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, id),
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      const validated = insertIncidentCommentSchema.parse({
        ...req.body,
        incidentId: id,
        userId: user.id,
      });

      const [comment] = await db.insert(incidentComments).values(validated).returning();

      await logIncidentActivity(
        id,
        'comment_added',
        user.id,
        undefined,
        undefined,
        validated.visibility === CommentVisibility.CUSTOMER ? 'Comentario visible para cliente' : 'Comentario interno'
      );

      // Update incident status if waiting for customer and agent comments
      if (incident.status === IncidentStatus.ESPERANDO_CLIENTE && validated.visibility === CommentVisibility.CUSTOMER) {
        await db.update(incidents)
          .set({ status: IncidentStatus.EN_PROCESO, updatedAt: new Date() })
          .where(eq(incidents.id, id));
      }

      res.status(201).json(comment);
    } catch (error) {
      console.error("Error adding comment:", error);
      res.status(400).json({ error: "Error al agregar comentario" });
    }
  });

  // Get incident comments
  app.get("/api/incidents/:id/comments", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const tenantId = getEffectiveTenantId(req);

      // First verify incident belongs to tenant
      const incident = await db.query.incidents.findFirst({
        where: tenantId 
          ? and(eq(incidents.id, id), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, id),
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      const comments = await db.query.incidentComments.findMany({
        where: eq(incidentComments.incidentId, id),
        with: { user: true },
        orderBy: (c, { asc }) => [asc(c.createdAt)],
      });

      res.json(comments);
    } catch (error) {
      console.error("Error fetching comments:", error);
      res.status(500).json({ error: "Error al obtener comentarios" });
    }
  });

  // Get incident activity log
  app.get("/api/incidents/:id/activities", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const tenantId = getEffectiveTenantId(req);

      // First verify incident belongs to tenant
      const incident = await db.query.incidents.findFirst({
        where: tenantId 
          ? and(eq(incidents.id, id), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, id),
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      const activities = await db.query.incidentActivities.findMany({
        where: eq(incidentActivities.incidentId, id),
        with: { user: true },
        orderBy: (a, { desc }) => [desc(a.createdAt)],
      });

      res.json(activities);
    } catch (error) {
      console.error("Error fetching activities:", error);
      res.status(500).json({ error: "Error al obtener actividades" });
    }
  });

  // Download incident attachment (admin - authenticated)
  app.get("/api/incidents/:incidentId/attachments/:attachmentId/download", isAuthenticated, async (req, res) => {
    try {
      const { incidentId, attachmentId } = req.params;
      const tenantId = getEffectiveTenantId(req);

      const incident = await db.query.incidents.findFirst({
        where: tenantId 
          ? and(eq(incidents.id, incidentId), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, incidentId),
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      const attachment = await db.query.incidentAttachments.findFirst({
        where: and(
          eq(incidentAttachments.id, attachmentId),
          eq(incidentAttachments.incidentId, incidentId)
        ),
      });

      if (!attachment) {
        return res.status(404).json({ error: "Archivo no encontrado" });
      }

      const encodedFilename = encodeURIComponent(attachment.originalName);
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodedFilename}`);
      res.setHeader('Content-Type', attachment.mimeType);

      if (useLocalStorage()) {
        const tryPaths = [
          `incidents/${attachment.storagePath}`,
          attachment.storagePath,
        ];
        for (const tryPath of tryPaths) {
          const ok = await localStorageService.streamFile(tryPath, res);
          if (ok) return;
        }
        return res.status(404).json({ error: "Archivo no encontrado en almacenamiento" });
      }

      const objectStorageService = new ObjectStorageService();
      const objectFile = await objectStorageService.getObjectEntityFile(attachment.storagePath);
      objectStorageService.downloadObject(objectFile, res);
    } catch (error) {
      console.error("Error downloading attachment:", error);
      res.status(500).json({ error: "Error al descargar el archivo" });
    }
  });

  // ─── Authenticated incident attachment upload ─────────────────────────────

  // Step 1: get upload URL (authenticated)
  app.post("/api/incidents/:incidentId/attachments/upload-url", isAuthenticated, async (req, res) => {
    try {
      const { incidentId } = req.params;
      const { filename, mimeType } = req.body;
      const tenantId = getEffectiveTenantId(req);

      if (!filename || !mimeType) {
        return res.status(400).json({ error: "Se requiere nombre de archivo y tipo MIME" });
      }

      const incident = await db.query.incidents.findFirst({
        where: tenantId
          ? and(eq(incidents.id, incidentId), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, incidentId),
      });
      if (!incident) return res.status(404).json({ error: "Incidente no encontrado" });

      if (useLocalStorage()) {
        const ext = filename.split('.').pop() || 'bin';
        const entityId = `incident-${Date.now()}-${Math.random().toString(36).substring(7)}.${ext}`;
        const baseUrl = `${req.protocol}://${req.get('host')}`;
        const uploadURL = `${baseUrl}/api/incidents/upload-direct-auth`;
        return res.json({ uploadURL, entityId, incidentId, useDirectUpload: true });
      }

      const objectStorage = new ObjectStorageService();
      const { uploadURL, entityId } = await objectStorage.getObjectEntityUploadURL();
      res.json({ uploadURL, entityId, incidentId });
    } catch (error) {
      console.error("Error getting authenticated upload URL:", error);
      res.status(500).json({ error: "Error al obtener URL de subida" });
    }
  });

  // Step 1b: direct upload for local storage (authenticated)
  app.post("/api/incidents/upload-direct-auth", isAuthenticated, async (req, res) => {
    try {
      const entityId = req.headers['x-entity-id'] as string;
      const contentType = req.headers['content-type'] || 'application/octet-stream';
      if (!entityId) return res.status(400).json({ error: "Se requiere X-Entity-Id header" });

      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', async () => {
        try {
          const buffer = Buffer.concat(chunks);
          const storagePath = await localStorageService.uploadIncidentAttachment(buffer, entityId, contentType);
          res.status(200).json({ success: true, path: storagePath });
        } catch (error) {
          console.error("Error saving authenticated incident attachment:", error);
          res.status(500).json({ error: "Error al guardar archivo" });
        }
      });
    } catch (error) {
      console.error("Error in direct auth upload:", error);
      res.status(500).json({ error: "Error al subir archivo" });
    }
  });

  // Step 2: confirm upload and save to DB (authenticated)
  app.post("/api/incidents/:incidentId/attachments/confirm", isAuthenticated, async (req, res) => {
    try {
      const { incidentId } = req.params;
      const { entityId, filename, originalName, mimeType, size } = req.body;
      const tenantId = getEffectiveTenantId(req);
      const userId = req.user!.id;

      if (!entityId || !filename || !originalName || !mimeType || !size) {
        return res.status(400).json({ error: "Faltan datos del archivo" });
      }

      const incident = await db.query.incidents.findFirst({
        where: tenantId
          ? and(eq(incidents.id, incidentId), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, incidentId),
      });
      if (!incident) return res.status(404).json({ error: "Incidente no encontrado" });

      if (useLocalStorage()) {
        const fileBuffer = await localStorageService.getFile(`incidents/${entityId}`);
        if (!fileBuffer) return res.status(400).json({ error: "El archivo no se encontró en el almacenamiento" });
      } else {
        const objectStorage = new ObjectStorageService();
        try { await objectStorage.getObjectEntityFile(entityId); } catch {
          return res.status(400).json({ error: "El archivo no se encontró en el almacenamiento" });
        }
      }

      const [attachment] = await db.insert(incidentAttachments).values({
        incidentId: incident.id,
        filename,
        originalName,
        mimeType,
        size,
        storagePath: entityId,
        uploadedBy: userId,
        isFromCustomer: false,
      }).returning();

      await logIncidentActivity(
        incident.id, 'attachment_added', userId, undefined, undefined,
        `Archivo adjuntado: ${originalName}`, false
      );

      res.status(201).json(attachment);
    } catch (error) {
      console.error("Error confirming attachment:", error);
      res.status(500).json({ error: "Error al guardar el archivo" });
    }
  });

  // Delete incident attachment (authenticated)
  app.delete("/api/incidents/:incidentId/attachments/:attachmentId", isAuthenticated, async (req, res) => {
    try {
      const { incidentId, attachmentId } = req.params;
      const tenantId = getEffectiveTenantId(req);

      const incident = await db.query.incidents.findFirst({
        where: tenantId
          ? and(eq(incidents.id, incidentId), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, incidentId),
      });
      if (!incident) return res.status(404).json({ error: "Incidente no encontrado" });

      const attachment = await db.query.incidentAttachments.findFirst({
        where: and(eq(incidentAttachments.id, attachmentId), eq(incidentAttachments.incidentId, incidentId)),
      });
      if (!attachment) return res.status(404).json({ error: "Archivo no encontrado" });

      await db.delete(incidentAttachments).where(eq(incidentAttachments.id, attachmentId));
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting attachment:", error);
      res.status(500).json({ error: "Error al eliminar el archivo" });
    }
  });

  // ========== PUBLIC INCIDENTS (Customer Portal) ==========

  // Search customers for public portal (minimal info for security)
  app.get("/api/public/customers/search", async (req, res) => {
    try {
      const { q, tenant } = req.query;
      
      if (!q || typeof q !== 'string' || q.trim().length < 3) {
        return res.status(400).json({ error: "La búsqueda debe tener al menos 3 caracteres" });
      }

      const normalize = (str: string) =>
        str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

      const searchTerm = normalize(q.trim());

      // Resolve tenant context for this public endpoint
      const tenantId = req.tenant?.id;

      const allCustomers = await db.query.customers.findMany({
        columns: {
          id: true,
          name: true,
          rfc: true,
          microsipCode: true,
          city: true,
        },
        where: tenantId ? eq(customers.tenantId, tenantId) : undefined,
      });

      // Search by name, RFC, and microsip code (use for matching, return only safe fields)
      const filtered = allCustomers.filter(c =>
        normalize(c.name || "").includes(searchTerm) ||
        normalize(c.rfc || "").includes(searchTerm) ||
        normalize(c.microsipCode || "").includes(searchTerm)
      ).slice(0, 15).map(c => ({
        id: c.id,
        name: c.name,
        rfc: c.rfc,
        city: c.city,
      }));

      res.json(filtered);
    } catch (error) {
      console.error("Error searching customers:", error);
      res.status(500).json({ error: "Error al buscar clientes" });
    }
  });

  // Create incident from public portal (no auth required)
  app.post("/api/public/incidents", async (req, res) => {
    try {
      const { customerId, type, urgency, subject, description, contactName, contactEmail, contactPhone, warrantySerialNumber, attachments } = req.body;

      // Validate required fields
      if (!customerId || !type || !subject || !description || !contactName || !contactEmail) {
        return res.status(400).json({ 
          error: "Faltan campos requeridos: empresa, tipo, asunto, descripción, nombre de contacto y correo" 
        });
      }

      // Validate serial number for warranty incidents
      if (type === IncidentType.GARANTIA && (!warrantySerialNumber || warrantySerialNumber.trim().length < 3)) {
        return res.status(400).json({
          error: "Para incidentes de garantía se requiere el número de serie del producto"
        });
      }

      // Verify customer exists (public route - use direct query)
      const customer = await db.query.customers.findFirst({
        where: eq(customers.id, customerId),
      });
      if (!customer) {
        return res.status(404).json({ error: "Empresa no encontrada" });
      }

      // Get tenantId from customer for proper isolation
      const tenantId = customer.tenantId;

      // Generate access token
      const accessToken = randomBytes(32).toString('hex');
      const accessTokenExpires = null; // no expiry

      // Create the incident (ticket number generated with retry on collision)
      const newIncident = await insertIncidentWithTicket(tenantId, (ticketNumber) => ({
        customerId,
        tenantId,
        type: type as typeof IncidentType[keyof typeof IncidentType],
        urgency: urgency || IncidentUrgency.MEDIA,
        status: IncidentStatus.NUEVO,
        subject,
        description,
        contactName,
        contactEmail,
        contactPhone: contactPhone || null,
        warrantySerialNumber: type === IncidentType.GARANTIA ? warrantySerialNumber : null,
        ticketNumber,
        accessToken,
        accessTokenExpires,
        isFromCustomerPortal: true,
      }));

      await logIncidentActivity(
        newIncident.id,
        'created',
        null,
        undefined,
        undefined,
        `Incidente creado desde portal de clientes con número ${newIncident.ticketNumber}`,
        true
      );

      notifyAdminsOfIncident({
        tenantId,
        eventType: "created",
        incident: newIncident,
        customerName: customer.name,
        extraMessage: `Un cliente ha creado un nuevo incidente (${newIncident.ticketNumber}) desde el portal de clientes.`,
      });

      // Save attachments if any were uploaded
      if (attachments && Array.isArray(attachments) && attachments.length > 0) {
        const allowedMimeTypes = [
          'image/jpeg', 'image/png', 'image/gif', 'image/webp',
          'video/mp4', 'video/webm', 'video/quicktime',
          'application/pdf',
          'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        ];
        const maxFileSize = 50 * 1024 * 1024; // 50MB
        const objectStorageService = new ObjectStorageService();

        for (const att of attachments) {
          if (att.entityId && att.filename && att.originalName && att.mimeType && att.size) {
            // Validate MIME type
            if (!allowedMimeTypes.includes(att.mimeType)) {
              console.warn("Invalid MIME type skipped:", att.mimeType);
              continue;
            }
            // Validate file size
            if (att.size > maxFileSize) {
              console.warn("File too large skipped:", att.size);
              continue;
            }
            try {
              await objectStorageService.getObjectEntityFile(att.entityId);
              await db.insert(incidentAttachments).values({
                incidentId: newIncident.id,
                filename: att.filename,
                originalName: att.originalName,
                mimeType: att.mimeType,
                size: att.size,
                storagePath: att.entityId,
                isFromCustomer: true,
              });
            } catch (error) {
              console.error("Error saving attachment:", att.entityId, error);
            }
          }
        }
      }

      // Return the ticket info and access URL
      res.status(201).json({
        success: true,
        ticketNumber: newIncident.ticketNumber,
        accessToken: newIncident.accessToken,
        message: `Su ticket #${newIncident.ticketNumber} ha sido creado exitosamente.`,
      });
    } catch (error) {
      console.error("Error creating public incident:", error);
      res.status(500).json({ error: "Error al crear el incidente" });
    }
  });

  // Look up incident by ticket number (public)
  app.get("/api/public/incidents/lookup/:ticketNumber", async (req, res) => {
    try {
      const { ticketNumber } = req.params;
      const { email } = req.query;

      if (!email || typeof email !== 'string') {
        return res.status(400).json({ error: "Se requiere el correo electrónico para verificar" });
      }

      const incident = await db.query.incidents.findFirst({
        where: eq(incidents.ticketNumber, ticketNumber),
      });

      if (!incident) {
        return res.status(404).json({ error: "Ticket no encontrado" });
      }

      // Verify email matches the contact email
      if (incident.contactEmail?.toLowerCase() !== email.toLowerCase()) {
        return res.status(403).json({ error: "El correo no coincide con el registrado para este ticket" });
      }

      if (incident.accessTokenExpires && new Date(incident.accessTokenExpires) < new Date()) {
        return res.status(403).json({ error: "El enlace de acceso ha expirado" });
      }

      res.json({ accessToken: incident.accessToken });
    } catch (error) {
      console.error("Error looking up incident:", error);
      res.status(500).json({ error: "Error al buscar el ticket" });
    }
  });

  // Helper: build warranty PDF data from incident + optional overrides
  async function buildWarrantyData(incidentId: string, tenantId: string | null, overrides: Record<string, any> = {}) {
    const incident = await db.query.incidents.findFirst({
      where: tenantId
        ? and(eq(incidents.id, incidentId), eq(incidents.tenantId, tenantId))
        : eq(incidents.id, incidentId),
      with: { customer: true, assignee: true, product: true, order: true, invoice: true },
    });
    if (!incident) return null;
    const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, incident.tenantId) });
    return {
      incident,
      tenant,
      pdfData: {
        ticketNumber: incident.ticketNumber,
        type: incident.type,
        status: incident.status,
        urgency: incident.urgency,
        subject: overrides.subject ?? incident.subject,
        description: overrides.description ?? incident.description,
        createdAt: incident.createdAt,
        customerName: incident.customer?.name || "—",
        customerAddress: incident.customer?.address,
        customerCity: [incident.customer?.city, incident.customer?.state].filter(Boolean).join(", ") || null,
        contactName: overrides.contactName ?? incident.contactName,
        contactEmail: overrides.contactEmail ?? incident.contactEmail,
        contactPhone: overrides.contactPhone ?? incident.contactPhone,
        productName: overrides.productName ?? incident.product?.name ?? null,
        productSku: overrides.productSku ?? incident.product?.code ?? null,
        warrantySerialNumber: overrides.warrantySerialNumber ?? incident.warrantySerialNumber,
        referenceNumber: overrides.referenceNumber ?? incident.referenceNumber,
        orderFolio: (incident.order as any)?.folio ?? null,
        invoiceFolio: overrides.invoiceNumber || (incident.invoice as any)?.folio || null,
        assigneeName: incident.assignee?.fullName ?? null,
        assignedArea: incident.assignedArea,
        resolution: overrides.resolution ?? incident.resolution,
        observations: overrides.observations ?? null,
        tenant: tenant ?? null,
      },
    };
  }

  // Delete an incident permanently (admin only, tenant-scoped). Removes child rows first.
  app.delete("/api/incidents/:id", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const { id } = req.params;
      const tenantId = getEffectiveTenantId(req);

      const existing = await db.query.incidents.findFirst({
        where: tenantId
          ? and(eq(incidents.id, id), eq(incidents.tenantId, tenantId))
          : eq(incidents.id, id),
      });
      if (!existing) return res.status(404).json({ error: "Incidente no encontrado" });

      await db.transaction(async (tx) => {
        await tx.delete(incidentComments).where(eq(incidentComments.incidentId, id));
        await tx.delete(incidentActivities).where(eq(incidentActivities.incidentId, id));
        await tx.delete(incidentAttachments).where(eq(incidentAttachments.incidentId, id));
        await tx.delete(incidents).where(eq(incidents.id, id));
      });

      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting incident:", error);
      res.status(500).json({ error: "Error al eliminar el incidente" });
    }
  });

  app.post("/api/incidents/:id/warranty-pdf", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const tenantId = (req.user as any)?.tenantId ?? null;
      const result = await buildWarrantyData(id, tenantId, req.body || {});
      if (!result) return res.status(404).json({ error: "Incidente no encontrado" });

      const { generateIncidentWarrantyPDF } = await import("./incident-warranty-pdf-generator");
      const stream = await generateIncidentWarrantyPDF(result.pdfData);

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="Garantia-${result.incident.ticketNumber}.pdf"`);
      stream.pipe(res);
    } catch (error: any) {
      console.error("Error generating warranty PDF:", error);
      res.status(500).json({ error: error.message || "Error al generar la hoja de garantía" });
    }
  });

  // Send incident Warranty Sheet by email (authenticated)
  app.post("/api/incidents/:id/send-warranty-email", isAuthenticated, async (req, res) => {
    try {
      const { id } = req.params;
      const tenantId = (req.user as any)?.tenantId ?? null;
      const { toEmail, toName, ccAdmins = true, overrides = {} } = req.body || {};

      if (!toEmail) return res.status(400).json({ error: "Se requiere correo del destinatario" });

      const result = await buildWarrantyData(id, tenantId, overrides);
      if (!result) return res.status(404).json({ error: "Incidente no encontrado" });

      // Generate PDF as buffer
      const { generateIncidentWarrantyPDF } = await import("./incident-warranty-pdf-generator");
      const stream = await generateIncidentWarrantyPDF(result.pdfData);
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", resolve);
        stream.on("error", reject);
      });
      const pdfBuffer = Buffer.concat(chunks);

      // Find admin CC emails
      let ccEmails: { email: string; name: string }[] = [];
      if (ccAdmins && tenantId) {
         const admins = await getTenantEmailUsers(tenantId, [UserRole.ADMIN]);
        ccEmails = admins
          .filter(u => u.email && u.email.includes("@") && u.email !== toEmail)
          .map(u => ({ email: u.email!, name: u.fullName || u.username }));
      }

      const { sendWarrantySheetEmail } = await import("./quotation-email-service");
      await sendWarrantySheetEmail({
        toEmail,
        toName: toName || result.incident.customer?.name || "Cliente",
        ccEmails,
        ticketNumber: result.incident.ticketNumber,
        customerName: result.incident.customer?.name || "—",
        subject: overrides.subject || result.incident.subject,
        tenantName: result.tenant?.name || "Nexxo",
        pdfBuffer,
      });

      res.json({ success: true, sentTo: toEmail, cc: ccEmails.map(c => c.email) });
    } catch (error: any) {
      console.error("Error sending warranty email:", error);
      res.status(500).json({ error: error.message || "Error al enviar el correo de garantía" });
    }
  });

  // Download incident as PDF (public)
  app.get("/api/public/incidents/:token/pdf", async (req, res) => {
    try {
      const { token } = req.params;
      const incident = await db.query.incidents.findFirst({
        where: eq(incidents.accessToken, token),
        with: {
          customer: true,
          assignee: true,
          comments: {
            where: eq(incidentComments.visibility, CommentVisibility.CUSTOMER),
            with: { user: true },
            orderBy: (c, { asc }) => [asc(c.createdAt)],
          },
        },
      });
      if (!incident) return res.status(404).json({ error: "Incidente no encontrado" });
      if (incident.accessTokenExpires && new Date(incident.accessTokenExpires) < new Date()) {
        return res.status(403).json({ error: "El enlace ha expirado" });
      }

      const tenant = await db.query.tenants.findFirst({ where: eq(tenants.id, incident.tenantId) });
      const { generatePublicIncidentPDFStream } = await import("./public-incident-pdf-generator");
      const { resolvePdfLanguage, pdfText } = await import("./pdf-locale");
      const pdfLanguage = resolvePdfLanguage(tenant);
      const text = <T,>(values: { es: T; en: T }) => pdfText(pdfLanguage, values);
      const document = generatePublicIncidentPDFStream(incident, tenant);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${text({ es: "Incidente", en: "Incident" })}-${incident.ticketNumber}.pdf"`);
      document.pipe(res);
    } catch (error) {
      console.error("Error generating incident PDF:", error);
      if (!res.headersSent) res.status(500).json({ error: "Error al generar el PDF" });
    }
  });

  // Get incident by access token (public)
  app.get("/api/public/incidents/:token", async (req, res) => {
    try {
      const { token } = req.params;

      const incident = await db.query.incidents.findFirst({
        where: eq(incidents.accessToken, token),
        with: {
          customer: true,
          assignee: true,
          product: true,
          comments: {
            where: eq(incidentComments.visibility, CommentVisibility.CUSTOMER),
            with: { user: true },
            orderBy: (c, { asc }) => [asc(c.createdAt)],
          },
          attachments: true,
        },
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      if (incident.accessTokenExpires && new Date(incident.accessTokenExpires) < new Date()) {
        return res.status(403).json({ error: "El enlace ha expirado" });
      }

      // Filter activities to show only non-internal ones
      const activities = await db.query.incidentActivities.findMany({
        where: and(
          eq(incidentActivities.incidentId, incident.id),
          eq(incidentActivities.isFromCustomer, false)
        ),
        orderBy: (a, { desc }) => [desc(a.createdAt)],
      });

      res.json({ ...incident, activities });
    } catch (error) {
      console.error("Error fetching public incident:", error);
      res.status(500).json({ error: "Error al obtener el incidente" });
    }
  });

  // Add customer comment (public)
  app.post("/api/public/incidents/:token/comments", async (req, res) => {
    try {
      const { token } = req.params;
      const { content, attachments } = req.body;

      // Allow empty content if there are attachments
      const hasContent = content && typeof content === 'string' && content.trim().length > 0;
      const hasAttachments = attachments && Array.isArray(attachments) && attachments.length > 0;

      if (!hasContent && !hasAttachments) {
        return res.status(400).json({ error: "El comentario no puede estar vacío" });
      }

      const incident = await db.query.incidents.findFirst({
        where: eq(incidents.accessToken, token),
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      if (incident.accessTokenExpires && new Date(incident.accessTokenExpires) < new Date()) {
        return res.status(403).json({ error: "El enlace ha expirado" });
      }

      if (incident.status === IncidentStatus.CERRADO) {
        return res.status(400).json({ error: "No se pueden agregar comentarios a un incidente cerrado" });
      }

      const [comment] = await db.insert(incidentComments).values({
        incidentId: incident.id,
        content: hasContent ? content.trim() : "[Evidencia adjunta]",
        visibility: CommentVisibility.CUSTOMER,
        isFromCustomer: true,
      }).returning();

      // Save attachments if provided
      if (hasAttachments) {
        const allowedMimeTypes = [
          'image/jpeg', 'image/png', 'image/gif', 'image/webp',
          'video/mp4', 'video/webm', 'video/quicktime',
          'application/pdf',
          'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        ];
        const maxFileSize = 50 * 1024 * 1024; // 50MB
        const objectStorage = new ObjectStorageService();

        for (const att of attachments) {
          if (att.entityId && att.filename && att.originalName && att.mimeType && att.size) {
            if (!allowedMimeTypes.includes(att.mimeType)) continue;
            if (att.size > maxFileSize) continue;
            try {
              await objectStorage.getObjectEntityFile(att.entityId);
              await db.insert(incidentAttachments).values({
                incidentId: incident.id,
                filename: att.filename,
                originalName: att.originalName,
                mimeType: att.mimeType,
                size: att.size,
                storagePath: att.entityId,
                isFromCustomer: true,
              });
            } catch (error) {
              console.error("Error saving comment attachment:", att.entityId, error);
            }
          }
        }
      }

      await logIncidentActivity(
        incident.id,
        'customer_comment',
        null,
        undefined,
        undefined,
        hasAttachments ? 'Comentario con evidencia agregado por el cliente' : 'Comentario agregado por el cliente',
        true
      );

      const commentCustomer = await db.query.customers.findFirst({
        where: eq(customers.id, incident.customerId),
      });
      notifyAdminsOfIncident({
        tenantId: incident.tenantId,
        eventType: "customer_comment",
        incident,
        customerName: commentCustomer?.name || "Cliente",
        extraMessage: hasContent
          ? `El cliente respondió en el incidente ${incident.ticketNumber}: "${content.trim()}"`
          : `El cliente agregó evidencia al incidente ${incident.ticketNumber}.`,
      });

      // Update status if waiting for customer
      if (incident.status === IncidentStatus.ESPERANDO_CLIENTE) {
        await db.update(incidents)
          .set({ status: IncidentStatus.EN_PROCESO, updatedAt: new Date() })
          .where(eq(incidents.id, incident.id));
      }

      res.status(201).json(comment);
    } catch (error) {
      console.error("Error adding customer comment:", error);
      res.status(500).json({ error: "Error al agregar comentario" });
    }
  });

  // Get upload URL for incident attachment (public - with token)
  app.post("/api/public/incidents/:token/attachments/upload-url", async (req, res) => {
    try {
      const { token } = req.params;
      const { filename, mimeType } = req.body;

      if (!filename || !mimeType) {
        return res.status(400).json({ error: "Se requiere nombre de archivo y tipo MIME" });
      }

      const incident = await db.query.incidents.findFirst({
        where: eq(incidents.accessToken, token),
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      if (incident.accessTokenExpires && new Date(incident.accessTokenExpires) < new Date()) {
        return res.status(403).json({ error: "El enlace ha expirado" });
      }

      // Use local storage for production
      if (useLocalStorage()) {
        const ext = filename.split('.').pop() || 'bin';
        const entityId = `incident-${Date.now()}-${Math.random().toString(36).substring(7)}.${ext}`;
        const baseUrl = `${req.protocol}://${req.get('host')}`;
        const uploadURL = `${baseUrl}/api/public/incidents/upload-direct`;
        
        res.json({ uploadURL, entityId, incidentId: incident.id, useDirectUpload: true });
        return;
      }

      const objectStorage = new ObjectStorageService();
      const { uploadURL, entityId } = await objectStorage.getObjectEntityUploadURL();
      
      res.json({ uploadURL, entityId, incidentId: incident.id });
    } catch (error) {
      console.error("Error getting upload URL:", error);
      res.status(500).json({ error: "Error al obtener URL de subida" });
    }
  });

  // Confirm attachment upload (public - with token)
  app.post("/api/public/incidents/:token/attachments", async (req, res) => {
    try {
      const { token } = req.params;
      const { entityId, filename, originalName, mimeType, size } = req.body;

      if (!entityId || !filename || !originalName || !mimeType || !size) {
        return res.status(400).json({ error: "Faltan datos del archivo" });
      }

      const incident = await db.query.incidents.findFirst({
        where: eq(incidents.accessToken, token),
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      // Verify file exists in storage
      if (useLocalStorage()) {
        const fileBuffer = await localStorageService.getFile(`incidents/${entityId}`);
        if (!fileBuffer) {
          return res.status(400).json({ error: "El archivo no se encontró en el almacenamiento" });
        }
      } else {
        const objectStorage = new ObjectStorageService();
        try {
          await objectStorage.getObjectEntityFile(entityId);
        } catch (error) {
          return res.status(400).json({ error: "El archivo no se encontró en el almacenamiento" });
        }
      }

      const [attachment] = await db.insert(incidentAttachments).values({
        incidentId: incident.id,
        filename,
        originalName,
        mimeType,
        size,
        storagePath: entityId,
        isFromCustomer: true,
      }).returning();

      await logIncidentActivity(
        incident.id,
        'attachment_added',
        null,
        undefined,
        undefined,
        `Cliente adjuntó archivo: ${originalName}`,
        true
      );

      res.status(201).json(attachment);
    } catch (error) {
      console.error("Error saving attachment:", error);
      res.status(500).json({ error: "Error al guardar el archivo" });
    }
  });

  // Get upload URL for new incident (public - no token yet)
  app.post("/api/public/incidents/upload-url", async (req, res) => {
    try {
      const { filename, mimeType } = req.body;

      if (!filename || !mimeType) {
        return res.status(400).json({ error: "Se requiere nombre de archivo y tipo MIME" });
      }

      // Validate file type
      const allowedTypes = [
        'image/jpeg', 'image/png', 'image/gif', 'image/webp',
        'video/mp4', 'video/webm', 'video/quicktime',
        'application/pdf',
        'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      ];

      if (!allowedTypes.includes(mimeType)) {
        return res.status(400).json({ error: "Tipo de archivo no permitido" });
      }

      // Use local storage for production
      if (useLocalStorage()) {
        const ext = filename.split('.').pop() || 'bin';
        const entityId = `incident-${Date.now()}-${Math.random().toString(36).substring(7)}.${ext}`;
        const baseUrl = `${req.protocol}://${req.get('host')}`;
        const uploadURL = `${baseUrl}/api/public/incidents/upload-direct`;
        
        res.json({ uploadURL, entityId, useDirectUpload: true });
        return;
      }

      const objectStorage = new ObjectStorageService();
      const { uploadURL, entityId } = await objectStorage.getObjectEntityUploadURL();
      
      res.json({ uploadURL, entityId });
    } catch (error) {
      console.error("Error getting upload URL:", error);
      res.status(500).json({ error: "Error al obtener URL de subida" });
    }
  });

  // Direct upload endpoint for incident attachments (local storage)
  app.post("/api/public/incidents/upload-direct", async (req, res) => {
    try {
      const entityId = req.headers['x-entity-id'] as string;
      const contentType = req.headers['content-type'] || 'application/octet-stream';
      
      if (!entityId) {
        return res.status(400).json({ error: "Se requiere X-Entity-Id header" });
      }

      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', async () => {
        try {
          const buffer = Buffer.concat(chunks);
          const storagePath = await localStorageService.uploadIncidentAttachment(buffer, entityId, contentType);
          console.log(`✅ Incident attachment uploaded to local storage: ${storagePath}`);
          res.status(200).json({ success: true, path: storagePath });
        } catch (error) {
          console.error("Error saving incident attachment:", error);
          res.status(500).json({ error: "Error al guardar archivo" });
        }
      });
    } catch (error) {
      console.error("Error uploading incident attachment:", error);
      res.status(500).json({ error: "Error al subir archivo" });
    }
  });

  // Download incident attachment (public - with token)
  app.get("/api/public/incidents/:token/attachments/:attachmentId", async (req, res) => {
    try {
      const { token, attachmentId } = req.params;

      const incident = await db.query.incidents.findFirst({
        where: eq(incidents.accessToken, token),
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      if (incident.accessTokenExpires && new Date(incident.accessTokenExpires) < new Date()) {
        return res.status(403).json({ error: "El enlace ha expirado" });
      }

      const attachment = await db.query.incidentAttachments.findFirst({
        where: and(
          eq(incidentAttachments.id, attachmentId),
          eq(incidentAttachments.incidentId, incident.id)
        ),
      });

      if (!attachment) {
        return res.status(404).json({ error: "Archivo no encontrado" });
      }

      const encodedFilename = encodeURIComponent(attachment.originalName);
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodedFilename}`);
      res.setHeader('Content-Type', attachment.mimeType);

      if (useLocalStorage()) {
        const success = await localStorageService.streamFile(`incidents/${attachment.storagePath}`, res);
        if (!success) {
          return res.status(404).json({ error: "Archivo no encontrado" });
        }
      } else {
        const objectStorage = new ObjectStorageService();
        const objectFile = await objectStorage.getObjectEntityFile(attachment.storagePath);
        objectStorage.downloadObject(objectFile, res);
      }
    } catch (error) {
      console.error("Error downloading attachment:", error);
      res.status(500).json({ error: "Error al descargar el archivo" });
    }
  });

  // Confirm incident closure (public)
  app.post("/api/public/incidents/:token/confirm-close", async (req, res) => {
    try {
      const { token } = req.params;

      const incident = await db.query.incidents.findFirst({
        where: eq(incidents.accessToken, token),
      });

      if (!incident) {
        return res.status(404).json({ error: "Incidente no encontrado" });
      }

      if (incident.status !== IncidentStatus.RESUELTO) {
        return res.status(400).json({ error: "Solo se pueden confirmar incidentes resueltos" });
      }

      const [updated] = await db.update(incidents)
        .set({
          status: IncidentStatus.CERRADO,
          customerConfirmedClose: true,
          closedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(incidents.id, incident.id))
        .returning();

      await logIncidentActivity(
        incident.id,
        'customer_confirmed_close',
        null,
        IncidentStatus.RESUELTO,
        IncidentStatus.CERRADO,
        'Cliente confirmó el cierre del incidente',
        true
      );

      res.json(updated);
    } catch (error) {
      console.error("Error confirming closure:", error);
      res.status(500).json({ error: "Error al confirmar el cierre" });
    }
  });

  // ==================== MICROSIP INTEGRATION ENDPOINTS ====================

  // Get Microsip configuration for current tenant
  app.get("/api/microsip/config", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      
      const [config] = await db
        .select()
        .from(microsipConfigs)
        .where(eq(microsipConfigs.tenantId, tenantId));

      if (!config) {
        return res.json({ configured: false });
      }

      // Don't expose password in response
      const { password, ...safeConfig } = config;
      const [inheritedFromTenant] = config.inheritedFromTenantId
        ? await db
            .select({ id: tenants.id, name: tenants.name, subdomain: tenants.subdomain })
            .from(tenants)
            .where(eq(tenants.id, config.inheritedFromTenantId))
        : [];
      res.json({
        configured: true,
        ...safeConfig,
        inheritedFromTenant: inheritedFromTenant ?? null,
        password: password ? "********" : null,
      });
    } catch (error) {
      console.error("Error getting Microsip config:", error);
      res.status(500).json({ error: "Error al obtener configuración de Microsip" });
    }
  });

  // Create or update Microsip configuration
  app.post("/api/microsip/config", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      
      const validated = insertMicrosipConfigSchema.parse({
        ...req.body,
        tenantId,
      });

      // Check if config already exists
      const [existing] = await db
        .select()
        .from(microsipConfigs)
        .where(eq(microsipConfigs.tenantId, tenantId));

      if (existing) {
        // Update existing config
        const updateData: any = { ...validated, updatedAt: new Date() };
        // If password is masked, don't update it
        if (validated.password === "********") {
          delete updateData.password;
        }
        
        const [updated] = await db
          .update(microsipConfigs)
          .set(updateData)
          .where(eq(microsipConfigs.id, existing.id))
          .returning();

        const { password, ...safeConfig } = updated;
        res.json({ ...safeConfig, password: "********" });
      } else {
        // Create new config
        const [created] = await db
          .insert(microsipConfigs)
          .values(validated)
          .returning();

        const { password, ...safeConfig } = created;
        res.json({ ...safeConfig, password: "********" });
      }
    } catch (error) {
      console.error("Error saving Microsip config:", error);
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: "Datos inválidos", details: error.errors });
      }
      res.status(500).json({ error: "Error al guardar configuración de Microsip" });
    }
  });

  // Test Microsip connection (accepts form fields so a new company can test
  // before/without relying only on the saved row).
  app.post("/api/microsip/test-connection", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      
      const service = await createMicrosipSyncService(tenantId);
      const result = await service.testConnection({
        host: typeof req.body?.host === "string" ? req.body.host : undefined,
        port: req.body?.port != null ? Number(req.body.port) : undefined,
        database: typeof req.body?.database === "string" ? req.body.database : undefined,
        cxcDatabase: typeof req.body?.cxcDatabase === "string" ? req.body.cxcDatabase : undefined,
        username: typeof req.body?.username === "string" ? req.body.username : undefined,
        password: typeof req.body?.password === "string" ? req.body.password : undefined,
      });
      
      res.json(result);
    } catch (error) {
      console.error("Error testing Microsip connection:", error);
      res.status(500).json({ success: false, message: `Error: ${(error as Error).message}` });
    }
  });

  // Execute read-only SQL query on Microsip (for debugging)
  const microsipQuerySchema = z.object({
    sql: z.string().min(1).max(2000).trim(),
  });
  
  app.post("/api/microsip/query", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      
      const validated = microsipQuerySchema.safeParse(req.body);
      if (!validated.success) {
        return res.status(400).json({ error: 'Consulta SQL inválida', details: validated.error.errors });
      }
      
      const { sql } = validated.data;
      
      console.log(`[Microsip Query] Tenant: ${tenantId}, Query: ${sql.substring(0, 100)}...`);
      
      const service = await createMicrosipSyncService(tenantId);
      const result = await service.executeReadOnlyQuery(sql);
      
      res.json(result);
    } catch (error) {
      console.error("Error executing Microsip query:", error);
      res.status(400).json({ error: (error as Error).message });
    }
  });

  // Trigger manual sync
  app.post("/api/microsip/sync", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      const { type } = req.body; // 'all', 'customers', 'products', 'categories', 'invoices', 'payments'

      const service = await createMicrosipSyncService(tenantId);

      // Respond immediately so the browser doesn't time out on large syncs
      // (e.g. 3000+ payments). The actual work runs in the background.
      res.json({ success: true, message: "Sincronización iniciada en segundo plano. Revisa el historial para ver el resultado." });

      // Fire-and-forget — errors are logged but not sent to client
      (async () => {
        try {
          switch (type) {
            case 'customers':   await service.syncCustomers();   break;
            case 'products':    await service.syncProducts();    break;
            case 'categories':  await service.syncCategories();  break;
            case 'invoices':    await service.syncInvoices();    break;
            case 'payments':    await service.syncPayments();    break;
            case 'all':
            default:            await service.syncAll();         break;
          }
        } catch (bgErr) {
          console.error("[Microsip] Background sync error:", (bgErr as Error).message);
        }
      })();
    } catch (error) {
      console.error("Error during Microsip sync:", error);
      res.status(500).json({ success: false, error: (error as Error).message });
    }
  });

  // Get sync logs
  app.get("/api/microsip/logs", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      const limit = Math.min(parseInt(req.query.limit as string) || 50, 100);
      
      const logs = await db
        .select()
        .from(microsipSyncLogs)
        .where(eq(microsipSyncLogs.tenantId, tenantId))
        .orderBy(sql`${microsipSyncLogs.startedAt} DESC`)
        .limit(limit);
      
      res.json(logs);
    } catch (error) {
      console.error("Error getting Microsip logs:", error);
      res.status(500).json({ error: "Error al obtener logs de sincronización" });
    }
  });

  // Enable/disable sync
  app.patch("/api/microsip/toggle", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      const { enabled } = req.body;
      
      const [updated] = await db
        .update(microsipConfigs)
        .set({ enabled: !!enabled, updatedAt: new Date() })
        .where(eq(microsipConfigs.tenantId, tenantId))
        .returning();

      if (!updated) {
        return res.status(404).json({ error: "Configuración no encontrada" });
      }

      const { password, ...safeConfig } = updated;
      res.json({ ...safeConfig, password: "********" });
    } catch (error) {
      console.error("Error toggling Microsip sync:", error);
      res.status(500).json({ error: "Error al cambiar estado de sincronización" });
    }
  });

  // Temporary diagnostic endpoint – inspect raw Firebird CXC rows for a customer
  app.get("/api/microsip/debug-cxc/:clienteId", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      const clienteId = parseInt(req.params.clienteId);
      if (isNaN(clienteId)) return res.status(400).json({ error: "clienteId must be numeric" });

      const service = await createMicrosipSyncService(tenantId);
      const result = await service.debugCxcCustomer(clienteId);
      res.json(result);
    } catch (err) {
      console.error("[debug-cxc] error:", err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // GET /api/microsip/debug-balance/:clienteId — detailed credit/debit breakdown per invoice
  // to compare against Microsip's "Auxiliar de clientes" and identify balance discrepancies.
  app.get("/api/microsip/debug-balance/:clienteId", isAuthenticated, hasRole(UserRole.ADMIN), async (req, res) => {
    try {
      const tenantId = requireTenantId(req);
      const clienteId = parseInt(req.params.clienteId);
      if (isNaN(clienteId)) return res.status(400).json({ error: "clienteId must be numeric" });

      const service = await createMicrosipSyncService(tenantId);
      const result = await service.debugBalanceBreakdown(clienteId);
      res.json(result);
    } catch (err) {
      console.error("[debug-balance] error:", err);
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ==================== END MICROSIP INTEGRATION ====================

  const httpServer = createServer(app);

  return httpServer;
}
