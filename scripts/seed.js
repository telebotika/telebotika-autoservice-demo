// scripts/seed.js — заполнение базы автосервиса (услуги, посты, график).
// Запускается ПОСЛЕ migrate.js на чистой БД. Идемпотентен: существующие
// строки пропускаются. Содержимое — примеры для автосервиса, не данные салона.
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set");
  }
  console.log("Seeding autoservice data...");

  // === УСЛУГИ ДЕМО-АВТОСЕРВИСА ===
  // bay_type: lift = подъёмник, post = пост, tire = шиномонтажное место.
  const services = [
    { name: "Компьютерная диагностика", description: "Считывание ошибок, проверка электроники и датчиков", price: 1500, duration_minutes: 40, bay_type: "post", sort_order: 1 },
    { name: "Замена масла и фильтров", description: "Масляный, воздушный и салонный фильтры", price: 2500, duration_minutes: 60, bay_type: "post", sort_order: 2 },
    { name: "ТО-1 по регламенту", description: "Полный комплект работ по сервисной книжке", price: 12000, duration_minutes: 180, bay_type: "lift", sort_order: 3 },
    { name: "Замена тормозных колодок", description: "Передняя или задняя ось, проверка дисков", price: 4500, duration_minutes: 90, bay_type: "lift", sort_order: 4 },
    { name: "Шиномонтаж (4 колеса)", description: "Сезонная замена, балансировка, переобувка", price: 3600, duration_minutes: 120, bay_type: "tire", sort_order: 5 },
    { name: "Развал-схождение", description: "3D-стенд, протокол после работ", price: 3000, duration_minutes: 90, bay_type: "lift", sort_order: 6 },
    { name: "Ремонт подвески", description: "Диагностика и замена элементов подвески", price: 9500, duration_minutes: 240, bay_type: "lift", sort_order: 7 },
  ];

  for (const svc of services) {
    const exists = await pool.query(
      "SELECT 1 FROM autoservice.services WHERE name = $1 LIMIT 1",
      [svc.name],
    );
    if (exists.rows.length === 0) {
      await pool.query(
        `INSERT INTO autoservice.services (name, description, price, duration_minutes, bay_type, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [svc.name, svc.description, svc.price, svc.duration_minutes, svc.bay_type, svc.sort_order],
      );
      console.log(`Added service: ${svc.name}`);
    } else {
      console.log(`Service already exists: ${svc.name}`);
    }
  }

  // === ПОСТЫ И ПОДЪЁМНИКИ ===
  const bays = [
    { name: "Подъёмник 1", bay_type: "lift", sort_order: 1 },
    { name: "Подъёмник 2", bay_type: "lift", sort_order: 2 },
    { name: "Пост 1", bay_type: "post", sort_order: 3 },
    { name: "Шиномонтаж №1", bay_type: "tire", sort_order: 4 },
  ];

  for (const bay of bays) {
    const exists = await pool.query(
      "SELECT 1 FROM autoservice.bays WHERE name = $1 LIMIT 1",
      [bay.name],
    );
    if (exists.rows.length === 0) {
      await pool.query(
        "INSERT INTO autoservice.bays (name, bay_type, sort_order) VALUES ($1, $2, $3)",
        [bay.name, bay.bay_type, bay.sort_order],
      );
      console.log(`Added bay: ${bay.name}`);
    } else {
      console.log(`Bay already exists: ${bay.name}`);
    }
  }

  // === ГРАФИК РАБОТЫ ===
  // Пн–Пт 09:00–19:00 (перерыв 13:00–14:00), Сб 09:00–15:00, Вс — выходной.
  const schedule = [
    { weekday: 0, start_time: "09:00", end_time: "19:00", break_start: null, break_end: null, is_working_day: false },
    { weekday: 1, start_time: "09:00", end_time: "19:00", break_start: "13:00", break_end: "14:00", is_working_day: true },
    { weekday: 2, start_time: "09:00", end_time: "19:00", break_start: "13:00", break_end: "14:00", is_working_day: true },
    { weekday: 3, start_time: "09:00", end_time: "19:00", break_start: "13:00", break_end: "14:00", is_working_day: true },
    { weekday: 4, start_time: "09:00", end_time: "19:00", break_start: "13:00", break_end: "14:00", is_working_day: true },
    { weekday: 5, start_time: "09:00", end_time: "19:00", break_start: "13:00", break_end: "14:00", is_working_day: true },
    { weekday: 6, start_time: "09:00", end_time: "15:00", break_start: null, break_end: null, is_working_day: true },
  ];

  for (const day of schedule) {
    const exists = await pool.query(
      "SELECT 1 FROM autoservice.working_hours WHERE weekday = $1 LIMIT 1",
      [day.weekday],
    );
    if (exists.rows.length === 0) {
      await pool.query(
        `INSERT INTO autoservice.working_hours (weekday, start_time, end_time, break_start, break_end, is_working_day)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [day.weekday, day.start_time, day.end_time, day.break_start, day.break_end, day.is_working_day],
      );
      console.log(`Added schedule for weekday ${day.weekday}`);
    } else {
      console.log(`Schedule already exists for weekday ${day.weekday}`);
    }
  }

  console.log("Seed complete.");
}

main()
  .then(async () => { await pool.end(); })
  .catch(async (error) => {
    console.error("Seed failed:", error.message);
    await pool.end();
    process.exit(1);
  });
