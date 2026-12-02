import { PayoutPolicyError } from "./payout-policy.ts";

// Drizzle wraps pg errors in `cause`. Match only this known reservation failure;
// unrelated check violations must remain unavailable, never a false funds refusal.
export function payoutReservationError(error: unknown): PayoutPolicyError | null {
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 5 && error && typeof error === "object"; depth++) {
    if (seen.has(error)) break;
    seen.add(error);
    const current = error as { code?: unknown; message?: unknown; cause?: unknown };
    if (current.code === "23514" && current.message === "Insufficient unreserved wallet funds") {
      return new PayoutPolicyError(422, "Le solde disponible SendFlow est insuffisant, certains fonds peuvent être déjà réservés.");
    }
    error = current.cause;
  }
  return null;
}
