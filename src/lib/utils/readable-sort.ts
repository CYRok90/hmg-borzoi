import type { Row, SortingFn } from "@tanstack/react-table";

/**
 * Sorting helpers for columns that hold ClickHouse "readable" strings.
 *
 * `formatReadableSize()` / `formatReadableTimeDelta()` return display strings such as
 * "1000.00 MiB" or "4.00 GiB". The default TanStack `alphanumeric` sort only compares
 * the numeric chunks, so it ranks "1000.00 MiB" above "4.00 GiB". These helpers convert the
 * strings back to a comparable number (bytes / seconds) before sorting.
 */

const BYTE_UNITS: Record<string, number> = {
  b: 1,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
  pib: 1024 ** 5,
  eib: 1024 ** 6,
  // Tolerate the short/decimal forms produced by other formatters in the app.
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
  pb: 1024 ** 5,
  eb: 1024 ** 6,
};

const SIZE_PATTERN = /^\s*(-?\d+(?:[.,]\d+)?)\s*([a-zA-Z]+)\s*$/;

/** "4.00 GiB" -> 4294967296. Returns null when the value is empty or unparsable. */
export function parseReadableSize(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;

  const match = SIZE_PATTERN.exec(value);
  if (!match) return null;

  const multiplier = BYTE_UNITS[match[2].toLowerCase()];
  if (multiplier === undefined) return null;

  const amount = Number(match[1].replace(",", "."));
  return Number.isFinite(amount) ? amount * multiplier : null;
}

const SECONDS_PER_UNIT: Record<string, number> = {
  year: 365 * 86_400,
  month: 30.5 * 86_400, // Match ClickHouse's formatReadableTimeDelta.
  week: 7 * 86_400,
  day: 86_400,
  hour: 3_600,
  minute: 60,
  second: 1,
  millisecond: 0.001,
  microsecond: 0.000_001,
  nanosecond: 0.000_000_001,
};

const DURATION_PART = /(\d+(?:\.\d+)?)\s*(year|month|week|day|hour|minute|second|millisecond|microsecond|nanosecond)s?\b/gi;

/**
 * "1 day, 2 hours, 3 minutes and 4 seconds" -> 93784. Returns null when no duration part is found
 * (for example the "never attempted" placeholder).
 */
export function parseReadableDuration(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;

  let total = 0;
  let matched = false;
  for (const part of value.matchAll(DURATION_PART)) {
    total += Number(part[1]) * SECONDS_PER_UNIT[part[2].toLowerCase()];
    matched = true;
  }
  if (!matched) return null;
  return value.trimStart().startsWith("-") ? -total : total;
}

/** Compare two nullable numbers; unparsable strings (null) sort below real values. */
function compareNullable(a: number | null, b: number | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

function createSortingFn<TData>(
  parse: (value: unknown) => number | null,
): SortingFn<TData> {
  return (rowA: Row<TData>, rowB: Row<TData>, columnId: string) =>
    compareNullable(parse(rowA.getValue(columnId)), parse(rowB.getValue(columnId)));
}

/** `sortingFn` for columns holding `formatReadableSize()` output. */
export function readableSizeSortingFn<TData>(): SortingFn<TData> {
  return createSortingFn<TData>(parseReadableSize);
}

/** `sortingFn` for columns holding `formatReadableTimeDelta()` output. */
export function readableDurationSortingFn<TData>(): SortingFn<TData> {
  return createSortingFn<TData>(parseReadableDuration);
}
