// The server scrapes at most 20 Lodestone result pages per search
export const MAX_SEARCH_PAGE = 20;

export function clampPage(page: number, maxPage: number = MAX_SEARCH_PAGE): number {
  const max = Math.max(1, Math.floor(maxPage));
  if (!Number.isFinite(page)) return 1;
  return Math.min(max, Math.max(1, Math.floor(page)));
}

// Parses a `?page=` value into an integer within [1, maxPage] (invalid values become 1)
export function parsePageParam(raw: string | null, maxPage: number = MAX_SEARCH_PAGE): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return clampPage(Number.isFinite(parsed) ? parsed : 1, maxPage);
}
