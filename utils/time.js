// utils/time.js — общие часовые пояса, разбор дат и слотов для автосервиса.
// Часовой пояс сервиса задаётся env SERVICE_TIME_ZONE (по умолчанию Европа/Вильнюс).
// Один модуль на всё приложение: раньше константа дублировалась в system.js,
// admin.js и demo-data.js — источник расхождений при переносе.
export const MASTER_TIME_ZONE = process.env.SERVICE_TIME_ZONE || "Europe/Vilnius";
export const SLOT_STEP_SECONDS = 30 * 60;

const partsFormatters = new Map();

function getPartsFormatter() {
  let formatter = partsFormatters.get(MASTER_TIME_ZONE);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: MASTER_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    partsFormatters.set(MASTER_TIME_ZONE, formatter);
  }
  return formatter;
}

export function parsePositiveInteger(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

export function parseLocalDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }
  const [year, month, day] = value.split("-").map(Number);
  if (year < 1000) {
    return null;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return { value, year, month, day, weekday: date.getUTCDay() };
}

export function parseIsoInstant(value) {
  if (typeof value !== "string") {
    return null;
  }
  const match =
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|([+-])(\d{2}):(\d{2}))$/i.exec(
      value,
    );
  if (!match || !parseLocalDate(match[1])) {
    return null;
  }
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4] ?? 0);
  const offsetHour = Number(match[7] ?? 0);
  const offsetMinute = Number(match[8] ?? 0);
  if (
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return null;
  }
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) ? instant : null;
}

// Локальные (стенные) компоненты момента времени в часовом поясе сервиса.
export function getLocalDateTimeParts(instant) {
  const parts = Object.fromEntries(
    getPartsFormatter()
      .formatToParts(instant)
      .map(({ type, value }) => [type, value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

export function formatDateKey(parts) {
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

// Превращает «стенное» время сервиса (дата + секунды суток) в мгновение UTC.
// Нужен из-за перехода на летнее время: у Вильнюса UTC+2 зимой и UTC+3 летом,
// поэтому фиксированного смещения недостаточно — резолвим через Intl.
export function localDateTimeToUtc(dateValue, secondsOfDay) {
  const date = parseLocalDate(dateValue);
  if (!date || !Number.isFinite(secondsOfDay)) {
    return null;
  }

  const hour = Math.floor(secondsOfDay / 3600);
  const minute = Math.floor((secondsOfDay % 3600) / 60);
  const second = Math.floor(secondsOfDay % 60);
  const targetWallTime = Date.UTC(
    date.year,
    date.month - 1,
    date.day,
    hour,
    minute,
    second,
  );
  let candidate = targetWallTime;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const observed = getLocalDateTimeParts(new Date(candidate));
    const observedWallTime = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
    );
    const adjustment = targetWallTime - observedWallTime;
    candidate += adjustment;
    if (adjustment === 0) {
      break;
    }
  }

  const result = new Date(candidate);
  const verified = getLocalDateTimeParts(result);
  if (
    verified.year !== date.year ||
    verified.month !== date.month ||
    verified.day !== date.day ||
    verified.hour !== hour ||
    verified.minute !== minute ||
    verified.second !== second
  ) {
    return null;
  }
  return result;
}

export function parseTimeToSeconds(value) {
  if (typeof value !== "string") {
    return null;
  }
  const match = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(value);
  if (!match) {
    return null;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  return hour * 3600 + minute * 60 + second;
}

export function formatLocalTime(secondsOfDay) {
  const hour = Math.floor(secondsOfDay / 3600);
  const minute = Math.floor((secondsOfDay % 3600) / 60);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}
