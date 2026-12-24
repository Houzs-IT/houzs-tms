const MALAYSIA_OFFSET_MS = 8 * 3_600_000;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const inMalaysia = (time: Date) => new Date(time.getTime() + MALAYSIA_OFFSET_MS).toISOString();

/** The day in Malaysia, as `2026-12-24`. */
export const malaysiaDate = (time: Date): string => inMalaysia(time).slice(0, 10);

/** A pickup slot in words for staff, as `24 Dec 2026, 10:00 to 19:00`. */
export function slotWords({ start, end }: { start: Date; end: Date }): string {
  const [year = '', month = '', day = ''] = malaysiaDate(start).split('-');
  const timeOf = (time: Date) => inMalaysia(time).slice(11, 16);
  return `${String(Number(day))} ${MONTHS[Number(month) - 1] ?? ''} ${year}, ${timeOf(start)} to ${timeOf(end)}`;
}
