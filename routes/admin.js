// routes/admin.js — кабинет мастера автосервиса.
// Доступ: подпись initData + ADMIN_CHAT_ID (боевой режим) ИЛИ демо-вход
// ?demoMaster=1 — но ТОЛЬКО когда DEMO_MODE=1 и не задан DATABASE_URL.
import { Router } from "express";
import pg from "pg";
import { validateInitData } from "../utils/telegram-auth.js";
import { MASTER_TIME_ZONE, localDateTimeToUtc } from "../utils/time.js";
import {
  demoBays,
  demoWorkingHours,
  getAllDemoBookings,
  getDemoAdminBookings,
  updateDemoBooking,
} from "../utils/demo-data.js";

const router = Router();
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  // Отдельная схема автосервиса — данные салона не читаются и не пишутся.
  options: "-c search_path=autoservice",
  max: 3,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 15000,
  allowExitOnIdle: true,
});
// Supabase закрывает простаивающие соединения: без обработчика такой обрыв роняет процесс.
pool.on("error", () => {});

// === СЛУЖЕБНЫЙ ПРОПУСК (авторизация) ===
// Fail-closed: если ADMIN_CHAT_ID не задан, Number(undefined)=NaN и NaN никогда
// не равен userId — НЕ пускает никого. Демо-вход работает только без базы.
function requireAdmin(request, response, next) {
  const initDataRaw = request.query?.initDataRaw ?? request.body?.initDataRaw;
  const validation = validateInitData(initDataRaw);
  const demoMaster =
    process.env.DEMO_MODE === "1" &&
    !process.env.DATABASE_URL &&
    (request.query?.demoMaster === "1" || request.body?.demoMaster === "1");
  if (!validation.valid && !demoMaster) {
    return response.status(403).json({ error: "Invalid signature" });
  }
  const adminId = Number(process.env.ADMIN_CHAT_ID);
  if (!demoMaster && adminId !== validation.userId) {
    return response.status(403).json({ error: "Not an admin" });
  }
  request.adminUser = validation.valid
    ? validation
    : { userId: 1000000001, firstName: "Гость (демо)", demo: true };
  next();
}

function isDemoData() {
  return process.env.DEMO_MODE === "1" && !process.env.DATABASE_URL;
}

// === ЛЕНТА МАСТЕРА: предстоящие активные записи ===
// В отличие от клиентской истории (там и отменённые, и прошедшие), мастеру нужна
// очередь вперёд: только pending/confirmed и только будущие.
router.get("/bookings", requireAdmin, async (_request, response) => {
  if (isDemoData()) {
    return response.json(getDemoAdminBookings());
  }
  try {
    const { rows } = await pool.query(
      `SELECT b.id, b.starts_at, b.ends_at, b.status, b.comment,
              b.car_make_model, b.car_year, b.car_plate,
              u.telegram_user_id, u.first_name,
              s.name AS service_name, s.price AS service_price,
              bay.name AS bay_name
       FROM autoservice.bookings b
       JOIN autoservice.users u ON u.id = b.user_id
       JOIN autoservice.services s ON s.id = b.service_id
       LEFT JOIN autoservice.bays bay ON bay.id = b.bay_id
       WHERE b.status IN ('pending', 'confirmed')
         AND b.starts_at > NOW()
       ORDER BY b.starts_at ASC
       LIMIT 50`,
    );
    return response.json(rows);
  } catch {
    // Обезличенно: не отдаём наружу SQL и строку подключения.
    return response.status(500).json({ error: "Unable to load schedule" });
  }
});

