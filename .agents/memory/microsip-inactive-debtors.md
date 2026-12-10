---
name: Inactive Microsip customers with balance
description: Why customer sync also imports non-active (ESTATUS<>'A') Microsip customers that still owe money.
---

Customer sync imports active customers plus any non-active Microsip customer (e.g. ESTATUS 'V') with an open CXC balance; those are marked blocked in Nexxo.

**Why:** On 2026-12-10 Joper reported invoices IL11813/IL11814 (RO MAQUINARIA, $4,844.16) missing from Nexxo; the customer had ESTATUS 'V', so it was never synced and its statement never showed. The user chose fixing Nexxo over reactivating clients in Microsip.

**How to apply:** Don't narrow the customer query back to ESTATUS='A' only. node-firebird returns CHAR columns empty, so status must come from the WHERE clause, not by reading ESTATUS (cast to OCTETS when diagnosing). Firebird is reachable from the Replit dev environment for read-only diagnosis.
