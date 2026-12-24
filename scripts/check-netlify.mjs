// scripts/check-netlify.mjs — предполётная проверка перед деплоем на Netlify.
// Запуск: npm run check:netlify
// Проверяет: конфиг netlify.toml, состав public/, что Netlify Function
// (serverless-http + Express) действительно отвечает на ключевых маршрутах
// в демо-режиме — ровно так, как это будет на хостинге.
import { readFile, access } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
function pass(name, extra = "") {
  console.log(`PASS  ${name}${extra ? ` — ${extra}` : ""}`);
}
function fail(name, extra = "") {
  failures.push(name);
  console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ""}`);
}

async function exists(rel) {
  try {
    await access(path.join(root, rel));
    return true;
  } catch {
    return false;
  }
}

// --- 1. netlify.toml (ключевые строки; полный разбор TOML см. README) ---
const tomlText = await readFile(path.join(root, "netlify.toml"), "utf8");

function tomlHasLine(pattern) {
  return pattern.test(tomlText);
}

if (tomlHasLine(/^\s*publish\s*=\s*"public"/m)) {
  pass("netlify.toml: publish = public");
} else {
  fail("netlify.toml: publish = public");
}
if (tomlHasLine(/^\s*functions\s*=\s*"netlify\/functions"/m)) {
  pass("netlify.toml: functions = netlify/functions");
} else {
  fail("netlify.toml: functions = netlify/functions");
}
if (tomlHasLine(/^\s*DEMO_MODE\s*=\s*"1"/m)) {
  pass("netlify.toml: DEMO_MODE=1 в build.environment");
} else {
  fail("netlify.toml: DEMO_MODE=1 в build.environment");
}
if (tomlHasLine(/^\s*from\s*=\s*"\/api\/\*"/m) && tomlHasLine(/\.netlify\/functions\/api\/:splat/)) {
  pass("netlify.toml: редирект /api/* → функция api");
} else {
  fail("netlify.toml: редирект /api/* → функция api");
}
if (tomlHasLine(/external_node_modules\s*=\s*\[[^\]]*"express"[^\]]*"pg"[^\]]*"serverless-http"/s)) {
  pass("netlify.toml: external_node_modules (express, pg, serverless-http)");
} else {
  fail("netlify.toml: external_node_modules (express, pg, serverless-http)");
}

// --- 2. Состав public/ (то, что уходит в publish) ---
for (const rel of ["public/miniapp.html", "public/images/offer-tires.jpg", "public/images/offer-lift.jpg", "public/images/offer-diagnostics.jpg", "public/images/master-victor.jpg", "public/images/master-andrey.jpg"]) {
  if (await exists(rel)) pass(`есть ${rel}`);
  else fail(`есть ${rel}`);
}
if (!(await exists("netlify/functions/api.mjs"))) {
  fail("есть netlify/functions/api.mjs");
} else {
  pass("есть netlify/functions/api.mjs");
}

// --- 3. Smoke-тест serverless-обработчика (как его вызовёт Netlify) ---
process.env.DEMO_MODE = "1";
delete process.env.DATABASE_URL;

function makeEvent(method, pathname, { query = {}, body = null, headers = {} } = {}) {
  return {
    version: "2.0",
    routeKey: `${method} ${pathname}`,
    rawPath: pathname,
    rawQueryString: new URLSearchParams(query).toString(),
    headers: {
      host: "example.netlify.app",
      "x-forwarded-proto": "https",
      "content-type": "application/json",
      ...headers,
    },
    requestContext: {
      http: {
        method,
        path: pathname,
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: "check-netlify",
      },
    },
    body,
    isBase64Encoded: false,
  };
}

const { handler } = await import("../netlify/functions/api.mjs");

async function invoke(name, event, expectStatus, assertFn) {
  try {
    const res = await handler(event, {});
    if (res.statusCode !== expectStatus) {
      fail(name, `ожидали ${expectStatus}, получили ${res.statusCode}: ${String(res.body).slice(0, 160)}`);
      return;
    }
    if (assertFn) {
      const problem = assertFn(res);
      if (problem) {
        fail(name, problem);
        return;
      }
    }
    pass(name);
  } catch (error) {
    fail(name, String(error).slice(0, 200));
  }
}

await invoke("function: GET /health", makeEvent("GET", "/health"), 200, (res) => {
  const data = JSON.parse(res.body);
  return data.status === "ok" ? null : "нет status=ok";
});
await invoke("function: GET /api/brand (демо)", makeEvent("GET", "/api/brand"), 200, (res) => {
  const data = JSON.parse(res.body);
  return data.demoMode === true ? null : "demoMode !== true";
});
await invoke("function: GET /api/services (7 услуг)", makeEvent("GET", "/api/services"), 200, (res) => {
  const data = JSON.parse(res.body);
  return Array.isArray(data) && data.length === 7 ? null : `услуг: ${data?.length}`;
});
await invoke("function: GET /api/working-hours", makeEvent("GET", "/api/working-hours"), 200, (res) => {
  const data = JSON.parse(res.body);
  return Array.isArray(data) && data.length === 7 ? null : `строк: ${data?.length}`;
});
// Рабочая дата в будущем: сегодня + 3 дня, воскресенье сдвигаем на понедельник
// (воскресенье в демо-графике — выходной).
function nextWorkingDate() {
  const date = new Date(Date.now() + 3 * 24 * 3600 * 1000);
  while (date.getUTCDay() === 0) {
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return date.toISOString().slice(0, 10);
}
const testDate = nextWorkingDate();

const slotsRes = await handler(
  makeEvent("GET", "/api/slots", { query: { date: testDate, service_id: "3" } }),
  {},
);
let firstSlotStart = null;
if (slotsRes.statusCode === 200) {
  const slotsData = JSON.parse(slotsRes.body);
  if (Array.isArray(slotsData) && slotsData.length > 0) {
    firstSlotStart = slotsData[0].starts_at;
    pass(`function: GET /api/slots (${testDate})`, `${slotsData.length} слотов`);
  } else {
    fail(`function: GET /api/slots (${testDate})`, "слотов нет");
  }
} else {
  fail(`function: GET /api/slots (${testDate})`, `статус ${slotsRes.statusCode}`);
}
await invoke("function: GET /api/admin/bookings без demoMaster (должен 403)", makeEvent("GET", "/api/admin/bookings"), 403);
await invoke("function: GET /api/admin/bookings?demoMaster=1", makeEvent("GET", "/api/admin/bookings", { query: { demoMaster: "1" } }), 200, (res) => {
  const data = JSON.parse(res.body);
  return Array.isArray(data) && data.length > 0 ? null : "журнал пуст";
});
if (firstSlotStart) {
  await invoke(
    "function: POST /api/bookings (запись с авто)",
    makeEvent("POST", "/api/bookings", {
      body: JSON.stringify({
        service_id: 3,
        starts_at: firstSlotStart,
        car_make_model: "Lada Vesta",
        car_year: 2020,
        car_plate: "A123BC 77",
        comment: "Проверка перед деплоем",
      }),
    }),
    201,
  );
} else {
  fail("function: POST /api/bookings (запись с авто)", "нет свободного слота для проверки");
}
await invoke("function: GET /api/admin/export.csv?demoMaster=1", makeEvent("GET", "/api/admin/export.csv", { query: { demoMaster: "1" } }), 200, (res) => {
  return res.body && res.body.includes("госномер") ? null : "нет колонки госномер";
});
await invoke("function: GET /api/admin/reports?demoMaster=1", makeEvent("GET", "/api/admin/reports", { query: { period: "30", demoMaster: "1" } }), 200, (res) => {
  const data = JSON.parse(res.body);
  return data.summary && data.summary.cars !== undefined ? null : "нет summary";
});

// --- 4. Важно для хостинга: секреты в коде отсутствуют ---
const codeFiles = ["app.js", "server.js", "routes/system.js", "routes/admin.js", "routes/miniapp.js", "utils/demo-data.js"];
let secretsLeak = false;
for (const rel of codeFiles) {
  const text = await readFile(path.join(root, rel), "utf8");
  if (/postgres(ql)?:\/\/[^\s"']+/.test(text) || /DATABASE_URL\s*=\s*["']/.test(text)) {
    secretsLeak = true;
    fail(`нет строк подключения в ${rel}`);
  }
}
if (!secretsLeak) pass("нет строк подключения/секретов в коде (DATABASE_URL только из env)");

console.log("");
if (failures.length) {
  console.log(`ИТОГО: ${failures.length} проверок НЕ пройдено`);
  process.exit(1);
}
console.log("ИТОГО: все проверки пройдены — можно деплоить на Netlify.");
