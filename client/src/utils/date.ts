const dateFormatter = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});

/**
 * Formats an ISO date string into a short US date (e.g. "Jan 5, 2026"),
 * returning "N/A" when the input is missing or not a valid date.
 */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return 'N/A';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'N/A';
  return dateFormatter.format(date);
}
