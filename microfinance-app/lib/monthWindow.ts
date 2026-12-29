/**
 * The trailing month windows behind the dashboard's Trends tab: N calendar months ending with a
 * chosen month ("YYYY-MM"), or with the current month when none is given.
 */
export interface TrailingMonth {
  /** "YYYY-MM" */
  key: string;
  year: number;
  /** 1–12 */
  month: number;
  start: Date;
  end: Date;
  isCurrent: boolean;
}

/** `?endMonth=`: null when absent, undefined when it is not a "YYYY-MM" month. */
export function parseEndMonth(value: string | null | undefined): string | null | undefined {
  if (!value) return null;
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value : undefined;
}

export function trailingMonths(count: number, endMonth?: string | null, now: Date = new Date()): TrailingMonth[] {
  const [endYear, endIndex] = endMonth
    ? [Number(endMonth.slice(0, 4)), Number(endMonth.slice(5, 7)) - 1]
    : [now.getFullYear(), now.getMonth()];
  return Array.from({ length: count }, (_, i) => {
    const start = new Date(endYear, endIndex - count + 1 + i, 1);
    const year = start.getFullYear();
    const month = start.getMonth() + 1;
    return {
      key: `${year}-${String(month).padStart(2, '0')}`,
      year,
      month,
      start,
      end: new Date(year, month, 0, 23, 59, 59, 999),
      isCurrent: year === now.getFullYear() && month === now.getMonth() + 1,
    };
  });
}
