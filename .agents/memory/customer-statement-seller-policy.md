---
name: Customer-specific statement seller
description: Precedence and scope of a seller assigned to one customer's statement copies.
---

Allow a customer-specific seller for automatic statement copies; use the user mapped to the Microsip seller only when the customer has no specific assignment.

**Why:** The user approved this approach because multiple sellers may attend different customers in the same Microsip zone.

**How to apply:** Keep the assignment in Nexxo; customer synchronization must not overwrite it or write it to Microsip. An assigned seller who opts out or becomes inactive must not cause automatic fallback to a different seller. This assignment controls statement copies, not access permissions or sales ownership elsewhere.

Do not describe the Microsip seller catalog as the customer zone, even when its records have names such as "ZONA 2".

**Why:** The user supplied Microsip table screenshots as the implementation reference. Those distinguish the seller relationship from the customer's separate zone; earlier wording incorrectly treated them as the same concept.

**How to apply:** Preserve existing recipient mappings, but label them as Microsip seller mappings. Several sellers in one actual zone must not be merged into a single recipient just because they share that zone.
