// utils/demo-data.js — тестовые данные автосервиса для демо-режима.
// Работают ТОЛЬКО когда не задан DATABASE_URL: всё лежит в памяти процесса
// и при холодном старте пересоздаётся. Это данные-примеры, а не хранилище,
// и они никак не связаны с базой салона — своя тема, свои объекты.
import {
  MASTER_TIME_ZONE,
  SLOT_STEP_SECONDS,
  formatDateKey,
  getLocalDateTimeParts,
  localDateTimeToUtc,
  parseLocalDate,
  parseTimeToSeconds,
} from "./time.js";

// === УСЛУГИ ДЕМО-АВТОСЕРВИСА ===
// Длительности от 40 минут до 4 часов: ремонт реально занимает часы.
// bay_type — требуемый тип поста (подъёмник/пост/шиномонтаж): без свободного
// поста нужного типа слот клиенту не показывается.
export const demoServices = [
  { id: 1, name: "Компьютерная диагностика", description: "Считывание ошибок, проверка электроники и датчиков", price: "1500.00", duration_minutes: 40, bay_type: "post", is_active: true, sort_order: 1 },
  { id: 2, name: "Замена масла и фильтров", description: "Масляный, воздушный и салонный фильтры", price: "2500.00", duration_minutes: 60, bay_type: "post", is_active: true, sort_order: 2 },
  { id: 3, name: "ТО-1 по регламенту", description: "Полный комплект работ по сервисной книжке", price: "12000.00", duration_minutes: 180, bay_type: "lift", is_active: true, sort_order: 3 },
  { id: 4, name: "Замена тормозных колодок", description: "Передняя или задняя ось, проверка дисков", price: "4500.00", duration_minutes: 90, bay_type: "lift", is_active: true, sort_order: 4 },
  { id: 5, name: "Шиномонтаж (4 колеса)", description: "Сезонная замена, балансировка, переобувка", price: "3600.00", duration_minutes: 120, bay_type: "tire", is_active: true, sort_order: 5 },
  { id: 6, name: "Развал-схождение", description: "3D-стенд, протокол после работ", price: "3000.00", duration_minutes: 90, bay_type: "lift", is_active: true, sort_order: 6 },
  { id: 7, name: "Ремонт подвески", description: "Диагностика и замена элементов подвески", price: "9500.00", duration_minutes: 240, bay_type: "lift", is_active: true, sort_order: 7 },
];

// === ПОСТЫ И ПОДЪЁМНИКИ ===
// bay_type должен совпадать с bay_type услуг.
export const demoBays = [
  { id: 1, name: "Подъёмник 1", bay_type: "lift" },
  { id: 2, name: "Подъёмник 2", bay_type: "lift" },
  { id: 3, name: "Пост 1", bay_type: "post" },
  { id: 4, name: "Шиномонтаж №1", bay_type: "tire" },
];

// === ГРАФИК РАБОТЫ ДЕМО-АВТОСЕРВИСА ===
// Пн–Пт 09:00–19:00 с перерывом 13:00–14:00, Сб 09:00–15:00, Вс — выходной.
export const demoWorkingHours = Array.from({ length: 7 }, (_, weekday) => {
  const isWeekendDay = weekday === 0;
  const isSaturday = weekday === 6;
  return {
    weekday,
    start_time: "09:00:00",
    end_time: isSaturday ? "15:00:00" : "19:00:00",
    break_start: !isWeekendDay && !isSaturday ? "13:00:00" : null,
    break_end: !isWeekendDay && !isSaturday ? "14:00:00" : null,
    is_working_day: !isWeekendDay,
  };
});

const bookings = [];
let demoSeeded = false;

function isWorkingDate(date) {
  return Boolean(demoWorkingHours[date.getUTCDay()]?.is_working_day);
}

