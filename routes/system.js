// routes/system.js — клиентский API автосервиса: каталог, график, слоты, запись.
// Демо-ветки включаются только при DEMO_MODE=1 и отсутствии DATABASE_URL:
// тогда ответы собираются из utils/demo-data.js в памяти, без базы и секретов.
import { Router } from "express";
import pg from "pg";
import { validateInitData } from "../utils/telegram-auth.js";
import {
  MASTER_TIME_ZONE,
  SLOT_STEP_SECONDS,
  formatDateKey,
  getLocalDateTimeParts,
  localDateTimeToUtc,
  parseIsoInstant,
  parseLocalDate,
  parsePositiveInteger,
  parseTimeToSeconds,
  formatLocalTime,
} from "../utils/time.js";
import {
  createDemoBooking,
  demoServices,
  demoWorkingHours,
  getDemoBookings,
  getDemoSlots,
} from "../utils/demo-data.js";

const router = Router();
const { Pool } = pg;
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Отдельная схема автосервиса: данные салона в запросы не попадают даже при
  // общем DATABASE_URL (рекомендуем всё же завести отдельную базу).
  options: "-c search_path=autoservice",
  max: 3,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 15000,
  allowExitOnIdle: true,
});
pool.on("error", () => {});
const BOOKING_RATE_WINDOW_MS = 60_000;
const BOOKING_RATE_LIMIT = 5;
const bookingRequestTimestamps = new Map();

function isBookingRateLimited(key, now = Date.now()) {
  const cutoff = now - BOOKING_RATE_WINDOW_MS;

  for (const [storedKey, timestamps] of bookingRequestTimestamps) {
    const activeTimestamps = timestamps.filter((timestamp) => timestamp > cutoff);
    if (activeTimestamps.length === 0) {
      bookingRequestTimestamps.delete(storedKey);
    } else if (activeTimestamps.length !== timestamps.length) {
      bookingRequestTimestamps.set(storedKey, activeTimestamps);
    }
  }

  const timestamps = bookingRequestTimestamps.get(key) ?? [];
  if (timestamps.length >= BOOKING_RATE_LIMIT) {
    return true;
  }

  timestamps.push(now);
  bookingRequestTimestamps.set(key, timestamps);
  return false;
}

class SlotAlreadyTakenError extends Error {}

async function withDatabaseTransaction(operation) {
  let client;
  let transactionStarted = false;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    transactionStarted = true;
    const result = await operation(client);
    await client.query("COMMIT");
    transactionStarted = false;
    return result;
  } catch (error) {
    if (client && transactionStarted) {
      await client.query("ROLLBACK").catch(() => {});
    }
    throw error;
  } finally {
    client?.release();
  }
}

function validateOptionalInitDataHeader(request, response) {
  const initDataRaw = request.get("X-Telegram-Init-Data");
  if (initDataRaw === undefined) {
    return true;
  }
  if (!validateInitData(initDataRaw).valid) {
    response.status(403).json({ error: "Invalid signature" });
    return false;
  }
  return true;
}

// Поля автомобиля: собираются при записи и хранятся в брони.
// Валидация одинакова для демо- и боевого режима — форма не должна врать.
function parseCarFields(body) {
  const makeModel =
    typeof body?.car_make_model === "string" ? body.car_make_model.trim() : "";
  const plate =
    typeof body?.car_plate === "string" ? body.car_plate.trim() : "";
  const yearRaw = body?.car_year;
  const year =
    typeof yearRaw === "number"
      ? yearRaw
      : typeof yearRaw === "string" && /^\d{4}$/.test(yearRaw.trim())
        ? Number(yearRaw.trim())
        : null;
  const currentYear = new Date().getFullYear();

  if (makeModel.length < 2 || makeModel.length > 80) return null;
  if (!plate || plate.length > 20) return null;
  if (!Number.isInteger(year) || year < 1950 || year > currentYear + 1) {
    return null;
  }
  return { makeModel, plate, year };
}

