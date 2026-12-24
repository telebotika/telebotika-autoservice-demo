// scripts/migrate.js — создание схемы и таблиц автосервиса.
// ОТДЕЛЬНАЯ СХЕМА `autoservice`: объекты салона в неё не попадают, её объекты
// не попадают в салон — даже если случайно указать общий DATABASE_URL.
// Запускается ОДИН РАЗ на чистой базе. Идемпотентен: повторный запуск не падает.
// DATABASE_URL берётся только из окружения — в коде секретов нет.
import pg from "pg";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is not set");
  }
  console.log("Migrating autoservice schema...");

  await pool.query("CREATE SCHEMA IF NOT EXISTS autoservice;");

  // Пользователи (Telegram ID + имя клиента)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS autoservice.users (
      id SERIAL PRIMARY KEY,
      telegram_user_id BIGINT UNIQUE NOT NULL,
      first_name TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Услуги: название, описание, цена, длительность и требуемый тип поста.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS autoservice.services (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      price NUMERIC(10,2) NOT NULL CHECK (price >= 0),
      duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
      bay_type TEXT,
      is_active BOOLEAN DEFAULT TRUE,
      sort_order INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Посты и подъёмники: ресурсы, между которыми распределяются записи.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS autoservice.bays (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      bay_type TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // График работы сервиса (дни недели, часы, перерыв)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS autoservice.working_hours (
      id SERIAL PRIMARY KEY,
      weekday SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6), -- 0=вс, 1=пн, ..., 6=сб
      start_time TIME NOT NULL,
      end_time TIME NOT NULL,
      break_start TIME,
      break_end TIME,
      is_working_day BOOLEAN DEFAULT TRUE,
      UNIQUE (weekday)
    );
  `);

  // Записи: услуга, пост, окно времени, статус, авто и пожелания клиента.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS autoservice.bookings (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES autoservice.users(id) ON DELETE CASCADE,
      service_id INTEGER REFERENCES autoservice.services(id) ON DELETE RESTRICT,
      bay_id INTEGER REFERENCES autoservice.bays(id) ON DELETE SET NULL,
      starts_at TIMESTAMPTZ NOT NULL,
      ends_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','confirmed','cancelled','completed','no_show')),
      car_make_model TEXT NOT NULL,
      car_year INTEGER CHECK (car_year BETWEEN 1900 AND 2100),
      car_plate TEXT NOT NULL,
      comment TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // === ИНДЕКСЫ ЗАЩИТЫ ОТ ДУБЛЕЙ ===
  // Один и тот же пост не может занять две активные записи на одно время.
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_bay_slot
    ON autoservice.bookings (bay_id, starts_at)
    WHERE status IN ('pending', 'confirmed') AND bay_id IS NOT NULL;
  `);

  console.log("Migration complete (schema: autoservice).");
}

main()
  .then(async () => { await pool.end(); })
  .catch(async (error) => {
    console.error("Migration failed:", error.message);
    await pool.end();
    process.exit(1);
  });