function dateWithOffset(offset) {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: MASTER_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const date = new Date(`${today}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  while (!isWorkingDate(date)) {
    date.setUTCDate(date.getUTCDate() + (offset < 0 ? -1 : 1));
  }
  return date;
}

function overlaps(startA, endA, startB, endB) {
  return startA < endB && endA > startB;
}

// Первый свободный пост нужного типа на окно [startsAt, endsAt).
// Активными считаются только pending/confirmed — отменённые не блокируют пост.
function findFreeBay(bayType, startsAt, endsAt) {
  const startMs = startsAt.getTime();
  const endMs = endsAt.getTime();
  for (const bay of demoBays) {
    if (bay.bay_type !== bayType) continue;
    const busy = bookings.some(
      (booking) =>
        booking.bay_id === bay.id &&
        ["pending", "confirmed"].includes(booking.status) &&
        overlaps(startMs, endMs, new Date(booking.starts_at).getTime(), new Date(booking.ends_at).getTime()),
    );
    if (!busy) return bay;
  }
  return null;
}

function seedDemoBookings() {
  if (demoSeeded) return;
  demoSeeded = true;
  // Явно тестовые записи: имена, госномера и комментарии — выдуманные примеры
  // для показа журнала, аналитики и CSV. В боевую базу они не попадают.
  const examples = [
    { days: -33, time: "11:00", serviceId: 6, userId: "1000000002", firstName: "Дмитрий", status: "completed", car: ["Toyota Camry", 2018, "B456EK 77"], comment: "Тестовая запись демо-режима: развал-схождение" },
    { days: -31, time: "09:00", serviceId: 2, userId: "1000000003", firstName: "Сергей", status: "completed", car: ["Kia Sportage", 2022, "C789TP 50"], comment: "Тестовая запись демо-режима" },
    { days: -27, time: "09:00", serviceId: 2, userId: "1000000001", firstName: "Игорь", status: "completed", car: ["Lada Vesta", 2020, "A123BC 77"], comment: "Тестовая запись демо-режима" },
    { days: -25, time: "15:00", serviceId: 4, userId: "1000000005", firstName: "Павел", status: "completed", car: ["Renault Logan", 2015, "K567OP 77"], comment: "Тестовая запись демо-режима: колодки" },
    { days: -23, time: "10:00", serviceId: 7, userId: "1000000004", firstName: "Алексей", status: "completed", car: ["Hyundai Solaris", 2017, "E234MP 199"], comment: "Тестовая запись демо-режима: ремонт подвески" },
    { days: -21, time: "14:00", serviceId: 1, userId: "1000000001", firstName: "Игорь", status: "cancelled", car: ["Lada Vesta", 2020, "A123BC 77"], comment: "Тестовая запись демо-режима: отменена" },
    { days: -19, time: "10:00", serviceId: 5, userId: "1000000002", firstName: "Дмитрий", status: "completed", car: ["Toyota Camry", 2018, "B456EK 77"], comment: "Тестовая запись демо-режима: переобувка" },
    { days: -18, time: "09:30", serviceId: 3, userId: "1000000005", firstName: "Павел", status: "completed", car: ["Renault Logan", 2015, "K567OP 77"], comment: "Тестовая запись демо-режима: ТО-1" },
    { days: -16, time: "15:00", serviceId: 6, userId: "1000000002", firstName: "Дмитрий", status: "cancelled", car: ["Toyota Camry", 2018, "B456EK 77"], comment: "Тестовая запись демо-режима: отменена клиентом" },
    { days: -15, time: "15:00", serviceId: 5, userId: "1000000003", firstName: "Сергей", status: "completed", car: ["Kia Sportage", 2022, "C789TP 50"], comment: "Тестовая запись демо-режима: балансировка" },
    { days: -13, time: "14:00", serviceId: 1, userId: "1000000003", firstName: "Сергей", status: "completed", car: ["Kia Sportage", 2022, "C789TP 50"], comment: "Тестовая запись демо-режима" },
    { days: -12, time: "11:30", serviceId: 2, userId: "1000000004", firstName: "Алексей", status: "no_show", car: ["Hyundai Solaris", 2017, "E234MP 199"], comment: "Тестовая запись демо-режима: неявка" },
    { days: -10, time: "11:00", serviceId: 2, userId: "1000000003", firstName: "Сергей", status: "no_show", car: ["Kia Sportage", 2022, "C789TP 50"], comment: "Тестовая запись демо-режима: неявка" },
    { days: -8, time: "09:30", serviceId: 3, userId: "1000000001", firstName: "Игорь", status: "completed", car: ["Lada Vesta", 2020, "A123BC 77"], comment: "Тестовая запись демо-режима: ТО-1" },
    { days: -6, time: "09:00", serviceId: 7, userId: "1000000001", firstName: "Игорь", status: "completed", car: ["Lada Vesta", 2020, "A123BC 77"], comment: "Тестовая запись демо-режима: ремонт подвески" },
    { days: -4, time: "12:00", serviceId: 4, userId: "1000000004", firstName: "Алексей", status: "completed", car: ["Hyundai Solaris", 2017, "E234MP 199"], comment: "Тестовая запись демо-режима" },
    { days: -3, time: "14:30", serviceId: 6, userId: "1000000005", firstName: "Павел", status: "completed", car: ["Renault Logan", 2015, "K567OP 77"], comment: "Тестовая запись демо-режима: сход-развал" },
    { days: -2, time: "10:00", serviceId: 4, userId: "1000000003", firstName: "Сергей", status: "cancelled", car: ["Kia Sportage", 2022, "C789TP 50"], comment: "Тестовая запись демо-режима: перенесена" },
    { days: 1, time: "09:00", serviceId: 3, userId: "1000000001", firstName: "Игорь", status: "confirmed", car: ["Lada Vesta", 2020, "A123BC 77"], comment: "Тестовая запись демо-режима: шумит на холостых" },
    { days: 2, time: "10:00", serviceId: 2, userId: "1000000004", firstName: "Алексей", status: "pending", car: ["Hyundai Solaris", 2017, "E234MP 199"], comment: "Тестовая запись демо-режима: залить масло 5W-30" },
    { days: 3, time: "12:00", serviceId: 5, userId: "1000000002", firstName: "Дмитрий", status: "confirmed", car: ["Toyota Camry", 2018, "B456EK 77"], comment: "Тестовая запись демо-режима: зимняя резина в багажнике" },
    { days: 5, time: "14:00", serviceId: 1, userId: "1000000003", firstName: "Сергей", status: "pending", car: ["Kia Sportage", 2022, "C789TP 50"], comment: "Тестовая запись демо-режима: горит check engine" },
    { days: 6, time: "11:00", serviceId: 4, userId: "1000000005", firstName: "Павел", status: "confirmed", car: ["Renault Logan", 2015, "K567OP 77"], comment: "Тестовая запись демо-режима" },
  ];

  for (const example of examples) {
    const service = demoServices.find((item) => item.id === example.serviceId);
    const date = dateWithOffset(example.days);
    const [hour, minute] = example.time.split(":").map(Number);
    const dateKey = date.toISOString().slice(0, 10);
    const startsAt = localDateTimeToUtc(dateKey, hour * 3600 + minute * 60);
    if (!startsAt) continue;
    const endsAt = new Date(startsAt.getTime() + service.duration_minutes * 60000);
    const bay = findFreeBay(service.bay_type, startsAt, endsAt);
    bookings.push({
      id: bookings.length + 1,
      user_id: Number(example.userId),
      first_name: example.firstName,
      telegram_user_id: example.userId,
      service_id: service.id,
      service_name: service.name,
      service_price: service.price,
      bay_id: bay?.id ?? null,
      bay_name: bay?.name ?? null,
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString(),
      status: example.status,
      car_make_model: example.car[0],
      car_year: example.car[1],
      car_plate: example.car[2],
      comment: example.comment,
      created_at: startsAt.toISOString(),
    });
  }
}

export function getDemoSlots(dateValue, serviceId, now = Date.now()) {
  seedDemoBookings();
  const date = parseLocalDate(dateValue);
  const service = demoServices.find((item) => item.id === Number(serviceId));
  const hours = date && demoWorkingHours[date.weekday];
  if (!date || !service || !hours?.is_working_day) return [];

  const durationSeconds = service.duration_minutes * 60;
  const dayStart = parseTimeToSeconds(hours.start_time);
  const dayEnd = parseTimeToSeconds(hours.end_time);
  const breakStart = parseTimeToSeconds(hours.break_start);
  const breakEnd = parseTimeToSeconds(hours.break_end);
  const slots = [];

  for (let start = dayStart; start <= dayEnd - durationSeconds; start += SLOT_STEP_SECONDS) {
    const end = start + durationSeconds;
    if (
      breakStart !== null &&
      breakEnd !== null &&
      start < breakEnd &&
      end > breakStart
    ) {
      continue;
    }
    const startsAt = localDateTimeToUtc(dateValue, start);
    if (!startsAt) continue;
    const endsAt = new Date(startsAt.getTime() + durationSeconds * 1000);
    if (startsAt.getTime() <= now) continue; // слот уже прошёл
    // Слот доступен, только если есть свободный пост нужного типа на всё окно.
    const bay = findFreeBay(service.bay_type, startsAt, endsAt);
    if (!bay) continue;
    slots.push({
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString(),
      local_time: `${String(Math.floor(start / 3600)).padStart(2, "0")}:${String(Math.floor((start % 3600) / 60)).padStart(2, "0")}`,
      bay_id: bay.id,
      bay_name: bay.name,
    });
  }
  return slots;
}

export function createDemoBooking({
  userId,
  firstName,
  serviceId,
  startsAt,
  comment = null,
  carMakeModel,
  carYear,
  carPlate,
}) {
  seedDemoBookings();
  const service = demoServices.find((item) => item.id === Number(serviceId));
  if (!service) return null;

  const localDate = formatDateKey(getLocalDateTimeParts(startsAt));
  const available = getDemoSlots(localDate, serviceId).find(
    (slot) => slot.starts_at === startsAt.toISOString(),
  );
  if (!available) return null;

  const endsAt = new Date(available.ends_at);
  const bay = findFreeBay(service.bay_type, startsAt, endsAt);
  if (!bay) return null;

  const booking = {
    id: bookings.length + 1,
    user_id: Number(userId),
    first_name: firstName,
    telegram_user_id: String(userId),
    service_id: service.id,
    service_name: service.name,
    service_price: service.price,
    bay_id: bay.id,
    bay_name: bay.name,
    starts_at: available.starts_at,
    ends_at: available.ends_at,
    status: "pending",
    car_make_model: carMakeModel,
    car_year: carYear,
    car_plate: carPlate,
    comment,
    created_at: new Date().toISOString(),
  };
  bookings.push(booking);
  return booking;
}

export function getDemoBookings(userId) {
  seedDemoBookings();
  return bookings.filter((booking) => String(booking.user_id) === String(userId));
}

export function getDemoAdminBookings() {
  seedDemoBookings();
  return bookings.filter(
    (booking) =>
      ["pending", "confirmed"].includes(booking.status) &&
      new Date(booking.starts_at) > new Date(),
  );
}

export function getAllDemoBookings() {
  seedDemoBookings();
  return [...bookings].sort(
    (left, right) => new Date(right.starts_at) - new Date(left.starts_at),
  );
}

export function updateDemoBooking(bookingId, status) {
  const booking = bookings.find((item) => item.id === bookingId);
  if (!booking) return null;
  if (status === "confirmed" && booking.status !== "pending") return null;
  if (status === "cancelled" && !["pending", "confirmed"].includes(booking.status)) return null;
  booking.status = status;
  return { ...booking };
}