router.get("/health", (_request, response) => {
  response.json({
    status: "ok",
    service: "autoservice-miniapp",
    time: new Date().toISOString(),
  });
});

// Диагностика окружения (без секретов): помогает убедиться, что на хостинге
// задан DEMO_MODE — переменные из netlify.toml не доходят до функций во время
// выполнения, их нужно задать в UI/CLI Netlify (см. NETLIFY_DEMO.md).
router.get("/env-check", (_request, response) => {
  response.json({
    hasBotToken: Boolean(process.env.BOT_TOKEN),
    hasDatabaseUrl: Boolean(process.env.DATABASE_URL),
    demoMode: process.env.DEMO_MODE === "1",
    demoActive: process.env.DEMO_MODE === "1" && !process.env.DATABASE_URL,
  });
});

router.get("/db-test", async (_request, response) => {
  if (!process.env.DATABASE_URL) {
    return response.status(500).json({
      success: false,
      error: "Database connection failed",
    });
  }

  const testPool = new Pool({ connectionString: process.env.DATABASE_URL });
  let statusCode = 200;
  let result;
  try {
    const queryResult = await testPool.query("SELECT NOW()");
    result = { success: true, databaseTime: queryResult.rows[0].now };
  } catch {
    statusCode = 500;
    result = { success: false, error: "Database query failed" };
  } finally {
    await testPool.end().catch(() => {});
  }
  return response.status(statusCode).json(result);
});

router.get("/api/services", async (_request, response) => {
  if (!validateOptionalInitDataHeader(_request, response)) {
    return;
  }
  if (process.env.DEMO_MODE === "1" && !process.env.DATABASE_URL) {
    return response.json(demoServices);
  }
  try {
    const result = await pool.query(
      "SELECT * FROM autoservice.services WHERE is_active = TRUE ORDER BY sort_order, id",
    );
    return response.json(result.rows);
  } catch {
    return response.status(500).json({ success: false, error: "Database operation failed" });
  }
});

router.get("/api/working-hours", async (_request, response) => {
  if (!validateOptionalInitDataHeader(_request, response)) {
    return;
  }
  if (process.env.DEMO_MODE === "1" && !process.env.DATABASE_URL) {
    return response.json(demoWorkingHours);
  }
  try {
    const result = await pool.query(
      "SELECT * FROM autoservice.working_hours ORDER BY weekday",
    );
    return response.json(result.rows);
  } catch {
    return response.status(500).json({ success: false, error: "Database operation failed" });
  }
});

router.get("/api/my-bookings", async (request, response) => {
  const validation = validateInitData(request.query.initDataRaw);
  // Демо-режим: записи гостя, созданные из браузера (только без базы).
  const demoIdentity =
    process.env.DEMO_MODE === "1" && !process.env.DATABASE_URL
      ? { userId: 1000000001, firstName: "Гость (демо)" }
      : null;
  if (!validation.valid && !demoIdentity) {
    return response.status(403).json({ error: "Invalid signature" });
  }
  const viewerId = validation.valid ? validation.userId : demoIdentity.userId;
  if (process.env.DEMO_MODE === "1" && !process.env.DATABASE_URL) {
    return response.json(getDemoBookings(viewerId));
  }

  try {
    const result = await pool.query(
      `SELECT b.id, u.telegram_user_id AS user_id, b.service_id, s.name AS service_name,
              s.price AS service_price, b.starts_at, b.ends_at, b.status, b.comment,
              b.car_make_model, b.car_year, b.car_plate, bay.name AS bay_name,
              b.created_at
       FROM autoservice.bookings b
       JOIN autoservice.users u ON u.id = b.user_id
       JOIN autoservice.services s ON s.id = b.service_id
       LEFT JOIN autoservice.bays bay ON bay.id = b.bay_id
       WHERE u.telegram_user_id = $1
       ORDER BY b.starts_at DESC`,
      [String(viewerId)],
    );
    return response.json(
      result.rows.map((booking) => ({ ...booking, user_id: Number(booking.user_id) })),
    );
  } catch {
    return response.status(500).json({ error: "Unable to load bookings" });
  }
});

