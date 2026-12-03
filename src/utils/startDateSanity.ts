// Quick Task's start-date edit moves or removes real task days, and a browser
// date field hands over a half-typed year as a valid date ("26" → 0026-12-02).
// This only catches that kind of typo; it is not a business rule.
export const START_DATE_MIN_YEAR = 2000;
export const START_DATE_MAX_YEAR = 2100;

export const START_DATE_RANGE_MESSAGE = `Start date must be between the years ${START_DATE_MIN_YEAR} and ${START_DATE_MAX_YEAR}`;

/** `day` is "YYYY-MM-DD". */
export function isSaneStartYear(day: string): boolean {
  const year = Number(day.slice(0, 4));
  return year >= START_DATE_MIN_YEAR && year <= START_DATE_MAX_YEAR;
}