function parseId(value) {
  if (typeof value === "string" && /^[1-9]\d*$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

// POST /api/admin/bookings/:id/confirm — мастер подтверждает запись.
router.post("/bookings/:id/confirm", requireAdmin, async (request, response) => {
  const id = parseId(request.params.id);
  if (id === null) {
    return response.status(400).json({ error: "Invalid booking id" });
  }
  if (isDemoData()) {
    const booking = updateDemoBooking(id, "confirmed");
    return booking
      ? response.json(booking)
      : response.status(404).json({ error: "Booking not found or already processed" });
  }
  try {
    const { rows } = await pool.query(
      "UPDATE autoservice.bookings SET status = 'confirmed' WHERE id = $1 RETURNING *",
      [id],
    );
    if (rows.length === 0) {
      return response.status(404).json({ error: "Booking not found" });
    }
    return response.json(rows[0]);
  } catch {
    return response.status(500).json({ error: "Unable to update booking" });
  }
});

// POST /api/admin/bookings/:id/cancel — мастер отменяет запись.
router.post("/bookings/:id/cancel", requireAdmin, async (request, response) => {
  const id = parseId(request.params.id);
  if (id === null) {
    return response.status(400).json({ error: "Invalid booking id" });
  }
  if (isDemoData()) {
    const booking = updateDemoBooking(id, "cancelled");
    return booking
      ? response.json(booking)
      : response.status(404).json({ error: "Booking not found or already processed" });
  }
  try {
    const { rows } = await pool.query(
      "UPDATE autoservice.bookings SET status = 'cancelled' WHERE id = $1 RETURNING *",
      [id],
    );
    if (rows.length === 0) {
      return response.status(404).json({ error: "Booking not found" });
    }
    return response.json(rows[0]);
  } catch {
    return response.status(500).json({ error: "Unable to update booking" });
  }
});

// === ЭКСПОРТ ЖУРНАЛА В CSV ===

// Защитный префикс против formula injection: если строка начинается с =, +, -, @
// или управляющего символа — Excel исполнил бы её как формулу. Ставим апостроф.
function formulaGuard(value) {
  if (typeof value !== "string") return value;
  if (/^[=+\-@\t\r]/.test(value)) return "'" + value;
  return value;
}

// Экранирование поля: кавычки, если внутри запятая/кавычка/перенос; " -> "".
function csvField(value) {
  const s = value === null || value === undefined ? "" : String(formulaGuard(value));
  if (/[",\n\r]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

// Разметка строки CSV (CRLF — стандарт для Excel/Windows).
function csvRow(cells) {
  return cells.map(csvField).join(",") + "\r\n";
}

// GET /api/admin/export.csv — полный журнал записей сервиса, защищённый requireAdmin.
router.get("/export.csv", requireAdmin, async (_request, response) => {
  try {
    const rows = isDemoData()
      ? getAllDemoBookings()
      : (
          await pool.query(
            `SELECT b.id, b.starts_at, b.status, b.comment,
                    b.car_make_model, b.car_year, b.car_plate,
                    u.first_name, u.telegram_user_id,
                    s.name AS service_name, s.price AS service_price,
                    bay.name AS bay_name
             FROM autoservice.bookings b
             JOIN autoservice.users u ON u.id = b.user_id
             JOIN autoservice.services s ON s.id = b.service_id
             LEFT JOIN autoservice.bays bay ON bay.id = b.bay_id
             ORDER BY b.starts_at DESC`,
          )
        ).rows;

    const header = csvRow([
      "id", "дата_время_местное", "клиент", "telegram_id",
      "авто", "год", "госномер", "услуга", "пост", "цена", "статус", "пожелания",
    ]);

    const fmt = new Intl.DateTimeFormat("ru-RU", {
      timeZone: MASTER_TIME_ZONE,
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    });

    const lines = rows.map((r) =>
      csvRow([
        r.id,
        fmt.format(new Date(r.starts_at)),
        r.first_name,
        r.telegram_user_id,
        r.car_make_model,
        r.car_year,
        r.car_plate,
        r.service_name,
        r.bay_name,
        r.service_price,
        r.status,
        r.comment,
      ]),
    );

    // BOM (﻿) в начале — чтобы Excel открыл UTF-8, а не ANSI.
    const csv = "\uFEFF" + header + lines.join("");

    response.setHeader("Content-Type", "text/csv; charset=utf-8");
    response.setHeader(
      "Content-Disposition",
      'attachment; filename="zhurnal-avtoservisa.csv"',
    );
    return response.send(csv);
  } catch {
    return response.status(500).json({ error: "Unable to export" });
  }
});

// === АНАЛИТИКА ДЛЯ СОБСТВЕННИКА ===
// Периоды: 7 и 30 дней (по сегодня включительно), текущий месяц, всё время.
// Все даты считаются в часовом поясе сервиса, а не в UTC.
function masterToday() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: MASTER_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function shiftDate(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function timeToMinutes(value) {
  if (!value) return null;
  const [h, m] = String(value).split(":").map(Number);
  return h * 60 + m;
}

async function buildAnalytics(period) {
  const today = masterToday();
  const tomorrow = shiftDate(today, 1);
  let fromDate;
  if (period === "7") fromDate = shiftDate(today, -6);
  else if (period === "month") fromDate = `${today.slice(0, 8)}01`;
  else if (period === "30") fromDate = shiftDate(today, -29);
  else {
    const first = await pool.query(
      `SELECT to_char(MIN((starts_at AT TIME ZONE $1)::date), 'YYYY-MM-DD') AS d
       FROM autoservice.bookings`,
      [MASTER_TIME_ZONE],
    );
    fromDate = first.rows[0]?.d || today;
  }
  // Границы периода — мгновения, посчитанные по часовому поясу сервиса
  // (у Вильнюса UTC+2 зимой и UTC+3 летом, фиксированного смещения мало).
  const from = localDateTimeToUtc(fromDate, 0).toISOString();
  const to = localDateTimeToUtc(tomorrow, 0).toISOString();

  const summaryResult = await pool.query(
    `SELECT
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE b.status = 'completed')::int AS completed,
       COUNT(*) FILTER (WHERE b.status = 'confirmed')::int AS confirmed,
       COUNT(*) FILTER (WHERE b.status = 'pending')::int AS pending,
       COUNT(*) FILTER (WHERE b.status = 'cancelled')::int AS cancelled,
       COUNT(*) FILTER (WHERE b.status = 'no_show')::int AS no_show,
       COALESCE(SUM(s.price) FILTER (WHERE b.status = 'completed'), 0)::float8 AS revenue_done,
       COALESCE(SUM(s.price) FILTER (WHERE b.status = 'confirmed'), 0)::float8 AS revenue_confirmed,
       COALESCE(SUM(s.price) FILTER (WHERE b.status = 'pending'), 0)::float8 AS revenue_pending,
       COALESCE(SUM(s.duration_minutes) FILTER (WHERE b.status IN ('completed','confirmed')), 0)::int AS busy_minutes,
       COUNT(DISTINCT b.user_id)::int AS clients,
       COUNT(DISTINCT b.car_plate)::int AS cars
     FROM autoservice.bookings b
     JOIN autoservice.services s ON s.id = b.service_id
     WHERE b.starts_at >= $1 AND b.starts_at < $2`,
    [from, to],
  );

  const upcomingResult = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE b.status = 'confirmed')::int AS confirmed,
            COUNT(*) FILTER (WHERE b.status = 'pending')::int AS pending,
            COALESCE(SUM(s.price) FILTER (WHERE b.status = 'confirmed'), 0)::float8 AS revenue_confirmed,
            COALESCE(SUM(s.price) FILTER (WHERE b.status = 'pending'), 0)::float8 AS revenue_pending
     FROM autoservice.bookings b
     JOIN autoservice.services s ON s.id = b.service_id
     WHERE b.starts_at >= NOW() AND b.status IN ('pending', 'confirmed')`,
  );

  const byDayResult = await pool.query(
    `SELECT (b.starts_at AT TIME ZONE $3)::date AS day,
            COUNT(*)::int AS bookings,
            COUNT(*) FILTER (WHERE b.status = 'completed')::int AS done,
            COALESCE(SUM(s.price) FILTER (WHERE b.status = 'completed'), 0)::float8 AS revenue
     FROM autoservice.bookings b
     JOIN autoservice.services s ON s.id = b.service_id
     WHERE b.starts_at >= $1 AND b.starts_at < $2
     GROUP BY day ORDER BY day`,
    [from, to, MASTER_TIME_ZONE],
  );

  const topServicesResult = await pool.query(
    `SELECT s.name,
            COUNT(*) FILTER (WHERE b.status IN ('completed','confirmed'))::int AS times,
            COALESCE(SUM(s.price) FILTER (WHERE b.status = 'completed'), 0)::float8 AS revenue
     FROM autoservice.bookings b
     JOIN autoservice.services s ON s.id = b.service_id
     WHERE b.starts_at >= $1 AND b.starts_at < $2
     GROUP BY s.name
     HAVING COUNT(*) FILTER (WHERE b.status IN ('completed','confirmed')) > 0
     ORDER BY times DESC, revenue DESC`,
    [from, to],
  );

  const byHourResult = await pool.query(
    `SELECT EXTRACT(HOUR FROM (b.starts_at AT TIME ZONE $3))::int AS hour,
            COUNT(*)::int AS bookings
     FROM autoservice.bookings b
     WHERE b.starts_at >= $1 AND b.starts_at < $2
       AND b.status IN ('completed','confirmed')
     GROUP BY hour ORDER BY hour`,
    [from, to, MASTER_TIME_ZONE],
  );

  const repeatResult = await pool.query(
    `SELECT COUNT(*)::int AS n FROM (
       SELECT b.user_id FROM autoservice.bookings b
       WHERE b.starts_at >= $1 AND b.starts_at < $2
         AND b.status IN ('completed','confirmed')
       GROUP BY b.user_id HAVING COUNT(*) >= 2) t`,
    [from, to],
  );

  // Загрузка постов: занятое время постов к доступному по графику
  // (минуты графика × количество постов).
  const hoursResult = await pool.query(
    "SELECT weekday, start_time, end_time, break_start, break_end, is_working_day FROM autoservice.working_hours",
  );
  const baysResult = await pool.query("SELECT COUNT(*)::int AS n FROM autoservice.bays");
  const bayCount = Math.max(1, Number(baysResult.rows[0]?.n ?? 1));
  const schedule = new Map(hoursResult.rows.map((row) => [Number(row.weekday), row]));
  let availableMinutes = 0;
  let workingDays = 0;
  for (let day = fromDate; day < tomorrow; day = shiftDate(day, 1)) {
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    const row = schedule.get(weekday);
    if (!row || !row.is_working_day) continue;
    let minutes = timeToMinutes(row.end_time) - timeToMinutes(row.start_time);
    if (row.break_start && row.break_end) {
      minutes -= timeToMinutes(row.break_end) - timeToMinutes(row.break_start);
    }
    if (minutes > 0) {
      availableMinutes += minutes * bayCount;
      workingDays += 1;
    }
  }

  const s = summaryResult.rows[0];
  const upcoming = upcomingResult.rows[0];
  const doneVisits = s.completed + upcoming.confirmed;
  return {
    period: { code: period, from: fromDate, to: shiftDate(tomorrow, -1), workingDays },
    summary: {
      total: s.total,
      completed: s.completed,
      confirmed: upcoming.confirmed,
      pending: upcoming.pending,
      cancelled: s.cancelled,
      no_show: s.no_show,
      clients: s.clients,
      cars: s.cars,
      revenue_done: Number(s.revenue_done),
      revenue_confirmed: Number(upcoming.revenue_confirmed),
      revenue_pending: Number(upcoming.revenue_pending),
      avg_check: s.completed > 0 ? Math.round(Number(s.revenue_done) / s.completed) : 0,
      losses: s.cancelled + s.no_show,
      loss_share: s.total > 0 ? Math.round(((s.cancelled + s.no_show) / s.total) * 1000) / 10 : 0,
      repeat_clients: repeatResult.rows[0]?.n ?? 0,
      load_pct: availableMinutes > 0 ? Math.round((s.busy_minutes / availableMinutes) * 1000) / 10 : null,
      available_hours: Math.round((availableMinutes / 60) * 10) / 10,
      busy_hours: Math.round((s.busy_minutes / 60) * 10) / 10,
      done_visits: doneVisits,
    },
    byDay: byDayResult.rows,
    topServices: topServicesResult.rows,
    byHour: byHourResult.rows,
  };
}

// Демо-аналитика: те же метрики, но по тестовым записям из памяти.
function buildDemoAnalytics(period) {
  const today = masterToday();
  const tomorrow = shiftDate(today, 1);
  let fromDate;
  if (period === "7") fromDate = shiftDate(today, -6);
  else if (period === "month") fromDate = `${today.slice(0, 8)}01`;
  else if (period === "30") fromDate = shiftDate(today, -29);
  else {
    const earliest = getAllDemoBookings().at(-1)?.starts_at;
    fromDate = earliest
      ? new Intl.DateTimeFormat("en-CA", {
          timeZone: MASTER_TIME_ZONE,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date(earliest))
      : today;
  }

  const from = localDateTimeToUtc(fromDate, 0);
  const to = localDateTimeToUtc(tomorrow, 0);
  const rows = getAllDemoBookings().filter((booking) => {
    const start = new Date(booking.starts_at);
    return start >= from && start < to;
  });
  const revenue = (booking) => Number(booking.service_price) || 0;
  const total = rows.length;
  const completed = rows.filter((booking) => booking.status === "completed");
  const upcoming = getAllDemoBookings().filter(
    (booking) =>
      new Date(booking.starts_at) > new Date() &&
      ["pending", "confirmed"].includes(booking.status),
  );
  const confirmed = upcoming.filter((booking) => booking.status === "confirmed");
  const pending = upcoming.filter((booking) => booking.status === "pending");
  const cancelled = rows.filter((booking) => booking.status === "cancelled");
  const noShow = rows.filter((booking) => booking.status === "no_show");
  const periodProductive = [
    ...completed,
    ...rows.filter((booking) => booking.status === "confirmed"),
  ];
  const productive = [...periodProductive, ...confirmed];
  const losses = cancelled.length + noShow.length;
  const busyMinutes = periodProductive.reduce(
    (sum, booking) =>
      sum + (new Date(booking.ends_at) - new Date(booking.starts_at)) / 60000,
    0,
  );
  const clientVisits = new Map();
  for (const booking of periodProductive) {
    clientVisits.set(
      booking.telegram_user_id,
      (clientVisits.get(booking.telegram_user_id) ?? 0) + 1,
    );
  }

  const daily = new Map();
  for (const booking of rows) {
    const day = new Intl.DateTimeFormat("en-CA", {
      timeZone: MASTER_TIME_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(booking.starts_at));
    const entry = daily.get(day) ?? { day, bookings: 0, done: 0, revenue: 0 };
    entry.bookings += 1;
    if (booking.status === "completed") {
      entry.done += 1;
      entry.revenue += revenue(booking);
    }
    daily.set(day, entry);
  }

  const serviceStats = new Map();
  for (const booking of productive) {
    const entry =
      serviceStats.get(booking.service_name) ??
      { name: booking.service_name, times: 0, revenue: 0 };
    entry.times += 1;
    if (booking.status === "completed") entry.revenue += revenue(booking);
    serviceStats.set(booking.service_name, entry);
  }

  const hourStats = new Map();
  for (const booking of productive) {
    const hour = Number(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: MASTER_TIME_ZONE,
        hour: "2-digit",
        hourCycle: "h23",
      }).format(new Date(booking.starts_at)),
    );
    hourStats.set(hour, (hourStats.get(hour) ?? 0) + 1);
  }

  // Доступное время постов: минуты графика за период × количество постов.
  let availableMinutes = 0;
  let workingDays = 0;
  for (let day = fromDate; day < tomorrow; day = shiftDate(day, 1)) {
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    const hours = demoWorkingHours[weekday];
    if (!hours?.is_working_day) continue;
    let minutes = timeToMinutes(hours.end_time) - timeToMinutes(hours.start_time);
    if (hours.break_start && hours.break_end) {
      minutes -= timeToMinutes(hours.break_end) - timeToMinutes(hours.break_start);
    }
    if (minutes > 0) {
      availableMinutes += minutes * Math.max(1, demoBays.length);
      workingDays += 1;
    }
  }

  const doneRevenue = completed.reduce((sum, booking) => sum + revenue(booking), 0);
  const confirmedRevenue = confirmed.reduce((sum, booking) => sum + revenue(booking), 0);
  const pendingRevenue = pending.reduce((sum, booking) => sum + revenue(booking), 0);
  const cars = new Set(
    rows.map((booking) => booking.car_plate).filter(Boolean),
  ).size;

  return {
    period: { code: period, from: fromDate, to: shiftDate(tomorrow, -1), workingDays },
    summary: {
      total,
      completed: completed.length,
      confirmed: confirmed.length,
      pending: pending.length,
      cancelled: cancelled.length,
      no_show: noShow.length,
      clients: new Set(rows.map((booking) => booking.telegram_user_id)).size,
      cars,
      revenue_done: doneRevenue,
      revenue_confirmed: confirmedRevenue,
      revenue_pending: pendingRevenue,
      avg_check: completed.length ? Math.round(doneRevenue / completed.length) : 0,
      losses,
      loss_share: total ? Math.round((losses / total) * 1000) / 10 : 0,
      repeat_clients: [...clientVisits.values()].filter((visits) => visits >= 2).length,
      load_pct: availableMinutes
        ? Math.round((busyMinutes / availableMinutes) * 1000) / 10
        : null,
      available_hours: Math.round((availableMinutes / 60) * 10) / 10,
      busy_hours: Math.round((busyMinutes / 60) * 10) / 10,
      done_visits: completed.length + confirmed.length,
    },
    byDay: [...daily.values()].sort((left, right) => left.day.localeCompare(right.day)),
    topServices: [...serviceStats.values()].sort(
      (left, right) => right.times - left.times || right.revenue - left.revenue,
    ),
    byHour: [...hourStats]
      .sort(([left], [right]) => left - right)
      .map(([hour, bookings]) => ({ hour, bookings })),
  };
}

// GET /api/admin/reports?period=7|30|month|all — сводка для собственника.
router.get("/reports", requireAdmin, async (request, response) => {
  const allowed = new Set(["7", "30", "month", "all"]);
  const requested = String(request.query?.period ?? "30");
  const period = allowed.has(requested) ? requested : "30";
  if (isDemoData()) {
    return response.json(buildDemoAnalytics(period));
  }
  try {
    return response.json(await buildAnalytics(period));
  } catch (error) {
    console.error("reports failed:", error);
    return response.status(500).json({ error: "Unable to build reports" });
  }
});

export default router;