// GET /api/slots?date=YYYY-MM-DD&service_id=N — свободное время.
// Учитывает пост: слот доступен, только если есть свободный пост нужного типа
// на ВСЁ окно работы (ремонт занимает часы и занимает пост целиком).
router.get("/api/slots", async (request, response) => {
  if (!validateOptionalInitDataHeader(request, response)) {
    return;
  }

  const date = parseLocalDate(request.query.date);
  const serviceId = parsePositiveInteger(request.query.service_id);
  if (!date || serviceId === null) {
    return response.status(400).json({ error: "Invalid request" });
  }

  if (process.env.DEMO_MODE === "1" && !process.env.DATABASE_URL) {
    const service = demoServices.find((item) => item.id === serviceId);
    if (!service) {
      return response.status(404).json({ error: "Service not found" });
    }
    return response.json(getDemoSlots(date.value, serviceId));
  }

  try {
    const serviceResult = await pool.query(
      "SELECT id, duration_minutes, bay_type FROM autoservice.services WHERE id = $1 AND is_active = TRUE",
      [serviceId],
    );
    const service = serviceResult.rows[0];
    if (!service) {
      return response.status(404).json({ error: "Service not found" });
    }

    const durationSeconds = Number(service.duration_minutes) * 60;
    if (!Number.isSafeInteger(durationSeconds) || durationSeconds <= 0) {
      return response.status(500).json({ error: "Unable to load available slots" });
    }

    const hoursResult = await pool.query(
      "SELECT start_time, end_time, break_start, break_end, is_working_day FROM autoservice.working_hours WHERE weekday = $1",
      [date.weekday],
    );
    const hours = hoursResult.rows[0];
    if (!hours || !hours.is_working_day) {
      return response.json([]);
    }

    const dayStart = parseTimeToSeconds(hours.start_time);
    const dayEnd = parseTimeToSeconds(hours.end_time);
    const breakStart = parseTimeToSeconds(hours.break_start);
    const breakEnd = parseTimeToSeconds(hours.break_end);
    if (dayStart === null || dayEnd === null || dayEnd <= dayStart) {
      return response.status(500).json({ error: "Unable to load available slots" });
    }

    const bayType = service.bay_type ?? null;
    const baysResult = await pool.query(
      "SELECT id, name FROM autoservice.bays WHERE bay_type = $1 ORDER BY id",
      bayType ? [bayType] : ["__none__"],
    );
    const bays = bayType ? baysResult.rows : [];

    const activeResult = await pool.query(
      `SELECT bay_id, starts_at, ends_at FROM autoservice.bookings
       WHERE status IN ('pending', 'confirmed')
         AND (($2::boolean AND bay_id = ANY($1::int[])) OR (NOT $2::boolean AND bay_id IS NULL))
         AND (starts_at AT TIME ZONE $3)::date = $4::date`,
      [bays.map((bay) => bay.id), Boolean(bayType), MASTER_TIME_ZONE, date.value],
    );
    const activeBookings = activeResult.rows.map((booking) => ({
      bayId: booking.bay_id,
      start: new Date(booking.starts_at).getTime(),
      end: new Date(booking.ends_at).getTime(),
    }));

    const slots = [];
    for (
      let candidateStart = dayStart;
      candidateStart <= dayEnd - durationSeconds;
      candidateStart += SLOT_STEP_SECONDS
    ) {
      const candidateEnd = candidateStart + durationSeconds;
      if (
        breakStart !== null &&
        breakEnd !== null &&
        candidateStart < breakEnd &&
        candidateEnd > breakStart
      ) {
        continue;
      }
      const startsAt = localDateTimeToUtc(date.value, candidateStart);
      if (!startsAt) continue;
      const endsAt = new Date(startsAt.getTime() + durationSeconds * 1000);
      if (startsAt.getTime() <= Date.now()) continue; // слот уже прошёл
      const startMs = startsAt.getTime();
      const endMs = endsAt.getTime();

      // Ищем первый пост нужного типа без пересечения с активными записями.
      let freeBay = null;
      if (bayType) {
        for (const bay of bays) {
          const busy = activeBookings.some(
            (booking) =>
              booking.bayId === bay.id &&
              startMs < booking.end &&
              endMs > booking.start,
          );
          if (!busy) {
            freeBay = bay;
            break;
          }
        }
      } else {
        const busy = activeBookings.some(
          (booking) => startMs < booking.end && endMs > booking.start,
        );
        if (!busy) freeBay = { id: null, name: null };
      }
      if (!freeBay) continue;

      slots.push({
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
        local_time: formatLocalTime(candidateStart),
        bay_id: freeBay.id,
        bay_name: freeBay.name,
      });
    }

    slots.sort((left, right) => left.starts_at.localeCompare(right.starts_at));
    return response.json(slots);
  } catch {
    return response.status(500).json({ error: "Unable to load available slots" });
  }
});

