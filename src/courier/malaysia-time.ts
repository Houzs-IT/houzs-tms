const MALAYSIA_OFFSET_MS = 8 * 3_600_000;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const inMalaysia = (time: Date) => new Date(time.getTime() + MALAYSIA_OFFSET_MS).toISOString();

/** The day in Malaysia, as `2026-12-24`. */
export const malaysiaDate = (time: Date): string => inMalaysia(time).slice(0, 10);

const clockOf = (time: Date) => inMalaysia(time).slice(11, 16);

/** A time in words for staff, as `24 Dec 2026, 10:00`. */
export function timeWords(time: Date): string {
  const [year = '', month = '', day = ''] = malaysiaDate(time).split('-');
  return `${String(Number(day))} ${MONTHS[Number(month) - 1] ?? ''} ${year}, ${clockOf(time)}`;
}

/** A pickup slot in words for staff, as `24 Dec 2026, 10:00 to 19:00`. */
export const slotWords = ({ start, end }: { start: Date; end: Date }): string => `${timeWords(start)} to ${clockOf(end)}`;
