---
name: Stale order digest
description: User-chosen settings for the "pedidos sin movimiento" alert and why it only runs in production.
---

The user chose (2026-12-09): 30 days without movement, a daily email in the morning, sent only to administrators (with email notifications on). Orders past the limit are also marked in red in the orders report.

**Why:** Tere found orders that were shipped/cancelled outside Nexxo still showing as pending; 39 such orders had piled up.

**How to apply:** Keep the threshold in one shared constant. The digest scheduler runs only in production so the dev database never emails real admins; once-per-day per company is guaranteed by a persistent claim row, and failed sends are not retried automatically.