// POST /api/bookings — создание записи: услуга, время, авто, пожелания.
router.post("/api/bookings", async (request, response) => {
  const validation = validateInitData(request.body?.initDataRaw);
  const rateLimitKey = validation.valid
    ? `telegram:${validation.userId}`
    : `ip:${request.ip}`;
  if (isBookingRateLimited(rateLimitKey)) {
    response.set("Retry-After", "60");
    return response.status(429).json({ error: "Too many requests" });
  }

  // Демо-режим: запись из браузера без подписи Telegram (только без базы).
  const demoMode = process.env.DEMO_MODE === "1" && !process.env.DATABASE_URL;
  if (!validation.valid && !demoMode) {
    return response.status(403).json({ error: "Invalid signature" });
  }
  const identity = validation.valid
    ? { userId: validation.userId, firstName: validation.firstName, demo: demoMode }
    : { userId: 1000000001, firstName: "Гость (демо)", demo: true };

  const serviceId = parsePositiveInteger(request.body?.service_id);
  const startsAt = parseIsoInstant(request.body?.starts_at);
  const comment = request.body?.comment ?? null;
  const car = parseCarFields(request.body);
  if (
    serviceId === null ||
    !startsAt ||
    startsAt.getUTCMilliseconds() !== 0 ||
    (comment !== null && (typeof comment !== "string" || comment.length > 1000)) ||
    !car
  ) {
    return response.status(400).json({ error: "Invalid request" });
  }
  if (startsAt.getTime() <= Date.now()) {
    return response.status(422).json({ error: "Booking time is in the past" });
  }

  if (demoMode) {
    const service = demoServices.find((item) => item.id === serviceId);
    if (!service) {
      return response.status(404).json({ error: "Service not found" });
    }
    const date = formatDateKey(getLocalDateTimeParts(startsAt));
    const available = getDemoSlots(date, serviceId).some(
      (slot) => slot.starts_at === startsAt.toISOString(),
    );
    if (!available) {
      return response.status(409).json({ error: "Slot already taken" });
    }
    const booking = createDemoBooking({
      userId: identity.userId,
      firstName: identity.firstName,
      serviceId,
      startsAt,
      comment,
      carMakeModel: car.makeModel,
      carYear: car.year,
      carPlate: car.plate,
    });
    if (!booking) {
      return response.status(409).json({ error: "Slot already taken" });
    }
    return response.status(201).json(booking);
  }

  try {
    const serviceResult = await pool.query(
      "SELECT id, name, duration_minutes, price, bay_type FROM autoservice.services WHERE id = $1 AND is_active = TRUE",
      [serviceId],
    );
    const service = serviceResult.rows[0];
    if (!service) {
      return response.status(404).json({ error: "Service not found" });
    }

    const durationMinutes = Number(service.duration_minutes);
    if (!Number.isSafeInteger(durationMinutes) || durationMinutes <= 0) {
      return response.status(500).json({ error: "Unable to create booking" });
    }

    const localStart = getLocalDateTimeParts(startsAt);
    const localDate = formatDateKey(localStart);
    const localDay = parseLocalDate(localDate);
    const endsAt = new Date(startsAt.getTime() + durationMinutes * 60 * 1000);
    const localEnd = getLocalDateTimeParts(endsAt);
    if (!localDay || formatDateKey(localEnd) !== localDate) {
      return response.status(422).json({ error: "Booking outside working hours" });
    }

    const hoursResult = await pool.query(
      "SELECT start_time, end_time, break_start, break_end, is_working_day FROM autoservice.working_hours WHERE weekday = $1",
      [localDay.weekday],
    );
    const hours = hoursResult.rows[0];
    if (!hours || !hours.is_working_day) {
      return response.status(422).json({ error: "Booking outside working hours" });
    }

    const dayStart = parseTimeToSeconds(hours.start_time);
    const dayEnd = parseTimeToSeconds(hours.end_time);
    const breakStart = parseTimeToSeconds(hours.break_start);
    const breakEnd = parseTimeToSeconds(hours.break_end);
    if (
      dayStart === null ||
      dayEnd === null ||
      dayEnd <= dayStart ||
      ((hours.break_start === null) !== (hours.break_end === null)) ||
      (hours.break_start !== null &&
        (breakStart === null || breakEnd === null || breakEnd <= breakStart))
    ) {
      return response.status(500).json({ error: "Unable to validate booking" });
    }

    const startSeconds =
      localStart.hour * 3600 + localStart.minute * 60 + localStart.second;
    const endSeconds =
      localEnd.hour * 3600 + localEnd.minute * 60 + localEnd.second;
    const crossesBreak =
      breakStart !== null &&
      breakEnd !== null &&
      startSeconds < breakEnd &&
      endSeconds > breakStart;
    const alignedToSlotGrid =
      (startSeconds - dayStart) % SLOT_STEP_SECONDS === 0;
    if (
      startSeconds < dayStart ||
      endSeconds > dayEnd ||
      !alignedToSlotGrid ||
      crossesBreak
    ) {
      return response.status(422).json({ error: "Booking outside working hours" });
    }

    const serviceName =
      typeof service.name === "string" ? service.name.trim() : "";
    const numericPrice = Number(service.price);
    if (serviceName.length === 0 || !Number.isFinite(numericPrice) || numericPrice < 0) {
      return response.status(500).json({ error: "Unable to create booking" });
    }

    const bayType = service.bay_type ?? null;
    const booking = await withDatabaseTransaction(async (client) => {
      // Сериализуем попытки записи на одну местную дату.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('slot:' || $1))",
        [localDate],
      );

      // Выбираем свободный пост нужного типа на окно [startsAt, endsAt).
      let bayId = null;
      if (bayType) {
        const baysResult = await client.query(
          "SELECT id FROM autoservice.bays WHERE bay_type = $1 ORDER BY id",
          [bayType],
        );
        for (const bay of baysResult.rows) {
          const overlapResult = await client.query(
            `SELECT 1 FROM autoservice.bookings
             WHERE bay_id = $1 AND status IN ('pending', 'confirmed')
               AND NOT ($2::timestamptz <= starts_at OR $3::timestamptz >= ends_at)
             LIMIT 1`,
            [bay.id, startsAt.toISOString(), endsAt.toISOString()],
          );
          if (overlapResult.rows.length === 0) {
            bayId = bay.id;
            break;
          }
        }
        if (bayId === null) {
          throw new SlotAlreadyTakenError();
        }
      } else {
        const overlapResult = await client.query(
          `SELECT 1 FROM autoservice.bookings
           WHERE bay_id IS NULL AND status IN ('pending', 'confirmed')
             AND NOT ($1::timestamptz <= starts_at OR $2::timestamptz >= ends_at)
           LIMIT 1`,
          [startsAt.toISOString(), endsAt.toISOString()],
        );
        if (overlapResult.rows.length > 0) {
          throw new SlotAlreadyTakenError();
        }
      }

      // Идентичность берётся только из подписанного initData.
      const userResult = await client.query(
        "INSERT INTO autoservice.users (telegram_user_id, first_name) VALUES ($1, $2) ON CONFLICT (telegram_user_id) DO UPDATE SET first_name = EXCLUDED.first_name RETURNING id",
        [String(identity.userId), identity.firstName],
      );
      const databaseUserId = Number(userResult.rows[0].id);
      const inserted = await client.query(
        `INSERT INTO autoservice.bookings
           (user_id, service_id, bay_id, starts_at, ends_at, status, comment,
            car_make_model, car_year, car_plate)
         VALUES ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, $9)
         RETURNING *`,
        [
          databaseUserId,
          serviceId,
          bayId,
          startsAt.toISOString(),
          endsAt.toISOString(),
          comment,
          car.makeModel,
          car.year,
          car.plate,
        ],
      );
      return inserted.rows[0];
    });

    // Уведомление в Telegram — после COMMIT и вне ответа HTTP.
    // В демо-режиме и без BOT_TOKEN просто пропускается.
    void (async () => {
      try {
        const botToken = process.env.BOT_TOKEN;
        if (identity.demo) throw new Error("demo booking: telegram notice skipped");
        if (!botToken) throw new Error("Telegram bot token is unavailable");

        const when = new Intl.DateTimeFormat("ru-RU", {
          timeZone: MASTER_TIME_ZONE,
          day: "numeric",
          month: "long",
          hour: "2-digit",
          minute: "2-digit",
        }).format(startsAt);
        const telegramResponse = await fetch(
          `https://api.telegram.org/bot${botToken}/sendMessage`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: identity.userId,
              text: [
                "✅ Запись создана",
                `Услуга: ${serviceName}`,
                `Авто: ${car.makeModel}, ${car.year}, ${car.plate}`,
                `Когда: ${when}`,
                `Длительность: ${durationMinutes} мин`,
                `Стоимость: ${numericPrice} ₽`,
              ].join("\n"),
            }),
            signal: AbortSignal.timeout(5000),
          },
        );
        const telegramResult = await telegramResponse.json();
        if (!telegramResponse.ok || !telegramResult.ok) {
          throw new Error("Telegram rejected the confirmation");
        }
      } catch {
        console.error("Failed to send booking confirmation via Telegram");
      }
    })();

    return response.status(201).json({ ...booking, user_id: identity.userId });
  } catch (error) {
    if (error instanceof SlotAlreadyTakenError) {
      return response.status(409).json({ error: "Slot already taken" });
    }
    return response.status(500).json({ error: "Unable to create booking" });
  }
});

// Публичный бренд (не секрет, без подписи): фронт читает его вместо литералов.
router.get("/api/brand", (_request, response) => {
  response.json({
    title: process.env.BRAND_TITLE || "Запись в автосервис",
    name: process.env.BRAND_NAME || "Автосервис «СТАЛЬ»",
    tagline: process.env.BRAND_TAGLINE || "Запись онлайн",
    greeting: process.env.BRAND_GREETING || "Привет! Выберите действие:",
    aboutButton: process.env.BRAND_ABOUT_BTN || "ℹ️ О сервисе",
    aboutText:
      process.env.BRAND_ABOUT_TEXT ||
      "Демо автосервиса: каталог услуг, запись по постам, кабинет мастера и аналитика.",
    timeZone: process.env.SERVICE_TIME_ZONE || "Europe/Vilnius",
    demoMode: process.env.DEMO_MODE === "1" && !process.env.DATABASE_URL,
  });
});

export default router;
