export const GRINDER_CLEANING_START = "2026-11-17";
export const GRINDER_CLEANING_LABEL = "Чистка кофемолок";

const start = Date.parse(GRINDER_CLEANING_START);
const dayMs = 86400000;

export function isGrinderCleaningDay(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const timestamp = Date.parse(date);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== date) return false;
  const days = (timestamp - start) / dayMs;
  return days >= 0 && days % 4 === 0;
}
