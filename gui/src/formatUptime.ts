import { getLoadedCatalog, LOCALE_UPTIME_UNITS, type Locale } from "./i18n/loader";

export function formatUptime(seconds: number, locale: Locale): string {
  const totalSeconds = Math.max(0, Math.floor(seconds));
  const loaded = getLoadedCatalog(locale);
  const units = LOCALE_UPTIME_UNITS[locale];
  const day = loaded?.["uptime.day"] ?? units.day;
  const hour = loaded?.["uptime.hour"] ?? units.hour;
  const minute = loaded?.["uptime.minute"] ?? units.minute;
  const second = loaded?.["uptime.second"] ?? units.second;

  if (totalSeconds < 5 * 60) return `${totalSeconds}${second}`;

  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}${minute}`;

  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${totalHours}${hour} ${minutes}${minute}` : `${totalHours}${hour}`;
  }

  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}${day} ${hours}${hour}` : `${days}${day}`;
}
