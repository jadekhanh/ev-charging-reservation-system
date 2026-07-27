/**
 * Format a payment amount stored in cents for display
 */
export function formatPaymentAmount(
  amountCents: number,
  currency: string,
): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
  }).format(amountCents / 100);
}
