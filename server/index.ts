import express, { type Request, Response, NextFunction } from "express";
import path from "path";
import { registerRoutes } from "./routes";
import { setupVite, serveStatic, log } from "./vite";
import { tenantMiddleware } from "./tenant";
import { runMigrations } from "./migrate";
import { runScheduledSync, cleanupOrphanedSyncLogs } from "./microsip-sync";
import { runAccountStatementScheduler } from "./account-statement-scheduler";
import { runScheduledVisitReminderScheduler } from "./scheduled-visit-reminder-scheduler";
import { runStaleOrderDigestScheduler } from "./stale-order-digest";

const app = express();

// Serve static files from public folder (tenant logos, etc.)
app.use('/static', express.static(path.join(process.cwd(), 'public')));

declare module 'http' {
  interface IncomingMessage {
    rawBody: unknown
  }
}
app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: false }));

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse && path !== "/api/company-settings/bank-details") {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse, (key, value) =>
          key === "quotationBankDetails" ? "[REDACTED]" : value)}`;
      }

      if (logLine.length > 80) {
        logLine = logLine.slice(0, 79) + "…";
      }

      log(logLine);
    }
  });

  next();
});

// Tenant detection middleware - resolves tenant from subdomain
app.use(tenantMiddleware);

(async () => {
  await runMigrations();

  const server = await registerRoutes(app);

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    res.status(status).json({ message });
    throw err;
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (app.get("env") === "development") {
    await setupVite(app, server);
  } else {
    // Vite build assets have content-hashed filenames, so browsers can cache them for a long time.
    app.use(
      "/assets",
      express.static(path.resolve(import.meta.dirname, "public", "assets"), {
        immutable: true,
        maxAge: "1y",
        fallthrough: false,
      }),
    );
    serveStatic(app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || '5000', 10);
  server.listen({
    port,
    host: "0.0.0.0",
    reusePort: true,
  }, () => {
    log(`serving on port ${port}`);
  });

  // Clean up orphaned "started" sync logs from any previous crashed/restarted run
  cleanupOrphanedSyncLogs().catch(err =>
    console.error("[Microsip] Startup cleanup error:", err)
  );

  // Microsip auto-sync: check every 5 minutes if any tenant is due for sync.
  // The runScheduledSync function compares last sync times against each
  // tenant's configured masterDataInterval / transactionalInterval.
  const MICROSIP_POLL_MS = 5 * 60 * 1000; // 5 minutes
  setInterval(() => {
    runScheduledSync().catch((err) =>
      console.error("[Microsip] Scheduler error:", err)
    );
  }, MICROSIP_POLL_MS);
  log(`Microsip scheduler started (poll every 5 min)`);

  // Account statement scheduler: check every hour if any tenant is due for auto-send.
  const STATEMENT_POLL_MS = 60 * 60 * 1000; // 1 hour
  setInterval(() => {
    runAccountStatementScheduler().catch((err) =>
      console.error("[StatementScheduler] Error:", err)
    );
  }, STATEMENT_POLL_MS);
  // Also run once shortly after startup to catch any missed runs
  setTimeout(() => {
    runAccountStatementScheduler().catch((err) =>
      console.error("[StatementScheduler] Startup check error:", err)
    );
  }, 30_000);
  log(`Account statement scheduler started (poll every 60 min)`);

  // Scheduled visit reminders: check frequently enough to honor the
  // one-hour option without requiring users to keep the app open.
  const VISIT_REMINDER_POLL_MS = 60 * 1000;
  setInterval(() => {
    runScheduledVisitReminderScheduler().catch((err) =>
      console.error("[VisitReminder] Scheduler error:", err)
    );
  }, VISIT_REMINDER_POLL_MS);
  setTimeout(() => {
    runScheduledVisitReminderScheduler().catch((err) =>
      console.error("[VisitReminder] Startup check error:", err)
    );
  }, 15_000);
  log(`Scheduled visit reminder scheduler started (poll every 1 min)`);

  // Daily summary of open orders without movement, sent to each company's admins
  // once per local day from 8:00. Checked every 15 minutes. Production only, so
  // development data never emails real administrators.
  if (app.get("env") === "production") {
    const STALE_ORDERS_POLL_MS = 15 * 60 * 1000;
    setInterval(() => {
      runStaleOrderDigestScheduler().catch((err) =>
        console.error("[StaleOrders] Scheduler error:", err)
      );
    }, STALE_ORDERS_POLL_MS);
    setTimeout(() => {
      runStaleOrderDigestScheduler().catch((err) =>
        console.error("[StaleOrders] Startup check error:", err)
      );
    }, 60_000);
    log(`Stale order digest scheduler started (poll every 15 min)`);
  }
})();
