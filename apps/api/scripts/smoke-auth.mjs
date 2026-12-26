/**
 * Сквозная проверка авторизации живыми HTTP-запросами.
 *
 * Дополняет модульные тесты: те проверяют чистые функции, а здесь работает
 * вся цепочка — HTTP, валидация формы, guard'ы, Prisma, живой Postgres.
 *
 * Запуск (API должен быть уже поднят, база — с накатанным сидом):
 *   pnpm dev
 *   node apps/api/scripts/smoke-auth.mjs
 *
 * Скрипт на Node, а не на bash, ровно по одной причине: тела запросов
 * содержат кириллицу, а консоль Windows отдаёт её в своей кодировке, а не в
 * UTF-8 — фамилия «Иванов» доезжала до API мусором и не проходила проверку
 * допустимых символов. Здесь кодировку задаёт сам Node.
 *
 * Проверяются оба транспорта refresh-токена: браузерный (httpOnly-кука)
 * и мобильный (тело ответа по заголовку `X-Auth-Transport: body`).
 *
 * ВНИМАНИЕ: заводит в базе тестовых пользователей probe-*@example.com и
 * НЕ убирает их за собой — доступа к базе у него нет, только HTTP. Уборка
 * отдельной командой: pnpm db:clean-probes. Направлять только на базу
 * разработки.
 */
const API = process.env.SMOKE_API_URL ?? 'http://127.0.0.1:3001/api';
const RUN = Date.now();

/**
 * Дата сценария — через `days` дней от сегодняшнего (UTC), «ГГГГ-ММ-ДД»; с
 * `weekday` — ближайший такой день недели не раньше (0 — воскресенье).
 *
 * Не зашитая строкой: зашитая дата однажды становится «завтра», а потом
 * прошлым, и сценарии ломаются сами по себе. Так 02.10.2026 сломался турнир,
 * поставленный на 03.10: он стал ближайшим турниром клуба, на него записались
 * сценарии ниже, и уборка дня уже не могла его снять.
 */
function dayAhead(days, weekday = null) {
  const date = new Date();
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + days);

  while (weekday !== null && date.getUTCDay() !== weekday) {
    date.setUTCDate(date.getUTCDate() + 1);
  }

  return date.toISOString().slice(0, 10);
}

/** День турнира проверки — далеко впереди, чтобы не стать «ближайшим». */
const CUP_DAY = dayAhead(45);
/** Вторник для отвязки дня от шаблона (окна `window()` — вторничные). */
const DETACH_DAY = dayAhead(52, 2);
const PASSWORD = 'ochen-dlinnyi-parol-123';

let passed = 0;
let failed = 0;
/** Приоритетный зал администратора до прогона — возвращается в конце. */
let originalPreferredHall = null;

function check(title, expected, actual, extra = '') {
  if (expected === actual) {
    passed += 1;
    console.log(`  OK     ${title} (HTTP ${actual})${extra}`);
  } else {
    failed += 1;
    console.log(`  ПРОВАЛ ${title}: ожидался HTTP ${expected}, получен ${actual}${extra}`);
  }
}

function assert(title, condition) {
  if (condition) {
    passed += 1;
    console.log(`  OK     ${title}`);
  } else {
    failed += 1;
    console.log(`  ПРОВАЛ ${title}`);
  }
}

/**
 * Заголовок мобильного клиента: просит отдать refresh-токен в теле ответа.
 * Браузер его не шлёт и получает токен только в httpOnly-куке, поэтому
 * сценарии ниже делятся на два транспорта — `post` (мобильный) и `browser`.
 */
const MOBILE = { 'X-Auth-Transport': 'body' };

async function call(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...options.headers,
    },
    body: options.json === undefined ? undefined : JSON.stringify(options.json),
  });

  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  // Настройки клуба, залы и столы вступают в силу в полночь (решение
  // владельца от 26.09.2026), а смоук проверяет цены и столы сразу после
  // правки. Поэтому после каждой успешной правки очередь применяется сейчас —
  // маршрутом, которого нет в production. `deferred: true` — не применять:
  // так раздел 20а проверяет саму отсрочку.
  const settings = SETTINGS_PATH.exec(path);

  if (settings && !options.deferred && options.method && options.method !== 'GET' && response.ok) {
    await fetch(`${API}/clubs/${settings[1]}/settings/changes/apply-now`, {
      method: 'POST',
      headers: {
        ...(options.cookie ? { Cookie: options.cookie } : {}),
        ...options.headers,
      },
    });
  }

  return { status: response.status, body, setCookie: response.headers.getSetCookie() };
}

/** Правки, которые ждут полуночи: настройки клуба, залы, столы. */
const SETTINGS_PATH = /^\/clubs\/([^/?]+)\/(?:settings|halls(?:\/[^/?]+)?|tables(?:\/[^/?]+)?)$/;

/** Мобильный клиент: токен приезжает в теле. */
const post = (path, json) => call(path, { method: 'POST', json, headers: MOBILE });

/** Браузерный клиент: без заголовка транспорта, с ручной передачей куки. */
const browser = (path, json, cookie) =>
  call(path, { method: 'POST', json, cookie });

/** Разбор Set-Cookie: значение и список атрибутов. */
function cookieFrom(setCookie, name) {
  const raw = (setCookie ?? []).find((item) => item.startsWith(`${name}=`));

  if (!raw) return null;

  const [pair, ...attrs] = raw.split(';').map((part) => part.trim());

  return {
    value: pair.slice(name.length + 1),
    attrs,
    header: `${name}=${pair.slice(name.length + 1)}`,
    has: (attr) => attrs.some((item) => item.toLowerCase() === attr.toLowerCase()),
    get: (key) => {
      const found = attrs.find((item) => item.toLowerCase().startsWith(`${key.toLowerCase()}=`));
      return found ? found.slice(key.length + 1) : null;
    },
  };
}

const REFRESH_COOKIE = 'yenisey_refresh';

/**
 * Местное время клуба -> мгновение ISO-8601, подбором смещения.
 *
 * Та же арифметика, что в `instantAt` на сервере: сетка доступности отдаётся
 * в минутах от местной полуночи, а бронь заводится мгновением.
 */
function instantAt(date, minute, timezone) {
  const target = Date.parse(`${date}T00:00:00Z`) + minute * 60_000;
  let instant = new Date(target);

  for (let pass = 0; pass < 2; pass += 1) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(instant);

    const value = (type) => parts.find((part) => part.type === type)?.value ?? '';
    const actual =
      Date.parse(`${value('year')}-${value('month')}-${value('day')}T00:00:00Z`) +
      (Number(value('hour')) * 60 + Number(value('minute'))) * 60_000;

    if (actual === target) break;

    instant = new Date(instant.getTime() - (actual - target));
  }

  return instant.toISOString();
}

/** Дата через `offset` суток от сегодняшней по времени клуба. */
function dateIn(timezone, offset, now = new Date()) {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);

  return new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

/**
 * Полный набор полей регистрации; отдельные поля перекрываются точечно.
 *
 * tenantSlug остаётся: аккаунт заводится на платформе, но человек, пришедший
 * со страницы клуба, сразу становится его клиентом — именно этот путь и
 * проверяется ниже.
 */
const registration = (overrides = {}) => ({
  tenantSlug: 'yenisey',
  email: `probe-${RUN}-${Math.random().toString(36).slice(2, 8)}@example.com`,
  password: PASSWORD,
  lastName: 'Иванов',
  firstName: 'Пётр',
  middleName: 'Сергеевич',
  phone: '+79991234567',
  birthDate: '2001-05-17',
  gender: 'MALE',
  consent: true,
  ...overrides,
});

async function main() {
  console.log('=== 1. Регистрация нового клиента');
  const first = registration();
  let r = await post('/auth/register', first);
  check('регистрация', 201, r.status);

  const access = r.body?.accessToken ?? '';
  const refresh = r.body?.refreshToken ?? '';
  assert(
    `ФИО собрано как «Иванов Пётр Сергеевич» (получено «${r.body?.user?.fullName}»)`,
    r.body?.user?.fullName === 'Иванов Пётр Сергеевич',
  );
  // Роли в профиле больше нет: она у пары «человек + клуб».
  assert('в профиле нет роли и клуба — аккаунт платформенный',
    !('role' in (r.body?.user ?? {})) && !('tenantId' in (r.body?.user ?? {})));
  assert('регистрация со страницы клуба сразу дала роль CLIENT в нём',
    r.body?.user?.memberships?.some((m) => m.slug === 'yenisey' && m.roles?.includes('CLIENT')) === true);
  assert('момент согласия на обработку данных записан при регистрации',
    typeof r.body?.user?.consentAt === 'string' && Date.now() - Date.parse(r.body.user.consentAt) < 60_000);

  console.log('=== 1а. Без согласия на обработку персональных данных учётки нет');
  // Галочку формы можно обойти запросом напрямую — держит сервер (152-ФЗ).
  r = await post('/auth/register', registration({ consent: undefined }));
  check('регистрация без согласия отклонена', 400, r.status);
  r = await post('/auth/register', registration({ consent: false }));
  check('регистрация с «не согласен» отклонена', 400, r.status);
  r = await post('/auth/register', registration({ consent: 'да' }));
  check('согласие — только true, не строка', 400, r.status);

  console.log('=== 2. Повторная регистрация того же адреса');
  r = await post('/auth/register', registration({ email: first.email }));
  check('занятый email отклонён', 409, r.status);
  const takenMessage = r.body?.message;

  console.log('=== 3. Регистрация в несуществующий клуб');
  r = await post('/auth/register', registration({ tenantSlug: 'net-takogo-kluba' }));
  check('чужой клуб отклонён', 409, r.status);
  assert('текст ошибки не отличает чужой клуб от занятой почты', r.body?.message === takenMessage);

  console.log('=== 4. Попытка выдать себе роль владельца через лишнее поле');
  r = await post('/auth/register', registration({ role: 'OWNER' }));
  check('лишнее поле role отрезано', 400, r.status);

  console.log('=== 5. Проверка ФИО');
  r = await post('/auth/register', registration({ middleName: undefined }));
  check('без отчества отклонено', 400, r.status);
  r = await post('/auth/register', registration({ lastName: 'Иванов1' }));
  check('цифры в фамилии отклонены', 400, r.status);
  r = await post('/auth/register', registration({ lastName: '  Салтыков  Щедрин  ' }));
  check('лишние пробелы в фамилии схлопнуты', 201, r.status);
  assert(
    `двойной пробел не доехал до базы (получено «${r.body?.user?.fullName}»)`,
    r.body?.user?.fullName === 'Салтыков Щедрин Пётр Сергеевич',
  );

  console.log('=== 5б. Проверка даты рождения');
  r = await post('/auth/register', registration({ birthDate: undefined }));
  check('без даты рождения отклонено', 400, r.status);
  // Пол обязателен: по нему рисуется заглушка аватара (решение от 25.09.2026).
  r = await post('/auth/register', registration({ gender: undefined }));
  check('регистрация без пола отклонена', 400, r.status);
  r = await post('/auth/register', registration({ gender: 'OTHER' }));
  check('пол вне списка отклонён', 400, r.status);

  r = await post('/auth/register', registration({ birthDate: '17.05.2001' }));
  check('дата не в том формате отклонена', 400, r.status);
  r = await post('/auth/register', registration({ birthDate: '2099-01-01' }));
  check('дата в будущем отклонена', 409, r.status);
  r = await post('/auth/register', registration({ birthDate: '2001-02-31' }));
  check('несуществующая дата отклонена', 409, r.status);

  console.log('=== 6. Проверка телефона');
  r = await post('/auth/register', registration({ phone: '88005553535' }));
  check('телефон без +7 отклонён', 400, r.status);
  r = await post('/auth/register', registration({ phone: '+7999123456' }));
  check('неполный номер отклонён', 400, r.status);

  console.log('=== 7. Защищённый маршрут');
  r = await call('/auth/me', { headers: { Authorization: `Bearer ${access}` } });
  check('с токеном', 200, r.status);
  r = await call('/auth/me');
  check('без токена', 401, r.status);
  r = await call('/auth/me', { headers: { Authorization: 'Bearer poddelka.poddelka.poddelka' } });
  check('с подделанным токеном', 401, r.status);
  r = await call('/auth/me', { headers: { Authorization: `Bearer ${refresh}` } });
  check('refresh-токен не принимается как access', 401, r.status);

  console.log('=== 8. Вход');
  r = await post('/auth/login', {
    email: first.email,
    password: PASSWORD,
  });
  check('верный пароль', 200, r.status);
  r = await post('/auth/login', {
    email: first.email,
    password: 'nevernyi-parol-123',
  });
  check('неверный пароль', 401, r.status);
  r = await post('/auth/login', {
    email: `net-takogo-${RUN}@example.com`,
    password: PASSWORD,
  });
  check('несуществующий клиент', 401, r.status);

  console.log('=== 9. Ротация refresh-токена');
  r = await post('/auth/refresh', { refreshToken: refresh });
  check('обмен на новую пару', 200, r.status);
  const rotated = r.body?.refreshToken;
  assert('выдан новый токен, не тот же самый', rotated && rotated !== refresh);

  console.log('=== 10. Повторное использование погашенного токена');
  r = await post('/auth/refresh', { refreshToken: refresh });
  check('старый токен отвергнут', 401, r.status);
  r = await post('/auth/refresh', { refreshToken: rotated });
  check('все сессии погашены после утечки', 401, r.status);

  console.log('=== 11. Выход');
  r = await post('/auth/login', {
    email: first.email,
    password: PASSWORD,
  });
  const forLogout = r.body?.refreshToken;
  r = await post('/auth/logout', { refreshToken: forLogout });
  check('выход', 204, r.status);
  r = await post('/auth/refresh', { refreshToken: forLogout });
  check('погашенный выходом токен не работает', 401, r.status);

  console.log('=== 12. Публичное название клуба');
  r = await call('/clubs/yenisey');
  check('клуб найден без авторизации', 200, r.status);
  assert(
    `отдано официальное название «${r.body?.name}»`,
    typeof r.body?.name === 'string' && r.body.name.length > 0,
  );
  assert(
    'наружу отдана карточка клуба: код, название, черновик, города, оформление, контакты и соцсети, залы, описание, ценности, тренеры и способ оплаты',
    Object.keys(r.body ?? {}).sort().join(',') ===
      'accentColor,city,coaches,description,draft,email,halls,logoFileId,maxUrl,name,otherCities,paymentMode,phone,slug,suspended,values,vkUrl',
  );
  // Карточка в выдаче поиска отвечает до перехода (решение от 12.10.2026).
  {
    const found = (await call('/clubs?query=Енисей')).body?.find?.((club) => club.slug === 'yenisey');
    // «Ближайшее» из карточки снято 17.10.2026 — его там быть не должно.
    assert(
      'в выдаче поиска — стол «от» и часы залов, без ближайшего',
      typeof found?.fromPrice === 'number' && Array.isArray(found?.hours) && !('next' in (found ?? {})),
    );
  }
  assert(
    'часового пояса в карточке клуба больше НЕТ — он свойство зала',
    !('timezone' in (r.body ?? {})),
  );
  assert(
    'ни политики отмены, ни статуса подписки, ни идентификаторов в открытом ответе нет',
    !['noShowChargePercent', 'attendanceAutoNoShowAfterMinutes', 'id'].some((key) => key in (r.body ?? {})),
  );

  // Залы и цены — это и есть ответ на вопросы, с которыми человек приходит на
  // страницу клуба: куда ехать и почём стол. Без авторизации: клуб выбирают
  // до того, как заводят учётку.
  const publicHall = (r.body?.halls ?? [])[0];
  assert('в карточке есть хотя бы один зал', publicHall !== undefined);
  assert(
    'у зала названы место и цена часа',
    typeof publicHall?.name === 'string' && Number.isInteger(publicHall?.tableHourPrice),
  );
  assert(
    'цена с роботом показана только там, где робот есть',
    (r.body?.halls ?? []).every((hall) => hall.robotHourPrice === null || hall.robotHourPrice > 0),
  );
  // Пояс зала с 30.09.2026 в карточке есть: по нему считается «открыто
  // сейчас» в карточке зала. Секретом он не был — открытая сетка брони
  // отдаёт его с залом и раньше. Шага брони в карточке по-прежнему нет.
  assert(
    'шаг брони наружу не уходит, пояс зала — ради «открыто сейчас»',
    (r.body?.halls ?? []).every((hall) => !('bookingStep' in hall) && typeof hall.timezone === 'string'),
  );
  r = await call('/clubs/net-takogo-kluba');
  check('несуществующий клуб', 404, r.status);

  console.log('=== 13. Валидация формы целиком');
  r = await post('/auth/register', {
    email: 'ne-pochta',
    password: '123',
    lastName: 'Я',
    firstName: 'Я',
    middleName: 'Я',
    phone: '12345',
  });
  check('мусор в форме отклонён', 400, r.status);
  console.log(`     нарушений: ${r.body?.message?.length ?? 0}`);

  console.log('=== 14. Транспорт refresh-токена: браузер получает куку, а не тело');
  const cookieUser = registration();
  r = await browser('/auth/register', cookieUser);
  check('регистрация браузерным клиентом', 201, r.status);
  assert('refresh-токен НЕ отдан в теле ответа', r.body?.refreshToken === undefined);
  assert('access-токен в теле остался', typeof r.body?.accessToken === 'string');

  let jar = cookieFrom(r.setCookie, REFRESH_COOKIE);
  assert('выдана кука с refresh-токеном', jar !== null);
  assert('кука httpOnly — скрипт на странице её не прочитает', jar?.has('HttpOnly'));
  assert('SameSite=Lax — чужой сайт не дёрнет /auth/refresh', jar?.get('SameSite') === 'Lax');
  assert('путь куки сужен до ветви авторизации', jar?.get('Path') === '/api/auth');

  console.log('=== 15. Обновление и выход по куке, без тела запроса');
  r = await browser('/auth/refresh', undefined, jar.header);
  check('обмен по куке', 200, r.status);
  const rotatedJar = cookieFrom(r.setCookie, REFRESH_COOKIE);
  assert('выдана новая кука, не та же самая', rotatedJar && rotatedJar.value !== jar.value);
  assert('и здесь тело без refresh-токена', r.body?.refreshToken === undefined);

  r = await browser('/auth/refresh', undefined, jar.header);
  check('старая кука отвергнута (ротация работает)', 401, r.status);

  r = await browser('/auth/refresh', undefined);
  check('без куки и без тела — отказ', 401, r.status);

  // Предъявление погашенной куки выше сочтено утечкой и погасило все сессии,
  // поэтому для проверки выхода нужен свежий вход.
  r = await browser('/auth/login', {
    email: cookieUser.email,
    password: PASSWORD,
  });
  jar = cookieFrom(r.setCookie, REFRESH_COOKIE);
  r = await browser('/auth/logout', undefined, jar.header);
  check('выход по куке', 204, r.status);
  const cleared = cookieFrom(r.setCookie, REFRESH_COOKIE);
  assert('сервер погасил куку в браузере', cleared !== null && cleared.value === '');
  r = await browser('/auth/refresh', undefined, jar.header);
  check('погашенный выходом токен не работает', 401, r.status);

  console.log('=== 16. Ограничение подбора пароля');
  const victim = registration();
  await post('/auth/register', victim);

  const limit = Number(process.env.SMOKE_MAX_FAILED_ATTEMPTS ?? 10);
  let last = null;
  for (let attempt = 0; attempt < limit; attempt += 1) {
    last = await post('/auth/login', {
      email: victim.email,
      password: `nevernyi-parol-${attempt}`,
    });
  }
  check(`попытка №${limit} — ещё 401, лимит не превышен`, 401, last.status);

  r = await post('/auth/login', {
    email: victim.email,
    password: `nevernyi-parol-${limit}`,
  });
  check(`попытка №${limit + 1} — перебор остановлен`, 429, r.status);

  // Ключ окна — почта, поэтому заперта ровно одна учётка.
  r = await post('/auth/login', {
    email: first.email,
    password: PASSWORD,
  });
  check('вход в другую учётку не задет', 200, r.status);

  console.log('=== 17. Профиль клуба: кому закрыт');
  r = await call('/clubs/yenisey/settings');
  check('без токена', 401, r.status);
  r = await call('/clubs/yenisey/settings', { headers: { Authorization: `Bearer ${access}` } });
  check('клиенту закрыто', 403, r.status);
  r = await call('/clubs/yenisey/halls', { headers: { Authorization: `Bearer ${access}` } });
  check('залы клиенту закрыты', 403, r.status);

  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('=== 18-21. Настройки, залы и расписание — ПРОПУЩЕНЫ');
    console.log('     нужна учётка админа: SMOKE_ADMIN_EMAIL и SMOKE_ADMIN_PASSWORD');
    console.log('     завести: pnpm db:create-admin -- --email ... --password ... --name "..."');
  } else {
    console.log('=== 18. Настройки клуба');
    r = await post('/auth/login', {
      email: adminEmail,
      password: adminPassword,
    });
    check('вход администратора', 200, r.status);

    const adminAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
    const asAdmin = (path, options = {}) =>
      call(path, { ...options, headers: { ...adminAuth, ...options.headers } });
    // Логотип правкой настроек не ставится — он загружается файлом. Прочитанные
    // настройки несут logoFileId, и вернуть их как есть значило бы получить 400.
    const patchSettings = ({ logoFileId: _logo, ...json }) =>
      asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json });

    r = await asAdmin('/clubs/yenisey/settings');
    check('настройки прочитаны', 200, r.status);
    const originalSettings = r.body;
    assert(
      'цен в настройках клуба больше нет — они у зала',
      originalSettings !== null && !('tableHourPrice' in originalSettings),
    );
    assert(
      'служебные поля наружу не утекают',
      originalSettings !== null && !('id' in originalSettings) && !('slug' in originalSettings),
    );

    r = await patchSettings({ timezone: 'Asia/Krasnayarsk' });
    check('опечатка в часовом поясе отклонена', 400, r.status);
    r = await patchSettings({
      attendanceReminderAfterMinutes: 120,
      attendanceAutoNoShowAfterMinutes: 60,
    });
    check('неявка раньше напоминания отклонена', 400, r.status);
    r = await patchSettings({ noShowChargePercent: 101 });
    check('процент больше ста отклонён', 400, r.status);
    r = await patchSettings({ tableHourPrice: 40000 });
    check('цена в настройках клуба больше не принимается', 400, r.status);

    // Контакты клуба: их видит посетитель страницы, и телефон уходит в ссылку
    // `tel:` — потому формат тот же, что у телефона человека.
    r = await patchSettings({ phone: '8 (391) 200-00-00' });
    check('телефон клуба в человеческом написании отклонён', 400, r.status);
    r = await patchSettings({ email: 'club.example.ru' });
    check('почта клуба без собаки отклонена', 400, r.status);

    r = await patchSettings({ phone: '+73912000001', email: 'probe@example.ru' });
    check('контакты клуба сохранены', 200, r.status);
    assert('и пришли обратно', r.body?.phone === '+73912000001' && r.body?.email === 'probe@example.ru');

    r = await call('/clubs/yenisey');
    assert('контакты видны на публичной карточке', r.body?.phone === '+73912000001');

    // Пустая строка означает «убрать контакт», а не мусор в поле.
    r = await patchSettings({ phone: '' });
    check('пустой телефон принят как «не указан»', 200, r.status);
    assert('и стал пустым', r.body?.phone === null);

    r = await patchSettings({
      phone: originalSettings?.phone ?? null,
      email: originalSettings?.email ?? null,
    });
    check('контакты клуба возвращены', 200, r.status);

    console.log('=== 19. Залы');
    r = await asAdmin('/clubs/yenisey/halls');
    check('залы прочитаны', 200, r.status);
    const mainHall = r.body?.[0];
    assert('у зала есть цена аренды целым числом копеек', Number.isInteger(mainHall?.tableHourPrice));
    assert('у зала есть шаг бронирования', typeof mainHall?.bookingStep === 'string');

    // Адрес зала — только дом из справочника (решение владельца от
    // 25.09.2026). Код берётся из подсказки, а не зашит: смоук обязан идти и
    // с поддельным справочником, и с настоящей DaData.
    r = await call(`/clubs/yenisey/address-suggestions?${new URLSearchParams({ query: 'Партизана Железняка 25' })}`, {
      headers: { Authorization: `Bearer ${access}` },
    });
    check('клиенту подсказки адреса не положены', 403, r.status);

    r = await asAdmin(`/clubs/yenisey/address-suggestions?${new URLSearchParams({ query: 'Партизана Железняка 25' })}`);
    check('подсказки адреса для администратора', 200, r.status);
    const probeAddress = r.body?.[0] ?? null;
    assert('справочник нашёл дом', typeof probeAddress?.fiasId === 'string' && probeAddress.fiasId.length > 0);

    r = await asAdmin(`/clubs/yenisey/address-suggestions?${new URLSearchParams({ query: 'а' })}`);
    check('подсказки по одной букве не ищутся', 400, r.status);

    const hallName = `Зал проверки ${RUN}`;
    const hallBody = {
      name: hallName,
      timezone: 'Asia/Krasnoyarsk',
      cityId: null,
      bookingStep: 'HOUR_1',
      tableHourPrice: 30000,
      tableExtra30MinPrice: 15000,
      hasRobotOption: false,
      robot30MinPrice: null,
      robot60MinPrice: null,
      robotExtra30MinPrice: null,
    };

    r = await asAdmin('/clubs/yenisey/halls', { method: 'POST', json: hallBody });
    check('зал без адреса не заводится', 400, r.status);

    r = await asAdmin('/clubs/yenisey/halls', {
      method: 'POST',
      json: { ...hallBody, addressFiasId: 'krutyh-klyuchey-777' },
    });
    check('адрес не из справочника отклонён', 400, r.status);

    r = await asAdmin('/clubs/yenisey/halls', {
      method: 'POST',
      json: { ...hallBody, address: 'ул. Крутых Ключей, 777', addressFiasId: probeAddress?.fiasId },
    });
    check('строку адреса форма не присылает', 400, r.status);

    r = await asAdmin('/clubs/yenisey/halls', {
      method: 'POST',
      json: {
        name: hallName,
        timezone: 'Asia/Krasnoyarsk',
        cityId: null,
        addressFiasId: probeAddress?.fiasId,
        bookingStep: 'HOUR_1',
        tableHourPrice: 30000,
        tableExtra30MinPrice: 15000,
        hasRobotOption: false,
        robot30MinPrice: null,
        robot60MinPrice: null,
        robotExtra30MinPrice: null,
      },
    });
    check('зал заведён', 201, r.status);
    const hallId = r.body?.id;
    assert('адрес записан из справочника, а не из формы', r.body?.address === probeAddress?.value);
    assert('код дома сохранён', r.body?.addressFiasId === probeAddress?.fiasId);
    assert('у нового зала свои цены, а не общие клубные', r.body?.tableHourPrice === 30000);

    r = await asAdmin('/clubs/yenisey/halls', {
      method: 'POST',
      json: {
        name: hallName,
        timezone: 'Asia/Krasnoyarsk',
        cityId: null,
        addressFiasId: probeAddress?.fiasId,
        bookingStep: 'MIN_30',
        tableHourPrice: 1,
        tableExtra30MinPrice: 1,
        hasRobotOption: false,
        robot30MinPrice: null,
        robot60MinPrice: null,
        robotExtra30MinPrice: null,
      },
    });
    check('повторное название зала отклонено', 409, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}`, {
      method: 'PATCH',
      json: { hasRobotOption: true },
    });
    check('опция робота без цен отклонена', 400, r.status);
    assert(
      'в тексте перечислено, каких цен не хватает',
      JSON.stringify(r.body?.message ?? '').includes('30 минут'),
    );

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}`, { method: 'PATCH', json: { bookingStep: 'MIN_15' } });
    check('шаг бронирования зала изменён', 200, r.status);

    // Свои телефон и почта зала (решение владельца от 25.09.2026).
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}`, { method: 'PATCH', json: { phone: '8 (391) 200-00-00' } });
    check('телефон зала не в формате +7… отклонён', 400, r.status);
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}`, { method: 'PATCH', json: { email: 'zal.example.ru' } });
    check('почта зала без собаки отклонена', 400, r.status);
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}`, {
      method: 'PATCH',
      json: { phone: '+79990002233', email: 'zal@example.ru' },
    });
    check('телефон и почта зала сохранены', 200, r.status);
    r = await call('/clubs/yenisey');
    const publicProbeHall = (r.body?.halls ?? []).find((hall) => hall.id === hallId);
    assert('контакты зала видны на открытой странице', publicProbeHall?.phone === '+79990002233' && publicProbeHall?.email === 'zal@example.ru');
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}`, { method: 'PATCH', json: { phone: '', email: '' } });
    assert('пустое — «своих контактов нет»', r.body?.phone === null && r.body?.email === null);
    assert('ответ отдал новое значение', r.body?.bookingStep === 'MIN_15');

    // Приоритетный зал — личный выбор сотрудника; прежний возвращается в
    // конце прогона, после удаления пробного зала.
    r = await asAdmin('/clubs/yenisey/me/preferences');
    check('приоритетный зал читается', 200, r.status);
    originalPreferredHall = r.body?.preferredHallId ?? null;

    r = await asAdmin('/clubs/yenisey/me/preferences', { method: 'PUT', json: { preferredHallId: hallId } });
    check('приоритетный зал выбран', 200, r.status);
    assert('выбор сохранился', r.body?.preferredHallId === hallId);

    r = await call('/clubs/sayany');
    const foreignHallId = r.body?.halls?.[0]?.id;
    r = await asAdmin('/clubs/yenisey/me/preferences', { method: 'PUT', json: { preferredHallId: foreignHallId } });
    check('зал чужого клуба приоритетным не ставится', 404, r.status);

    console.log('=== 20. Столы в залах');
    const label = `Стол проверки ${RUN}`;
    r = await asAdmin('/clubs/yenisey/tables', { method: 'POST', json: { hallId, label } });
    check('стол заведён в зале', 201, r.status);
    const tableId = r.body?.id;
    assert('стол знает свой зал', r.body?.hallId === hallId);
    assert('у нового стола нет расписания', r.body?.closureCount === 0);

    r = await asAdmin('/clubs/yenisey/tables', { method: 'POST', json: { hallId, label } });
    check('повторное название в одном зале отклонено', 409, r.status);

    r = await asAdmin('/clubs/yenisey/tables', {
      method: 'POST',
      json: { hallId: mainHall?.id, label },
    });
    check('то же название в СОСЕДНЕМ зале принято', 201, r.status);
    const twinId = r.body?.id;

    r = await asAdmin('/clubs/yenisey/tables', { method: 'POST', json: { hallId: 'chuzhoy-zal', label: 'X' } });
    check('стол в несуществующий зал отклонён', 404, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}`, { method: 'DELETE' });
    check('зал со столами удалить нельзя', 409, r.status);

    console.log('=== 20а. Настройки вступают в силу в полночь');
    // Решение владельца от 26.09.2026: всё со страницы «Настройки», кроме
    // оформления, ждёт ближайших 00:00 по времени зала.
    const deferred = (path, options) => asAdmin(path, { ...options, deferred: true });
    const hallNow = async () => ((await asAdmin('/clubs/yenisey/halls')).body ?? []).find((hall) => hall.id === hallId);
    const changesNow = async () => (await asAdmin('/clubs/yenisey/settings/changes')).body ?? [];
    const priceBefore = (await hallNow())?.tableHourPrice;

    r = await deferred(`/clubs/yenisey/halls/${hallId}`, { method: 'PATCH', json: { tableHourPrice: priceBefore + 10000 } });
    check('правка цены зала принята', 200, r.status);
    assert('ответ — зал таким, каким он станет', r.body?.tableHourPrice === priceBefore + 10000);
    assert('а сейчас цена прежняя', (await hallNow())?.tableHourPrice === priceBefore);
    let changes = await changesNow();
    const priceChange = changes.find((item) => item.status === 'PENDING' && item.targetId === hallId && item.kind === 'HALL_UPDATE');
    assert('правка в списке запланированных', Boolean(priceChange));
    assert('в сводке — что было и что станет', (priceChange?.summary ?? []).some((line) => line.includes('час аренды') && line.includes('→')));
    assert('вступит в силу в 00:00', /в 00:00$/.test(priceChange?.effectiveLabel ?? ''));
    assert('автор назван сокращённо', typeof priceChange?.authorName === 'string' && priceChange.authorName.length > 0);

    r = await deferred(`/clubs/yenisey/halls/${hallId}`, { method: 'PATCH', json: { tableHourPrice: priceBefore } });
    check('та же цена, что сейчас, — принята', 200, r.status);
    assert('и в очередь не встала', (await changesNow()).filter((item) => item.status === 'PENDING').length === changes.filter((item) => item.status === 'PENDING').length);

    r = await asAdmin(`/clubs/yenisey/settings/changes/${priceChange?.id}/cancel`, { method: 'POST' });
    check('правка отменена', 201, r.status);
    assert('отменённая — в истории с отменившим', (r.body ?? []).some((item) => item.id === priceChange?.id && item.status === 'CANCELLED' && item.cancelledByName));
    r = await asAdmin(`/clubs/yenisey/settings/changes/${priceChange?.id}/cancel`, { method: 'POST' });
    check('второй раз не отменить', 409, r.status);
    r = await asAdmin('/clubs/yenisey/settings/changes/net-takoy/cancel', { method: 'POST' });
    check('чужая или несуществующая правка — 404', 404, r.status);
    r = await asAdmin('/clubs/yenisey/settings/changes/apply-now', { method: 'POST' });
    assert('отменённая не применяется', (await hallNow())?.tableHourPrice === priceBefore);

    r = await deferred(`/clubs/yenisey/halls/${hallId}`, { method: 'PATCH', json: { tableHourPrice: priceBefore + 5000 } });
    r = await asAdmin('/clubs/yenisey/settings/changes/apply-now', { method: 'POST' });
    check('очередь применена', 201, r.status);
    assert('применена ровно одна правка', r.body?.applied === 1 && r.body?.failed === 0);
    assert('цена зала изменилась', (await hallNow())?.tableHourPrice === priceBefore + 5000);
    assert('правка — «в силе»', (await changesNow()).some((item) => item.targetId === hallId && item.status === 'APPLIED'));
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}`, { method: 'PATCH', json: { tableHourPrice: priceBefore } });
    assert('цена возвращена', (await hallNow())?.tableHourPrice === priceBefore);

    // Столы: удаление ждёт полуночи, стол до тех пор на месте.
    r = await deferred(`/clubs/yenisey/tables/${tableId}`, { method: 'DELETE' });
    check('удаление стола запланировано', 204, r.status);
    r = await asAdmin('/clubs/yenisey/tables');
    assert('стол пока на месте', (r.body ?? []).some((table) => table.id === tableId));
    r = await deferred(`/clubs/yenisey/tables/${tableId}`, { method: 'DELETE' });
    check('второе удаление того же стола отклонено', 409, r.status);
    r = await deferred('/clubs/yenisey/tables', { method: 'POST', json: { hallId, label: `${label} (будущий)` } });
    check('новый стол запланирован', 201, r.status);
    const futureTableId = r.body?.id;
    r = await deferred('/clubs/yenisey/tables', { method: 'POST', json: { hallId, label: `${label} (будущий)` } });
    check('название будущего стола уже занято', 409, r.status);
    changes = await changesNow();
    const tableDelete = changes.find((item) => item.status === 'PENDING' && item.kind === 'TABLE_DELETE' && item.targetId === tableId);
    const tableCreate = changes.find((item) => item.status === 'PENDING' && item.kind === 'TABLE_CREATE' && item.targetId === futureTableId);
    assert('у будущего стола есть название и зал', tableCreate?.newName === `${label} (будущий)` && tableCreate?.hallId === hallId);
    for (const change of [tableDelete, tableCreate]) {
      r = await asAdmin(`/clubs/yenisey/settings/changes/${change?.id}/cancel`, { method: 'POST' });
      check('правка стола отменена', 201, r.status);
    }
    r = await asAdmin('/clubs/yenisey/tables');
    assert('будущего стола нет, а прежний на месте', !(r.body ?? []).some((table) => table.id === futureTableId) && (r.body ?? []).some((table) => table.id === tableId));

    // Оформление страницы — сразу, без очереди.
    r = await asAdmin('/clubs/yenisey/settings');
    const descriptionBefore = r.body?.description ?? null;
    const pendingBefore = (await changesNow()).filter((item) => item.status === 'PENDING').length;
    r = await deferred('/clubs/yenisey/settings', { method: 'PATCH', json: { description: `Описание проверки ${RUN}` } });
    check('описание клуба сохранено', 200, r.status);
    r = await asAdmin('/clubs/yenisey/settings');
    assert('описание — сразу, без полуночи', r.body?.description === `Описание проверки ${RUN}`);
    assert('и в очередь не встало', (await changesNow()).filter((item) => item.status === 'PENDING').length === pendingBefore);
    await deferred('/clubs/yenisey/settings', { method: 'PATCH', json: { description: descriptionBefore ?? '' } });

    // Правило «неявка позже напоминания» проверяется при сохранении, а не в полночь.
    r = await deferred('/clubs/yenisey/settings', {
      method: 'PATCH',
      json: { attendanceReminderAfterMinutes: 120, attendanceAutoNoShowAfterMinutes: 60 },
    });
    check('неверная правка отклонена сразу, а не в полночь', 400, r.status);

    console.log('=== 21. Шаблон недели');
    const coaches = (await asAdmin('/clubs/yenisey/coaches')).body ?? [];
    const coachId = coaches[0]?.id ?? null;

    if (!coachId) {
      console.log('     тренеров в клубе нет — проверки тренировок пропущены');
      console.log('     завести: pnpm db:create-admin -- --role COACH --email ... --name "..."');
    }

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`);
    check('шаблон прочитан', 200, r.status);
    assert('у нового зала шаблон пуст', Array.isArray(r.body) && r.body.length === 0);

    const window = (extra) => ({
      tableId,
      weekday: 2,
      startMinute: 900,
      endMinute: 1140,
      purpose: 'RENT',
      coachId: null,
      trainingTypeId: null,
      tournamentId: null,
      tournamentTypeId: null,
      ...extra,
    });

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: { rules: [window(), window({ startMinute: 1140, endMinute: 1200 })] },
    });
    check('шаблон сохранён', 200, r.status);
    assert('окна встык приняты — стык пересечением не считается', r.body?.length === 2);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: { rules: [window(), window({ startMinute: 1080, endMinute: 1200 })] },
    });
    check('наложение окон отклонено', 400, r.status);
    assert(
      'в тексте названы конфликтующие часы',
      JSON.stringify(r.body?.message ?? '').includes('15:00'),
    );

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: { rules: [window({ weekday: 0 })] },
    });
    check('нулевой день недели отклонён', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: { rules: [window({ endMinute: 1441 })] },
    });
    check('конец за пределами суток отклонён', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: { rules: [window({ purpose: 'TRAINING' })] },
    });
    check('тренировка без тренера отклонена', 400, r.status);
    assert(
      'сказано, почему тренер нужен',
      JSON.stringify(r.body?.message ?? '').includes('статистику'),
    );

    console.log('=== 21а. Справочники занятий и турниров');
    const trainingName = `Проверочная тренировка ${RUN}`;
    r = await asAdmin('/clubs/yenisey/training-types', {
      method: 'POST',
      json: { name: trainingName, price: 70000 },
    });
    check('тип тренировки заведён', 201, r.status);
    const trainingTypeId = r.body?.id;
    assert('цена целым числом копеек', r.body?.price === 70000);

    r = await asAdmin('/clubs/yenisey/training-types', {
      method: 'POST',
      json: { name: trainingName, price: 1 },
    });
    check('повторное название типа отклонено', 409, r.status);

    r = await asAdmin('/clubs/yenisey/training-types', { method: 'POST', json: { name: '  ', price: 1 } });
    check('пустое название отклонено', 400, r.status);

    r = await asAdmin('/clubs/yenisey/training-types', {
      method: 'POST',
      json: { name: `Дробная ${RUN}`, price: 700.5 },
    });
    check('дробная цена отклонена', 400, r.status);

    const tournamentTypeName = `Проверочный турнир ${RUN}`;
    r = await asAdmin('/clubs/yenisey/tournament-types', {
      method: 'POST',
      json: { name: tournamentTypeName, ratingLabel: '100', price: 50000 },
    });
    check('тип турнира заведён', 201, r.status);
    const tournamentTypeId = r.body?.id;
    assert('ограничение по рейтингу сохранено как справочная строка', r.body?.ratingLabel === '100');

    r = await asAdmin('/clubs/yenisey/tournaments', {
      method: 'POST',
      json: {
        tournamentTypeId,
        startsAt: `${CUP_DAY}T04:00:00.000Z`,
        endsAt: `${CUP_DAY}T08:00:00.000Z`,
      },
    });
    check('турнир заведён', 201, r.status);
    assert('окончание турнира сохранено', r.body?.endsAt === `${CUP_DAY}T08:00:00.000Z`);
    const tournamentId = r.body?.id;
    assert('название типа приехало вместе с турниром', r.body?.typeName === tournamentTypeName);

    r = await asAdmin('/clubs/yenisey/tournaments', {
      method: 'POST',
      json: {
        tournamentTypeId,
        startsAt: `${CUP_DAY}T04:00:00.000Z`,
        endsAt: `${CUP_DAY}T04:00:00.000Z`,
      },
    });
    check('турнир, кончающийся в момент начала, отклонён', 400, r.status);

    r = await asAdmin('/clubs/yenisey/tournaments', {
      method: 'POST',
      json: { tournamentTypeId, startsAt: `${CUP_DAY}T04:00:00.000Z` },
    });
    check('турнир без окончания отклонён', 400, r.status);

    r = await asAdmin('/clubs/yenisey/tournaments', {
      method: 'POST',
      json: {
        tournamentTypeId: 'chuzhoy-tip',
        startsAt: `${CUP_DAY}T04:00:00.000Z`,
        endsAt: `${CUP_DAY}T08:00:00.000Z`,
      },
    });
    check('турнир по несуществующему типу отклонён', 404, r.status);

    r = await asAdmin(`/clubs/yenisey/tournament-types/${tournamentTypeId}`, { method: 'DELETE' });
    check('тип с заведёнными турнирами удалить нельзя', 409, r.status);

    // Кто может записаться (решения владельца от 20.10.2026): возраст и пол у
    // вида проверяет сервер — и самозапись, и запись клубом по звонку.
    // Рейтинг — справка с системой. Пробный — 25-летний мужчина из прогона.
    {
      const typePath = `/clubs/yenisey/tournament-types/${tournamentTypeId}`;
      const typeBody = { name: tournamentTypeName, ratingLabel: '100', price: 50000 };

      r = await asAdmin(typePath, { method: 'PATCH', json: { ...typeBody, minAge: 14, maxAge: 10 } });
      check('возраст «от» больше «до» отклонён', 400, r.status);

      r = await asAdmin(typePath, { method: 'PATCH', json: { ...typeBody, ratingSystem: 'FNTR', gender: 'FEMALE' } });
      check('вид турнира только для женщин', 200, r.status);
      assert('ограничения и система рейтинга сохранены', r.body?.restrictions?.gender === 'FEMALE' && r.body?.ratingSystem === 'FNTR');

      r = await asAdmin(typePath, { method: 'PATCH', json: { ...typeBody, ratingLabel: null } });
      assert('без планки система рейтинга снята', r.status === 200 && r.body?.ratingSystem === null);

      r = await post('/auth/register', registration({ lastName: 'Ограничений', birthDate: '2001-05-17', gender: 'MALE' }));
      check('пробный мужчина 25 лет', 201, r.status);
      const manId = r.body?.user?.id ?? '';
      const manAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
      const asMan = (path, options = {}) => call(path, { ...options, headers: { ...manAuth, ...options.headers } });
      const signUp = `/clubs/yenisey/tournaments/${tournamentId}/registration`;

      r = await asMan(signUp, { method: 'POST' });
      check('мужчину на женский турнир не записывает', 403, r.status);
      assert('сказано, что только для женщин', JSON.stringify(r.body?.message ?? '').includes('только для женщин'));

      r = await asAdmin('/clubs/yenisey/desk/event-entries', {
        method: 'POST',
        json: { kind: 'TOURNAMENT', eventId: tournamentId, clientId: manId },
      });
      check('и клуб по звонку не записывает', 403, r.status);

      r = await asAdmin(typePath, { method: 'PATCH', json: { ...typeBody, gender: null, minAge: 7, maxAge: 13 } });
      check('вид турнира 7–13 лет', 200, r.status);

      r = await call(`/clubs/yenisey/events/tournament/${tournamentId}`);
      assert('окно мероприятия отдаёт «для кого»', r.body?.restrictions?.minAge === 7 && r.body?.restrictions?.maxAge === 13);

      r = await asMan(signUp, { method: 'POST' });
      check('25-летнего на детский турнир не записывает', 403, r.status);
      assert('сказан возраст на день турнира', JSON.stringify(r.body?.message ?? '').includes('25 лет'));

      // Записи без ограничений здесь нет намеренно: даже отменённая строка
      // не даст ниже убрать этот турнир вместе с днём, а сама запись
      // проверяется в разделе мероприятий.
      r = await asAdmin(typePath, { method: 'PATCH', json: { ...typeBody, minAge: null, maxAge: null } });
      assert('ограничения сняты', r.status === 200 && r.body?.restrictions?.minAge === null);
    }

    if (coachId) {
      r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
        method: 'PUT',
        json: { rules: [window({ purpose: 'TRAINING', coachId })] },
      });
      check('тренировка без типа отклонена', 400, r.status);
      assert(
        'сказано, что нужен тип',
        JSON.stringify(r.body?.message ?? '').includes('выберите тип'),
      );

      r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
        method: 'PUT',
        json: { rules: [window({ purpose: 'TRAINING', coachId, trainingTypeId })] },
      });
      check('тренировка с тренером и типом принята', 200, r.status);
      assert('тренер сохранён', r.body?.[0]?.coachId === coachId);
      assert('тип сохранён', r.body?.[0]?.trainingTypeId === trainingTypeId);

      // В шаблоне недели турнир записывается ТИПОМ: у конкретного проведения
      // есть дата, а шаблон повторяется.
      r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
        method: 'PUT',
        json: { rules: [window({ purpose: 'TOURNAMENT', tournamentId })] },
      });
      check('конкретное проведение в шаблон не принимается', 400, r.status);

      r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
        method: 'PUT',
        json: { rules: [window({ purpose: 'TOURNAMENT', tournamentTypeId })] },
      });
      check('турнир типом в шаблоне принят', 200, r.status);
      assert('тип турнира сохранён', r.body?.[0]?.tournamentTypeId === tournamentTypeId);

      r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
        method: 'PUT',
        json: { rules: [window({ purpose: 'TOURNAMENT' })] },
      });
      check('турнир в шаблоне без типа отклонён', 400, r.status);

      r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
        method: 'PUT',
        json: { rules: [window({ purpose: 'TOURNAMENT', tournamentTypeId: 'chuzhoy-tip' })] },
      });
      check('неизвестный тип турнира отклонён', 400, r.status);

      r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
        method: 'PUT',
        json: { rules: [window({ purpose: 'RENT', coachId })] },
      });
      check('тренер у аренды отклонён', 400, r.status);
    }

    console.log('=== 21д. Турнир в расписании дня');
    const cupDate = CUP_DAY;
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${cupDate}`, {
      method: 'PUT',
      json: {
        closures: [
          {
            tableId,
            startMinute: 600,
            endMinute: 720,
            purpose: 'TOURNAMENT',
            coachId: null,
                  trainingTypeId: null,
            tournamentId,
          },
        ],
      },
    });
    check('турнир поставлен в сетку дня', 200, r.status);
    assert('турнир сохранён у окна', r.body?.closures?.[0]?.tournamentId === tournamentId);

    r = await asAdmin('/clubs/yenisey/tournaments');
    const placed = (r.body ?? []).find((item) => item.id === tournamentId);
    assert('турнир знает, что стоит в сетке', placed?.placedCount === 1);

    r = await asAdmin(`/clubs/yenisey/tournaments/${tournamentId}`, { method: 'DELETE' });
    check('турнир из сетки удалить нельзя', 409, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${cupDate}`, {
      method: 'PUT',
      json: {
        closures: [
          {
            tableId,
            startMinute: 600,
            endMinute: 720,
            purpose: 'TOURNAMENT',
            coachId: null,
                  trainingTypeId: null,
            tournamentId: null,
          },
        ],
      },
    });
    check('турнир без указания какой — отклонён', 400, r.status);

    console.log('=== 21б. У окна расписания клиента нет');
    // Клиент у окна был ловушкой: окно не несёт ни цены, ни статуса, ни
    // отмены, а человек, которого администратор вписал кистью «Аренда»,
    // считал себя записанным и не видел записи в кабинете. Время, занятое
    // человеком, — это бронь.
    const clients = (await asAdmin('/clubs/yenisey/people?role=CLIENT&limit=1')).body?.items ?? [];
    const clientId = clients[0]?.id ?? null;

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: { rules: [window({ purpose: 'RENT' })] },
    });
    check('аренда без клиента принята', 200, r.status);
    assert('клиента в ответе нет вовсе', !('clientId' in (r.body?.[0] ?? {})));

    if (clientId) {
      r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
        method: 'PUT',
        json: { rules: [window({ purpose: 'RENT', clientId })] },
      });
      check('клиент у окна отклонён как лишнее поле', 400, r.status);
    }

    // Поле, не присланное вовсе, — это undefined, а не null: проверки не
    // должны принимать его за заполненное.
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: {
        rules: [
          { tableId, weekday: 2, startMinute: 900, endMinute: 1140, purpose: 'OTHER' },
        ],
      },
    });
    check('окно без полей тренера принято', 200, r.status);

    console.log('=== 21в. Состав клуба');
    r = await call('/clubs/yenisey/people', { headers: { Authorization: `Bearer ${access}` } });
    check('состав клуба клиенту закрыт', 403, r.status);

    r = await asAdmin('/clubs/yenisey/people?limit=5');
    check('состав прочитан', 200, r.status);
    assert('пришли и список, и общее число', Array.isArray(r.body?.items) && typeof r.body?.total === 'number');
    assert('страница не длиннее запрошенного', (r.body?.items?.length ?? 0) <= 5);

    r = await asAdmin('/clubs/yenisey/people?role=COACH');
    check('фильтр по роли', 200, r.status);
    assert(
      'в выборке только тренеры',
      Array.isArray(r.body?.items) && r.body.items.every((p) => p.roles?.includes('COACH')),
    );

    r = await asAdmin('/clubs/yenisey/people?role=NEIZVESTNAYA');
    check('неизвестная роль отклонена', 400, r.status);

    r = await asAdmin('/clubs/yenisey/people?limit=999');
    check('запрос всего списка разом отклонён', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/people?search=${encodeURIComponent(first.email)}`);
    check('поиск по почте', 200, r.status);
    assert('нашёлся ровно один', r.body?.total === 1);

    const probe = r.body?.items?.[0];
    assert('телефон и дата рождения пришли', Boolean(probe?.phone) && Boolean(probe?.birthDate));

    console.log('=== 21г. Смена роли');
    r = await asAdmin(`/clubs/yenisey/people/${probe.id}/roles`, { method: 'PUT', json: { roles: ['COACH'] } });
    check('клиент повышен до тренера', 200, r.status);
    assert('роль изменилась', JSON.stringify(r.body?.roles) === JSON.stringify(['COACH']));

    r = await asAdmin('/clubs/yenisey/coaches');
    assert(
      'и он появился в списке тренеров — значит, профиль тренера заведён',
      Array.isArray(r.body) && r.body.some((coach) => coach.id === probe.id),
    );

    r = await asAdmin(`/clubs/yenisey/people/${probe.id}/roles`, { method: 'PUT', json: { roles: ['CLIENT'] } });
    check('и разжалован обратно', 200, r.status);

    r = await asAdmin(`/clubs/yenisey/people/${probe.id}/roles`, { method: 'PUT', json: { roles: ['CLIENT'] } });
    check('повтор той же роли отклонён', 409, r.status);

    r = await asAdmin(`/clubs/yenisey/people/${probe.id}/roles`, { method: 'PUT', json: { roles: ['KTO-TO'] } });
    check('неизвестная роль отклонена', 400, r.status);

    // Себе роль менять нельзя: единственный владелец, разжаловавший себя,
    // запер бы клуб — вернуть роль было бы уже некому.
    const me = (await asAdmin('/auth/me')).body;
    r = await asAdmin(`/clubs/yenisey/people/${me?.id}/roles`, { method: 'PUT', json: { roles: ['CLIENT'] } });
    check('свою роль изменить нельзя', 409, r.status);

    // Несколько ролей сразу (решение владельца от 26.09.2026).
    r = await asAdmin(`/clubs/yenisey/people/${probe.id}/roles`, { method: 'PUT', json: { roles: ['COACH', 'ADMIN'] } });
    check('администратор и тренер сразу', 200, r.status);
    assert('роли по старшинству', JSON.stringify(r.body?.roles) === JSON.stringify(['ADMIN', 'COACH']));
    r = await asAdmin('/clubs/yenisey/coaches');
    assert('администратор-тренер — в списке тренеров', (r.body ?? []).some((coach) => coach.id === probe.id));

    r = await asAdmin(`/clubs/yenisey/people/${probe.id}/roles`, { method: 'PUT', json: { roles: ['CLIENT', 'ADMIN'] } });
    check('«клиент и администратор» сводится к администратору', 200, r.status);
    assert('клиента среди ролей сотрудника нет', JSON.stringify(r.body?.roles) === JSON.stringify(['ADMIN']));

    // Учётка смоука — руководитель клуба (в CI её так и заводят): иначе
    // сценарии смены упёрлись бы в «сегодня вы не работаете», а назначение
    // управляющего и смен осталось бы без проверки.
    const iAmOwner = (me?.memberships ?? []).some((m) => m.slug === 'yenisey' && m.roles?.includes('OWNER'));
    assert('учётка смоука — руководитель клуба (роль OWNER)', iAmOwner);

    r = await asAdmin(`/clubs/yenisey/people/${probe.id}/roles`, { method: 'PUT', json: { roles: ['MANAGER', 'ADMIN'] } });
    check('руководитель назначает управляющего', 200, r.status);
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/manager`, { method: 'PUT', json: { managerId: probe.id } });
    check('управляющий поставлен на зал', 200, r.status);
    assert('у зала — управляющий', r.body?.managerId === probe.id);

    r = await asAdmin(`/clubs/yenisey/people/${probe.id}/roles`, { method: 'PUT', json: { roles: ['ADMIN'] } });
    check('роль управляющего снята', 200, r.status);
    r = await asAdmin('/clubs/yenisey/halls');
    assert('вместе с ролью снят и зал', (r.body ?? []).find((hall) => hall.id === hallId)?.managerId === null);
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/manager`, { method: 'PUT', json: { managerId: probe.id } });
    check('управляющим зала — только человек с этой ролью', 400, r.status);

    // --- Пробный администратор: что ему нельзя и смены (решение от 26.09.2026).
    r = await post('/auth/login', { email: probe.email, password: PASSWORD });
    const probeToken = r.body?.accessToken ?? '';
    const asStaffProbe = (path, options = {}) =>
      call(path, { ...options, headers: { Authorization: `Bearer ${probeToken}`, ...(options.headers ?? {}) } });

    r = await asStaffProbe(`/clubs/yenisey/people/${me?.id}/roles`, { method: 'PUT', json: { roles: ['OWNER', 'MANAGER'] } });
    check('администратор руководство не назначает', 409, r.status);
    r = await asStaffProbe(`/clubs/yenisey/halls/${hallId}/manager`, { method: 'PUT', json: { managerId: null } });
    check('управляющего на зал ставит только руководитель', 403, r.status);
    r = await asStaffProbe('/clubs/yenisey/staff-schedule/halls');
    check('«Расписание персонала» администратору закрыто', 403, r.status);

    const today = dateIn('Asia/Krasnoyarsk', 0);
    r = await asStaffProbe(`/clubs/yenisey/desk/halls/${hallId}/days/${today}`);
    check('без смены «Смена» закрыта', 403, r.status);
    assert('и сказано почему', JSON.stringify(r.body?.message ?? '').includes('не работаете'));
    r = await asStaffProbe(`/clubs/yenisey/desk-access?${new URLSearchParams({ hallId })}`);
    assert('доступ к смене — «нет»', r.body?.allowed === false);

    r = await asAdmin('/clubs/yenisey/staff-schedule/halls');
    check('руководитель видит залы расписания персонала', 200, r.status);
    assert('и может планировать любой', (r.body ?? []).every((hall) => hall.canPlan === true));

    r = await post('/auth/register', registration({ lastName: 'Клиентов', firstName: 'Несмена' }));
    const bystanderId = r.body?.user?.id;
    r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}/${today}`, { method: 'PUT', json: { adminIds: [bystanderId] } });
    check('на смену ставится только администратор', 400, r.status);
    r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}/${dateIn('Asia/Krasnoyarsk', -1)}`, { method: 'PUT', json: { adminIds: [] } });
    check('на прошедший день смену не назначить', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}/${today}`, { method: 'PUT', json: { adminIds: [probe.id] } });
    check('администратор назначен на смену сегодня', 200, r.status);
    assert('смена видна в расписании', (r.body?.days ?? []).some((day) => day.date === today && day.adminIds.includes(probe.id)));

    r = await asStaffProbe(`/clubs/yenisey/desk/halls/${hallId}/days/${today}`);
    check('в день смены «Смена» открыта', 200, r.status);
    r = await asStaffProbe(`/clubs/yenisey/desk/halls/${mainHall?.id}/days/${today}`);
    check('в чужом зале — нет', 403, r.status);
    assert('и сказано, что смена в другом зале', JSON.stringify(r.body?.message ?? '').includes('другом зале'));
    r = await asStaffProbe(`/clubs/yenisey/desk-access?${new URLSearchParams({ hallId })}`);
    assert('на смене — названо, кто работает', r.body?.allowed === true && (r.body?.onShift ?? []).length === 1);

    r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}/${today}`, { method: 'PUT', json: { adminIds: [] } });
    check('смена снята', 200, r.status);
    r = await asStaffProbe(`/clubs/yenisey/desk/halls/${hallId}/days/${today}`);
    check('снятому — снова закрыто', 403, r.status);

    // --- Шаблон недели (решение от 10.10.2026): день без ручного назначения —
    // по шаблону, ручной день (даже пустой) его перекрывает.
    const weekday = ((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
    const templatePath = `/clubs/yenisey/staff-schedule/${hallId}/template/${weekday}`;

    r = await asAdmin(templatePath, { method: 'PUT', json: { adminIds: [probe.id] } });
    check('администратор поставлен в шаблон недели', 200, r.status);
    assert('шаблон дня недели — с ним', (r.body?.template ?? []).find((row) => row.weekday === weekday)?.adminIds?.includes(probe.id) === true);
    const manualToday = (r.body?.days ?? []).find((day) => day.date === today);
    assert('сегодня — ручной пустой день, шаблон его не трогает', manualToday?.source === 'DAY' && manualToday?.adminIds?.length === 0);
    r = await asStaffProbe(`/clubs/yenisey/desk/halls/${hallId}/days/${today}`);
    check('ручной «никого» перекрывает шаблон', 403, r.status);

    r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}/${today}`, { method: 'DELETE' });
    check('день возвращён к шаблону', 200, r.status);
    const templateToday = (r.body?.days ?? []).find((day) => day.date === today);
    assert('теперь сегодня — по шаблону, с ним', templateToday?.source === 'TEMPLATE' && templateToday?.adminIds?.includes(probe.id));
    r = await asStaffProbe(`/clubs/yenisey/desk/halls/${hallId}/days/${today}`);
    check('по шаблону «Смена» открыта', 200, r.status);
    r = await asStaffProbe(`/clubs/yenisey/desk-access?${new URLSearchParams({ hallId })}`);
    assert('и он назван среди работающих сегодня', r.body?.allowed === true && (r.body?.onShift ?? []).length === 1);

    r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}/template/8`, { method: 'PUT', json: { adminIds: [] } });
    check('восьмого дня недели нет', 400, r.status);
    r = await asAdmin(templatePath, { method: 'PUT', json: { adminIds: [bystanderId] } });
    check('в шаблон — только администратор', 400, r.status);

    // Сегодня снова «никого» вручную — дальше сценарии ждут закрытую смену.
    r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}/${today}`, { method: 'PUT', json: { adminIds: [] } });
    check('сегодня снова назначено вручную: никого', 200, r.status);

    // --- Запись сотрудника на мероприятие: администратору в день смены — нет.
    r = await call('/clubs/yenisey/events');
    const joinable = (r.body ?? []).find(
      (event) => new Date(event.startsAt).getTime() > Date.now() + 3_600_000 && event.freeSeats !== 0,
    );

    if (!joinable) {
      console.log('  ПРОПУЩЕНО: в расписании клуба нет будущего мероприятия со свободными местами');
    } else {
      const eventDay = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Krasnoyarsk',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(joinable.startsAt));
      const joinPath =
        joinable.kind === 'TRAINING'
          ? `/clubs/yenisey/trainings/${joinable.id}/booking`
          : `/clubs/yenisey/tournaments/${joinable.id}/registration`;

      r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}/${eventDay}`, { method: 'PUT', json: { adminIds: [probe.id] } });
      check('смена на день мероприятия назначена', 200, r.status);
      r = await asStaffProbe(joinPath, { method: 'POST' });
      check('администратор в день своей смены на мероприятие не записывается', 403, r.status);
      assert('и сказано почему', JSON.stringify(r.body?.message ?? '').includes('смена'));

      r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}/${eventDay}`, { method: 'PUT', json: { adminIds: [] } });
      r = await asStaffProbe(joinPath, { method: 'POST' });
      check('без смены администратор записывается как все', 201, r.status);
      r = await asStaffProbe(joinPath, { method: 'DELETE' });
      check('и отменяет запись', 200, r.status);
    }

    r = await asAdmin(`/clubs/yenisey/people/${probe.id}/roles`, { method: 'PUT', json: { roles: ['CLIENT'] } });
    check('роли сняты — снова клиент', 200, r.status);
    r = await asAdmin(`/clubs/yenisey/staff-schedule/${hallId}`);
    assert(
      'снятый администратор ушёл и из шаблона недели',
      (r.body?.template ?? []).every((row) => !(row.adminIds ?? []).includes(probe.id)),
    );

    // Стол СОСЕДНЕГО зала в расписание этого зала попасть не должен: составной
    // внешний ключ проверяет клуб, но не зал.
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: { rules: [window({ tableId: twinId })] },
    });
    check('чужой стол в расписании зала отклонён', 400, r.status);

    console.log('=== 22. Расписание на дату');
    const date = '2026-09-12';
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${date}`);
    check('день прочитан', 200, r.status);
    assert('неправленый день помечен как неправленый', r.body?.customised === false);
    assert('и окон у него нет', Array.isArray(r.body?.closures) && r.body.closures.length === 0);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${date}`, {
      method: 'PUT',
      json: {
        closures: [
          { tableId, startMinute: 600, endMinute: 660, purpose: 'ROBOT', coachId: null },
        ],
      },
    });
    check('день сохранён', 200, r.status);
    assert('день отмечен как правленый', r.body?.customised === true);
    assert('назначение сохранено', r.body?.closures?.[0]?.purpose === 'ROBOT');

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days`);
    check('список правленых дат прочитан', 200, r.status);
    assert('дата в списке', Array.isArray(r.body) && r.body.includes(date));

    // Пустое расписание правленого дня — осмысленное состояние: «в этот день
    // ничего не занято», а не «вернуть шаблон».
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${date}`, {
      method: 'PUT',
      json: { closures: [] },
    });
    check('пустой день сохранён', 200, r.status);
    assert('и он всё ещё правленый, а не сброшенный', r.body?.customised === true);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${date}`, {
      method: 'PUT',
      json: {
        closures: [
          { tableId, startMinute: 600, endMinute: 720, purpose: 'RENT', coachId: null },
          { tableId, startMinute: 660, endMinute: 780, purpose: 'RENT', coachId: null },
        ],
      },
    });
    check('наложение окон в дне отклонено', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${date}`, { method: 'DELETE' });
    check('день возвращён к шаблону', 200, r.status);
    assert('признак правки снят', r.body?.customised === false);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/2026-13-45`, { method: 'DELETE' });
    check('несуществующая дата отклонена', 400, r.status);

    console.log('=== 22о. Отвязка дня от шаблона и уборка ничьих мероприятий');
    // Шаблон зала на время сценария подменяется и потом возвращается как был:
    // от него зависят проверки ниже.
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`);
    const templateBefore = (r.body ?? []).map(({ id: _id, ...rule }) => rule);

    // Вторник — как weekday: 2 у окон window().
    const detachDate = DETACH_DAY;
    assert('дата отвязки — вторник', new Date(`${detachDate}T00:00:00Z`).getUTCDay() === 2);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: {
        rules: [
          window({ startMinute: 600, endMinute: 660 }),
          window({ startMinute: 720, endMinute: 840, purpose: 'TOURNAMENT', tournamentTypeId }),
        ],
      },
    });
    check('шаблон с арендой и турниром сохранён', 200, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${detachDate}`);
    assert('до отвязки день идёт по шаблону', r.body?.customised === false);

    const tournamentIds = async () =>
      ((await asAdmin('/clubs/yenisey/tournaments')).body ?? []).map((item) => item.id);
    const tournamentsBefore = (await tournamentIds()).length;

    const detachPath = `/clubs/yenisey/halls/${hallId}/days/${detachDate}/detach`;
    const cupOf = (body) => (body?.closures ?? []).find((closure) => closure.purpose === 'TOURNAMENT');

    r = await asAdmin(detachPath, { method: 'POST' });
    check('день отвязан от шаблона', 200, r.status);
    assert('день стал правленым', r.body?.customised === true);
    assert('окна шаблона скопированы в день', r.body?.closures?.length === 2);
    const firstCup = cupOf(r.body)?.tournamentId;
    // Турнир заводится: окно турнира в дне обязано ссылаться на проведение.
    assert('у турнирного окна появилось проведение', typeof firstCup === 'string');
    // Занятия — нет: окно тренировки без занятия законно, а заводить запись на
    // каждое окно из шаблона значило бы открыть клиентам несобранные группы.
    assert(
      'занятий при отвязке не заводится',
      (r.body?.closures ?? []).every((closure) => closure.trainingSessionId === null),
    );

    r = await asAdmin(detachPath, { method: 'POST' });
    check('повторная отвязка не ошибка', 200, r.status);
    assert('повторная отвязка не заводит второй турнир', cupOf(r.body)?.tournamentId === firstCup);
    assert('заведён ровно один турнир', (await tournamentIds()).length === tournamentsBefore + 1);

    // Окончание турнира — конец его окон: по нему экран смены и джоба
    // автонеявки понимают, что турнир закончился.
    const cupSpan = async (id) => {
      const cup = ((await asAdmin('/clubs/yenisey/tournaments')).body ?? []).find((item) => item.id === id);
      return cup ? (Date.parse(cup.endsAt) - Date.parse(cup.startsAt)) / 60_000 : null;
    };
    assert('отвязанный турнир кончается с концом своих окон', (await cupSpan(firstCup)) === 120);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${detachDate}`, {
      method: 'PUT',
      json: {
        closures: [
          { tableId, startMinute: 600, endMinute: 660, purpose: 'RENT', coachId: null },
          { tableId, startMinute: 720, endMinute: 900, purpose: 'TOURNAMENT', coachId: null, tournamentId: firstCup },
        ],
      },
    });
    check('окно турнира растянуто правкой дня', 200, r.status);
    assert('окончание турнира пересчитано по окнам', (await cupSpan(firstCup)) === 180);

    // Правка, стирающая окно турнира, уносит и сам турнир: он больше нигде не
    // стоит, записей на нём нет, а клиент видел бы его в ленте.
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${detachDate}`, {
      method: 'PUT',
      json: {
        closures: [
          { tableId, startMinute: 600, endMinute: 660, purpose: 'RENT', coachId: null },
        ],
      },
    });
    check('окно турнира стёрто правкой дня', 200, r.status);
    assert('стёртый турнир ушёл вместе с окном', !(await tournamentIds()).includes(firstCup));

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${detachDate}`, { method: 'DELETE' });
    check('правленый день возвращён к шаблону', 200, r.status);

    r = await asAdmin(detachPath, { method: 'POST' });
    const secondCup = cupOf(r.body)?.tournamentId;
    assert('после возврата день отвязывается заново', typeof secondCup === 'string');

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${detachDate}`, { method: 'DELETE' });
    check('отвязанный день возвращён к шаблону', 200, r.status);
    assert('турнир, стоявший только в этом дне, ушёл вместе с днём', !(await tournamentIds()).includes(secondCup));

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/2026-13-45/detach`, { method: 'POST' });
    check('отвязка несуществующей даты отклонена', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/net-takogo-zala/days/${detachDate}/detach`, {
      method: 'POST',
    });
    check('отвязка в несуществующем зале', 404, r.status);

    r = await call(detachPath, { method: 'POST', headers: { Authorization: `Bearer ${access}` } });
    check('отвязка клиенту закрыта', 403, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: { rules: templateBefore },
    });
    check('шаблон возвращён как был', 200, r.status);

    console.log('=== 22п. Окна дня знают тип турнира, границы мероприятий — по окнам');
    // Решения от 05.10.2026. Тип турнира в окне дня избавляет сетку от
    // загрузки всех турниров клуба; границы занятия и турнира следуют за их
    // окнами: окончание — всегда, начало — пока никто не записан.
    {
      const date = dayAhead(59);
      const dayPath = `/clubs/yenisey/halls/${hallId}/days/${date}`;
      const spanOf = (event) => (event ? (Date.parse(event.endsAt) - Date.parse(event.startsAt)) / 60_000 : null);

      r = await asAdmin('/clubs/yenisey/tournaments', {
        method: 'POST',
        json: { tournamentTypeId, startsAt: `${date}T03:00:00.000Z`, endsAt: `${date}T04:00:00.000Z` },
      });
      check('турнир для дня заведён', 201, r.status);
      const cupId = r.body?.id;

      let sessionId = null;

      if (coachId) {
        r = await asAdmin('/clubs/yenisey/training-sessions', {
          method: 'POST',
          json: {
            trainingTypeId,
            coachId,
            startsAt: `${date}T10:00:00.000Z`,
            endsAt: `${date}T11:00:00.000Z`,
            capacity: 6,
          },
        });
        check('занятие для дня заведено', 201, r.status);
        sessionId = r.body?.id;
      }

      const closures = [
        { tableId, startMinute: 600, endMinute: 780, purpose: 'TOURNAMENT', coachId: null, tournamentId: cupId },
        ...(sessionId
          ? [
              {
                tableId,
                startMinute: 1050,
                endMinute: 1170,
                purpose: 'TRAINING',
                coachId,
                trainingTypeId,
                trainingSessionId: sessionId,
              },
            ]
          : []),
      ];

      r = await asAdmin(dayPath, { method: 'PUT', json: { closures } });
      check('день с турниром и занятием сохранён', 200, r.status);
      const cupWindow = (r.body?.closures ?? []).find((closure) => closure.purpose === 'TOURNAMENT');
      assert('окно турнира в дне несёт тип своего турнира', cupWindow?.tournamentTypeId === tournamentTypeId);

      // Ответ можно прислать обратно как есть — с типом у окна турнира.
      r = await asAdmin(dayPath, {
        method: 'PUT',
        json: { closures: (r.body?.closures ?? []).map(({ id: _id, ...closure }) => closure) },
      });
      check('день, присланный обратно как есть, принят', 200, r.status);

      const cup = ((await asAdmin('/clubs/yenisey/tournaments')).body ?? []).find((item) => item.id === cupId);
      assert('турнир без записей растянут по окнам целиком: три часа', spanOf(cup) === 180);

      // Время мероприятия — по часам его зала (решение от 05.10.2026): пояс
      // приходит с самим мероприятием, в списке и в «Ближайшем» у вида.
      r = await call(`/clubs/yenisey/events?${new URLSearchParams({ kind: 'TOURNAMENT', typeId: tournamentTypeId, halls: hallId })}`);
      const listed = (r.body ?? []).find((event) => event.id === cupId);
      assert('мероприятие несёт пояс своего зала', listed?.timezone === 'Asia/Krasnoyarsk');
      r = await call(`/clubs/yenisey/catalog?${new URLSearchParams({ halls: hallId })}`);
      const kind = (r.body ?? []).find((item) => item.kind === 'TOURNAMENT' && item.typeId === tournamentTypeId);
      assert('и «Ближайшее» у вида — тоже', kind?.nextTimezone === 'Asia/Krasnoyarsk');

      // Проведения страницами: предстоящие — ближайшие сверху.
      r = await asAdmin('/clubs/yenisey/tournaments?when=upcoming&limit=2&offset=0');
      check('страница предстоящих турниров', 200, r.status);
      assert(
        'не длиннее запрошенного и по возрастанию',
        (r.body ?? []).length <= 2 && (r.body ?? []).every((item, index, all) => index === 0 || all[index - 1].startsAt <= item.startsAt),
      );
      r = await asAdmin('/clubs/yenisey/training-sessions?when=past&limit=2');
      assert(
        'прошедшие — свежие сверху',
        (r.body ?? []).every((item, index, all) => index === 0 || all[index - 1].startsAt >= item.startsAt),
      );
      r = await asAdmin('/clubs/yenisey/training-sessions?when=soon');
      check('неизвестный период отклонён', 400, r.status);

      if (sessionId) {
        const session = ((await asAdmin('/clubs/yenisey/training-sessions')).body ?? []).find(
          (item) => item.id === sessionId,
        );
        assert('занятие без записей встало на свои окна: два часа', spanOf(session) === 120);
        assert('и начало у него — начало окон', session?.startsAt !== `${date}T10:00:00.000Z`);
      }

      r = await asAdmin(dayPath, { method: 'DELETE' });
      check('день возвращён к шаблону', 200, r.status);
      const left = ((await asAdmin('/clubs/yenisey/tournaments')).body ?? []).some((item) => item.id === cupId);
      assert('турнир дня ушёл вместе с днём', !left);
    }

    // Тело больше 100 КБ разбирается: шестьсот окон на одном столе
    // накладываются, и сервер отвечает об этом, а не «слишком большой запрос»
    // (413), как до 05.10.2026 — шаблон зала на восемь столов не сохранялся.
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, {
      method: 'PUT',
      json: { rules: Array.from({ length: 600 }, () => window({ startMinute: 600, endMinute: 630 })) },
    });
    check('шаблон больше 100 КБ дошёл до проверок', 400, r.status);
    assert('и отказ — о наложении окон', JSON.stringify(r.body?.message ?? '').includes('накладываются'));

    console.log('=== 24. Бронирование стола клиентом');
    // Бронь заводится в ОСНОВНОМ зале клуба, а не в зале проверки: за бронью
    // стоит платёж, внешний ключ стоит на Restrict, и стол с историей уже не
    // удалить — а зал проверки в конце убирается. Оставшиеся брони уносит
    // pnpm db:clean-probes вместе с probe-учётками.
    // Пояс берётся у ЗАЛА, а не у клуба: залы одной организации бывают в
    // разных регионах, и общий на клуб пояс сдвинул бы в одном из них границы
    // операционного дня и порог «за час до начала», от которого считаются
    // деньги.
    const timezone = mainHall?.timezone;
    assert('зал несёт свой часовой пояс', typeof timezone === 'string');

    r = await post('/auth/register', registration());
    check('клиент для брони заведён', 201, r.status);
    const bookerAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
    const asBooker = (path, options = {}) =>
      call(path, { ...options, headers: { ...bookerAuth, ...(options.headers ?? {}) } });

    r = await asBooker('/clubs/yenisey/booking/halls');
    check('клиент видит залы с ценами', 200, r.status);
    const bookingHall = r.body?.find((item) => item.id === mainHall?.id) ?? r.body?.[0];

    if (!bookingHall || !timezone) {
      console.log('     залов у клуба нет — бронирование пропущено');
    } else {
      const bookDate = dateIn(timezone, 1);

      r = await asBooker(`/clubs/yenisey/booking/halls/${bookingHall.id}/days/${bookDate}`);
      check('сетка доступности прочитана', 200, r.status);
      const bookingDay = r.body;
      assert('сетка знает шаг брони зала', Number.isInteger(bookingDay?.stepMinutes));
      assert(
        'сетка идёт с 06:00 до полуночи',
        bookingDay?.openMinute === 360 && bookingDay?.closeMinute === 1440,
      );
      assert('у столов сетки есть список занятого', Array.isArray(bookingDay?.tables?.[0]?.busy));

      r = await asBooker(`/clubs/yenisey/booking/halls/${bookingHall.id}/days/${dateIn(timezone, 60)}`);
      check('дата за горизонтом отклонена', 400, r.status);

      r = await asBooker(`/clubs/yenisey/booking/halls/${bookingHall.id}/days/${dateIn(timezone, -1)}`);
      check('вчерашняя дата отклонена', 400, r.status);

      r = await asBooker(
        `/clubs/yenisey/booking/quote?hallId=${bookingHall.id}&durationMinutes=60&withRobot=false`,
      );
      check('цена часа посчитана', 200, r.status);
      assert(
        `час стоит цену часа (${r.body?.price} против ${bookingHall.tableHourPrice})`,
        r.body?.price === bookingHall.tableHourPrice,
      );

      r = await asBooker(
        `/clubs/yenisey/booking/quote?hallId=${bookingHall.id}&durationMinutes=80&withRobot=false`,
      );
      check('цена неполного получаса посчитана', 200, r.status);
      assert(
        '80 минут оплачиваются как 90: начатые полчаса считаются полными',
        r.body?.billedMinutes === 90,
      );
      assert(
        'и стоят как час с доплатой',
        r.body?.price === bookingHall.tableHourPrice + bookingHall.tableExtra30MinPrice,
      );

      // Свободный час ищется по самой сетке, а не угадывается: расписание
      // клуба на завтра заранее неизвестно.
      const step = bookingDay.stepMinutes;
      let freeTable = null;
      let freeMinute = null;

      for (const table of bookingDay.tables ?? []) {
        for (let minute = bookingDay.earliestMinute; minute + 60 <= 1440; minute += step) {
          if (minute % step !== 0) continue;

          const busy = table.busy.some(
            (slot) => minute < slot.endMinute && slot.startMinute < minute + 60,
          );

          if (!busy) {
            freeTable = table;
            freeMinute = minute;
            break;
          }
        }

        if (freeTable) break;
      }

      if (!freeTable) {
        console.log('     свободного часа завтра нет — проверки самой брони пропущены');
      } else {
        const startsAt = instantAt(bookDate, freeMinute, timezone);

        if (step !== 45 && 45 % step !== 0) {
          r = await asBooker('/clubs/yenisey/booking/bookings', {
            method: 'POST',
            json: { tableId: freeTable.tableId, startsAt, durationMinutes: 45, withRobot: false },
          });
          check('длительность не по шагу зала отклонена', 400, r.status);
        }

        r = await asBooker('/clubs/yenisey/booking/bookings', {
          method: 'POST',
          json: {
            tableId: freeTable.tableId,
            startsAt: instantAt(bookDate, freeMinute + 7, timezone),
            durationMinutes: 60,
            withRobot: false,
          },
        });
        check('начало не по шагу зала отклонено', 400, r.status);

        r = await asBooker('/clubs/yenisey/booking/bookings', {
          method: 'POST',
          json: { tableId: freeTable.tableId, startsAt, durationMinutes: 60, withRobot: false },
        });
        check('стол забронирован', 201, r.status);
        const bookingId = r.body?.id;
        assert('цена зафиксирована копией', r.body?.price === bookingHall.tableHourPrice);
        assert('бронь активна', r.body?.status === 'BOOKED');
        assert(
          'видно, сколько спишется при отмене сейчас',
          typeof r.body?.cancelChargePercentNow === 'number',
        );

        r = await asBooker('/clubs/yenisey/booking/bookings', {
          method: 'POST',
          json: { tableId: freeTable.tableId, startsAt, durationMinutes: 60, withRobot: false },
        });
        check('повторная бронь того же времени отклонена', 400, r.status);

        r = await asBooker(`/clubs/yenisey/booking/halls/${bookingHall.id}/days/${bookDate}`);
        const reread = r.body?.tables?.find((item) => item.tableId === freeTable.tableId);
        assert(
          'бронь появилась в сетке занятого времени',
          (reread?.busy ?? []).some((slot) => slot.startMinute === freeMinute),
        );

        // Открытая сетка: без входа, с причиной занятости — но без имени,
        // телефона и почты арендатора (решение владельца от 24.09.2026).
        r = await call(`/clubs/yenisey/booking/halls/${bookingHall.id}/days/${bookDate}/board`);
        check('открытая сетка дня видна без входа', 200, r.status);
        const boardTable = r.body?.tables?.find((item) => item.tableId === freeTable.tableId);
        const rentBlock = (boardTable?.blocks ?? []).find((block) => block.startMinute <= freeMinute && freeMinute < block.endMinute);
        assert('бронь в открытой сетке — «Стол арендован»', rentBlock?.kind === 'RENT' && rentBlock?.title === 'Стол арендован');
        assert('занятость в открытой сетке та же, что у брони', (boardTable?.busy ?? []).some((slot) => slot.startMinute === freeMinute));
        const booker = (await asBooker('/auth/me')).body;
        const boardText = JSON.stringify(r.body ?? {});
        assert(
          'ни имени, ни телефона, ни почты арендатора в открытой сетке нет',
          booker?.fullName && !boardText.includes(booker.fullName.split(' ')[0]) &&
            (!booker.phone || !boardText.includes(booker.phone)) && !boardText.includes(booker.email),
        );
        assert(
          'блоки — только известных видов',
          (r.body?.tables ?? []).every((table) => table.blocks.every((block) => ['RENT', 'SPARRING', 'TRAINING', 'TOURNAMENT', 'CLOSED'].includes(block.kind))),
        );

        r = await call(`/clubs/yenisey/booking/quote?hallId=${bookingHall.id}&durationMinutes=60&withRobot=false`);
        check('цена считается и без входа — это прайс', 200, r.status);

        r = await call('/clubs/yenisey/booking/bookings', {
          method: 'POST',
          json: { tableId: freeTable.tableId, startsAt, durationMinutes: 60, withRobot: false },
        });
        check('бронировать без входа нельзя', 401, r.status);

        r = await asBooker('/clubs/yenisey/booking/bookings');
        check('список своих броней прочитан', 200, r.status);
        assert(
          'бронь в списке',
          (r.body ?? []).some((item) => item.id === bookingId),
        );

        r = await asAdmin('/clubs/yenisey/booking/bookings', {
          method: 'POST',
          json: { tableId: freeTable.tableId, startsAt, durationMinutes: 60, withRobot: false },
        });
        check('администратору этот маршрут закрыт: у него нет карточки клиента', 403, r.status);

        r = await asBooker(`/clubs/yenisey/booking/bookings/${bookingId}`, { method: 'DELETE' });
        check('бронь отменена', 200, r.status);
        assert('статус сменился', r.body?.status === 'CANCELLED');
        assert('процент списания зафиксирован', Number.isInteger(r.body?.chargePercent));
        assert('отменять больше нечего', r.body?.cancelChargePercentNow === null);

        r = await asBooker(`/clubs/yenisey/booking/bookings/${bookingId}`, { method: 'DELETE' });
        check('повторная отмена отклонена', 400, r.status);

        r = await asBooker(`/clubs/yenisey/booking/halls/${bookingHall.id}/days/${bookDate}`);
        const afterCancel = r.body?.tables?.find((item) => item.tableId === freeTable.tableId);
        assert(
          'отменённая бронь время больше не занимает',
          !(afterCancel?.busy ?? []).some((slot) => slot.startMinute === freeMinute),
        );

        console.log('=== 25. Единый аккаунт: запись без вступления в клуб');
        // Самое рискованное место новой модели: человек регистрируется НА
        // ПЛАТФОРМЕ, ни в каком клубе не состоит — и всё равно бронирует стол.
        // Привязка обязана завестись сама: бронь ссылается на ClientProfile, а тот —
        // на TenantMembership, и без неё запрос упал бы ошибкой внешнего ключа.
        const outsider = registration({ tenantSlug: undefined });
        r = await post('/auth/register', outsider);
        check('регистрация без клуба принята', 201, r.status);
        assert(
          'человек ни в одном клубе не состоит',
          Array.isArray(r.body?.user?.memberships) && r.body.user.memberships.length === 0,
        );

        const outsiderAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
        const asOutsider = (path, options = {}) =>
          call(path, { ...options, headers: { ...outsiderAuth, ...(options.headers ?? {}) } });

        r = await asOutsider('/clubs/yenisey/settings');
        check('чужому человеку настройки клуба закрыты', 403, r.status);
        r = await asOutsider('/clubs/yenisey/settings/changes');
        check('и запланированные правки тоже', 403, r.status);
        r = await asOutsider('/clubs/yenisey/settings/changes/apply-now', { method: 'POST' });
        check('применить очередь чужой не может', 403, r.status);

        r = await asOutsider('/clubs/net-takogo-kluba/booking/halls');
        check('несуществующий клуб в адресе — 404, а не пустой ответ', 404, r.status);

        r = await asOutsider('/clubs/yenisey/booking/bookings', {
          method: 'POST',
          json: { tableId: freeTable.tableId, startsAt, durationMinutes: 60, withRobot: false },
        });
        check('записаться может любой пользователь платформы', 201, r.status);
        const outsiderBooking = r.body?.id;

        r = await asOutsider('/auth/me');
        assert(
          'привязка к клубу завелась первой же бронью',
          (r.body?.memberships ?? []).some((m) => m.slug === 'yenisey' && m.roles?.includes('CLIENT')),
        );

        r = await asOutsider(`/clubs/yenisey/booking/bookings/${outsiderBooking}`, {
          method: 'DELETE',
        });
        check('свою бронь он же и отменяет', 200, r.status);
      }
    }

    console.log('=== 22р. Рабочее место администратора');
    const deskPath = `/clubs/yenisey/desk/halls/${hallId}/days/${cupDate}`;

    r = await call(deskPath);
    check('смена без токена закрыта', 401, r.status);

    r = await call(deskPath, { headers: { Authorization: `Bearer ${access}` } });
    check('смена клиенту закрыта', 403, r.status);

    r = await asAdmin(`/clubs/yenisey/desk/halls/net-takogo-zala/days/${cupDate}`);
    check('несуществующий зал', 404, r.status);

    r = await asAdmin(`/clubs/yenisey/desk/halls/${hallId}/days/03-10-2026`);
    check('дата задом наперёд отклонена', 400, r.status);

    r = await asAdmin(deskPath);
    check('смена открыта администратору', 200, r.status);

    const desk = r.body;
    assert('смена про запрошенный зал', desk?.hallId === hallId);

    // Дата проверки — будущая, и «сейчас» у неё быть не может: текущего
    // момента у чужого дня не существует, и рисовать на нём занятость
    // «прямо сейчас» значило бы соврать.
    assert('будущий день не считается сегодняшним', desk?.today === false);
    assert('у несегодняшнего дня нет текущей минуты', desk?.nowMinute === null);
    // Стол в этом зале ровно один: twinId выше заводится в ГЛАВНОМ зале
    // клуба, а не в тестовом.
    assert('столы зала на месте', Array.isArray(desk?.tables) && desk.tables.length === 1);

    // Сетка идёт с 06:00 до полуночи — те же границы, что у брони.
    assert('график покрывает сутки работы', desk?.load?.length === 18);
    assert('границы сетки те же, что у брони', desk?.openMinute === 360 && desk?.closeMinute === 1440);

    // Турнир стоит в сетке этого дня, и рабочее место обязано его показать.
    // Берётся он именно из окон расписания: у турнира и занятия нет зала,
    // связывает их с ним только сетка.
    const deskCup = (desk?.events ?? []).find((item) => item.id === tournamentId);
    assert('турнир из сетки виден в смене', deskCup?.kind === 'TOURNAMENT');
    assert('у турнира нет лимита мест', deskCup?.capacity === null);
    assert('у турнира нет тренера', deskCup?.coachName === null);
    assert('у турнира в смене есть окончание', typeof deskCup?.endsAt === 'string');

    // Окно турнира занимает стол с 10:00: у несегодняшнего дня это и есть
    // ответ на вопрос «с какого часа зал занят».
    const deskTable = (desk?.tables ?? []).find((item) => item.tableId === tableId);
    assert('стол под турниром занят с 10:00', deskTable?.nextFromMinute === 600);
    assert('состояние «сейчас» у чужого дня пустое', deskTable?.busy === null);

    const tenth = (desk?.load ?? []).find((item) => item.hour === 10);
    const ninth = (desk?.load ?? []).find((item) => item.hour === 9);
    assert('в десятом часу занят один стол', tenth?.busyTables === 1);
    assert('в девятом часу свободно', ninth?.busyTables === 0);

    assert(
      'деньги разложены по видам услуг',
      desk?.money !== undefined &&
        Number.isInteger(desk.money.tables) &&
        Number.isInteger(desk.money.trainings) &&
        Number.isInteger(desk.money.tournaments) &&
        desk.money.total === desk.money.tables + desk.money.trainings + desk.money.tournaments,
    );

    console.log('=== 22б. Бронь администратором');

    // Отдельные зал и стол под брони, а не те, что выше.
    //
    // Причина в правиле продукта: бронь не удаляется никогда — это история
    // платежей, — и стол, за которым хоть раз кого-то посадили, удалить уже
    // нельзя. Пусти брони на общий тестовый стол, и уборка ниже перестала бы
    // проходить; пусти на twinId — а он живёт в НАСТОЯЩЕМ главном зале клуба —
    // и смоук оставил бы неудаляемый стол в рабочих данных.
    //
    // Этот зал уборка не трогает: его вместе с бронями снимает
    // `pnpm db:clean-probes`, как и учётки probe-*.
    r = await asAdmin('/clubs/yenisey/halls', {
      method: 'POST',
      json: {
        name: `Зал проверки ${RUN} (брони)`,
        timezone: 'Asia/Krasnoyarsk',
        cityId: null,
        addressFiasId: probeAddress?.fiasId,
        bookingStep: 'MIN_30',
        tableHourPrice: 30000,
        tableExtra30MinPrice: 15000,
        hasRobotOption: false,
        robot30MinPrice: null,
        robot60MinPrice: null,
        robotExtra30MinPrice: null,
      },
    });
    check('зал под брони заведён', 201, r.status);
    const seatHallId = r.body?.id;

    r = await asAdmin('/clubs/yenisey/tables', {
      method: 'POST',
      json: { hallId: seatHallId, label: `Стол проверки ${RUN} (брони)` },
    });
    check('стол под брони заведён', 201, r.status);
    const seatTableId = r.body?.id;

    // Клиента заводим отдельного, и он ещё НЕ состоит в клубе — это часть
    // проверки: привязка обязана завестись первой же бронью.
    r = await post('/auth/register', registration({ tenantSlug: undefined }));
    check('новичок платформы заведён', 201, r.status);
    const seatedId = r.body?.user?.id ?? '';
    const seatedAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
    const asSeated = (path, options = {}) =>
      call(path, { ...options, headers: { ...seatedAuth, ...(options.headers ?? {}) } });
    assert('в клубах он не состоит', r.body?.user?.memberships?.length === 0);

    const deskBookings = '/clubs/yenisey/desk/bookings';
    const seatDate = dateIn('Asia/Krasnoyarsk', 3);
    const seatAt = instantAt(seatDate, 14 * 60, 'Asia/Krasnoyarsk');

    r = await call(deskBookings, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access}` },
      json: { clientId: seatedId, tableId: seatTableId, startsAt: seatAt, durationMinutes: 60, withRobot: false },
    });
    check('посадка клиенту закрыта', 403, r.status);

    r = await asAdmin(deskBookings, {
      method: 'POST',
      json: { clientId: seatedId, tableId: seatTableId, startsAt: seatAt, durationMinutes: 60, withRobot: false },
    });
    check('администратор посадил клиента', 201, r.status);

    const seatId = r.body?.id ?? '';
    const seatPrice = r.body?.price;
    assert('бронь помечена как ручная', r.body?.manual === true);
    assert(
      'у брони записан автор',
      typeof r.body?.createdBy === 'string' && r.body.createdBy.length > 0,
    );
    assert('в броне виден телефон клиента', typeof r.body?.client?.phone === 'string');

    // Привязка к клубу заводится первой же бронью — тем же кодом, что и при
    // самостоятельной записи.
    r = await asAdmin(`${deskBookings}?clientId=${seatedId}`);
    check('список броней клуба читается', 200, r.status);
    assert('бронь новичка в списке', Array.isArray(r.body) && r.body.length === 1);

    // Цену считает только сервер. Сверяем с тем же расчётом, которым
    // пользуется клиентская форма: разойтись им нельзя.
    r = await asAdmin(
      `/clubs/yenisey/booking/quote?hallId=${seatHallId}&durationMinutes=60&withRobot=false`,
    );
    check('расчёт цены открыт администратору', 200, r.status);
    assert(
      'цена брони равна расчёту сервера',
      typeof seatPrice === 'number' && seatPrice > 0 && r.body?.price === seatPrice,
    );

    // Чужая бронь непреодолима: два человека за одним столом не помещаются
    // физически, и это держит exclusion-констрейнт.
    r = await asAdmin(deskBookings, {
      method: 'POST',
      json: { clientId: seatedId, tableId: seatTableId, startsAt: seatAt, durationMinutes: 60, withRobot: false },
    });
    // 400, а не 409: занятость видна проверке в сервисе, и она отвечает
    // внятной строкой. 409 от exclusion-констрейнта остаётся на гонку —
    // два одновременных запроса, которые оба увидели стол свободным.
    // Тот же порядок, что у клиентской брони.
    check('бронь поверх чужой брони отклонена', 400, r.status);
    assert(
      'отказ объясняет причину',
      String(r.body?.message ?? '').includes('занят'),
    );

    r = await asAdmin(deskBookings, {
      method: 'POST',
      json: { clientId: seatedId, tableId: seatTableId, startsAt: seatAt, durationMinutes: 37, withRobot: false },
    });
    check('длительность не по шагу зала отклонена', 400, r.status);

    r = await asAdmin(deskBookings, {
      method: 'POST',
      json: {
        clientId: seatedId,
        tableId: seatTableId,
        startsAt: instantAt(seatDate, 3 * 60, 'Asia/Krasnoyarsk'),
        durationMinutes: 60,
        withRobot: false,
      },
    });
    check('бронь вне часов работы отклонена', 400, r.status);

    r = await asAdmin(deskBookings, {
      method: 'POST',
      json: { clientId: seatedId, tableId: seatTableId, startsAt: seatAt, durationMinutes: 60, withRobot: true },
    });
    check('робот в зале без робота отклонён', 400, r.status);

    // Перенос, а не «отменить и создать»: отмена зафиксировала бы процент
    // списания и испортила клиенту статистику отмен.
    r = await asAdmin(`${deskBookings}/${seatId}`, {
      method: 'PATCH',
      json: {
        tableId: seatTableId,
        startsAt: instantAt(seatDate, 16 * 60, 'Asia/Krasnoyarsk'),
        durationMinutes: 90,
      },
    });
    check('бронь перенесена', 200, r.status);
    assert('статус остался активным', r.body?.status === 'BOOKED');
    assert('цена пересчитана под новую длительность', r.body?.price !== seatPrice);

    r = await asAdmin(`${deskBookings}/${seatId}/cancel`, {
      method: 'POST',
      json: { waiveCharge: true },
    });
    check('бронь отменена без списания', 201, r.status);
    assert('списание прощено', r.body?.chargePercent === 0);
    assert('момент отмены записан', typeof r.body?.cancelledAt === 'string');

    r = await asAdmin(`${deskBookings}/${seatId}/cancel`, { method: 'POST', json: {} });
    check('повторная отмена отклонена', 400, r.status);

    console.log('=== 22в. Отметка присутствия: аренда');
    const attendance = '/clubs/yenisey/desk/attendance';
    const seatZone = 'Asia/Krasnoyarsk';
    const yesterday = dateIn(seatZone, -1);
    const seat = (startsAt, durationMinutes = 60) =>
      asAdmin(deskBookings, {
        method: 'POST',
        json: { clientId: seatedId, tableId: seatTableId, startsAt, durationMinutes, withRobot: false },
      });

    r = await seat(seatAt);
    check('будущая бронь заведена', 201, r.status);
    const futureId = r.body?.id ?? '';
    assert('будущая бронь ждёт своего часа', r.body?.status === 'BOOKED' && r.body?.phase === 'UPCOMING');

    r = await asAdmin(`${attendance}/table/${futureId}`, { method: 'PUT', json: { status: 'ATTENDED' } });
    check('отметить бронь до начала нельзя', 400, r.status);

    r = await call(`${attendance}/table/${futureId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${access}` },
      json: { status: 'ATTENDED' },
    });
    check('клиенту отметка закрыта', 403, r.status);

    r = await asAdmin(`${attendance}/sparring/${futureId}`, { method: 'PUT', json: { status: 'ATTENDED' } });
    check('неизвестный вид записи', 404, r.status);

    r = await asAdmin(`${attendance}/table/net-takoi-broni`, { method: 'PUT', json: { status: 'ATTENDED' } });
    check('несуществующая бронь', 404, r.status);

    r = await asAdmin(`${attendance}/table/${futureId}`, { method: 'PUT', json: { status: 'MAYBE' } });
    check('неизвестная отметка отклонена', 400, r.status);

    // Бронь задним числом — сразу «пришёл», в той же транзакции. Иначе через
    // сутки её закрыла бы неявкой джоба — со списанием за состоявшуюся игру.
    // Вечер вчерашнего дня: кончается меньше суток назад, и включённая джоба
    // автонеявки не закроет эти брони посреди проверки.
    r = await seat(instantAt(yesterday, 21 * 60, seatZone));
    check('бронь задним числом заведена', 201, r.status);
    const retroId = r.body?.id ?? '';
    assert(
      'бронь задним числом сразу «пришёл»',
      r.body?.status === 'ATTENDED' && r.body?.chargePercent === 100,
    );
    assert(
      'у отметки есть подпись администратора',
      typeof r.body?.mark?.by === 'string' && r.body?.mark?.auto === false,
    );

    // Неотмеченная начавшаяся бронь: перенос во вчера статус не трогает —
    // перенос правит время, а не факт прихода.
    r = await seat(instantAt(seatDate, 18 * 60, seatZone));
    const missedId = r.body?.id ?? '';
    r = await asAdmin(`${deskBookings}/${missedId}`, {
      method: 'PATCH',
      json: { tableId: seatTableId, startsAt: instantAt(yesterday, 23 * 60, seatZone), durationMinutes: 60 },
    });
    check('бронь перенесена во вчера', 200, r.status);
    // Просрочена или только ждёт — зависит от часа прогона: в первый час
    // суток вчерашняя бронь до 24:00 кончилась меньше часа назад.
    assert(
      'перенесённая во вчера закончилась и ждёт отметки',
      r.body?.status === 'BOOKED' && ['AWAITING', 'OVERDUE'].includes(r.body?.phase),
    );

    // Процент неявки — из смены: сценарий настроек выше мог его поменять.
    const yesterdayDesk = `/clubs/yenisey/desk/halls/${seatHallId}/days/${yesterday}`;
    r = await asAdmin(yesterdayDesk);
    check('вчерашний день зала открыт', 200, r.status);
    const noShowPercent = r.body?.policy?.noShowChargePercent;
    assert('политика присутствия приехала со сменой', Number.isInteger(noShowPercent));
    const pendingIds = (r.body?.pending?.bookings ?? []).map((item) => item.id);
    assert('неотмеченная бронь — в «Требует отметки»', pendingIds.includes(missedId));
    assert('отмеченная — нет', !pendingIds.includes(retroId));

    // После начала запись не отменяется, а отмечается — и клиентом, и
    // администратором. Иначе пропустивший отменял бы задним числом и платил
    // позднюю отмену вместо неявки.
    r = await asSeated(`/clubs/yenisey/booking/bookings/${missedId}`, { method: 'DELETE' });
    check('клиент не отменяет начавшуюся бронь', 400, r.status);
    assert('отказ объясняет, что бронь уже началась', String(r.body?.message ?? '').includes('началась'));

    r = await asAdmin(`${deskBookings}/${missedId}/cancel`, { method: 'POST', json: { waiveCharge: true } });
    check('администратор не отменяет начавшуюся бронь', 400, r.status);
    assert('отказ отправляет к отметке', String(r.body?.message ?? '').includes('отметьте'));

    r = await asSeated('/me/bookings');
    const missedEntry = (r.body ?? []).find((entry) => entry.entryId === missedId);
    assert('в «Моих записях» начавшаяся бронь не отменяемая', missedEntry?.cancellable === false);
    assert('и спрашивать, сколько спишет отмена, не с чего', missedEntry?.cancelChargePercentNow === null);

    const markMissed = (json) =>
      asAdmin(`${attendance}/table/${missedId}`, { method: 'PUT', json });

    r = await markMissed({ status: 'NO_SHOW' });
    check('неявка отмечена', 200, r.status);
    assert(
      'неявка — по проценту клуба',
      r.body?.status === 'NO_SHOW' && r.body?.chargePercent === noShowPercent && r.body?.changed === true,
    );

    r = await markMissed({ status: 'NO_SHOW' });
    check('повтор неявки не ошибка', 200, r.status);
    assert('повтор ничего не меняет', r.body?.changed === false);

    r = await markMissed({ status: 'ATTENDED' });
    check('исправление без причины отклонено', 400, r.status);
    assert('отказ просит причину', String(r.body?.message ?? '').includes('причин'));

    r = await markMissed({ status: 'NO_SHOW', waiveCharge: true, reason: '   ' });
    check('прощение без причины отклонено', 400, r.status);

    r = await markMissed({ status: 'ATTENDED', waiveCharge: true, reason: 'клуб виноват' });
    check('простить можно только неявку', 400, r.status);

    r = await markMissed({ status: 'NO_SHOW', waiveCharge: true, reason: 'Стол сломался' });
    check('неявка прощена', 200, r.status);
    assert('прощённая неявка — без списания', r.body?.chargePercent === 0 && r.body?.changed === true);

    // Неявка освобождает стол, и время заняли. Вернуть «пришёл» — снова занять
    // его, а два человека за одним столом не помещаются.
    r = await seat(instantAt(yesterday, 23 * 60, seatZone));
    check('на освободившееся время посадили другого', 201, r.status);

    r = await markMissed({ status: 'ATTENDED', reason: 'Пришёл к концу' });
    check('«пришёл» на занятое время отклонён', 409, r.status);

    r = await asAdmin(`${attendance}/table/${missedId}/history`);
    check('история отметок читается', 200, r.status);
    const history = Array.isArray(r.body) ? r.body : [];
    assert('в истории обе отметки, без повтора', history.length === 2);
    assert('первая — неявка от человека', history[0]?.after?.status === 'NO_SHOW' && history[0]?.auto === false);
    assert(
      'вторая — прощение с причиной и процентом до и после',
      history[1]?.reason === 'Стол сломался' &&
        history[1]?.before?.chargePercent === noShowPercent &&
        history[1]?.after?.chargePercent === 0,
    );

    r = await call(`${attendance}/table/${missedId}/history`, {
      headers: { Authorization: `Bearer ${access}` },
    });
    check('клиенту история закрыта', 403, r.status);

    r = await asAdmin(yesterdayDesk);
    const missed = (r.body?.bookings ?? []).find((item) => item.id === missedId);
    assert('в смене видно, кто и почему поставил отметку', missed?.mark?.reason === 'Стол сломался');
    assert('отмеченное ушло из «Требует отметки»', !(r.body?.pending?.bookings ?? []).some((item) => item.id === missedId));

    console.log('=== 22г. Визит с порога');
    const visits = '/clubs/yenisey/desk/visits';
    const visitAt = instantAt(yesterday, 15 * 60, seatZone);

    r = await call(visits, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access}` },
      json: { clientId: seatedId, visitedAt: visitAt },
    });
    check('клиенту визит с порога закрыт', 403, r.status);

    r = await asAdmin(visits, {
      method: 'POST',
      json: { clientId: seatedId, visitedAt: new Date(Date.now() + 86_400_000).toISOString() },
    });
    check('визит в будущем отклонён', 400, r.status);

    r = await asAdmin(visits, { method: 'POST', json: { clientId: 'net-takogo', visitedAt: visitAt } });
    check('визит несуществующего человека', 404, r.status);

    r = await asAdmin(visits, {
      method: 'POST',
      json: { clientId: seatedId, visitedAt: visitAt, coachId: seatedId },
    });
    check('тренер не из клуба отклонён', 400, r.status);

    r = await asAdmin(visits, {
      method: 'POST',
      json: { clientId: seatedId, visitedAt: visitAt, note: 'Пришёл с другом' },
    });
    check('визит с порога внесён', 201, r.status);
    const visitId = r.body?.id;
    assert('комментарий сохранён', r.body?.note === 'Пришёл с другом');
    assert('у визита есть автор', typeof r.body?.recordedBy === 'string');

    r = await asAdmin(visits, { method: 'POST', json: { clientId: seatedId, visitedAt: visitAt } });
    check('двойное нажатие — не второй визит', 409, r.status);

    r = await asAdmin(yesterdayDesk);
    assert('визит виден в смене своего дня', (r.body?.visits ?? []).some((item) => item.id === visitId));

    console.log('=== 22е. Новичок «с порога»: поиск и привязка');
    // Человек регистрируется сам — учётку за него никто не заводит. У стойки
    // администратор находит его по ТОЧНОЙ почте или телефону и привязывает.
    // Телефон свой: он в схеме не уникален, и с общим номером поиск по
    // телефону законно отвечает «несколько человек» — это проверяется ниже.
    const walkInOwnPhone = `+7999${String(RUN).slice(-7)}`;
    r = await post(
      '/auth/register',
      registration({ tenantSlug: undefined, phone: walkInOwnPhone }),
    );
    check('человек зарегистрировался сам, вне клуба', 201, r.status);
    const walkInId = r.body?.user?.id ?? '';
    const walkInEmail = r.body?.user?.email ?? '';
    const walkInPhone = r.body?.user?.phone ?? '';

    const lookup = (query) => asAdmin(`/clubs/yenisey/people/lookup?${query}`);

    r = await call(`/clubs/yenisey/people/lookup?email=${encodeURIComponent(walkInEmail)}`, {
      headers: { Authorization: `Bearer ${access}` },
    });
    check('поиск клиенту закрыт', 403, r.status);

    r = await lookup(`email=${encodeURIComponent(walkInEmail.slice(0, 8))}`);
    check('кусок почты — не почта', 400, r.status);

    r = await lookup(`email=${encodeURIComponent(walkInEmail)}&phone=${encodeURIComponent(walkInPhone)}`);
    check('два поля сразу отклонены', 400, r.status);

    r = await lookup('email=nekto-takogo-net@example.com');
    check('поиск незнакомого', 200, r.status);
    assert('незнакомый не найден', r.body?.found === false && r.body?.person === null);

    r = await lookup(`email=${encodeURIComponent(walkInEmail.toUpperCase())}`);
    check('почта ищется без учёта регистра', 200, r.status);
    assert('найден и ещё не в клубе', r.body?.person?.id === walkInId && r.body?.person?.member === false);
    assert(
      'до привязки имя сокращено — не собрать базу перебором',
      /^\S+ \S\.$/.test(r.body?.person?.name ?? ''),
    );

    r = await lookup(`phone=${encodeURIComponent(walkInPhone)}`);
    assert('свой телефон находит того же человека', r.body?.person?.id === walkInId);

    // Телефон в схеме не уникален: у семьи он один на всех, и выбрать за
    // администратора, кто из них нужен, нельзя.
    r = await lookup('phone=%2B79991234567');
    assert(
      'общий телефон отвечает «несколько человек», а не первым попавшимся',
      r.body?.found === true && r.body?.ambiguous === true && r.body?.person === null,
    );

    r = await asAdmin(`/clubs/yenisey/people/${walkInId}`);
    check('карточка чужого платформе человека закрыта', 404, r.status);

    r = await asAdmin(`/clubs/yenisey/people/${walkInId}/attach`, { method: 'POST' });
    check('привязан к клубу', 200, r.status);
    assert('привязан клиентом', r.body?.roles?.includes('CLIENT') && r.body?.id === walkInId);

    r = await asAdmin(`/clubs/yenisey/people/${walkInId}/attach`, { method: 'POST' });
    check('повторная привязка — то же состояние, а не ошибка', 200, r.status);

    r = await lookup(`email=${encodeURIComponent(walkInEmail)}`);
    assert(
      'своего клуба человек виден полным именем',
      r.body?.person?.member === true && !/\S\.$/.test(r.body?.person?.name ?? ''),
    );

    r = await asAdmin(`/clubs/yenisey/people/${walkInId}`);
    check('карточка привязанного открылась', 200, r.status);
    assert('история у новичка пуста', (r.body?.entries ?? []).length === 0);

    r = await asAdmin('/clubs/yenisey/people/net-takogo/attach', { method: 'POST' });
    check('привязать несуществующего нельзя', 404, r.status);

    console.log('=== 22д. Карточка клиента');
    const cardPath = `/clubs/yenisey/people/${seatedId}`;

    r = await call(cardPath, { headers: { Authorization: `Bearer ${access}` } });
    check('карточка клиенту закрыта', 403, r.status);

    r = await asAdmin('/clubs/yenisey/people/net-takogo-cheloveka');
    check('незнакомый человек', 404, r.status);

    r = await asAdmin(cardPath);
    check('карточка открыта администратору', 200, r.status);

    const card = r.body;
    assert('в карточке человек с телефоном', card?.person?.phone?.startsWith('+7') === true);
    assert('роль в клубе — клиент', card?.person?.roles?.includes('CLIENT'));

    // Сводка считается по тем же записям, что показаны ниже: две брони
    // «пришёл» плюс визит с порога, одна неявка, одна отмена, одна впереди.
    assert('визиты считают и брони, и порог', card?.summary?.visits === 3);
    assert('неявка сосчитана', card?.summary?.noShows === 1);
    assert('прощённая отмена поздней не считается',
      card?.summary?.cancellations === 1 && card?.summary?.lateCancellations === 0);
    assert('будущая бронь — предстоящая', card?.summary?.upcoming === 1);
    assert('начислено больше нуля', Number.isInteger(card?.summary?.accrued) && card.summary.accrued > 0);
    assert('последний визит известен', typeof card?.summary?.lastVisitAt === 'string');

    const cardEntries = card?.entries ?? [];
    assert('записи идут свежими сверху',
      cardEntries.length > 1 && cardEntries[0].startsAt >= cardEntries[1].startsAt);
    const cardMissed = cardEntries.find((item) => item.entryId === missedId);
    assert('в карточке видно, кто и почему поставил отметку',
      cardMissed?.mark?.reason === 'Стол сломался' && cardMissed?.mark?.auto === false);
    assert('визит с порога в карточке отдельно', (card?.visits ?? []).some((item) => item.id === visitId));

    // Стол с бронями удалить нельзя — даже отменёнными: за бронями стоит
    // история платежей. Зал с таким столом, соответственно, тоже.
    r = await asAdmin(`/clubs/yenisey/tables/${seatTableId}`, { method: 'DELETE' });
    check('стол с бронями удалить нельзя', 409, r.status);

    console.log('=== 23. Уборка проверочных данных');
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}/days/${cupDate}`, { method: 'DELETE' });
    check('день с турниром возвращён к шаблону', 200, r.status);
    // Отдельного удаления турнира больше не нужно: он стоял только в этом дне и
    // записей не имел — ушёл вместе с днём.
    r = await asAdmin('/clubs/yenisey/tournaments');
    assert('турнир ушёл вместе с днём', !(r.body ?? []).some((item) => item.id === tournamentId));
    r = await asAdmin(`/clubs/yenisey/tournament-types/${tournamentTypeId}`, { method: 'DELETE' });
    check('тип турнира убран', 204, r.status);
    await asAdmin(`/clubs/yenisey/halls/${hallId}/template`, { method: 'PUT', json: { rules: [] } });
    r = await asAdmin(`/clubs/yenisey/training-types/${trainingTypeId}`, { method: 'DELETE' });
    check('тип тренировки убран', 204, r.status);
    r = await asAdmin(`/clubs/yenisey/tables/${tableId}`, { method: 'DELETE' });
    check('стол проверки убран', 204, r.status);
    r = await asAdmin(`/clubs/yenisey/tables/${twinId}`, { method: 'DELETE' });
    check('стол-двойник убран', 204, r.status);
    r = await asAdmin(`/clubs/yenisey/halls/${hallId}`, { method: 'DELETE' });
    check('пустой зал удалён, хоть он и выбран основным', 204, r.status);

    r = await asAdmin('/clubs/yenisey/me/preferences');
    assert('удалённый зал снят с приоритетных', r.body?.preferredHallId === null);

    r = await asAdmin('/clubs/yenisey/me/preferences', {
      method: 'PUT',
      json: { preferredHallId: originalPreferredHall },
    });
    check('прежний приоритетный зал возвращён', 200, r.status);

    r = await patchSettings(originalSettings);
    check('настройки клуба возвращены в исходное состояние', 200, r.status);
    assert(
      'вернулось всё, а не часть',
      JSON.stringify(r.body) === JSON.stringify(originalSettings),
    );
  }


  console.log('=== 26. Платформенный слой: поиск клубов, мои клубы, мероприятия');

  // Справочник городов открыт без входа: он нужен стартовой странице, куда
  // человек попадает до всякой регистрации.
  r = await call('/cities');
  check('справочник городов открыт без входа', 200, r.status);
  assert('без запроса — крупнейшие, не больше двадцати', Array.isArray(r.body) && r.body.length > 0 && r.body.length <= 20);

  // Справочник — все города РФ, и искать надо по началу: «крас» — это
  // прежде всего Красноярск, а не Красноармейск.
  const cityQuery = (text, extra = '') => call(`/cities?query=${encodeURIComponent(text)}${extra}`);

  r = await cityQuery('крас');
  const krasnoyarsk = (r.body ?? []).find((city) => city.name === 'Красноярск');
  assert('«крас» первым находит Красноярск', r.body?.[0]?.name === 'Красноярск');

  r = await cityQuery('минус');
  const minusinsk = (r.body ?? []).find((city) => city.name === 'Минусинск');
  assert('Минусинск находится по началу названия', minusinsk !== undefined);

  r = await cityQuery('новгород');
  assert('по началу слова — оба Новгорода', (r.body ?? []).filter((city) => city.name.endsWith('Новгород')).length === 2);

  r = await cityQuery('орел');
  assert('«е» находит «ё»: Орёл', (r.body ?? []).some((city) => city.name === 'Орёл'));

  r = await cityQuery('%');
  assert('знак процента — не подстановка', Array.isArray(r.body) && r.body.length === 0);

  r = await cityQuery('а', '&limit=500');
  check('больше пятидесяти подсказок не просят', 400, r.status);

  if (krasnoyarsk) {
    r = await call(`/cities/${krasnoyarsk.id}`);
    check('город читается по идентификатору', 200, r.status);
    assert('тот самый город', r.body?.name === 'Красноярск' && r.body?.region === 'Красноярский край');
  }

  r = await call('/cities/net-takogo-goroda');
  check('неизвестный город', 404, r.status);

  r = await call('/clubs');
  check('поиск клубов без условий открыт без входа', 200, r.status);
  assert('пустой запрос отдаёт все клубы, а не пустоту', (r.body?.length ?? 0) > 0);

  if (krasnoyarsk) {
    r = await call(`/clubs?cityId=${krasnoyarsk.id}`);
    assert(
      '«Енисей» находится по своему городу',
      (r.body ?? []).some((club) => club.slug === 'yenisey'),
    );
  }

  if (minusinsk) {
    // ГЛАВНОЕ правило поиска: клуб находится по городу ЗАЛА, а не только по
    // своему. Иначе клуб с залами в разных регионах нашёлся бы лишь по одному
    // из них, и перенос пояса в зал потерял бы смысл.
    r = await call(`/clubs?cityId=${minusinsk.id}`);
    const found = r.body ?? [];
    assert(
      'клуб находится по городу ЗАЛА, а не только по городу клуба',
      found.some((club) => club.slug === 'sayany' && club.city !== 'Минусинск'),
    );
  }

  // Регион (решение владельца от 30.09.2026): то же правило, что у города, —
  // регион города клуба ИЛИ хотя бы одного его зала.
  r = await call('/cities/regions');
  check('регионы справочника открыты без входа', 200, r.status);
  assert('Красноярский край среди регионов', (r.body ?? []).includes('Красноярский край'));
  assert('регионы по алфавиту и без повторов', (r.body ?? []).every((region, index, all) => index === 0 || all[index - 1] < region));

  const krai = encodeURIComponent('Красноярский край');
  r = await cityQuery('а', `&region=${krai}`);
  assert(
    'подсказки городов сужены регионом',
    (r.body ?? []).length > 0 && (r.body ?? []).every((city) => city.region === 'Красноярский край'),
  );

  if (minusinsk) {
    r = await call(`/clubs?region=${krai}`);
    assert(
      'клуб находится по региону ЗАЛА, а не только по региону клуба',
      (r.body ?? []).some((club) => club.slug === 'sayany' && club.city !== 'Минусинск'),
    );
  }

  r = await call(`/clubs?region=${encodeURIComponent('Камчатский край')}`);
  assert('в чужом регионе «Енисея» нет', !(r.body ?? []).some((club) => club.slug === 'yenisey'));

  r = await call('/clubs?query=%D0%B5%D0%BD%D0%B8%D1%81');
  assert(
    'поиск по обрывку названия в нижнем регистре находит «АНТ «Енисей»»',
    (r.body ?? []).some((club) => club.slug === 'yenisey'),
  );

  // Дальше — от имени свежего человека без единой привязки к клубу.
  // tenantSlug снят намеренно: аккаунт заводится НА ПЛАТФОРМЕ, и вступать
  // куда-либо, чтобы им пользоваться, не нужно.
  r = await post('/auth/register', registration({ tenantSlug: undefined }));
  check('человек платформы заведён без клуба', 201, r.status);
  assert('привязок к клубам у него нет', r.body?.user?.memberships?.length === 0);

  const mineAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
  const asMe = (path, options = {}) =>
    call(path, { ...options, headers: { ...mineAuth, ...(options.headers ?? {}) } });

  r = await asMe('/me/clubs');
  check('мои клубы читаются', 200, r.status);
  assert('своих клубов у новичка нет', r.body?.length === 0);

  r = await asMe('/me/clubs/yenisey', { method: 'PUT' });
  check('клуб отмечен своим', 200, r.status);
  assert('занято первое место', r.body?.[0]?.slot === 1);

  r = await asMe('/me/clubs/yenisey', { method: 'PUT' });
  assert('повторная отметка не заводит дубль', r.body?.length === 1);

  r = await asMe('/me/clubs/sayany', { method: 'PUT' });
  assert('второй клуб занял второе место', r.body?.length === 2 && r.body?.[1]?.slot === 2);

  r = await asMe('/me/clubs/net-takogo-kluba', { method: 'PUT' });
  check('несуществующий клуб отмечать нечем', 404, r.status);

  r = await asMe('/me/clubs/sayany', { method: 'DELETE' });
  assert('отметка снимается', r.body?.length === 1);

  // Лента «Ближайшее в моих клубах»: пять ближайших неповторяющихся — от
  // каждого мероприятия клуба только ближайшее проведение.
  r = await asMe('/me/feed');
  check('лента моих клубов читается', 200, r.status);
  const feed = r.body ?? [];
  assert('в ленте не больше пяти', feed.length <= 5);
  assert(
    'в ленте нет повторов одного мероприятия',
    new Set(feed.map((event) => `${event.club.slug}:${event.kind}:${event.title}`)).size === feed.length,
  );
  assert('лента — по времени', feed.every((event, i) => i === 0 || feed[i - 1].startsAt <= event.startsAt));

  // Открытый список мероприятий клуба: виден без входа, но вошедшему говорит
  // больше — записан ли он сам.
  r = await call('/clubs/yenisey/events');
  check('мероприятия клуба открыты без входа', 200, r.status);
  const anonymous = r.body ?? [];
  assert(
    'анониму не сообщается, записан ли он',
    anonymous.every((event) => event.registered === null),
  );
  // Зал у каждой строки (решение владельца от 30.09.2026): из окна сетки,
  // единственного зала вида или клуба — или честное «неизвестно» (null).
  assert(
    'у каждого мероприятия есть поле зала',
    anonymous.every((event) => 'hall' in event && (event.hall === null || typeof event.hall === 'string')),
  );

  r = await asMe('/clubs/yenisey/events');
  assert(
    'вошедшему сообщается, записан ли он',
    (r.body ?? []).every((event) => typeof event.registered === 'boolean'),
  );

  r = await asMe('/me/bookings');
  check('«Мои записи» читаются', 200, r.status);
  assert('записей у новичка нет', r.body?.length === 0);

  await eventRegistration(asMe);
  await eventAttendance(asMe);
  await playerProfile();
  await coachCard();
  await clubPage();
  await hallScope();
  await personalData();
  await sparring();
  await subscriptions();
  await family();
  await autoNoShow(asMe);
  await notifications();
  await clientNotifications();
  await staffNotifications();
  await digests();
  await webPush();
  await platformNews();
  await rentalSubscription();
  await sparringTypes();
  await visitRating();
  await clubPosts();
  await peopleBirthdays();
  await hallHoursAndRatingGender();
  await favouriteCoaches();
  await platformBilling();
  await clubApplications();
  await eventCancellation();
  await clubEntries();
  await clubSetup();
  await settingsRights();
  await serviceMail();
  await newsletters();

  console.log(`\nИТОГО: успешно ${passed}, провалов ${failed}`);
  process.exitCode = failed === 0 ? 0 : 1;
}

/**
 * Запись на мероприятия: занятие и турнир.
 *
 * Раньше проверялись только списки — сама запись не была покрыта вовсе, хотя
 * это единственное действие, ради которого клиент вообще приходит на страницу
 * клуба. Здесь она и проверяется: запись, дубль, отмена, начавшееся
 * мероприятие и переполнение группы.
 *
 * Мероприятия заводятся прямо здесь и здесь же убираются: сид их не заводит
 * (это данные клуба, а не настройка), а демо-набор на машине может
 * отсутствовать.
 */
async function eventRegistration(asMe) {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 27. Запись на мероприятия — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 27. Запись на занятие и турнир');

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const adminAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
  const asAdmin = (path, options = {}) =>
    call(path, { ...options, headers: { ...adminAuth, ...(options.headers ?? {}) } });

  // Тренер нужен любой: занятие без тренера не заводится вовсе.
  r = await asAdmin('/clubs/yenisey/coaches');
  const coachId = r.body?.[0]?.id;

  if (!coachId) {
    console.log('     тренеров в клубе нет — сценарий пропущен (заведите тренера)');
    return;
  }

  r = await asAdmin('/clubs/yenisey/training-types');
  const trainingTypeId = r.body?.[0]?.id;

  r = await asAdmin('/clubs/yenisey/tournament-types');
  const tournamentTypeId = r.body?.[0]?.id;

  const soon = new Date(Date.now() + 7 * 24 * 3600_000);
  const later = new Date(soon.getTime() + 90 * 60_000);

  // Вместимость 1: ровно на ней и проверяется переполнение группы. Лимит мест
  // констрейнтом не выражается, его держит блокировка строки в сервисе, и без
  // этого сценария поломка блокировки прошла бы незамеченной.
  r = await asAdmin('/clubs/yenisey/training-sessions', {
    method: 'POST',
    json: {
      trainingTypeId,
      coachId,
      startsAt: soon.toISOString(),
      endsAt: later.toISOString(),
      capacity: 1,
    },
  });
  check('занятие заведено', 201, r.status);
  const sessionId = r.body?.id;
  assert('тренер приехал вместе с занятием', typeof r.body?.coachName === 'string');
  assert('мест занято ноль', r.body?.bookedCount === 0);

  r = await asAdmin('/clubs/yenisey/training-sessions', {
    method: 'POST',
    json: {
      trainingTypeId,
      coachId,
      startsAt: later.toISOString(),
      endsAt: soon.toISOString(),
      capacity: 4,
    },
  });
  check('занятие, кончающееся раньше начала, отклонено', 400, r.status);

  r = await asAdmin('/clubs/yenisey/tournaments', {
    method: 'POST',
    json: { tournamentTypeId, startsAt: soon.toISOString(), endsAt: later.toISOString() },
  });
  check('турнир заведён', 201, r.status);
  const tournamentId = r.body?.id;

  // --- Открытый список отдаёт оба вида и различает их.
  r = await call('/clubs/yenisey/events');
  const events = r.body ?? [];
  const session = events.find((event) => event.id === sessionId);
  assert('занятие попало в открытый список', session?.kind === 'TRAINING');
  assert('у занятия известно окончание', typeof session?.endsAt === 'string');
  assert('у занятия видны свободные места', session?.freeSeats === 1 && session?.capacity === 1);
  assert(
    'у турнира лимита мест нет',
    events.find((event) => event.id === tournamentId)?.freeSeats === null,
  );

  // --- Запись клиента.
  r = await asMe(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'POST' });
  check('запись на занятие', 201, r.status);
  assert('запись вернулась строкой списка', r.body?.kind === 'TRAINING');
  assert('идентификатор — занятия, а не строки записи', r.body?.id === sessionId);

  r = await asMe(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'POST' });
  check('повторная запись на занятие отклонена', 409, r.status);

  r = await asMe(`/clubs/yenisey/tournaments/${tournamentId}/registration`, { method: 'POST' });
  check('запись на турнир', 201, r.status);

  r = await asMe('/clubs/yenisey/events');
  const mine = (r.body ?? []).find((event) => event.id === sessionId);
  assert('вошедший видит себя записанным', mine?.registered === true);
  assert('состав записавшихся отдаётся сокращённым', /^\S+ \S\.$/.test(mine?.participants?.[0] ?? ''));
  assert('мест не осталось', mine?.freeSeats === 0);

  // --- Окно мероприятия: открыто без входа, записавшиеся — кружками.
  // Описание пишется у типа — проверяем, что оно доходит до окна, и
  // возвращаем прежнее: тип настоящий, клубный.
  r = await asAdmin('/clubs/yenisey/training-types');
  const trainingType = (r.body ?? []).find((type) => type.id === trainingTypeId);
  r = await asAdmin(`/clubs/yenisey/training-types/${trainingTypeId}`, {
    method: 'PATCH',
    json: { name: trainingType?.name, price: trainingType?.price, description: '  Проверка описания  ' },
  });
  check('описание типа занятия сохранено', 200, r.status);
  assert('описание обрезано по краям', r.body?.description === 'Проверка описания');

  r = await call(`/clubs/yenisey/events/training/${sessionId}`);
  check('окно занятия открыто без входа', 200, r.status);
  assert('окно — того же занятия', r.body?.id === sessionId && r.body?.kind === 'TRAINING');
  assert('описание типа дошло до окна', r.body?.description === 'Проверка описания');
  assert('тренер — со ссылкой на карточку', r.body?.coach?.id === coachId);
  assert('клуб окна назван', r.body?.club?.slug === 'yenisey');
  assert('записавшийся взрослый — кружком со ссылкой', typeof r.body?.people?.[0]?.userId === 'string');
  assert('имя в кружке сокращено', /^\S+ \S\.$/.test(r.body?.people?.[0]?.name ?? ''));
  assert('анониму отметка «записан» пустая', r.body?.registered === null);

  r = await asAdmin(`/clubs/yenisey/training-types/${trainingTypeId}`, {
    method: 'PATCH',
    json: { name: trainingType?.name, price: trainingType?.price, description: trainingType?.description ?? null },
  });
  check('описание типа возвращено', 200, r.status);

  r = await asMe(`/clubs/yenisey/events/tournament/${tournamentId}`);
  check('окно турнира', 200, r.status);
  assert('в окне турнира вошедший записан', r.body?.registered === true);
  assert('у турнира тренера нет', r.body?.coach === null);

  r = await call(`/clubs/yenisey/events/tournament/${sessionId}`);
  check('занятие по адресу турнира не находится', 404, r.status);

  r = await call(`/clubs/yenisey/events/party/${sessionId}`);
  check('неизвестный вид мероприятия отклонён', 400, r.status);

  r = await call(`/clubs/yenisey/events/training/${sessionId}?for=${sessionId}`);
  check('окно за ребёнка без входа не открывается', 401, r.status);

  r = await asMe('/me/bookings');
  const kinds = (r.body ?? []).map((entry) => entry.kind);
  assert('обе записи видны в «Моих записях»', kinds.includes('TRAINING') && kinds.includes('TOURNAMENT'));

  // --- Переполнение группы: второй клиент в группу на одного не помещается.
  r = await post('/auth/register', registration({ tenantSlug: undefined }));
  const otherAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
  const asOther = (path, options = {}) =>
    call(path, { ...options, headers: { ...otherAuth, ...(options.headers ?? {}) } });

  r = await asOther(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'POST' });
  check('в переполненную группу записаться нельзя', 409, r.status);

  // --- Отмена. Занятие через неделю — по политике «Енисея» списывается 0%.
  r = await asMe(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'DELETE' });
  check('отмена записи на занятие', 200, r.status);
  assert('запись отменена', r.body?.status === 'CANCELLED');
  assert('заранее — без списания', r.body?.chargePercent === 0);

  r = await asMe(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'DELETE' });
  check('повторная отмена не находит записи', 404, r.status);

  r = await asOther(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'POST' });
  check('освободившееся место достаётся другому', 201, r.status);

  r = await asMe(`/clubs/yenisey/tournaments/${tournamentId}/registration`, { method: 'DELETE' });
  check('отмена записи на турнир', 200, r.status);
  const firstEntry = r.body?.entryId;
  assert('до начала запись отменяемая, после отмены — нет', r.body?.cancellable === false);

  // Отменил и записался снова: у турнира две строки одного человека. Раньше
  // отмена находила старую отменённую и отвечала «уже нельзя отменить».
  r = await asMe(`/clubs/yenisey/tournaments/${tournamentId}/registration`, { method: 'POST' });
  check('повторная запись на турнир после отмены', 201, r.status);
  const secondEntry = r.body?.entryId;
  assert('ответ — новая запись, а не старая отменённая', r.body?.status === 'BOOKED' && secondEntry !== firstEntry);
  assert('живая запись отменяемая', r.body?.cancellable === true);

  r = await asMe('/me/bookings');
  const cupEntries = (r.body ?? []).filter((entry) => entry.id === tournamentId);
  assert('в «Моих записях» обе строки, с разными ключами', cupEntries.length === 2 && new Set(cupEntries.map((entry) => entry.entryId)).size === 2);

  r = await asMe(`/clubs/yenisey/tournaments/${tournamentId}/registration`, { method: 'DELETE' });
  check('повторная отмена живой записи', 200, r.status);
  assert('отменена именно живая', r.body?.entryId === secondEntry && r.body?.status === 'CANCELLED');

  // --- Уборка. Занятие с записями не удаляется — сначала снимаем чужую.
  r = await asOther(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'DELETE' });
  check('чужая запись снята', 200, r.status);

  r = await asAdmin(`/clubs/yenisey/training-sessions/${sessionId}`, { method: 'DELETE' });
  check('занятие с историей записей не удаляется', 409, r.status);

  r = await asAdmin(`/clubs/yenisey/tournaments/${tournamentId}`, { method: 'DELETE' });
  check('турнир с историей записей не удаляется', 409, r.status);
}

/**
 * Отметка на занятии и турнире.
 *
 * Мероприятия заводятся с началом через несколько секунд: записаться на
 * начавшееся нельзя, а отметить не начавшееся — тоже нельзя. Ни в одну сетку
 * они не поставлены, и это часть проверки: «Требует отметки» собирается по
 * всему клубу, а не из окон зала.
 */
async function eventAttendance(asMe) {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 28. Отметка на мероприятиях — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 28. Отметка на занятии и турнире');

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const adminAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
  const asAdmin = (path, options = {}) =>
    call(path, { ...options, headers: { ...adminAuth, ...(options.headers ?? {}) } });

  r = await asAdmin('/clubs/yenisey/coaches');
  const coachId = r.body?.[0]?.id;

  r = await asAdmin('/clubs/yenisey/halls');
  const anyHall = r.body?.[0];

  if (!coachId || !anyHall) {
    console.log('     в клубе нет тренера или зала — сценарий пропущен');
    return;
  }

  r = await asAdmin('/clubs/yenisey/training-types');
  const trainingTypeId = r.body?.[0]?.id;
  r = await asAdmin('/clubs/yenisey/tournament-types');
  const tournamentTypeId = r.body?.[0]?.id;

  const startsAt = new Date(Date.now() + 4_000);
  const endsAt = new Date(startsAt.getTime() + 60 * 60_000);

  r = await asAdmin('/clubs/yenisey/training-sessions', {
    method: 'POST',
    json: {
      trainingTypeId,
      coachId,
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
      capacity: 4,
    },
  });
  check('занятие через секунды заведено', 201, r.status);
  const sessionId = r.body?.id;

  r = await asAdmin('/clubs/yenisey/tournaments', {
    method: 'POST',
    json: { tournamentTypeId, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() },
  });
  check('турнир через секунды заведён', 201, r.status);
  const tournamentId = r.body?.id;

  r = await asMe(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'POST' });
  check('запись на занятие до начала', 201, r.status);
  r = await asMe(`/clubs/yenisey/tournaments/${tournamentId}/registration`, { method: 'POST' });
  check('запись на турнир до начала', 201, r.status);

  // Идентификаторы записей — из смены: по ним и отмечают.
  const deskToday = () =>
    asAdmin(`/clubs/yenisey/desk/halls/${anyHall.id}/days/${dateIn(anyHall.timezone, 0)}`);
  const entryOf = (desk, id) =>
    (desk?.pending?.events ?? []).find((event) => event.id === id)?.participants?.[0]?.entryId;

  const waitUntil = async (moment) => {
    const left = moment.getTime() - Date.now();
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left + 300));
  };

  await waitUntil(startsAt);

  r = await deskToday();
  check('смена открыта', 200, r.status);
  const trainingEntry = entryOf(r.body, sessionId);
  const tournamentEntry = entryOf(r.body, tournamentId);
  assert('начавшееся занятие вне сетки — в «Требует отметки»', typeof trainingEntry === 'string');
  assert('начавшийся турнир вне сетки — там же', typeof tournamentEntry === 'string');
  const pendingSession = (r.body?.pending?.events ?? []).find((event) => event.id === sessionId);
  assert('идущее занятие — в фазе «идёт»', pendingSession?.phase === 'ONGOING');
  assert('у ждущего занятия есть срок автонеявки', typeof pendingSession?.autoNoShowAt === 'string');

  r = await asMe(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'DELETE' });
  check('отмена начавшегося занятия отклонена', 400, r.status);
  r = await asMe(`/clubs/yenisey/tournaments/${tournamentId}/registration`, { method: 'DELETE' });
  check('отмена начавшегося турнира отклонена', 400, r.status);

  r = await asMe('/me/bookings');
  const startedEntry = (r.body ?? []).find((entry) => entry.entryId === trainingEntry);
  assert('начавшееся занятие в «Моих записях» — без отмены', startedEntry?.cancellable === false);
  assert('у записи свой идентификатор, не занятия', startedEntry?.id === sessionId && startedEntry?.entryId !== sessionId);

  const batch = '/clubs/yenisey/desk/attendance';

  r = await asAdmin(batch, {
    method: 'POST',
    json: {
      marks: [
        { kind: 'TRAINING', entryId: trainingEntry, status: 'ATTENDED' },
        { kind: 'TRAINING', entryId: trainingEntry, status: 'ATTENDED' },
      ],
    },
  });
  check('одна запись дважды в пакете отклонена', 400, r.status);

  r = await asAdmin(batch, { method: 'POST', json: { marks: [] } });
  check('пустой пакет отклонён', 400, r.status);

  r = await asAdmin(batch, {
    method: 'POST',
    json: {
      marks: [
        { kind: 'TOURNAMENT', entryId: tournamentEntry, status: 'ATTENDED' },
        { kind: 'TRAINING', entryId: trainingEntry, status: 'ATTENDED' },
      ],
    },
  });
  check('пакетная отметка', 200, r.status);
  assert(
    'ответ — в порядке запроса, обе отмечены',
    r.body?.[0]?.kind === 'TOURNAMENT' &&
      r.body?.[1]?.kind === 'TRAINING' &&
      r.body.every((item) => item.status === 'ATTENDED' && item.changed === true),
  );

  r = await deskToday();
  const stillPending = (r.body?.pending?.events ?? []).map((event) => event.id);
  assert('отмеченные ушли из «Требует отметки»', !stillPending.includes(sessionId) && !stillPending.includes(tournamentId));
  // Вне сетки занятие не видно ни в одном зале: после отметки ему остаётся
  // только список мероприятий дня без сетки — иначе оно пропало бы с экрана.
  assert(
    'отмеченное занятие вне сетки видно в смене дня',
    (r.body?.unplaced ?? []).some((event) => event.id === sessionId && event.participants.length === 1),
  );

  r = await asAdmin(`${batch}/training/${trainingEntry}`, {
    method: 'PUT',
    json: { status: 'NO_SHOW', reason: 'Отметили по ошибке' },
  });
  check('присутствие исправлено на неявку с причиной', 200, r.status);

  r = await asAdmin(`${batch}/training/${trainingEntry}/history`);
  assert(
    'история занятия: отметка и исправление',
    r.body?.length === 2 && r.body?.[1]?.reason === 'Отметили по ошибке',
  );

  r = await asAdmin(`${batch}/tournament/${trainingEntry}`, { method: 'PUT', json: { status: 'ATTENDED' } });
  check('запись занятия по адресу турнира не находится', 404, r.status);
}

/**
 * Джоба автонеявки — только по явной просьбе.
 *
 * Нужны API с `ATTENDANCE_JOB=on ATTENDANCE_JOB_INTERVAL=10s` и
 * `SMOKE_AUTO_NO_SHOW=1` здесь. На время секции срок автонеявки клуба
 * опускается до минуты, и джоба закроет неявкой ВСЕ неотмеченные записи
 * клуба, закончившиеся в учётном окне больше минуты назад, — не только
 * заведённые смоуком. На базе разработки это законно, на чужой — нет.
 * Настройки клуба секция возвращает как были.
 */
async function autoNoShow(asMe) {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (process.env.SMOKE_AUTO_NO_SHOW !== '1' || !adminEmail || !adminPassword) {
    console.log('\n=== 29. Джоба автонеявки — ПРОПУЩЕНА (нужны SMOKE_AUTO_NO_SHOW=1 и API с ATTENDANCE_JOB=on)');
    return;
  }

  console.log('\n=== 29. Джоба автонеявки');

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const adminAuth = { Authorization: `Bearer ${r.body?.accessToken ?? ''}` };
  const asAdmin = (path, options = {}) =>
    call(path, { ...options, headers: { ...adminAuth, ...(options.headers ?? {}) } });

  r = await asAdmin('/clubs/yenisey/coaches');
  const coachId = r.body?.[0]?.id;
  r = await asAdmin('/clubs/yenisey/training-types');
  const trainingTypeId = r.body?.[0]?.id;

  if (!coachId || !trainingTypeId) {
    console.log('     в клубе нет тренера или типа тренировки — сценарий пропущен');
    return;
  }

  r = await asAdmin('/clubs/yenisey/settings');
  const original = {
    attendanceReminderAfterMinutes: r.body?.attendanceReminderAfterMinutes,
    attendanceAutoNoShowAfterMinutes: r.body?.attendanceAutoNoShowAfterMinutes,
  };
  const noShowPercent = r.body?.noShowChargePercent;

  try {
    r = await asAdmin('/clubs/yenisey/settings', {
      method: 'PATCH',
      json: { attendanceReminderAfterMinutes: 0, attendanceAutoNoShowAfterMinutes: 1 },
    });
    check('срок автонеявки опущен до минуты', 200, r.status);

    const startsAt = new Date(Date.now() + 3_000);
    const endsAt = new Date(startsAt.getTime() + 3_000);

    r = await asAdmin('/clubs/yenisey/training-sessions', {
      method: 'POST',
      json: {
        trainingTypeId,
        coachId,
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
        capacity: 2,
      },
    });
    check('короткое занятие заведено', 201, r.status);
    const sessionId = r.body?.id;

    r = await asMe(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'POST' });
    check('запись на короткое занятие', 201, r.status);
    const entryId = r.body?.entryId;

    // Минута после окончания плюс интервал джобы с запасом.
    const deadline = endsAt.getTime() + 150_000;
    let entry = null;

    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      r = await asMe('/me/bookings');
      entry = (r.body ?? []).find((item) => item.entryId === entryId);
      if (entry?.status !== 'BOOKED') break;
    }

    assert('джоба поставила неявку', entry?.status === 'NO_SHOW');
    assert('списание — по проценту клуба', entry?.chargePercent === noShowPercent);

    r = await asAdmin(`/clubs/yenisey/desk/attendance/training/${entryId}/history`);
    const auto = r.body?.[0];
    assert(
      'в журнале — система, без автора и с причиной',
      r.body?.length === 1 && auto?.auto === true && auto?.by === null && String(auto?.reason ?? '').includes('не отмечено'),
    );

    r = await asAdmin(`/clubs/yenisey/desk/attendance/training/${entryId}`, {
      method: 'PUT',
      json: { status: 'ATTENDED' },
    });
    check('исправить автонеявку без причины нельзя', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/desk/attendance/training/${entryId}`, {
      method: 'PUT',
      json: { status: 'ATTENDED', reason: 'Забыли отметить' },
    });
    check('автонеявка исправлена администратором', 200, r.status);
    assert('после исправления — полное списание', r.body?.status === 'ATTENDED' && r.body?.chargePercent === 100);
  } finally {
    r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: original });
    check('сроки присутствия клуба возвращены', 200, r.status);
  }
}

/**
 * Профиль игрока: аватар, инвентарь, достижения, разряд и его проверка клубом.
 *
 * Свои пробные учётки, а не общая `asMe`: нужны взрослый и ребёнок в
 * «Енисее» и посторонний из другого клуба — у каждого свои права на чужой
 * профиль. Картинки делает `sharp` из зависимостей API: JPEG с EXIF и
 * координатами нужен настоящий, иначе проверять выброс метаданных не на чем.
 */
/**
 * Абонементы: продажа, списание визита при записи, возврат при отмене и
 * судьба визита при неявке.
 *
 * Здесь проверяется то, чего не видят ни типы, ни юнит-тесты правил: что
 * визит списывается в одной транзакции с записью, что гонка двух записей при
 * одном визите разводится блокировкой, и что при неявке визит не возвращается,
 * а при прощении — возвращается.
 */
async function subscriptions() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 34. Абонементы — ПРОПУЩЕНЫ (нет учётки администратора)');
    return;
  }

  console.log('\n=== 34. Абонементы');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asAdmin = as(r.body?.accessToken ?? '');

  // Учётка абонементов — одна и та же во всех прогонах, в отличие от
  // остальных разделов.
  //
  // Журнал абонементов не удаляется ничем и ни под каким флагом, а значит,
  // клиент, на чьи записи он ссылается, остаётся в базе навсегда (см.
  // `ledgerLocked` в clean-probes). Свежая учётка на каждый прогон копила бы
  // такой несносимый остаток без предела — эта копится один раз.
  const clientEmail = 'probe-subscriptions@example.com';

  r = await post('/auth/register', registration({ email: clientEmail, lastName: 'Абонементов', firstName: 'Роман' }));

  if (r.status === 409) {
    r = await post('/auth/login', { email: clientEmail, password: PASSWORD });
    check('учётка абонементов прошлых прогонов открыта', 200, r.status);
  } else {
    check('учётка абонементов заведена', 201, r.status);
  }

  const clientId = r.body?.user?.id;
  const asClient = as(r.body?.accessToken ?? '');

  // Остатки прошлых прогонов гасятся: подходящий абонемент выбирает сервер
  // сам, и забытый визит увёл бы проверку на чужую строку.
  for (const stale of (await asClient('/me/subscriptions')).body ?? []) {
    if (stale.club?.slug === 'yenisey' && stale.remainingVisits > 0) {
      await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions/${stale.id}/adjust`, {
        method: 'POST',
        json: { delta: -stale.remainingVisits, reason: 'Уборка перед проверкой' },
      });
    }
  }

  // Тренер занятий — тоже постоянный, и по той же причине: занятие, на которое
  // записывались абонементом, уборка не снесёт, а значит, не снесёт и тренера.
  // Первый попавшийся тренер клуба оставлял бы по такой учётке за прогон.
  const coachEmail = 'probe-subscriptions-coach@example.com';

  r = await post('/auth/register', registration({ email: coachEmail, lastName: 'Тренеров', firstName: 'Абонемент' }));

  if (r.status === 409) {
    r = await post('/auth/login', { email: coachEmail, password: PASSWORD });
  }

  const coachId = r.body?.user?.id;
  await asAdmin(`/clubs/yenisey/people/${coachId}/roles`, { method: 'PUT', json: { roles: ['COACH'] } });

  r = await asAdmin('/clubs/yenisey/training-types');
  const trainingTypeId = (r.body ?? [])[0]?.id;

  if (!trainingTypeId || !coachId) {
    console.log('  ПРОПУЩЕНО: в клубе нет типа тренировки');
    return;
  }

  // --- Тариф
  const planBody = {
    // Имя с точным префиксом уборки («Тариф проверки ») — иначе тариф
    // переживёт clean-probes и останется в клубе навсегда.
    name: 'Тариф проверки визитов',
    visitsCount: 1,
    durationDays: 30,
    price: 100000,
    trainingTypeIds: [trainingTypeId],
    tournamentTypeIds: [],
  };

  r = await asClient('/clubs/yenisey/subscription-plans', { method: 'POST', json: planBody });
  check('клиент тарифы не заводит', 403, r.status);

  r = await asAdmin('/clubs/yenisey/subscription-plans', {
    method: 'POST',
    json: { ...planBody, visitsCount: null, durationDays: null },
  });
  check('вечный безлимит отклонён', 400, r.status);

  // Тариф, как и учётка, один на все прогоны: проданные по нему абонементы
  // переживают уборку (журнал), а вместе с ними переживёт её и он сам.
  r = await asAdmin('/clubs/yenisey/subscription-plans');
  let planId = (r.body ?? []).find((plan) => plan.name === planBody.name)?.id;

  if (planId) {
    r = await asAdmin(`/clubs/yenisey/subscription-plans/${planId}`, { method: 'PATCH', json: planBody });
    check('тариф прошлых прогонов подхвачен', 200, r.status);
  } else {
    r = await asAdmin('/clubs/yenisey/subscription-plans', { method: 'POST', json: planBody });
    check('тариф заведён', 201, r.status);
    planId = r.body?.id;
  }

  // --- Продажа. Зал продажи задаёт и пояс, по которому кончится срок, и
  // смену, в деньгах которой продажа видна.
  r = await asAdmin('/clubs/yenisey/halls');
  const halls = r.body ?? [];
  const hallId = halls[0]?.id;

  r = await asClient(`/clubs/yenisey/people/${clientId}/subscriptions`, { method: 'POST', json: { planId, hallId } });
  check('клиент себе абонемент не продаёт', 403, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions`, {
    method: 'POST',
    json: { planId, hallId: 'net-takogo-zala' },
  });
  check('продажа в чужой зал отклонена', 404, r.status);

  if (halls.length > 1) {
    r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions`, { method: 'POST', json: { planId } });
    check('без зала при нескольких залах — отказ', 400, r.status);
  }

  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions`, {
    method: 'POST',
    json: { planId, hallId },
  });
  check('абонемент продан', 201, r.status);
  const subscriptionId = r.body?.id;
  assert('визиты и срок сняты с тарифа', r.body?.remainingVisits === 1 && r.body?.expiresAt !== null);
  assert('цена зафиксирована', r.body?.priceAtPurchase === 100000);

  // Деньги дня: продажа видна в зале продажи и только в нём. По клубу её
  // показывала бы каждая смена, и одни деньги посчитались бы дважды.
  const saleDate = dateIn(halls[0].timezone, 0);
  r = await asAdmin(`/clubs/yenisey/desk/halls/${hallId}/days/${saleDate}`);
  const money = r.body?.money;
  assert('продажа попала в деньги своего зала', (money?.subscriptionSales?.count ?? 0) > 0);
  assert(
    'и осталась рядом с итогом услуг, а не внутри него',
    money?.total === money?.tables + money?.trainings + money?.tournaments,
  );

  const otherHall = halls.find((hall) => hall.id !== hallId);

  if (otherHall) {
    r = await asAdmin(`/clubs/yenisey/desk/halls/${otherHall.id}/days/${dateIn(otherHall.timezone, 0)}`);
    assert('в чужом зале этой продажи нет', (r.body?.money?.subscriptionSales?.count ?? 0) === 0);
  }

  /** Остаток визитов глазами самого клиента: он же его и видит в кабинете. */
  const remaining = async () => {
    const mine = (await asClient('/me/subscriptions')).body ?? [];

    return mine.find((item) => item.id === subscriptionId)?.remainingVisits;
  };

  // --- Запись: визит списывается вместе с ней
  const startsAt = new Date(Date.now() + 5_000);
  const endsAt = new Date(startsAt.getTime() + 60 * 60_000);
  const session = async (capacity = 4) =>
    (
      await asAdmin('/clubs/yenisey/training-sessions', {
        method: 'POST',
        json: {
          trainingTypeId,
          coachId,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
          capacity,
        },
      })
    ).body?.id;

  const first = await session();
  const second = await session();

  r = await asClient(`/clubs/yenisey/events`);
  const hint = (r.body ?? []).find((event) => event.id === first);
  assert('подсказка у кнопки — абонементом', hint?.payWith?.subscriptionId === subscriptionId);

  // Гонка: два параллельных запроса при одном визите. Один платит
  // абонементом, второй — по цене; минуса на балансе не бывает.
  const [one, two] = await Promise.all([
    asClient(`/clubs/yenisey/trainings/${first}/booking`, { method: 'POST' }),
    asClient(`/clubs/yenisey/trainings/${second}/booking`, { method: 'POST' }),
  ]);

  check('первая запись создана', 201, one.status);
  check('вторая запись создана', 201, two.status);
  const paid = [one, two].filter((response) => response.body?.paidBy !== null);
  assert('абонементом оплачена ровно одна запись', paid.length === 1, `оплачено: ${paid.length}`);
  assert('вторая пошла по цене', [one, two].some((response) => response.body?.paidBy === null));
  assert('визитов не осталось', (await remaining()) === 0);

  const bySub = paid[0];
  assert('исход отмены — визит вернётся', bySub.body?.cancelOutcome === 'REFUND');
  assert('процент отмены у абонемента не показывается', bySub.body?.cancelChargePercentNow === null);

  // --- Отмена возвращает визит (мягкое правило клуба — по умолчанию)
  r = await asClient(`/clubs/yenisey/trainings/${bySub.body.id}/booking`, { method: 'DELETE' });
  check('запись абонементом отменена', 200, r.status);
  assert('визит вернулся', (await remaining()) === 1);

  // --- Неявка визит не возвращает, прощение — возвращает
  r = await asClient(`/clubs/yenisey/trainings/${bySub.body.id}/booking`, { method: 'POST' });
  check('записался снова', 201, r.status);
  assert('визит снова списан', (await remaining()) === 0);

  const entryId = r.body?.entryId;
  await new Promise((resolve) => setTimeout(resolve, Math.max(startsAt.getTime() - Date.now() + 500, 0)));

  r = await asAdmin(`/clubs/yenisey/desk/attendance/training/${entryId}`, { method: 'PUT', json: { status: 'NO_SHOW' } });
  check('неявка отмечена', 200, r.status);
  assert('процент неявки по абонементу — 100', r.body?.chargePercent === 100);
  assert('визит не вернулся', (await remaining()) === 0);

  r = await asAdmin(`/clubs/yenisey/desk/attendance/training/${entryId}`, {
    method: 'PUT',
    json: { status: 'NO_SHOW', waiveCharge: true, reason: 'Проверка прощения' },
  });
  check('неявка прощена', 200, r.status);
  assert('визит вернулся', (await remaining()) === 1);

  // --- Покрытие тарифа. Проверяется, ПОКА абонемент действует: у выбранного
  // абонемента правило защищает купленное, а не тариф сам по себе.
  r = await asAdmin(`/clubs/yenisey/subscription-plans/${planId}`, {
    method: 'PATCH',
    json: { ...planBody, trainingTypeIds: [] },
  });
  check('услугу из проданного тарифа не убрать', 409, r.status);

  // --- Корректировка
  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions/${subscriptionId}/adjust`, {
    method: 'POST',
    json: { delta: -1, reason: '   ' },
  });
  check('корректировка без причины отклонена', 400, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions/${subscriptionId}/adjust`, {
    method: 'POST',
    json: { delta: -5, reason: 'Больше, чем есть' },
  });
  check('корректировка ниже нуля отклонена', 400, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions/${subscriptionId}/adjust`, {
    method: 'POST',
    json: { delta: -1, reason: 'Возврат абонемента' },
  });
  check('корректировка до нуля прошла', 201, r.status);
  assert('остаток ноль', r.body?.remainingVisits === 0);

  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions/${subscriptionId}/ledger`);
  const reasons = (r.body ?? []).map((row) => row.reason);
  assert('в журнале нет строк «сгорел»', !reasons.includes('VISIT_BURNED'));
  assert('журнал сошёлся с остатком', (r.body ?? []).reduce((sum, row) => sum + row.delta, 0) === 0);

  // --- История абонементов клуба: тот же журнал, но по всему клубу сразу.
  r = await asClient('/clubs/yenisey/subscriptions/ledger');
  check('клиенту история клуба закрыта', 403, r.status);

  r = await asAdmin('/clubs/yenisey/subscriptions/ledger?limit=200');
  check('история клуба читается', 200, r.status);
  assert('движения этого абонемента в ней есть',
    (r.body?.items ?? []).some((row) => row.subscriptionId === subscriptionId));
  assert('у строки есть владелец и тариф',
    (r.body?.items ?? []).every((row) => typeof row.person?.fullName === 'string' && typeof row.planName === 'string'));
  assert('всего движений не меньше показанных', (r.body?.total ?? 0) >= (r.body?.items ?? []).length);

  r = await asAdmin('/clubs/yenisey/subscriptions/ledger?search=Абонементов');
  assert('поиск по фамилии сужает выборку',
    (r.body?.items ?? []).every((row) => row.person?.fullName?.includes('Абонементов')));

  r = await asAdmin('/clubs/yenisey/subscriptions/ledger?search=Нетаковогочеловека');
  assert('по незнакомой фамилии пусто', (r.body?.total ?? -1) === 0);

  // --- Изоляция клубов
  r = await asAdmin(`/clubs/sayany/people/${clientId}/subscriptions`, { method: 'POST', json: { planId } });
  assert('чужой клуб не отдаёт продажу', r.status === 403 || r.status === 404, `получено ${r.status}`);

  r = await asAdmin('/clubs/sayany/subscriptions/ledger');
  assert('и чужую историю не показывает', r.status === 403 || r.status === 404, `получено ${r.status}`);
}

/**
 * Спарринг: стол, который берёт тренер.
 *
 * Здесь проверяется то, чего не видят типы: что маршрут закрыт всем, кроме
 * тренера, что бронь занимает стол наравне с клиентской, что ученик в ней не
 * записан и что на смене она приходит с пометкой.
 */
async function sparring() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 33. Спарринг — ПРОПУЩЕН (нет учётки администратора)');
    return;
  }

  console.log('\n=== 33. Спарринг тренера');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asAdmin = as(r.body?.accessToken ?? '');

  r = await post('/auth/register', registration({ lastName: 'Спаррингов', firstName: 'Илья' }));
  const coachId = r.body?.user?.id;
  const asCoach = as(r.body?.accessToken ?? '');

  r = await post('/auth/register', registration({ lastName: 'Игроков', firstName: 'Семён' }));
  const asClient = as(r.body?.accessToken ?? '');

  // Клиенту этот маршрут закрыт и до, и после того, как у кого-то появится
  // роль тренера: решает роль, а не наличие карточки.
  r = await asClient('/clubs/yenisey/coach/sparring');
  check('клиенту спарринг закрыт', 403, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${coachId}/roles`, { method: 'PUT', json: { roles: ['COACH'] } });
  check('роль тренера выдана', 200, r.status);

  r = await asCoach('/clubs/yenisey/booking/halls');
  const hall = (r.body ?? []).find((item) => item.bookingStep);
  assert('тренер видит залы клуба', hall !== undefined);

  // Свободное время ищется в сетке, а не выдумывается: у зала свой пояс и своё
  // расписание, и «завтра в 12:00» может быть закрыто шаблоном недели.
  const date = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  r = await asCoach(`/clubs/yenisey/booking/halls/${hall?.id}/days/${date}`);
  check('сетка дня открыта тренеру', 200, r.status);

  const table = (r.body?.tables ?? [])[0];
  const step = r.body?.stepMinutes ?? 30;
  const free = freeMinute(table?.busy ?? [], r.body?.earliestMinute ?? 0, step, 60);

  if (!table || free === null) {
    console.log('  ПРОПУЩЕНО: в этот день нет свободного часа — сценарий не показателен');
    return;
  }

  // Минуты сетки — местные, в поясе ЗАЛА. Перевод в момент времени повторяет
  // веб: собрать «наивное» время и подогнать его двумя проходами.
  const payload = {
    tableId: table.tableId,
    startsAt: instantAt(date, free, hall.timezone),
    durationMinutes: 60,
    withRobot: false,
  };

  r = await asClient('/clubs/yenisey/coach/sparring', { method: 'POST', json: payload });
  check('клиент спарринг не заводит', 403, r.status);

  r = await asCoach('/clubs/yenisey/coach/sparring', { method: 'POST', json: payload });
  check('тренер взял стол', 201, r.status);
  const sparringId = r.body?.id;
  assert('цена посчитана сервером', typeof r.body?.price === 'number' && r.body.price > 0);

  r = await asCoach('/clubs/yenisey/coach/sparring');
  assert('спарринг в своём списке', (r.body ?? []).some((b) => b.id === sparringId));

  // Занятое тренером время занято для всех: разводит их exclusion-констрейнт,
  // а не проверка в коде.
  r = await asClient('/clubs/yenisey/booking/bookings', { method: 'POST', json: payload });
  check('клиент на это время не влезет', 400, r.status);

  r = await asAdmin(`/clubs/yenisey/desk/bookings?from=${date}`);
  const seen = (r.body ?? []).find((b) => b.id === sparringId);
  assert('на смене видно как спарринг', seen?.sparring === true);
  assert('и за столом — тренер', seen?.client?.fullName?.startsWith('Спаррингов') === true);

  // Тренер — не клиент, и в клиентских списках его спарринга нет.
  r = await asCoach('/me/bookings');
  check('тренеру «мои записи» открыты как чтение', 200, r.status);
  assert('но спарринга там нет', !(r.body ?? []).some((e) => e.id === sparringId));

  // Деньги спарринга: заблаговременная отмена бесплатна, неявка стоит всей
  // аренды. Клубная политика отмены к тренеру не применяется — у неё другой
  // адресат (решение владельца от 20.09.2026).
  r = await asCoach('/clubs/yenisey/coach/sparring');
  const mine = (r.body ?? []).find((b) => b.id === sparringId);
  assert('отмена спарринга обещана бесплатной', mine?.cancelChargePercentNow === 0);

  r = await asCoach(`/clubs/yenisey/coach/sparring/${sparringId}`, { method: 'DELETE' });
  check('тренер отменил спарринг', 200, r.status);
  assert('и не списано ничего', r.body?.chargePercent === 0);

  r = await asClient('/clubs/yenisey/booking/bookings', { method: 'POST', json: payload });
  check('после отмены время снова свободно', 201, r.status);
}

/** Первая минута сетки, где подряд свободно `needed` минут. */
function freeMinute(busy, earliest, step, needed) {
  const CLOSE = 24 * 60;

  for (let minute = Math.max(earliest, 10 * 60); minute + needed <= CLOSE; minute += step) {
    const clash = busy.some((span) => minute < span.endMinute && span.startMinute < minute + needed);

    if (!clash) {
      return minute;
    }
  }

  return null;
}

/**
 * Карточка тренера: кто правит, что видно без входа, куда девается фото.
 *
 * Здесь проверяется ровно то, чего не видят типы: что маршруты закрыты ролью
 * именно в этом клубе, что публичная страница и фотография отдаются анониму, и
 * что негодный адрес соцсети не доезжает до базы.
 */
async function coachCard() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 32. Карточка тренера — ПРОПУЩЕН (нет учётки администратора)');
    return;
  }

  console.log('\n=== 32. Карточка тренера');

  const { default: sharp } = await import('sharp');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  const upload = async (token, path) => {
    const bytes = await sharp({
      create: { width: 300, height: 300, channels: 3, background: { r: 20, g: 110, b: 90 } },
    }).png().toBuffer();

    const form = new FormData();
    form.set('file', new Blob([bytes], { type: 'image/png' }), 'coach.png');

    const response = await fetch(`${API}${path}`, {
      method: 'PUT',
      body: form,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: response.status, body };
  };

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const adminToken = r.body?.accessToken ?? '';
  const asAdmin = as(adminToken);

  r = await post('/auth/register', registration({ lastName: 'Тренеров', firstName: 'Павел' }));
  check('будущий тренер заведён', 201, r.status);
  const coachId = r.body?.user?.id;
  const coachToken = r.body?.accessToken ?? '';
  const asCoach = as(coachToken);

  r = await post('/auth/register', registration({ lastName: 'Клиентов', firstName: 'Роман' }));
  const asClient = as(r.body?.accessToken ?? '');

  // Карточка платформенная, но открыта не всем: тренером надо быть хотя бы в
  // одном клубе. Клубный guard здесь бессилен — клуба в адресе нет.
  r = await asCoach('/me/coach-card');
  check('не тренеру карточка закрыта', 403, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${coachId}/roles`, { method: 'PUT', json: { roles: ['COACH'] } });
  check('роль тренера выдана', 200, r.status);

  r = await asCoach('/me/coach-card');
  check('карточка открылась вместе с ролью', 200, r.status);
  assert('и она пуста', r.body?.photoFileId === null && r.body?.achievements === null
    && Array.isArray(r.body?.socialLinks) && r.body.socialLinks.length === 0);

  r = await asCoach('/me/coach-card', { method: 'PATCH', json: { achievements: '  Мастер спорта  ' } });
  check('тренер правит свою карточку', 200, r.status);
  assert('пробелы по краям срезаны', r.body?.achievements === 'Мастер спорта');
  assert('о чём не спрашивали — не тронуто', r.body?.inventory === null);

  r = await asCoach('/me/coach-card', {
    method: 'PATCH',
    json: { socialLinks: [{ label: 'Сайт', url: 'javascript:alert(1)' }] },
  });
  check('адрес не http(s) отклонён', 400, r.status);

  r = await asCoach('/me/coach-card', {
    method: 'PATCH',
    json: { socialLinks: [{ label: 'ВКонтакте', url: 'https://vk.com/probe' }] },
  });
  check('ссылка сохранена', 200, r.status);
  assert('ровно одна', r.body?.socialLinks?.length === 1);

  r = await asClient('/me/coach-card', { method: 'PATCH', json: { achievements: 'я тоже тренер' } });
  check('клиенту карточка тренера не открывается вовсе', 403, r.status);

  // «Обо мне» и год начала стажа (решение от 26.10.2026).
  r = await asCoach('/me/coach-card', { method: 'PATCH', json: { about: '  Тренирую с **2014** года  ', coachingSince: 2014 } });
  check('тренер пишет «Обо мне» и год начала стажа', 200, r.status);
  assert('«Обо мне» обрезано по краям, год сохранён', r.body?.about === 'Тренирую с **2014** года' && r.body?.coachingSince === 2014);
  r = await asCoach('/me/coach-card', { method: 'PATCH', json: { coachingSince: new Date().getFullYear() + 1 } });
  check('год стажа из будущего отклонён', 400, r.status);
  r = await asCoach('/me/coach-card', { method: 'PATCH', json: { coachingSince: 1900 } });
  check('и слишком ранний — тоже', 400, r.status);
  r = await asCoach('/me/coach-card', { method: 'PATCH', json: { about: 'а'.repeat(2001) } });
  check('«Обо мне» длиннее 2000 знаков отклонено', 400, r.status);

  // --- Цены. Они клубные, в отличие от карточки, и правит их тоже сам тренер:
  // администратору маршрута правки больше не существует.
  r = await asCoach('/clubs/yenisey/coach/prices');
  check('свои цены в клубе читаются', 200, r.status);
  assert('и они не заданы', r.body?.groupPrice === null && r.body?.individualPrice === null);

  r = await asCoach('/clubs/yenisey/coach/prices', {
    method: 'PATCH',
    json: { groupPrice: 60000, individualPrice: 150000, priceNote: '  первое занятие бесплатно  ' },
  });
  check('тренер задаёт цены клуба', 200, r.status);
  assert('приписка обрезана по краям', r.body?.priceNote === 'первое занятие бесплатно');

  r = await asCoach('/clubs/yenisey/coach/prices', { method: 'PATCH', json: { groupPrice: -1 } });
  check('отрицательная цена отклонена', 400, r.status);

  r = await asClient('/clubs/yenisey/coach/prices', { method: 'PATCH', json: { groupPrice: 1 } });
  check('клиент цены тренера не правит', 403, r.status);

  r = await asAdmin(`/clubs/yenisey/coaches/${coachId}`, { method: 'PATCH', json: { achievements: 'за него' } });
  check('администратор чужую карточку больше не правит', 404, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${coachId}`);
  assert('карточка тренера и цены клуба пришли вместе с карточкой человека',
    r.body?.coach?.card?.achievements === 'Мастер спорта' && r.body?.coach?.prices?.groupPrice === 60000);

  r = await upload(null, '/me/coach-card/photo');
  check('фото без входа не загрузить', 401, r.status);

  r = await upload(coachToken, '/me/coach-card/photo');
  check('тренер грузит своё фото', 200, r.status);
  const photoId = r.body?.photoFileId;
  assert('фото появилось в карточке', typeof photoId === 'string' && photoId.length > 0);

  // Публичная страница и фотография — без входа: у карточки тренера возраста
  // нет, и это главное её отличие от страницы игрока.
  r = await call(`/coaches/${coachId}`);
  check('публичная карточка открыта без входа', 200, r.status);
  assert('имя сокращено до «Фамилия И.»', r.body?.name === 'Тренеров П.');
  assert('клуб назван со своей ценой, и он один',
    r.body?.clubs?.length === 1 && r.body.clubs[0]?.slug === 'yenisey' && r.body.clubs[0]?.groupPrice === 60000);
  assert('на странице тренера — «Обо мне», год стажа и разряд (пока не заявлен)',
    r.body?.about === 'Тренирую с **2014** года' && r.body?.coachingSince === 2014 && r.body?.rank === null);
  {
    const inClub = (await call('/clubs/yenisey')).body?.coaches?.find?.((item) => item.id === coachId);
    assert('в карточке клуба у тренера — разряд и стаж', inClub !== undefined && inClub.rank === null && inClub.coachingSince === 2014);
  }

  const photo = await fetch(`${API}/files/${photoId}`);
  check('фотография отдаётся без входа', 200, photo.status);
  assert('и она перекодирована в WebP', photo.headers.get('content-type') === 'image/webp');

  r = await asCoach('/clubs/yenisey/coach/groups');
  check('свои группы читаются', 200, r.status);
  assert('впереди занятий нет', Array.isArray(r.body) && r.body.length === 0);

  r = await asClient('/clubs/yenisey/coach/groups');
  check('клиенту чужие группы закрыты', 403, r.status);

  r = await call('/coaches/net-takogo-trenera');
  check('несуществующий тренер — 404', 404, r.status);

  r = await asAdmin(`/clubs/yenisey/coaches/${coachId}/photo`, { method: 'DELETE' });
  check('администратор чужое фото не убирает', 404, r.status);

  r = await asCoach('/me/coach-card/photo', { method: 'DELETE' });
  check('фото убрано', 200, r.status);
  assert('и карточка о нём забыла', r.body?.photoFileId === null);

  // --- Статистика. Арифметику держат юнит-тесты `coach-stats.test.ts`, здесь —
  // доступ и то, что запрос к базе складывается в согласованные цифры.
  r = await asCoach('/clubs/yenisey/coach/stats');
  check('своя статистика читается', 200, r.status);
  assert('по умолчанию — за 90 дней', r.body?.period === 90);
  assert('у нового тренера занятий нет, и средние пусты',
    r.body?.sessions === 0 && r.body?.attendanceRate === null && r.body?.averageFill === null);

  r = await asCoach('/clubs/yenisey/coach/stats?period=17');
  check('произвольный срок отклонён', 400, r.status);

  r = await asClient('/clubs/yenisey/coach/stats');
  check('клиенту статистика тренера закрыта', 403, r.status);

  r = await asClient(`/clubs/yenisey/coaches/${coachId}/stats`);
  check('и чужая — тоже', 403, r.status);

  r = await asAdmin('/clubs/yenisey/coaches/net-takogo-trenera/stats');
  check('статистика не-тренера — 404, а не пустые цифры', 404, r.status);

  // На тренере с историей (сид и прошлые прогоны) — не конкретные числа, а
  // то, что они сходятся друг с другом.
  r = await asAdmin('/clubs/yenisey/coaches');
  let seasoned = null;

  for (const coach of r.body ?? []) {
    const stats = (await asAdmin(`/clubs/yenisey/coaches/${coach.id}/stats?period=0`)).body;

    if (stats?.sessions > 0) {
      seasoned = stats;
      break;
    }
  }

  if (seasoned) {
    assert('записи сходятся: пришли + неявки + отмены + без отметки',
      seasoned.attended + seasoned.noShows + seasoned.cancelled + seasoned.unmarked === seasoned.entries);
    assert('посещаемость в пределах 0..100 или пуста',
      seasoned.attendanceRate === null || (seasoned.attendanceRate >= 0 && seasoned.attendanceRate <= 100));
  } else {
    console.log('  ПРОПУЩЕНО: ни у одного тренера клуба нет проведённых занятий');
  }
}

async function playerProfile() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 30. Профиль игрока — ПРОПУЩЕН (нет учётки администратора)');
    return;
  }

  console.log('\n=== 30. Профиль игрока: файлы, инвентарь, достижения');

  const { default: sharp } = await import('sharp');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  /** multipart/form-data: `call` ставит JSON-заголовок, здесь он мешал бы. */
  const upload = async (token, path, fields = {}, file = null, method = 'PUT') => {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    if (file) form.set('file', new Blob([file.bytes], { type: file.type }), file.name);

    const response = await fetch(`${API}${path}`, {
      method,
      body: form,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: response.status, body };
  };

  /** Файл целиком — с заголовками и байтами. */
  const download = async (token, id) => {
    const response = await fetch(`${API}/files/${id}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    return { status: response.status, headers: response.headers, bytes: new Uint8Array(await response.arrayBuffer()) };
  };

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const adminToken = r.body?.accessToken ?? '';
  const asAdmin = as(adminToken);
  r = await asAdmin('/auth/me');
  const adminId = r.body?.id;

  r = await post('/auth/register', registration({ lastName: 'Ракеткин', firstName: 'Игорь' }));
  check('игрок заведён', 201, r.status);
  const playerToken = r.body?.accessToken ?? '';
  const playerId = r.body?.user?.id;
  const asPlayer = as(playerToken);

  const minorEmail = `probe-${RUN}-minor-${Math.random().toString(36).slice(2, 6)}@example.com`;
  r = await post('/auth/register', registration({ email: minorEmail, lastName: 'Юнцов', firstName: 'Коля', birthDate: '2014-03-01' }));
  check('игрок младше 14 заведён', 201, r.status);
  const minorToken = r.body?.accessToken ?? '';
  const minorId = r.body?.user?.id;

  r = await post('/auth/register', registration({ tenantSlug: 'sayany', lastName: 'Соседов' }));
  check('игрок другого клуба заведён', 201, r.status);
  const outsiderToken = r.body?.accessToken ?? '';
  const outsiderId = r.body?.user?.id;

  r = await call('/me/player');
  check('свой профиль без входа', 401, r.status);

  r = await asPlayer('/me/player');
  check('свой профиль читается', 200, r.status);
  assert('профиль пуст, взрослый — публичный',
    r.body?.avatarFileId === null && r.body?.rank === null && r.body?.achievements?.length === 0 && r.body?.isPublic === true);

  r = await asPlayer('/me/player', { method: 'PATCH', json: { blade: '  Butterfly Viscaria  ', forehandRubber: '   ' } });
  check('инвентарь сохранён', 200, r.status);
  assert('пробелы срезаны, пустое — null',
    r.body?.equipment?.blade === 'Butterfly Viscaria' && r.body?.equipment?.forehandRubber === null);

  r = await asPlayer('/me/player', { method: 'PATCH', json: { backhandRubber: 'Tenergy 05' } });
  assert('PATCH не стирает то, о чём не спрашивали',
    r.body?.equipment?.blade === 'Butterfly Viscaria' && r.body?.equipment?.backhandRubber === 'Tenergy 05');

  r = await asPlayer('/me/player', { method: 'PATCH', json: { blade: 'x'.repeat(101) } });
  check('основание длиннее 100 символов', 400, r.status);

  console.log('=== 30а. Аватар');
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  r = await upload(playerToken, '/me/player/avatar', {}, { bytes: svg, type: 'image/svg+xml', name: 'a.svg' });
  check('SVG аватаром не принимается', 400, r.status);

  const html = new TextEncoder().encode('<!doctype html><script>alert(1)</script>');
  r = await upload(playerToken, '/me/player/avatar', {}, { bytes: html, type: 'image/png', name: 'a.png' });
  check('HTML под видом PNG не принимается', 400, r.status);

  r = await upload(playerToken, '/me/player/avatar');
  check('загрузка без файла', 400, r.status);

  const tooBig = new Uint8Array(6 * 1024 * 1024);
  tooBig.set([0xff, 0xd8, 0xff]);
  r = await upload(playerToken, '/me/player/avatar', {}, { bytes: tooBig, type: 'image/jpeg', name: 'big.jpg' });
  check('аватар больше 5 МБ', 400, r.status);

  const huge = new Uint8Array(11 * 1024 * 1024);
  r = await upload(playerToken, '/me/player/avatar', {}, { bytes: huge, type: 'image/jpeg', name: 'huge.jpg' });
  check('файл больше 10 МБ обрывается на разборе', 413, r.status);
  assert('и сообщение по-русски', /МБ/.test(String(r.body?.message ?? '')));

  const photo = await sharp({ create: { width: 900, height: 600, channels: 3, background: { r: 30, g: 120, b: 90 } } })
    .jpeg()
    .withExif({
      IFD0: { Make: 'Phone', Model: 'Camera' },
      IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '56/1 0/1 0/1', GPSLongitudeRef: 'E', GPSLongitude: '92/1 52/1 0/1' },
    })
    .toBuffer();
  r = await upload(playerToken, '/me/player/avatar', {}, { bytes: photo, type: 'image/jpeg', name: 'me.jpg' });
  check('фотография с телефона принята', 200, r.status);
  const avatarId = r.body?.avatarFileId;
  assert('у профиля появился аватар', typeof avatarId === 'string');

  let file = await download(null, avatarId);
  check('аватар взрослого открыт без входа', 200, file.status);
  assert('отдан WebP', file.headers.get('content-type') === 'image/webp');
  assert('браузеру запрещено угадывать тип', file.headers.get('x-content-type-options') === 'nosniff');
  assert('открытый аватар кешируется', /public/.test(file.headers.get('cache-control') ?? ''));
  const avatarMeta = await sharp(file.bytes).metadata();
  assert('512×512', avatarMeta.width === 512 && avatarMeta.height === 512);
  assert('EXIF с координатами выброшен', avatarMeta.exif === undefined);

  const second = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#fff' } }).png().toBuffer();
  r = await upload(playerToken, '/me/player/avatar', {}, { bytes: second, type: 'image/png', name: 'me.png' });
  check('аватар заменён', 200, r.status);
  const secondAvatarId = r.body?.avatarFileId;
  assert('новый файл — новый адрес', secondAvatarId && secondAvatarId !== avatarId);
  file = await download(null, avatarId);
  check('прежний аватар удалён вместе с заменой', 404, file.status);

  console.log('=== 30б. Достижения');
  r = await asPlayer('/me/player/achievements', {
    method: 'POST',
    json: { title: '  Первенство Красноярского края  ', date: '2025-04-12', level: 'REGIONAL', place: 2 },
  });
  check('достижение добавлено', 201, r.status);
  const achievementId = r.body?.achievements?.[0]?.id;
  assert('название без пробелов по краям', r.body?.achievements?.[0]?.title === 'Первенство Красноярского края');

  r = await asPlayer('/me/player/achievements', {
    method: 'POST',
    json: { title: 'Кубок клуба', date: '2026-02-01', level: 'CLUB' },
  });
  assert('без места — «участие», свежие сверху',
    r.body?.achievements?.[0]?.title === 'Кубок клуба' && r.body?.achievements?.[0]?.place === null);

  r = await asPlayer('/me/player/achievements', {
    method: 'POST',
    json: { title: 'Турнир', date: '2025-04-12', level: 'CITY', place: 0 },
  });
  check('нулевое место', 400, r.status);

  r = await asPlayer('/me/player/achievements', {
    method: 'POST',
    json: { title: 'Турнир', date: '2099-01-01', level: 'CITY' },
  });
  check('соревнование из будущего', 400, r.status);

  r = await as(outsiderToken)(`/me/player/achievements/${achievementId}`, {
    method: 'PATCH',
    json: { title: 'Чужое', date: '2025-04-12', level: 'CITY' },
  });
  check('чужое достижение не находится', 404, r.status);

  r = await asPlayer(`/me/player/achievements/${achievementId}`, {
    method: 'PATCH',
    json: { title: 'Первенство Красноярского края', date: '2025-04-12', level: 'REGIONAL', place: 1 },
  });
  check('своё достижение исправлено', 200, r.status);
  assert('место поправилось', r.body?.achievements?.some((a) => a.id === achievementId && a.place === 1));

  console.log('=== 30в. Разряд');
  r = await upload(playerToken, '/me/player/rank', { rank: 'KMS' });
  check('разряд без приказа и скана', 400, r.status);

  r = await upload(playerToken, '/me/player/rank', { rank: 'KMS', orderNumber: '45-нг' });
  check('номер приказа без даты', 400, r.status);

  r = await upload(playerToken, '/me/player/rank', { rank: 'ZMS', orderNumber: '45-нг', orderDate: '2024-11-01' });
  check('неизвестный разряд', 400, r.status);

  r = await upload(playerToken, '/me/player/rank', { rank: 'KMS', orderNumber: '45-нг', orderDate: '2099-11-01' });
  check('приказ из будущего', 400, r.status);

  r = await upload(playerToken, '/me/player/rank', { rank: 'KMS', orderNumber: '45-нг', orderDate: '2024-11-01' });
  check('разряд по приказу заявлен', 200, r.status);
  assert('разряд на проверке', r.body?.rank?.status === 'PENDING' && r.body?.rank?.reviewedBy === null);
  let version = r.body?.rank?.version;

  const pdf = new TextEncoder().encode('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');
  r = await upload(
    playerToken,
    '/me/player/rank',
    { rank: 'KMS', orderNumber: '45-нг', orderDate: '2024-11-01' },
    { bytes: pdf, type: 'application/pdf', name: 'prikaz.pdf' },
  );
  check('скан приказа приложен', 200, r.status);
  const documentId = r.body?.rank?.document?.id;
  assert('скан — PDF', r.body?.rank?.document?.contentType === 'application/pdf');
  version = r.body?.rank?.version;

  file = await download(null, documentId);
  check('скан приказа без входа', 403, file.status);
  file = await download(outsiderToken, documentId);
  check('скан приказа постороннему', 403, file.status);
  file = await download(minorToken, documentId);
  check('скан приказа другому клиенту того же клуба', 403, file.status);
  file = await download(playerToken, documentId);
  check('скан приказа владельцу', 200, file.status);
  assert('скан отдаётся вложением', /attachment/.test(file.headers.get('content-disposition') ?? ''));
  assert('закрытый файл не кешируется', /no-store/.test(file.headers.get('cache-control') ?? ''));
  assert('открытый напрямую — в песочнице', /sandbox/.test(file.headers.get('content-security-policy') ?? ''));
  file = await download(adminToken, documentId);
  check('скан приказа администратору клуба игрока', 200, file.status);

  console.log('=== 30г. Проверка разряда клубом');
  const reviewPath = `/clubs/yenisey/people/${playerId}/rank/review`;

  r = await as(minorToken)(reviewPath, { method: 'POST', json: { decision: 'VERIFIED', version } });
  check('клиент разряд не подтверждает', 403, r.status);

  r = await asAdmin(reviewPath, { method: 'POST', json: { decision: 'REJECTED', version } });
  check('отказ без причины', 400, r.status);

  r = await asAdmin(reviewPath, { method: 'POST', json: { decision: 'VERIFIED', version: '2020-01-01T00:00:00.000Z' } });
  check('решение по устаревшей версии', 409, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${outsiderId}/rank/review`, {
    method: 'POST',
    json: { decision: 'VERIFIED', version },
  });
  check('разряд игрока другого клуба', 404, r.status);

  r = await asAdmin(reviewPath, { method: 'POST', json: { decision: 'VERIFIED', version } });
  check('разряд подтверждён', 200, r.status);
  assert('подпись клуба и проверяющего',
    r.body?.rank?.status === 'VERIFIED' && r.body?.rank?.reviewedBy?.clubSlug === 'yenisey' && typeof r.body?.rank?.reviewedBy?.by === 'string');
  const verifiedVersion = r.body?.rank?.version;

  r = await asAdmin(reviewPath, { method: 'POST', json: { decision: 'VERIFIED', version: verifiedVersion } });
  check('повторное подтверждение', 200, r.status);
  assert('ничего не изменило', r.body?.rank?.version === verifiedVersion);

  r = await call(`/players/${playerId}`);
  check('публичная страница без входа', 200, r.status);
  assert('имя сокращено', r.body?.name === 'Ракеткин И.');
  assert('ни почты, ни телефона, ни даты рождения',
    r.body && !('email' in r.body) && !('phone' in r.body) && !('birthDate' in r.body));
  // Плашки ФНТР/RTTF/RTTW (20.10.2026): сверка ходит в настоящие сайты и в
  // прогоне не запускается — здесь только форма ответа.
  assert('рейтинги внешних систем — списком', Array.isArray(r.body?.externalRatings));

  // «Найти игрока» (20.10.2026): взрослый — «Фамилия Имя» и год; ребёнка
  // младше 14 в выдаче нет вовсе; скрывшийся флажком рейтинга — тоже.
  r = await call(`/players?${new URLSearchParams({ query: 'Ракеткин Игорь 2001' })}`);
  check('поиск игроков открыт без входа', 200, r.status);
  {
    const found = (r.body?.rows ?? []).find((row) => row.id === playerId);
    assert('взрослый найден по фамилии, имени и году', found?.name === 'Ракеткин Игорь' && found?.birthYear === 2001);
    assert('в строке — рейтинги трёх систем', found && 'FNTR' in found.ratings && 'RTTW' in found.ratings && 'RTTF' in found.ratings);
  }
  r = await call(`/players?${new URLSearchParams({ query: 'Юнцов Коля' })}`);
  assert('ребёнка младше 14 в поиске нет', !(r.body?.rows ?? []).some((row) => row.id === minorId));
  r = await asPlayer('/me/rating', { method: 'PUT', json: { hidden: true } });
  r = await call(`/players?${new URLSearchParams({ query: 'Ракеткин Игорь' })}`);
  assert('скрывшийся из рейтингов не находится и поиском', !(r.body?.rows ?? []).some((row) => row.id === playerId));
  r = await asPlayer('/me/rating');
  assert('флажок читается', r.body?.hidden === true);
  await asPlayer('/me/rating', { method: 'PUT', json: { hidden: false } });
  r = await call('/players?sort=elo');
  check('неизвестный порядок отклонён', 400, r.status);
  r = await asPlayer('/me/player/external-ratings/FNTR/claim', { method: 'POST', json: { externalId: '9' } });
  check('«это я» — только из предложенного сверкой', 404, r.status);

  // Публичная страница снова — проверки поиска выше перезаписали ответ.
  r = await call(`/players/${playerId}`);
  assert('разряд с подписью клуба, без приказа',
    r.body?.rank?.status === 'VERIFIED' && typeof r.body?.rank?.verifiedBy?.clubName === 'string'
      && r.body?.rank?.verifiedBy?.by === undefined && !('orderNumber' in (r.body?.rank ?? {})));

  r = await upload(playerToken, '/me/player/rank', { rank: 'KMS', orderNumber: '45-нг', orderDate: '2024-11-01' });
  check('та же правка разряда ещё раз', 200, r.status);
  assert('подтверждение не сброшено', r.body?.rank?.status === 'VERIFIED');

  r = await upload(playerToken, '/me/player/rank', { rank: 'MS', orderNumber: '45-нг', orderDate: '2024-11-01' });
  check('разряд изменён игроком', 200, r.status);
  assert('подтверждение сброшено, подпись снята', r.body?.rank?.status === 'PENDING' && r.body?.rank?.reviewedBy === null);
  version = r.body?.rank?.version;

  r = await asAdmin(reviewPath, { method: 'POST', json: { decision: 'VERIFIED', version: verifiedVersion } });
  check('решение по разряду, который игрок успел поправить', 409, r.status);

  r = await asAdmin(reviewPath, {
    method: 'POST',
    json: { decision: 'REJECTED', reason: 'Приказ о КМС, а заявлен МС', version },
  });
  check('разряд отклонён с причиной', 200, r.status);
  assert('причина видна игроку', r.body?.rank?.rejectionReason === 'Приказ о КМС, а заявлен МС');
  version = r.body?.rank?.version;

  r = await asPlayer('/me/player');
  assert('игрок видит отказ у себя', r.body?.rank?.status === 'REJECTED');

  r = await call(`/players/${playerId}`);
  assert('отклонённый разряд посторонним не показывается', r.body?.rank === null);

  r = await asAdmin(reviewPath, { method: 'POST', json: { decision: 'VERIFIED', version } });
  check('пересмотр отказа без причины', 400, r.status);

  r = await asAdmin(reviewPath, {
    method: 'POST',
    json: { decision: 'VERIFIED', reason: 'Нашёлся приказ о МС', version },
  });
  check('пересмотр с причиной', 200, r.status);
  assert('разряд подтверждён, причины отказа нет', r.body?.rank?.status === 'VERIFIED' && r.body?.rank?.rejectionReason === null);

  r = await asAdmin(`/clubs/yenisey/people/${playerId}`);
  check('карточка человека с профилем игрока', 200, r.status);
  assert('в карточке разряд и скан', r.body?.player?.rank?.rank === 'MS' && r.body?.player?.rank?.document?.id === documentId);

  // Свой разряд: администратор «Енисея» играет в «Енисее» же.
  r = await upload(adminToken, '/me/player/rank', { rank: 'SPORT_1', orderNumber: 'смоук', orderDate: '2020-01-01' });
  check('администратор заявил свой разряд', 200, r.status);
  r = await asAdmin(`/clubs/yenisey/people/${adminId}/rank/review`, {
    method: 'POST',
    json: { decision: 'VERIFIED', version: r.body?.rank?.version },
  });
  check('свой разряд не подтверждается', 403, r.status);
  r = await asAdmin('/me/player/rank', { method: 'DELETE' });
  check('разряд администратора убран', 200, r.status);

  console.log('=== 30д. Игрок младше 14');
  const asMinor = as(minorToken);
  r = await asMinor('/me/player');
  assert('профиль ребёнка закрыт от посторонних', r.body?.isPublic === false);

  r = await upload(minorToken, '/me/player/avatar', {}, { bytes: second, type: 'image/png', name: 'kid.png' });
  check('до 14 профиль сам не правит — ведёт родитель', 403, r.status);

  // Игрок-взрослый закрепляет ребёнка за собой: заявка, подтверждение самим
  // ребёнком — и дальше ведёт его профиль параметром ?for=.
  r = await asPlayer('/me/children/attach', { method: 'POST', json: { email: minorEmail } });
  check('взрослый просит закрепить ребёнка', 200, r.status);
  r = await asMinor('/me/guardianship/requests');
  r = await asMinor(`/me/guardianship/requests/${r.body?.[0]?.id}/confirm`, { method: 'POST' });
  check('ребёнок подтвердил', 204, r.status);

  r = await upload(playerToken, `/me/player/avatar?for=${minorId}`, {}, { bytes: second, type: 'image/png', name: 'kid.png' });
  check('родитель загрузил аватар ребёнку', 200, r.status);
  const minorAvatar = r.body?.avatarFileId;

  r = await upload(outsiderToken, `/me/player/avatar?for=${minorId}`, {}, { bytes: second, type: 'image/png', name: 'kid.png' });
  check('посторонний профиль ребёнка не правит', 403, r.status);

  r = await call(`/players/${minorId}`);
  check('страница ребёнка без входа', 404, r.status);
  r = await as(outsiderToken)(`/players/${minorId}`);
  check('страница ребёнка постороннему', 404, r.status);
  r = await asPlayer(`/players/${minorId}`);
  check('страница ребёнка — его родителю', 200, r.status);
  r = await asMinor(`/players/${minorId}`);
  check('свою страницу ребёнок видит', 200, r.status);
  assert('с пометкой «скрыта от посторонних»', r.body?.hiddenFromPublic === true);
  r = await asAdmin(`/players/${minorId}`);
  check('администратору клуба ребёнка страница видна', 200, r.status);

  file = await download(null, minorAvatar);
  check('аватар ребёнка без входа', 403, file.status);
  file = await download(outsiderToken, minorAvatar);
  check('аватар ребёнка постороннему', 403, file.status);
  file = await download(adminToken, minorAvatar);
  check('аватар ребёнка администратору его клуба', 200, file.status);
  assert('и не кешируется', /no-store/.test(file.headers.get('cache-control') ?? ''));

  console.log('=== 30е. Удаление');
  r = await asPlayer('/me/player/avatar', { method: 'DELETE' });
  check('аватар убран', 200, r.status);
  assert('ссылки нет', r.body?.avatarFileId === null);
  file = await download(null, secondAvatarId);
  check('файл аватара удалён', 404, file.status);

  r = await asPlayer(`/me/player/achievements/${achievementId}`, { method: 'DELETE' });
  check('достижение удалено', 200, r.status);

  r = await asPlayer('/me/player/rank', { method: 'DELETE' });
  check('разряд удалён', 200, r.status);
  assert('разряда нет', r.body?.rank === null);
  file = await download(playerToken, documentId);
  check('скан приказа удалён вместе с разрядом', 404, file.status);

  r = await call('/players/net-takogo-igroka');
  check('несуществующий игрок', 404, r.status);
}

/**
 * Семья: родитель ведёт ребёнка младше 14.
 *
 * Даты рождения считаются от сегодняшнего дня: граница «ровно 14 лет» и
 * «ровно 18» должна проверяться в любой день прогона, а не в тот, когда секцию
 * писали.
 */
async function family() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 31. Семья — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 31. Семья: учётка ребёнка, заявки, пароль, отвязка');

  /** Дата рождения того, кому `years` лет исполняется через `days` дней (0 — сегодня). */
  const bornYearsAgo = (years, days = 0) => {
    const now = new Date();
    const date = new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate() + days));
    return date.toISOString().slice(0, 10);
  };

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  const newEmail = (tag) => `probe-${RUN}-${tag}-${Math.random().toString(36).slice(2, 6)}@example.com`;

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asAdmin = as(r.body?.accessToken ?? '');

  r = await post('/auth/register', registration({ lastName: 'Родителев', firstName: 'Олег' }));
  check('родитель заведён', 201, r.status);
  const parentToken = r.body?.accessToken ?? '';
  const asParent = as(parentToken);

  r = await post('/auth/register', registration({ lastName: 'Юнов', birthDate: bornYearsAgo(18, 1) }));
  check('семнадцатилетний заведён', 201, r.status);
  const asSeventeen = as(r.body?.accessToken ?? '');

  r = await post('/auth/register', registration({ lastName: 'Посторонний' }));
  const asStranger = as(r.body?.accessToken ?? '');

  // --- Учётка ребёнка из кабинета родителя.
  const childEmail = newEmail('kid');
  const childForm = (over = {}) => ({
    email: childEmail,
    password: PASSWORD,
    lastName: 'Родителев',
    firstName: 'Коля',
    middleName: 'Олегович',
    phone: '+79991234567',
    birthDate: bornYearsAgo(10),
    gender: 'MALE',
    consent: true,
    ...over,
  });

  r = await call('/me/children', { method: 'POST', json: childForm() });
  check('завести ребёнка без входа', 401, r.status);

  r = await asSeventeen('/me/children', { method: 'POST', json: childForm({ email: newEmail('kid17') }) });
  check('семнадцатилетний ребёнка не заводит', 403, r.status);

  r = await asParent('/me/children', {
    method: 'POST',
    json: childForm({ email: newEmail('kid14'), birthDate: bornYearsAgo(14) }),
  });
  check('четырнадцатилетнему учётка ребёнка не нужна', 400, r.status);

  r = await asParent('/me/children', { method: 'POST', json: childForm({ tenantSlug: 'yenisey' }) });
  check('клуб в форме ребёнка — лишнее поле', 400, r.status);

  r = await asParent('/me/children', { method: 'POST', json: childForm({ consent: undefined }) });
  check('учётка ребёнка без согласия родителя не заводится', 400, r.status);

  r = await asParent('/me/children', { method: 'POST', json: childForm() });
  check('ребёнок заведён и закреплён сразу', 201, r.status);
  const childId = r.body?.id;
  assert('до какого дня опека', r.body?.guardianUntil === bornYearsAgo(10).replace(/^\d{4}/, (y) => String(Number(y) + 14)));

  r = await asParent('/me/children', { method: 'POST', json: childForm() });
  check('та же почта второй раз', 409, r.status);
  assert('подсказка про адрес с плюсом', String(r.body?.message ?? '').includes('+'));

  r = await post('/auth/login', { email: childEmail, password: PASSWORD });
  check('ребёнок входит своей учёткой', 200, r.status);
  const childToken = r.body?.accessToken ?? '';
  const childRefresh = r.body?.refreshToken ?? '';
  const asChild = as(childToken);

  r = await asChild('/me/guardianship');
  check('ребёнок видит, кто его ведёт', 200, r.status);
  assert('родитель — «Фамилия И.»', r.body?.name === 'Родителев О.');

  r = await asParent('/me/children');
  assert('ребёнок в списке родителя', (r.body ?? []).some((child) => child.id === childId));

  // --- Заявка на существующую учётку.
  const teenEmail = newEmail('teen');
  r = await post('/auth/register', registration({ email: teenEmail, lastName: 'Самостоятельный', birthDate: bornYearsAgo(12) }));
  check('ребёнок зарегистрировался сам', 201, r.status);
  const asTeen = as(r.body?.accessToken ?? '');

  r = await asStranger('/me/children/attach', { method: 'POST', json: { email: teenEmail } });
  check('посторонний отправил заявку', 200, r.status);
  const notice = r.body?.message;

  r = await asParent('/me/children/attach', { method: 'POST', json: { email: teenEmail.toUpperCase() } });
  check('родитель отправил заявку', 200, r.status);
  assert('ответ тот же', r.body?.message === notice);

  r = await asParent('/me/children/attach', { method: 'POST', json: { email: newEmail('nobody') } });
  assert('на несуществующую почту — тот же ответ', r.status === 200 && r.body?.message === notice);

  r = await asParent('/me/children/attach', { method: 'POST', json: { email: adminEmail } });
  assert('на взрослого — тот же ответ', r.status === 200 && r.body?.message === notice);

  r = await asSeventeen('/me/children/attach', { method: 'POST', json: { email: teenEmail } });
  check('семнадцатилетний заявку не отправляет', 403, r.status);

  r = await asTeen('/me/guardianship/requests');
  check('ребёнок видит заявки', 200, r.status);
  const requests = r.body ?? [];
  assert('две заявки — от родителя и постороннего', requests.length === 2);
  const parentRequest = requests.find((item) => item.guardianName === 'Родителев О.');

  r = await asParent(`/me/guardianship/requests/${parentRequest?.id}/confirm`, { method: 'POST' });
  check('родитель свою заявку подтвердить не может', 404, r.status);

  r = await asAdmin(`/me/guardianship/requests/${parentRequest?.id}/confirm`, { method: 'POST' });
  check('администратор подтвердить за ребёнка не может', 404, r.status);

  r = await asTeen(`/me/guardianship/requests/${parentRequest?.id}/confirm`, { method: 'POST' });
  check('ребёнок подтвердил заявку родителя', 204, r.status);

  r = await asTeen(`/me/guardianship/requests/${parentRequest?.id}/confirm`, { method: 'POST' });
  check('второе подтверждение', 409, r.status);

  r = await asTeen('/me/guardianship/requests');
  assert('заявка постороннего закрылась вместе с подтверждением', (r.body ?? []).length === 0);

  r = await asParent('/me/children');
  assert('у родителя двое детей', (r.body ?? []).length === 2);

  r = await asStranger('/me/children');
  assert('у постороннего — никого', (r.body ?? []).length === 0);

  // --- Пароль ребёнку.
  r = await asStranger(`/me/children/${childId}/password`, { method: 'POST', json: { password: 'novyi-parol-12345' } });
  check('посторонний пароль ребёнку не меняет', 404, r.status);

  r = await asParent(`/me/children/${childId}/password`, { method: 'POST', json: { password: 'korot7' } });
  check('слишком короткий пароль', 400, r.status);

  r = await asParent(`/me/children/${childId}/password`, { method: 'POST', json: { password: 'novyi-parol-12345' } });
  check('родитель сменил пароль ребёнку', 204, r.status);

  r = await post('/auth/refresh', { refreshToken: childRefresh });
  check('старая сессия ребёнка погашена', 401, r.status);

  r = await post('/auth/login', { email: childEmail, password: 'novyi-parol-12345' });
  check('ребёнок входит с новым паролем', 200, r.status);

  // --- Отвязка.
  r = await asChild(`/me/children/${childId}`, { method: 'DELETE' });
  check('ребёнок сам себя не отвязывает', 404, r.status);

  r = await asParent(`/me/children/${childId}`, { method: 'DELETE' });
  check('родитель отвязал ребёнка', 204, r.status);

  r = await asParent(`/me/children/${childId}`, { method: 'DELETE' });
  check('второй раз отвязывать некого', 404, r.status);

  r = await asChild('/me/guardianship');
  assert('у ребёнка больше нет родителя', r.status === 200 && r.body === null);

  console.log('=== 31б. Запись за ребёнка');

  // Заводим ребёнка заново: прежнего только что отвязали.
  const kidEmail = newEmail('kid2');
  r = await asParent('/me/children', { method: 'POST', json: childForm({ email: kidEmail, firstName: 'Петя' }) });
  check('второй ребёнок заведён', 201, r.status);
  const kidId = r.body?.id;
  r = await post('/auth/login', { email: kidEmail, password: PASSWORD });
  const asKid = as(r.body?.accessToken ?? '');

  r = await asAdmin('/clubs/yenisey/coaches');
  const coachId = r.body?.[0]?.id;
  r = await asAdmin('/clubs/yenisey/training-types');
  const trainingTypeId = r.body?.[0]?.id;
  r = await asAdmin('/clubs/yenisey/tournament-types');
  const tournamentTypeId = r.body?.[0]?.id;

  const soon = new Date(Date.now() + 9 * 24 * 3600_000);
  const later = new Date(soon.getTime() + 90 * 60_000);

  r = await asAdmin('/clubs/yenisey/tournaments', {
    method: 'POST',
    json: { tournamentTypeId, startsAt: soon.toISOString(), endsAt: later.toISOString() },
  });
  check('турнир для семьи заведён', 201, r.status);
  const cupId = r.body?.id;

  r = await asAdmin('/clubs/yenisey/training-sessions', {
    method: 'POST',
    json: { trainingTypeId, coachId, startsAt: soon.toISOString(), endsAt: later.toISOString(), capacity: 5 },
  });
  check('занятие для семьи заведено', 201, r.status);
  const sessionId = r.body?.id;

  r = await asKid(`/clubs/yenisey/tournaments/${cupId}/registration`, { method: 'POST' });
  check('ребёнок сам на турнир не записывается', 403, r.status);
  assert('и знает почему', String(r.body?.message ?? '').includes('родитель'));

  r = await asKid(`/clubs/yenisey/tournaments/${cupId}/registration?for=${kidId}`, { method: 'POST' });
  check('и «за себя» через for — тоже', 403, r.status);

  r = await asStranger(`/clubs/yenisey/tournaments/${cupId}/registration?for=${kidId}`, { method: 'POST' });
  check('посторонний за чужого ребёнка не записывает', 403, r.status);

  r = await asParent(`/clubs/yenisey/tournaments/${cupId}/registration?for=${kidId}`, { method: 'POST' });
  check('родитель записал ребёнка на турнир', 201, r.status);

  r = await asParent(`/clubs/yenisey/trainings/${sessionId}/booking?for=${kidId}`, { method: 'POST' });
  check('родитель записал ребёнка на занятие', 201, r.status);

  // Ребёнок в окне мероприятия — инициалами: ни ссылки на закрытый профиль,
  // ни фотографии. Одинаково для всех, даже для его родителя.
  r = await asParent(`/clubs/yenisey/events/tournament/${cupId}`);
  const kidCircle = (r.body?.people ?? []).find((person) => person.userId === null);
  assert('ребёнок в окне — без ссылки и фотографии', kidCircle !== undefined && kidCircle.avatarFileId === null);
  assert('идентификатор ребёнка в окно не ушёл', !(r.body?.people ?? []).some((person) => person.userId === kidId));

  r = await asKid('/me/bookings');
  check('ребёнок видит свои записи', 200, r.status);
  assert('обе записи — у ребёнка', (r.body ?? []).filter((e) => e.id === cupId || e.id === sessionId).length === 2);

  r = await asParent('/me/bookings');
  assert('у родителя в своих записях их нет', !(r.body ?? []).some((e) => e.id === cupId || e.id === sessionId));

  r = await asParent(`/me/bookings?for=${kidId}`);
  assert('родитель видит записи ребёнка', (r.body ?? []).filter((e) => e.id === cupId || e.id === sessionId).length === 2);

  r = await asStranger(`/me/bookings?for=${kidId}`);
  check('посторонний записей ребёнка не видит', 403, r.status);

  r = await call(`/clubs/yenisey/events?for=${kidId}`);
  check('за ребёнка без входа не смотрят', 401, r.status);

  r = await asParent(`/clubs/yenisey/events?for=${kidId}`);
  assert('в списке клуба отметка «записан» — за ребёнка',
    (r.body ?? []).find((event) => event.id === cupId)?.registered === true);

  r = await asParent('/clubs/yenisey/events');
  assert('а за самого родителя — «не записан»',
    (r.body ?? []).find((event) => event.id === cupId)?.registered === false);

  r = await asKid(`/clubs/yenisey/tournaments/${cupId}/registration`, { method: 'DELETE' });
  check('ребёнок сам не отменяет', 403, r.status);

  r = await asParent(`/clubs/yenisey/tournaments/${cupId}/registration?for=${kidId}`, { method: 'DELETE' });
  check('родитель отменил запись ребёнка', 200, r.status);

  // --- Родитель — тренер клуба: пишет ребёнка как обычный родитель.
  r = await post('/auth/register', registration({ lastName: 'Тренеров', firstName: 'Папа' }));
  const coachParentId = r.body?.user?.id;
  const asCoachParent = as(r.body?.accessToken ?? '');
  r = await asAdmin(`/clubs/yenisey/people/${coachParentId}/roles`, { method: 'PUT', json: { roles: ['COACH'] } });
  check('родитель стал тренером клуба', 200, r.status);

  r = await asCoachParent('/me/children', { method: 'POST', json: childForm({ email: newEmail('coachkid'), lastName: 'Тренеров' }) });
  check('тренер завёл ребёнка', 201, r.status);
  const coachKidId = r.body?.id;

  // Сотрудники записываются на мероприятия клуба как все (решение владельца
  // от 26.09.2026).
  r = await asCoachParent(`/clubs/yenisey/tournaments/${cupId}/registration`, { method: 'POST' });
  check('тренер записывается на турнир клуба как все', 201, r.status);
  r = await asCoachParent(`/clubs/yenisey/tournaments/${cupId}/registration`, { method: 'DELETE' });
  check('и отменяет запись', 200, r.status);

  r = await asCoachParent(`/clubs/yenisey/tournaments/${cupId}/registration?for=${coachKidId}`, { method: 'POST' });
  check('а ребёнка записывает как обычный родитель', 201, r.status);

  // --- Граница 14 лет у самостоятельной записи.
  r = await post('/auth/register', registration({ lastName: 'Именинник', birthDate: bornYearsAgo(14) }));
  const asBirthday = as(r.body?.accessToken ?? '');
  r = await asBirthday(`/clubs/yenisey/tournaments/${cupId}/registration`, { method: 'POST' });
  check('в день четырнадцатилетия записывается сам', 201, r.status);

  r = await post('/auth/register', registration({ lastName: 'Почтиименинник', birthDate: bornYearsAgo(14, 1) }));
  const asAlmost = as(r.body?.accessToken ?? '');
  r = await asAlmost(`/clubs/yenisey/tournaments/${cupId}/registration`, { method: 'POST' });
  check('накануне — ещё нет', 403, r.status);

  // --- Профиль игрока ребёнка ведёт родитель.
  r = await asKid('/me/player');
  check('ребёнок смотрит свой профиль', 200, r.status);

  r = await asKid('/me/player', { method: 'PATCH', json: { blade: 'Детское' } });
  check('ребёнок сам профиль не правит', 403, r.status);

  r = await asParent(`/me/player?for=${kidId}`, { method: 'PATCH', json: { blade: 'Детское основание' } });
  check('родитель ведёт профиль ребёнка', 200, r.status);
  assert('правка легла ребёнку', r.body?.userId === kidId && r.body?.equipment?.blade === 'Детское основание');

  r = await asStranger(`/me/player?for=${kidId}`);
  check('посторонний профиль ребёнка не читает', 403, r.status);

  const scanForm = new FormData();
  scanForm.set('rank', 'YOUTH_1');
  scanForm.set('file', new Blob([new TextEncoder().encode('%PDF-1.4\n%%EOF\n')], { type: 'application/pdf' }), 'prikaz.pdf');
  const scanResponse = await fetch(`${API}/me/player/rank?for=${kidId}`, {
    method: 'PUT',
    body: scanForm,
    headers: { Authorization: `Bearer ${parentToken}` },
  });
  check('родитель заявил разряд ребёнка со сканом', 200, scanResponse.status);
  const scanId = (await scanResponse.json())?.rank?.document?.id;

  r = await asParent(`/files/${scanId}`);
  check('родитель видит скан приказа ребёнка', 200, r.status);
  r = await asStranger(`/files/${scanId}`);
  check('посторонний — нет', 403, r.status);

  r = await asParent(`/players/${kidId}`);
  check('страница ребёнка открыта родителю', 200, r.status);
  r = await asStranger(`/players/${kidId}`);
  check('и закрыта постороннему', 404, r.status);

  // --- После отвязки ребёнок младше 14 по-прежнему не записывается сам.
  r = await asParent(`/me/children/${kidId}`, { method: 'DELETE' });
  check('родитель отвязал второго ребёнка', 204, r.status);
  r = await asParent(`/clubs/yenisey/trainings/${sessionId}/booking?for=${kidId}`, { method: 'POST' });
  check('отвязанного больше не записывает', 403, r.status);
  r = await asKid(`/clubs/yenisey/tournaments/${cupId}/registration`, { method: 'POST' });
  check('а сам он до 14 по-прежнему не записывается', 403, r.status);

  console.log('=== 31в. Семья у стойки');

  // Родитель-клиент «Енисея» — registration() регистрирует со страницы клуба.
  r = await post('/auth/register', registration({ lastName: 'Стойкин', firstName: 'Андрей' }));
  const deskParentId = r.body?.user?.id;
  const asDeskParent = as(r.body?.accessToken ?? '');

  r = await post('/auth/register', registration({ tenantSlug: undefined, lastName: 'Чужаков' }));
  const outsiderParentId = r.body?.user?.id;

  r = await post('/auth/register', registration({ lastName: 'Молодой', birthDate: bornYearsAgo(18, 1) }));
  const youngParentId = r.body?.user?.id;

  const deskChildEmail = newEmail('deskkid');
  const deskChild = childForm({ email: deskChildEmail, lastName: 'Стойкин', firstName: 'Ваня', middleName: 'Андреевич' });

  r = await asDeskParent(`/clubs/yenisey/people/${deskParentId}/children`, { method: 'POST', json: deskChild });
  check('клиент ребёнка у стойки не заводит', 403, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${outsiderParentId}/children`, { method: 'POST', json: deskChild });
  check('родителю не из клуба — не заводит', 404, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${youngParentId}/children`, { method: 'POST', json: deskChild });
  check('семнадцатилетнему родителю — не заводит', 403, r.status);

  r = await asAdmin(`/clubs/sayany/people/${deskParentId}/children`, { method: 'POST', json: deskChild });
  check('администратор чужого клуба — не заводит', 403, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskParentId}/children`, { method: 'POST', json: deskChild });
  check('администратор завёл ребёнка родителю у стойки', 201, r.status);
  const deskChildId = r.body?.id;

  r = await post('/auth/login', { email: deskChildEmail, password: PASSWORD });
  check('ребёнок входит паролем, который задал родитель', 200, r.status);
  const asDeskChild = as(r.body?.accessToken ?? '');

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}`);
  check('ребёнок сразу в клубе — карточка открывается', 200, r.status);
  assert('в карточке ребёнка — родитель', r.body?.family?.isChild === true && r.body?.family?.guardian?.id === deskParentId);

  r = await asAdmin(`/clubs/yenisey/people/${deskParentId}`);
  assert('в карточке родителя — ребёнок', (r.body?.family?.children ?? []).some((child) => child.id === deskChildId));

  r = await asDeskParent('/me/children');
  assert('и у родителя в кабинете', (r.body ?? []).some((child) => child.id === deskChildId));

  // --- Снять закрепление от имени клуба.
  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}/guardian/revoke`, { method: 'POST', json: { reason: '' } });
  check('без причины — нельзя', 400, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}/guardian/revoke`, { method: 'POST', json: { reason: '   ' } });
  check('из одних пробелов — тоже', 400, r.status);

  r = await asDeskParent(`/clubs/yenisey/people/${deskChildId}/guardian/revoke`, { method: 'POST', json: { reason: 'Хочу' } });
  check('клиент от имени клуба не снимает', 403, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}/guardian/revoke`, {
    method: 'POST',
    json: { reason: 'Родитель потерял доступ к учётке' },
  });
  check('клуб снял закрепление с причиной', 204, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}/guardian/revoke`, {
    method: 'POST',
    json: { reason: 'Ещё раз' },
  });
  check('снятое второй раз не снимается', 404, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}`);
  assert('у ребёнка больше нет родителя', r.body?.family?.guardian === null);

  // --- Заявка от администратора: подтверждает ребёнок.
  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}/guardian`, { method: 'POST', json: { guardianId: youngParentId } });
  check('семнадцатилетнему заявку не предлагают', 400, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}/guardian`, { method: 'POST', json: { guardianId: outsiderParentId } });
  check('родителю не из клуба — не предлагают', 404, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}/guardian`, { method: 'POST', json: { guardianId: deskParentId } });
  check('администратор предложил закрепить', 204, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}/guardian`, { method: 'POST', json: { guardianId: deskParentId } });
  check('повторное предложение — то же состояние', 204, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}`);
  assert('до подтверждения ребёнок не закреплён', r.body?.family?.guardian === null);

  r = await asDeskChild('/me/guardianship/requests');
  const deskRequest = (r.body ?? [])[0];
  assert('ребёнок видит одну заявку от родителя', (r.body ?? []).length === 1 && deskRequest?.guardianName === 'Стойкин А.');

  r = await asAdmin(`/me/guardianship/requests/${deskRequest?.id}/confirm`, { method: 'POST' });
  check('администратор за ребёнка не подтверждает', 404, r.status);

  r = await asDeskChild(`/me/guardianship/requests/${deskRequest?.id}/confirm`, { method: 'POST' });
  check('ребёнок подтвердил', 204, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskChildId}/guardian`, { method: 'POST', json: { guardianId: deskParentId } });
  check('уже закреплённому — не предлагают', 409, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${deskParentId}`);
  assert('ребёнок снова в карточке родителя', (r.body?.family?.children ?? []).some((child) => child.id === deskChildId));

  r = await asAdmin(`/clubs/yenisey/people/${youngParentId}`);
  assert('семнадцатилетний — не ребёнок и не родитель', r.body?.family?.isChild === false && r.body?.family?.canBeGuardian === false);
}

/**
 * Уведомления в MAX: привязка через бота, проверочное сообщение, категории,
 * остановка бота и перенос привязки.
 *
 * Идёт через поддельный MAX (маршруты /dev/max): смоук присылает боту те же
 * события, что прислал бы MAX, и читает, что бот ответил. На API с настоящим
 * ботом или в production этих маршрутов нет — раздел пропускается.
 */
async function notifications() {
  let r = await call('/dev/max/sent?maxUserId=0');

  if (r.status !== 200) {
    console.log('\n=== 35. Уведомления в MAX — ПРОПУЩЕНЫ (нет поддельного MAX: API с ботом или production)');
    return;
  }

  console.log('\n=== 35. Уведомления в MAX');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });
  const event = (json) => call('/dev/max/events', { method: 'POST', json });
  const user = (id) => ({ user_id: id, first_name: 'Проба', name: 'Проба', username: null, is_bot: false, last_activity_time: 0 });
  const sentTo = async (id) => (await call(`/dev/max/sent?maxUserId=${id}`)).body ?? [];
  const lastTo = async (id) => (await sentTo(id)).at(-1)?.text ?? '';
  const tokenOf = (url) => new URL(url).searchParams.get('start') ?? '';
  // Уникальные на прогон идентификаторы MAX: прошлые прогоны оставляют привязки.
  const maxIdA = (RUN % 1_000_000_000) * 10 + 1;
  const maxIdB = maxIdA + 1;

  r = await call('/me/notifications');
  check('настройки без входа закрыты', 401, r.status);

  r = await post('/auth/register', registration({ lastName: 'Максимов' }));
  const asA = as(r.body?.accessToken ?? '');

  r = await asA('/me/notifications');
  check('настройки уведомлений читаются', 200, r.status);
  assert('MAX доступен и ещё не подключён', r.body?.max?.available === true && r.body?.max?.linked === false);
  assert(
    'клиенту — свои записи, абонемент и новости клубов',
    JSON.stringify(r.body?.categories?.map((item) => item.category)) ===
      JSON.stringify(['MY_BOOKINGS', 'MY_SUBSCRIPTION', 'CLUB_NEWS']),
  );

  r = await asA('/me/notifications/test', { method: 'POST' });
  check('проверочное без привязки — 409', 409, r.status);

  r = await asA('/me/notifications/max', { method: 'POST' });
  check('ссылка привязки выдана', 201, r.status);
  const tokenA = tokenOf(r.body?.url ?? 'https://x.invalid');
  assert('в ссылке токен для start', /^[A-Za-z0-9_-]{32}$/.test(tokenA));

  await event({ update_type: 'bot_started', timestamp: Date.now(), chat_id: 1, user: user(maxIdA), payload: tokenA });
  assert('бот подтвердил привязку сокращённым именем', /Готово.*Максимов П\./s.test(await lastTo(maxIdA)));

  r = await asA('/me/notifications');
  assert('на сайте MAX подключён', r.body?.max?.linked === true && r.body?.max?.blocked === false);

  // Та же ссылка второй раз — уже с другого MAX: токен одноразовый.
  await event({ update_type: 'bot_started', timestamp: Date.now(), chat_id: 2, user: user(maxIdB), payload: tokenA });
  assert('повтор ссылки отвергнут', /устарела или уже использована/.test(await lastTo(maxIdB)));

  // --- Проверочное сообщение: очередь → отправщик → MAX.
  r = await asA('/me/notifications/test', { method: 'POST' });
  check('проверочное встало в очередь', 204, r.status);
  r = await asA('/me/notifications/test', { method: 'POST' });
  check('второе в ту же минуту — 429', 429, r.status);

  r = await call('/dev/max/dispatch', { method: 'POST' });
  check('отправщик прошёл', 201, r.status);
  assert('проверочное дошло до MAX', /Проверка связи/.test(await lastTo(maxIdA)));

  // --- Категории.
  r = await asA('/me/notifications/categories/MY_BOOKINGS', { method: 'PUT', json: { enabled: false } });
  check('категория выключается', 200, r.status);
  assert(
    'и остаётся выключенной',
    r.body?.categories?.find((item) => item.category === 'MY_BOOKINGS')?.enabled === false,
  );
  r = await asA('/me/notifications/categories/CLUB_DIGEST', { method: 'PUT', json: { enabled: false } });
  check('чужая по ролям категория — 400', 400, r.status);
  r = await asA('/me/notifications/categories/SERVICE', { method: 'PUT', json: { enabled: false } });
  check('служебное не выключается — 400', 400, r.status);
  r = await asA('/me/notifications/categories/MY_BOOKINGS', { method: 'PUT', json: { enabled: 'нет' } });
  check('не булево — 400', 400, r.status);

  // --- Остановка бота и возвращение.
  await event({ update_type: 'bot_stopped', timestamp: Date.now(), chat_id: 1, user: user(maxIdA) });
  r = await asA('/me/notifications');
  assert('остановленный бот виден на сайте', r.body?.max?.blocked === true);
  r = await asA('/me/notifications/test', { method: 'POST' });
  check('проверочное остановленному — 409', 409, r.status);

  await event({ update_type: 'bot_started', timestamp: Date.now(), chat_id: 1, user: user(maxIdA), payload: null });
  assert('запуск без ссылки возвращает уведомления', /снова включены/.test(await lastTo(maxIdA)));
  r = await asA('/me/notifications');
  assert('и на сайте тоже', r.body?.max?.blocked === false && r.body?.max?.linked === true);

  // --- Тот же MAX привязывает вторая учётка: первая его теряет.
  r = await post('/auth/register', registration({ lastName: 'Второва' }));
  const asB = as(r.body?.accessToken ?? '');
  r = await asB('/me/notifications/max', { method: 'POST' });
  await event({ update_type: 'bot_started', timestamp: Date.now(), chat_id: 1, user: user(maxIdA), payload: tokenOf(r.body?.url ?? 'https://x.invalid') });
  assert('бот предупредил о переносе привязки', /к другому аккаунту/.test(await lastTo(maxIdA)));
  r = await asA('/me/notifications');
  assert('первая учётка отвязана', r.body?.max?.linked === false);

  // --- /stop в диалоге снимает привязку.
  await event({
    update_type: 'message_created',
    timestamp: Date.now(),
    message: {
      sender: user(maxIdA),
      recipient: { chat_id: 1, chat_type: 'dialog', user_id: null, post_id: null },
      timestamp: Date.now(),
      body: { mid: 'm', seq: 1, text: '/stop' },
    },
  });
  assert('бот подтвердил отключение', /Уведомления отключены/.test(await lastTo(maxIdA)));
  r = await asB('/me/notifications');
  assert('вторая учётка отвязана командой', r.body?.max?.linked === false);

  // --- MAX отказал в отправке (бота остановили, а событие не дошло).
  r = await asB('/me/notifications/max', { method: 'POST' });
  await event({ update_type: 'bot_started', timestamp: Date.now(), chat_id: 2, user: user(maxIdB), payload: tokenOf(r.body?.url ?? 'https://x.invalid') });
  await call('/dev/max/stopped', { method: 'POST', json: { maxUserId: String(maxIdB) } });
  r = await asB('/me/notifications/test', { method: 'POST' });
  check('проверочное встало', 204, r.status);
  await call('/dev/max/dispatch', { method: 'POST' });
  r = await asB('/me/notifications');
  assert('отказ MAX помечает бота остановленным', r.body?.max?.blocked === true);

  r = await call('/max/webhook', { method: 'POST', json: { update_type: 'bot_started' } });
  check('вебхук без секрета не отвечает', 404, r.status);
}

/**
 * Сообщения клиенту в MAX: подтверждение записи, напоминание, отмена,
 * напоминание об отменённой записи, заявка родителя и запись ребёнка родителем.
 *
 * Напоминание за три часа смоук не ждёт: планировщик запускается отладочным
 * маршрутом с подставным «сейчас». Неявка, абонемент и разряд покрыты
 * юнит-тестами текстов и правил: дождаться начала занятия в пределах прогона
 * нельзя, а остальное требует долгой подготовки ради одной строки вызова.
 */
async function clientNotifications() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;
  let r = await call('/dev/max/sent?maxUserId=0');

  if (r.status !== 200 || !adminEmail || !adminPassword) {
    console.log('\n=== 36. Сообщения клиенту в MAX — ПРОПУЩЕНЫ (нет поддельного MAX или нет учётки администратора)');
    return;
  }

  console.log('\n=== 36. Сообщения клиенту в MAX');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });
  const user = (id) => ({ user_id: id, first_name: 'Проба', name: 'Проба', username: null, is_bot: false, last_activity_time: 0 });
  const sentTo = async (id) => (await call(`/dev/max/sent?maxUserId=${id}`)).body ?? [];
  const lastTo = async (id) => (await sentTo(id)).at(-1)?.text ?? '';
  const dispatch = () => call('/dev/max/dispatch', { method: 'POST' });
  const schedule = (now) => call('/dev/max/schedule', { method: 'POST', json: { now: now.toISOString(), parts: ['clients'] } });
  const bornYearsAgo = (years) => {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate())).toISOString().slice(0, 10);
  };

  /** Завести учётку, привязать ей поддельный MAX и вернуть её доступ. */
  const linked = async (maxId, overrides) => {
    const form = registration(overrides);
    let reply = await post('/auth/register', form);
    const asUser = as(reply.body?.accessToken ?? '');
    reply = await asUser('/me/notifications/max', { method: 'POST' });
    const token = new URL(reply.body?.url ?? 'https://x.invalid').searchParams.get('start');
    await call('/dev/max/events', {
      method: 'POST',
      json: { update_type: 'bot_started', timestamp: Date.now(), chat_id: maxId, user: user(maxId), payload: token },
    });
    return { asUser, email: form.email };
  };

  const base = (RUN % 1_000_000_000) * 10 + 5;
  const maxClient = base;
  const maxTeen = base + 1;
  const maxParent = base + 2;

  // --- Занятие через три дня в 18:00 по Красноярску: напоминание в 15:00, не в тихие часы.
  r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asAdmin = as(r.body?.accessToken ?? '');
  const coachId = (await asAdmin('/clubs/yenisey/coaches')).body?.[0]?.id;
  const trainingType = (await asAdmin('/clubs/yenisey/training-types')).body?.[0];

  if (!coachId || !trainingType) {
    console.log('     в клубе нет тренера или типа тренировки — сценарий пропущен');
    return;
  }

  const startsAt = new Date(instantAt(dateIn('Asia/Krasnoyarsk', 3), 18 * 60, 'Asia/Krasnoyarsk'));
  r = await asAdmin('/clubs/yenisey/training-sessions', {
    method: 'POST',
    json: {
      trainingTypeId: trainingType.id,
      coachId,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 90 * 60_000).toISOString(),
      capacity: 5,
    },
  });
  check('занятие для сообщений заведено', 201, r.status);
  const sessionId = r.body?.id;
  const booking = `/clubs/yenisey/trainings/${sessionId}/booking`;

  const client = await linked(maxClient, { lastName: 'Записанов' });

  // --- Подтверждение.
  r = await client.asUser(booking, { method: 'POST' });
  check('клиент записался', 201, r.status);
  await dispatch();
  let text = await lastTo(maxClient);
  assert('пришло подтверждение записи', /^Вы записаны/.test(text));
  assert('в нём занятие и время по поясу зала', text.includes(`Занятие «${trainingType.name}»`) && text.includes('18:00'));

  // --- Напоминание за три часа.
  r = await schedule(new Date(startsAt.getTime() - 3 * 3_600_000 + 60_000));
  check('планировщик прошёл', 201, r.status);
  await dispatch();
  text = await lastTo(maxClient);
  assert('пришло напоминание', /^Напоминание о записи/.test(text));
  assert('с бесплатной отменой до 17:00', /до 17:00/.test(text));

  r = await schedule(new Date(startsAt.getTime() - 3 * 3_600_000 + 120_000));
  await dispatch();
  assert(
    'второй проход планировщика напоминание не повторяет',
    (await sentTo(maxClient)).filter((message) => message.text.startsWith('Напоминание')).length === 1,
  );

  // --- Отмена.
  r = await client.asUser(booking, { method: 'DELETE' });
  check('клиент отменил запись', 200, r.status);
  await dispatch();
  text = await lastTo(maxClient);
  assert('пришло сообщение об отмене', /^Запись отменена/.test(text) && /Бесплатно: отмена в срок/.test(text));

  // --- Напоминание, которое встало в очередь, а запись тут же отменили.
  r = await client.asUser(booking, { method: 'POST' });
  check('клиент записался снова', 201, r.status);
  await dispatch();
  await schedule(new Date(startsAt.getTime() - 3 * 3_600_000 + 60_000));
  await client.asUser(booking, { method: 'DELETE' });
  await dispatch();
  assert(
    'напоминание об отменённой записи не ушло',
    (await sentTo(maxClient)).filter((message) => message.text.startsWith('Напоминание')).length === 1,
  );

  // --- Семья: заявка родителя и запись ребёнка родителем.
  const teen = await linked(maxTeen, { lastName: 'Детков', firstName: 'Коля', birthDate: bornYearsAgo(12) });
  const parent = await linked(maxParent, { lastName: 'Детков', firstName: 'Олег', birthDate: bornYearsAgo(40) });

  r = await parent.asUser('/me/children/attach', { method: 'POST', json: { email: teen.email } });
  check('родитель подал заявку', 200, r.status);
  await dispatch();
  assert('ребёнку пришла заявка родителя', /^Детков О\. просит привязать ваш аккаунт/.test(await lastTo(maxTeen)));

  r = await teen.asUser('/me/guardianship/requests');
  r = await teen.asUser(`/me/guardianship/requests/${r.body?.[0]?.id}/confirm`, { method: 'POST' });
  const teenId = (await teen.asUser('/auth/me')).body?.id;

  r = await parent.asUser(`${booking}?for=${teenId}`, { method: 'POST' });
  check('родитель записал ребёнка', 201, r.status);
  await dispatch();
  assert('родителю — с именем ребёнка', /^Новая запись · Детков К\./.test(await lastTo(maxParent)));
  assert('ребёнку — о своей записи', /^Вы записаны/.test(await lastTo(maxTeen)));

  r = await parent.asUser(`${booking}?for=${teenId}`, { method: 'DELETE' });
  await dispatch();
  assert('об отмене узнали оба', /^Запись отменена · Детков К\./.test(await lastTo(maxParent)) && /^Запись отменена/.test(await lastTo(maxTeen)));
}

/**
 * Сообщения персоналу в MAX: тренеру — запись и отмена в его группе и план на
 * день, администраторам — разряд на проверку и неотмеченное присутствие.
 *
 * Эскалация идёт на занятии длиной в несколько секунд и со сроком
 * напоминания клуба, опущенным до нуля: иначе её пришлось бы ждать час.
 * Настройки клуба раздел возвращает.
 */
async function staffNotifications() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;
  let r = await call('/dev/max/sent?maxUserId=0');

  if (r.status !== 200 || !adminEmail || !adminPassword) {
    console.log('\n=== 37. Сообщения персоналу в MAX — ПРОПУЩЕНЫ (нет поддельного MAX или нет учётки администратора)');
    return;
  }

  console.log('\n=== 37. Сообщения персоналу в MAX');

  const timezone = 'Asia/Krasnoyarsk';
  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });
  const user = (id) => ({ user_id: id, first_name: 'Проба', name: 'Проба', username: null, is_bot: false, last_activity_time: 0 });
  const sentTo = async (id) => (await call(`/dev/max/sent?maxUserId=${id}`)).body ?? [];
  const lastTo = async (id) => (await sentTo(id)).at(-1)?.text ?? '';
  const dispatch = async () => {
    const now = new Date();
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));
    // Ночью эти уведомления назначены на 08:00. Меняем время только
    // у прохода поддельного отправщика, не у API или планировщика.
    const quiet = hour >= 22 || hour < 8;
    const json = quiet ? { now: instantAt(dateIn(timezone, hour >= 22 ? 1 : 0, now), 8 * 60, timezone) } : undefined;
    const response = await call('/dev/max/dispatch', { method: 'POST', json });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`Отправщик персоналу в MAX: HTTP ${response.status}`);
    }
  };
  const schedule = (now, parts) => call('/dev/max/schedule', { method: 'POST', json: { now: now.toISOString(), parts } });
  const linkMax = async (asUser, maxId) => {
    const reply = await asUser('/me/notifications/max', { method: 'POST' });
    const token = new URL(reply.body?.url ?? 'https://x.invalid').searchParams.get('start');
    await call('/dev/max/events', {
      method: 'POST',
      json: { update_type: 'bot_started', timestamp: Date.now(), chat_id: maxId, user: user(maxId), payload: token },
    });
  };

  const base = (RUN % 1_000_000_000) * 10 + 7;
  const maxAdmin = base;
  const maxCoach = base + 1;

  r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asAdmin = as(r.body?.accessToken ?? '');
  await linkMax(asAdmin, maxAdmin);

  r = await asAdmin('/me/notifications');
  assert(
    'администратору доступны дела клуба',
    r.body?.categories?.some((item) => item.category === 'CLUB_ALERTS'),
  );

  // --- Пробный тренер со своим MAX.
  r = await post('/auth/register', registration({ lastName: 'Тренеров', firstName: 'Игнат' }));
  const coachId = r.body?.user?.id;
  const asCoach = as(r.body?.accessToken ?? '');
  r = await asAdmin(`/clubs/yenisey/people/${coachId}/roles`, { method: 'PUT', json: { roles: ['COACH'] } });
  check('пробному тренеру выдана роль', 200, r.status);
  await linkMax(asCoach, maxCoach);

  r = await asCoach('/me/notifications');
  assert('тренеру доступны «Мои группы»', r.body?.categories?.some((item) => item.category === 'COACH_GROUPS'));

  const trainingType = (await asAdmin('/clubs/yenisey/training-types')).body?.[0];
  const startsAt = new Date(instantAt(dateIn('Asia/Krasnoyarsk', 3), 18 * 60, 'Asia/Krasnoyarsk'));
  r = await asAdmin('/clubs/yenisey/training-sessions', {
    method: 'POST',
    json: {
      trainingTypeId: trainingType?.id,
      coachId,
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 90 * 60_000).toISOString(),
      capacity: 5,
    },
  });
  check('занятие пробного тренера заведено', 201, r.status);
  const booking = `/clubs/yenisey/trainings/${r.body?.id}/booking`;

  r = await post('/auth/register', registration({ lastName: 'Ученикова', firstName: 'Анна' }));
  const asPupil = as(r.body?.accessToken ?? '');
  const pupilToken = r.body?.accessToken ?? '';

  // --- Тренеру: запись и отмена в группе.
  r = await asPupil(booking, { method: 'POST' });
  check('ученица записалась', 201, r.status);
  await dispatch();
  let text = await lastTo(maxCoach);
  assert('тренеру пришла запись в группу', /^Запись в группу · Ученикова А\./.test(text));
  assert('с числом занятых мест', /Записано 1 из 5\./.test(text));

  r = await asPupil(booking, { method: 'DELETE' });
  await dispatch();
  text = await lastTo(maxCoach);
  assert('тренеру пришла отмена', /^Отмена в группе · Ученикова А\./.test(text) && /Записано 0 из 5\./.test(text));

  // --- Тренеру утром: план на день.
  await asPupil(booking, { method: 'POST' });
  await dispatch();
  const morning = new Date(instantAt(dateIn('Asia/Krasnoyarsk', 3), 8 * 60 + 5, 'Asia/Krasnoyarsk'));
  await schedule(morning, ['coachPlans']);
  await schedule(morning, ['coachPlans']);
  await dispatch();
  text = await lastTo(maxCoach);
  assert('тренеру утром пришёл план', /^Сегодня у вас/.test(text) && /18:00 .* — 1 из 5/.test(text));
  assert(
    'план приходит один раз за утро',
    (await sentTo(maxCoach)).filter((message) => message.text.startsWith('Сегодня у вас')).length === 1,
  );

  // --- Администраторам: разряд на проверку.
  const form = new FormData();
  form.set('rank', 'SPORT_1');
  form.set('orderNumber', '12-с');
  form.set('orderDate', '2025-03-01');
  r = await fetch(`${API}/me/player/rank`, { method: 'PUT', body: form, headers: { Authorization: `Bearer ${pupilToken}` } });
  check('ученица заявила разряд', 200, r.status);
  await dispatch();
  text = await lastTo(maxAdmin);
  assert('администратору пришёл разряд на проверку', /^Разряд на проверку · Ученикова А\./.test(text) && /1-й спортивный/.test(text));

  // --- Администраторам: присутствие не отмечено.
  r = await asAdmin('/clubs/yenisey/settings');
  const original = { attendanceReminderAfterMinutes: r.body?.attendanceReminderAfterMinutes };

  try {
    r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: { attendanceReminderAfterMinutes: 0 } });
    check('срок напоминания опущен до нуля', 200, r.status);

    const shortStart = new Date(Date.now() + 3_000);
    const shortEnd = new Date(shortStart.getTime() + 3_000);
    r = await asAdmin('/clubs/yenisey/training-sessions', {
      method: 'POST',
      json: {
        trainingTypeId: trainingType?.id,
        coachId,
        startsAt: shortStart.toISOString(),
        endsAt: shortEnd.toISOString(),
        capacity: 2,
      },
    });
    check('короткое занятие заведено', 201, r.status);
    r = await asPupil(`/clubs/yenisey/trainings/${r.body?.id}/booking`, { method: 'POST' });
    check('запись на короткое занятие', 201, r.status);

    await new Promise((resolve) => setTimeout(resolve, Math.max(shortEnd.getTime() - Date.now() + 1_000, 0)));

    r = await schedule(new Date(), ['escalations']);
    assert('планировщик напомнил хотя бы об одном мероприятии', (r.body?.escalations ?? 0) >= 1);
    await dispatch();
    const escalations = (await sentTo(maxAdmin)).filter((message) => message.text.startsWith('Не отмечено присутствие'));
    assert('администратору пришло напоминание об отметке', escalations.some((message) => /Ученикова А\./.test(message.text)));

    const before = escalations.length;
    await schedule(new Date(), ['escalations']);
    await dispatch();
    assert(
      'повторного напоминания о том же нет',
      (await sentTo(maxAdmin)).filter((message) => message.text.startsWith('Не отмечено присутствие')).length === before,
    );
  } finally {
    r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: original });
    check('срок напоминания возвращён', 200, r.status);
  }
}

/**
 * Утренние сводки в MAX: клуба — администратору, платформы — владельцу
 * платформы.
 *
 * Дата сводки — своя у каждого прогона, далеко в будущем: ключ сводки —
 * дата, и второй прогон смоука за день упёрся бы в уже отправленную. Сутки
 * «вчера» у такой даты пустые, поэтому проверяется не содержание дня (его
 * держат юнит-тесты текстов), а то, что сводка собирается на живой базе,
 * приходит и не повторяется.
 */
async function digests() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;
  let r = await call('/dev/max/sent?maxUserId=0');

  if (r.status !== 200 || !adminEmail || !adminPassword) {
    console.log('\n=== 38. Утренние сводки в MAX — ПРОПУЩЕНЫ (нет поддельного MAX или нет учётки администратора)');
    return;
  }

  console.log('\n=== 38. Утренние сводки в MAX');

  const maxAdmin = (RUN % 1_000_000_000) * 10 + 9;
  r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const token = r.body?.accessToken ?? '';
  const asAdmin = (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  r = await asAdmin('/me/notifications/max', { method: 'POST' });
  await call('/dev/max/events', {
    method: 'POST',
    json: {
      update_type: 'bot_started',
      timestamp: Date.now(),
      chat_id: maxAdmin,
      user: { user_id: maxAdmin, first_name: 'Проба', name: 'Проба', username: null, is_bot: false, last_activity_time: 0 },
      payload: new URL(r.body?.url ?? 'https://x.invalid').searchParams.get('start'),
    },
  });

  const sentTo = async () => (await call(`/dev/max/sent?maxUserId=${maxAdmin}`)).body ?? [];
  const offset = 30 + (Math.floor(RUN / 1000) % 3000);
  const morning = new Date(instantAt(dateIn('Asia/Krasnoyarsk', offset), 9 * 60 + 5, 'Asia/Krasnoyarsk'));
  const run = () => call('/dev/max/schedule', { method: 'POST', json: { now: morning.toISOString(), parts: ['digests'] } });

  r = await run();
  check('проход сводок', 201, r.status);
  await call('/dev/max/dispatch', { method: 'POST' });
  await run();
  await call('/dev/max/dispatch', { method: 'POST' });

  // Учётка смоука — руководитель ещё и пробного клуба подписки (раздел 50):
  // сводок у неё две, проверяется сводка «Енисея».
  const club = (await sentTo()).filter((message) => message.text.startsWith('Сводка клуба') && message.text.includes('Енисей'));
  assert('администратору пришла сводка клуба', club.length === 1);
  assert('в ней «свои» клуба, план на сегодня и итог дня', /всего \d+/.test(club[0]?.text ?? '') && /Сегодня: занятий/.test(club[0]?.text ?? '') && /Итог дня:/.test(club[0]?.text ?? ''));

  r = await asAdmin('/me/notifications');

  if (!r.body?.categories?.some((item) => item.category === 'PLATFORM_DIGEST')) {
    console.log('     Сводка платформы — ПРОПУЩЕНА (SMOKE_ADMIN не владелец платформы: pnpm db:grant-platform)');
    return;
  }

  const platform = (await sentTo()).filter((message) => message.text.startsWith('Сводка платформы'));
  assert('владельцу платформы пришла сводка платформы', platform.length === 1);
  assert('в ней аккаунты, клубы и состояние MAX', /Аккаунты: \+\d+ \(всего \d+\)/.test(platform[0]?.text ?? '') && /MAX: подключено \d+/.test(platform[0]?.text ?? ''));
}

/**
 * Уведомления в браузер (Web Push): подписка устройства, доставка на все
 * устройства человека, отозванная подписка, переход подписки к другому
 * человеку и отписка.
 *
 * Через поддельные службы push (/dev/push): настоящий браузер смоуку не
 * поднять, а шифрование сообщения — забота библиотеки web-push.
 */
async function webPush() {
  let r = await call('/dev/push/sent?endpoint=none');

  if (r.status !== 200) {
    console.log('\n=== 39. Уведомления в браузер — ПРОПУЩЕНЫ (нет поддельных служб push: API с ключами VAPID или production)');
    return;
  }

  console.log('\n=== 39. Уведомления в браузер');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });
  const endpoint = (tag) => `https://push.example.test/${RUN}-${tag}`;
  const device = (tag) => ({ endpoint: endpoint(tag), keys: { p256dh: `BPk${tag}Key`, auth: `au${tag}` }, expirationTime: null });
  const sentTo = async (tag) => (await call(`/dev/push/sent?endpoint=${encodeURIComponent(endpoint(tag))}`)).body ?? [];

  r = await post('/auth/register', registration({ lastName: 'Браузеров' }));
  const asA = as(r.body?.accessToken ?? '');

  r = await asA('/me/notifications');
  assert('уведомления в браузере доступны', r.body?.push?.available === true && typeof r.body?.push?.publicKey === 'string');
  assert('устройств пока нет', r.body?.push?.devices === 0);

  r = await asA('/me/notifications/push', { method: 'PUT', json: { ...device('x'), endpoint: 'http://10.0.0.1/admin' } });
  check('подписка не на https отвергнута', 400, r.status);

  r = await asA('/me/notifications/push', { method: 'PUT', json: device('a') });
  check('устройство подписано — целиком, как отдаёт браузер', 200, r.status);
  r = await asA('/me/notifications/push', { method: 'PUT', json: device('b') });
  assert('второе устройство', r.body?.push?.devices === 2);

  // Второе устройство браузер отозвал: служба push ответит на него 410.
  await call('/dev/push/gone', { method: 'POST', json: { endpoint: endpoint('b') } });

  r = await asA('/me/notifications/test', { method: 'POST' });
  check('проверочное без MAX, только браузер', 204, r.status);
  await call('/dev/max/dispatch', { method: 'POST' });

  const delivered = await sentTo('a');
  assert('дошло до браузера заголовком и текстом', delivered.at(-1)?.title === 'КНТ' && /Проверка связи/.test(delivered.at(-1)?.body ?? ''));
  assert('ведёт в настройки уведомлений', /\/cabinet#notifications$/.test(delivered.at(-1)?.url ?? ''));

  r = await asA('/me/notifications');
  assert('отозванная подписка удалена', r.body?.push?.devices === 1);

  // Тот же браузер, вошёл другой человек: подписка переходит к нему.
  r = await post('/auth/register', registration({ lastName: 'Сменщиков' }));
  const asB = as(r.body?.accessToken ?? '');
  r = await asB('/me/notifications/push', { method: 'PUT', json: device('a') });
  assert('подписка перешла ко второму', r.body?.push?.devices === 1);
  r = await asA('/me/notifications');
  assert('у первого её больше нет', r.body?.push?.devices === 0);

  r = await asA('/me/notifications/push/unsubscribe', { method: 'POST', json: { endpoint: endpoint('a') } });
  r = await asB('/me/notifications');
  assert('чужую подписку не снять', r.body?.push?.devices === 1);

  r = await asB('/me/notifications/push/unsubscribe', { method: 'POST', json: { endpoint: endpoint('a') } });
  check('своя подписка снята', 201, r.status);
  assert('устройств не осталось', r.body?.push?.devices === 0);
}

main().catch((error) => {
  console.error('Проверка не выполнена:', error.message);
  console.error('Поднят ли API? Ожидается на', API);
  process.exitCode = 1;
});

/**
 * Страница клуба: описание, логотип, тренерский состав, неделя мероприятий
 * (решения владельца от 24.09.2026; логотип вместо баннера — от 02.10.2026).
 *
 * Настоящий логотип клуба прогон не трогает: если он уже есть, сценарии
 * загрузки пропускаются — заменить и удалить его значило бы стереть знак
 * клуба. Отказы (неквадратный, мелкий, чужой) проверяются всегда: до записи
 * они не доходят. Описание и состав возвращаются к исходным.
 */
async function clubPage() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 40. Страница клуба — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 40. Страница клуба: описание, логотип, тренеры, неделя');

  const { default: sharp } = await import('sharp');
  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  const uploadLogo = async (token, color, width = 600, height = 600) => {
    const bytes = await sharp({
      create: { width, height, channels: 4, background: { ...color, alpha: 1 } },
    }).png().toBuffer();
    const form = new FormData();
    form.set('file', new Blob([bytes], { type: 'image/png' }), 'logo.png');
    const response = await fetch(`${API}/clubs/yenisey/settings/logo`, {
      method: 'PUT',
      body: form,
      headers: { Authorization: `Bearer ${token}` },
    });
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = text; }
    return { status: response.status, body };
  };

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const adminToken = r.body?.accessToken ?? '';
  const asAdmin = as(adminToken);

  r = await asAdmin('/clubs/yenisey/settings');
  const originalDescription = r.body?.description ?? null;
  const originalLogo = r.body?.logoFileId ?? null;
  const originalValues = r.body?.values ?? [];
  const originalVk = r.body?.vkUrl ?? null;
  const originalMax = r.body?.maxUrl ?? null;

  // --- Ценности и соцсети (решение владельца от 25.09.2026).
  r = await asAdmin('/clubs/yenisey/settings', {
    method: 'PATCH',
    json: {
      values: [
        { title: ' Семья ', text: ' Тренируемся всей семьёй ' },
        { title: '', text: '' },
        { title: 'Честная игра', text: '' },
      ],
      vkUrl: 'vk.com/yenisey_probe',
      maxUrl: 'https://max.ru/join/Probe-1',
    },
  });
  check('ценности и соцсети сохранены', 200, r.status);
  assert('пустая ценность отброшена, пробелы срезаны', JSON.stringify(r.body?.values) === JSON.stringify([
    { title: 'Семья', text: 'Тренируемся всей семьёй' },
    { title: 'Честная игра', text: '' },
  ]));
  assert('ссылка ВКонтакте дописана до https', r.body?.vkUrl === 'https://vk.com/yenisey_probe');

  r = await call('/clubs/yenisey');
  assert('ценности видны на открытой странице', r.body?.values?.length === 2 && r.body?.values?.[0]?.title === 'Семья');
  assert('соцсети видны на открытой странице', r.body?.maxUrl === 'https://max.ru/join/Probe-1');

  r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: { vkUrl: 'javascript:alert(1)' } });
  check('javascript: вместо ссылки ВКонтакте отклонён', 400, r.status);
  r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: { vkUrl: 'https://vk.com.evil.ru/x' } });
  check('чужой домен вместо ВКонтакте отклонён', 400, r.status);
  r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: { maxUrl: 'https://vk.com/yenisey' } });
  check('ссылка ВКонтакте в поле MAX отклонена', 400, r.status);
  r = await asAdmin('/clubs/yenisey/settings', {
    method: 'PATCH',
    json: { values: Array.from({ length: 4 }, (_, index) => ({ title: `Пункт ${index + 1}`, text: '' })) },
  });
  check('четвёртая ценность отклонена — ключевых не больше трёх', 400, r.status);
  r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: { values: [{ title: '', text: 'без заголовка' }] } });
  check('ценность без заголовка отклонена', 400, r.status);

  r = await asAdmin('/clubs/yenisey/settings', {
    method: 'PATCH',
    json: { values: originalValues, vkUrl: originalVk ?? '', maxUrl: originalMax ?? '' },
  });
  check('ценности и соцсети возвращены', 200, r.status);
  assert('пустые ссылки — «ссылок нет»', r.body?.vkUrl === originalVk && r.body?.maxUrl === originalMax);

  // --- Описание.
  r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: { description: '  Клуб проверки: играем каждый день  ' } });
  check('описание клуба сохранено', 200, r.status);
  assert('пробелы по краям срезаны', r.body?.description === 'Клуб проверки: играем каждый день');

  r = await call('/clubs/yenisey');
  assert('описание видно на открытой странице', r.body?.description === 'Клуб проверки: играем каждый день');

  r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: { logoFileId: 'чужой' } });
  check('логотип правкой настроек не ставится', 400, r.status);

  r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: { logoUrl: 'https://example.com/logo.png' } });
  check('логотипа ссылкой больше нет', 400, r.status);

  r = await asAdmin('/clubs/yenisey/settings', { method: 'PATCH', json: { description: originalDescription ?? '' } });
  check('описание возвращено', 200, r.status);
  assert('пустое описание — это «нет описания»', r.body?.description === originalDescription);

  // --- Логотип: только квадрат (решение от 02.10.2026).
  r = await post('/auth/register', registration({ lastName: 'Клиентов', firstName: 'Логотип' }));
  const clientToken = r.body?.accessToken ?? '';

  r = await uploadLogo(clientToken, { r: 200, g: 40, b: 40 });
  check('клиент логотип клуба не ставит', 403, r.status);

  r = await uploadLogo(adminToken, { r: 20, g: 110, b: 90 }, 2000, 400);
  check('горизонтальный логотип отклонён', 400, r.status);
  assert(
    `отказ называет размеры: «${r.body?.message}»`,
    String(r.body?.message ?? '').includes('квадратным: сейчас 2000×400'),
  );

  r = await uploadLogo(adminToken, { r: 20, g: 110, b: 90 }, 64, 64);
  check('логотип меньше 128 точек отклонён', 400, r.status);

  r = await asAdmin('/clubs/yenisey/settings');
  assert('отказы логотип не тронули', (r.body?.logoFileId ?? null) === originalLogo);

  if (originalLogo) {
    console.log('  ПРОПУЩЕНО: у клуба уже есть логотип — прогон его не заменяет');
  } else {
    r = await uploadLogo(adminToken, { r: 20, g: 110, b: 90 }, 600, 590);
    check('почти квадратный логотип загружен', 200, r.status);
    const firstLogo = r.body?.logoFileId;
    assert('у клуба появился логотип', typeof firstLogo === 'string');

    let response = await fetch(`${API}/files/${firstLogo}`);
    check('логотип отдаётся без входа', 200, response.status);
    assert('логотип пережат в WebP', response.headers.get('content-type') === 'image/webp');
    const meta = await sharp(Buffer.from(await response.arrayBuffer())).metadata();
    assert('логотип приведён к 512×512', meta.width === 512 && meta.height === 512);

    r = await call('/clubs/yenisey');
    assert('логотип виден на открытой странице', r.body?.logoFileId === firstLogo);

    r = await call('/clubs?query=%D0%B5%D0%BD%D0%B8%D1%81');
    assert(
      'логотип и в карточке поиска',
      (r.body ?? []).some((club) => club.slug === 'yenisey' && club.logoFileId === firstLogo),
    );

    r = await uploadLogo(adminToken, { r: 30, g: 60, b: 160 });
    check('логотип заменён', 200, r.status);
    response = await fetch(`${API}/files/${firstLogo}`);
    check('старый логотип удалён вместе с заменой', 404, response.status);

    r = await asAdmin('/clubs/yenisey/settings/logo', { method: 'DELETE' });
    check('логотип снят', 200, r.status);
    assert('у клуба логотипа больше нет', r.body?.logoFileId === null);
  }

  // --- Тренерский состав: все тренеры, кроме скрытых (решение от 25.09.2026).
  r = await asAdmin('/clubs/yenisey/settings/coaches');
  check('тренерский состав читается', 200, r.status);
  const originalShown = (r.body ?? []).filter((coach) => coach.order !== null).map((coach) => coach.id);
  const originalHidden = (r.body ?? []).filter((coach) => coach.hidden).map((coach) => coach.id);

  r = await post('/auth/register', registration({ lastName: 'Тренеров', firstName: 'Витрина' }));
  const probeCoachId = r.body?.user?.id;
  const asProbe = as(r.body?.accessToken ?? '');

  r = await asAdmin('/clubs/yenisey/settings/coaches', { method: 'PUT', json: { coachIds: [probeCoachId] } });
  check('клиента в тренерский состав не поставить', 400, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${probeCoachId}/roles`, { method: 'PUT', json: { roles: ['COACH'] } });
  check('пробному тренеру выдана роль', 200, r.status);

  r = await call('/clubs/yenisey');
  assert('новый тренер виден на странице без похода в настройки', (r.body?.coaches ?? []).some((coach) => coach.id === probeCoachId));
  assert('у тренера на странице есть список «ведёт»', (r.body?.coaches ?? []).every((coach) => Array.isArray(coach.leads)));

  r = await asAdmin('/clubs/yenisey/settings/coaches', {
    method: 'PUT',
    json: { coachIds: [probeCoachId, ...originalShown], hiddenIds: originalHidden },
  });
  check('состав сохранён', 200, r.status);
  assert('пробный тренер — первым', r.body?.[0]?.id === probeCoachId && r.body?.[0]?.order === 1);

  r = await asAdmin('/clubs/yenisey/settings/coaches', { method: 'PUT', json: { coachIds: [probeCoachId, probeCoachId] } });
  check('дважды одного тренера не поставить', 400, r.status);

  r = await asProbe('/clubs/yenisey/settings/coaches', { method: 'PUT', json: { coachIds: [] } });
  check('тренер состав не правит', 403, r.status);

  r = await call('/clubs/yenisey');
  const shownCoach = r.body?.coaches?.[0];
  assert('состав виден на открытой странице по порядку', shownCoach?.id === probeCoachId);
  assert('имя тренера сокращено', /^\S+ \S\.$/.test(shownCoach?.name ?? ''));

  r = await asAdmin('/clubs/yenisey/settings/coaches', {
    method: 'PUT',
    json: { coachIds: originalShown, hiddenIds: [...originalHidden, probeCoachId] },
  });
  check('тренер скрыт галочкой', 200, r.status);
  assert('в настройках он помечен скрытым', (r.body ?? []).some((coach) => coach.id === probeCoachId && coach.hidden));
  r = await call('/clubs/yenisey');
  assert('скрытого тренера на странице нет', !(r.body?.coaches ?? []).some((coach) => coach.id === probeCoachId));

  r = await asAdmin('/clubs/yenisey/settings/coaches', {
    method: 'PUT',
    json: { coachIds: [], hiddenIds: ['net-takogo-trenera'] },
  });
  check('скрыть можно только тренера этого клуба', 400, r.status);

  r = await asAdmin(`/clubs/yenisey/people/${probeCoachId}/roles`, { method: 'PUT', json: { roles: ['CLIENT'] } });
  check('роль тренера снята', 200, r.status);
  r = await call('/clubs/yenisey');
  assert('бывший тренер ушёл из состава', !(r.body?.coaches ?? []).some((coach) => coach.id === probeCoachId));

  r = await asAdmin('/clubs/yenisey/settings/coaches', {
    method: 'PUT',
    json: { coachIds: originalShown, hiddenIds: originalHidden },
  });
  check('состав возвращён', 200, r.status);

  // --- Неделя мероприятий.
  const monday = new Date();
  monday.setUTCHours(0, 0, 0, 0);
  const week = { from: monday.toISOString(), to: new Date(monday.getTime() + 7 * 86400_000).toISOString() };
  r = await call(`/clubs/yenisey/events?${new URLSearchParams(week)}`);
  check('мероприятия за неделю', 200, r.status);
  assert('все — внутри окна и не в прошлом', (r.body ?? []).every(
    (event) => event.startsAt < week.to && new Date(event.startsAt).getTime() >= Date.now() - 60_000,
  ));

  r = await call(`/clubs/yenisey/events?${new URLSearchParams({ from: week.from, to: new Date(monday.getTime() + 40 * 86400_000).toISOString() })}`);
  check('окно больше месяца отклонено', 400, r.status);

  r = await call('/clubs/yenisey/events?from=вчера');
  check('негодная дата окна отклонена', 400, r.status);

  // Календарь месяца: окно с первого числа по первое следующего — до 31 дня.
  const first = new Date();
  first.setUTCDate(1);
  first.setUTCHours(0, 0, 0, 0);
  const nextFirst = new Date(first);
  nextFirst.setUTCMonth(first.getUTCMonth() + 1);
  r = await call(`/clubs/yenisey/events?${new URLSearchParams({ from: first.toISOString(), to: nextFirst.toISOString() })}`);
  check('окно календарного месяца проходит', 200, r.status);

  // --- Что есть в клубе и «ближайшая детская тренировка».
  r = await call('/clubs/yenisey/catalog');
  check('виды мероприятий клуба открыты без входа', 200, r.status);
  const catalog = r.body ?? [];
  assert('в справочнике и занятия, и турниры', catalog.some((item) => item.kind === 'TRAINING') && catalog.some((item) => item.kind === 'TOURNAMENT'));
  assert('у вида — цена целыми копейками и число проведений', catalog.every((item) => Number.isInteger(item.price) && Number.isInteger(item.upcomingCount)));
  assert('ближайшее проведение не в прошлом', catalog.every(
    (item) => item.nextStartsAt === null || new Date(item.nextStartsAt).getTime() >= Date.now() - 60_000,
  ));

  const busyKind = catalog.find((item) => item.upcomingCount > 1) ?? catalog.find((item) => item.upcomingCount > 0);
  if (!busyKind) {
    console.log('  ПРОПУЩЕНО: в расписании клуба нет ни одного будущего мероприятия');
  } else {
    r = await call(`/clubs/yenisey/events?${new URLSearchParams({ kind: busyKind.kind, typeId: busyKind.typeId, limit: '2' })}`);
    check('ближайшие мероприятия одного вида', 200, r.status);
    const nearest = r.body ?? [];
    assert('только этот вид', nearest.length > 0 && nearest.every((event) => event.kind === busyKind.kind && event.typeId === busyKind.typeId));
    assert('предел соблюдён', nearest.length <= 2);
    assert('первое — то самое ближайшее из справочника', nearest[0]?.startsAt === busyKind.nextStartsAt);
    assert('по возрастанию времени', nearest.every((event, index) => index === 0 || nearest[index - 1].startsAt <= event.startsAt));
  }

  r = await call(`/clubs/yenisey/events?${new URLSearchParams({ typeId: catalog[0]?.typeId ?? 'x' })}`);
  check('тип без вида не принимается', 400, r.status);
  r = await call('/clubs/yenisey/events?kind=TABLE');
  check('аренда стола — не вид мероприятия', 400, r.status);
  r = await call('/clubs/yenisey/events?kind=TRAINING&limit=500');
  check('предел больше 50 отклонён', 400, r.status);
}

/**
 * Личные данные в кабинете (решение владельца от 25.09.2026): человек сам
 * правит ФИО, телефон и пароль; почта и дата рождения — только через клуб.
 * Пустые абонементы предлагают тарифы клубов человека.
 */
/**
 * Залы видов мероприятий и тренеров (решение владельца от 25.09.2026): одна
 * организация — залы в разных городах. Пусто — «во всех залах»; в расписании
 * зала — строго свои виды и тренеры; страница клуба фильтрует по залам.
 *
 * Прогон работает на СВОЁМ пробном зале и возвращает привязки вида и тренера,
 * которые трогал, — рабочее расписание клуба не меняется.
 */
async function hallScope() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 40б. Залы видов и тренеров — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 40б. Залы видов и тренеров');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asAdmin = as(r.body?.accessToken ?? '');

  // --- Свой пробный зал со столом.
  r = await asAdmin(`/clubs/yenisey/address-suggestions?${new URLSearchParams({ query: 'Партизана Железняка 25' })}`);
  const address = r.body?.[0];
  r = await asAdmin('/clubs/yenisey/halls', {
    method: 'POST',
    json: {
      name: `Зал проверки ${RUN} (залы)`,
      timezone: 'Asia/Krasnoyarsk',
      cityId: null,
      addressFiasId: address?.fiasId,
      bookingStep: 'MIN_30',
      tableHourPrice: 30000,
      tableExtra30MinPrice: 15000,
      hasRobotOption: false,
      robot30MinPrice: null,
      robot60MinPrice: null,
      robotExtra30MinPrice: null,
    },
  });
  check('пробный зал для привязок заведён', 201, r.status);
  const probeHall = r.body?.id;

  r = await asAdmin('/clubs/yenisey/tables', { method: 'POST', json: { hallId: probeHall, label: `Стол проверки ${RUN} (залы)` } });
  const probeTable = r.body?.id;

  r = await asAdmin('/clubs/yenisey/halls');
  const otherHall = (r.body ?? []).find((hall) => hall.id !== probeHall)?.id;

  // --- Вид занятия: залы.
  r = await asAdmin('/clubs/yenisey/training-types');
  const type = (r.body ?? []).find((item) => item.isActive);
  const typeBody = (hallIds) => ({ name: type.name, price: type.price, isActive: true, hallIds });
  assert('у вида есть список залов', Array.isArray(type?.hallIds));
  const typeHalls = type?.hallIds ?? [];

  r = await asAdmin(`/clubs/yenisey/training-types/${type.id}`, { method: 'PATCH', json: typeBody(['chuzhoy-zal']) });
  check('вид к чужому залу не привязать', 400, r.status);

  r = await asAdmin(`/clubs/yenisey/training-types/${type.id}`, { method: 'PATCH', json: typeBody([probeHall]) });
  check('вид привязан к пробному залу', 200, r.status);
  assert('ответ отдал новые залы', JSON.stringify(r.body?.hallIds) === JSON.stringify([probeHall]));

  r = await call('/clubs/yenisey/catalog');
  const publicType = (r.body ?? []).find((item) => item.kind === 'TRAINING' && item.typeId === type.id);
  assert('залы вида видны на открытой странице', JSON.stringify(publicType?.hallIds) === JSON.stringify([probeHall]));

  r = await call(`/clubs/yenisey/events?${new URLSearchParams({ halls: otherHall ?? 'x' })}`);
  check('список мероприятий по залу', 200, r.status);

  // «Предстоящие» по залам: занятие без окна в сетке — там, где идёт его вид.
  const anyCoach = ((await asAdmin('/clubs/yenisey/coaches')).body ?? [])[0];
  if (anyCoach && otherHall) {
    const start = new Date(Date.now() + 5 * 86400_000);
    start.setUTCMinutes(0, 0, 0);
    r = await asAdmin('/clubs/yenisey/training-sessions', {
      method: 'POST',
      json: {
        trainingTypeId: type.id,
        coachId: anyCoach.id,
        startsAt: start.toISOString(),
        endsAt: new Date(start.getTime() + 3600_000).toISOString(),
        capacity: 4,
      },
    });
    check('занятие вида, привязанного к пробному залу, заведено', 201, r.status);
    const scopedSession = r.body?.id;

    r = await call(`/clubs/yenisey/events?${new URLSearchParams({ halls: probeHall, kind: 'TRAINING', typeId: type.id })}`);
    assert('в «своём» зале занятие видно', (r.body ?? []).some((event) => event.id === scopedSession));
    // У вида уже есть проведения из сида и предыдущих разделов прогона.
    // После привязки вида к залу они тоже законно попадают в его список;
    // новое занятие через пять дней не обязано быть ближайшим.
    const firstInHall = (r.body ?? [])[0]?.startsAt;
    r = await call(`/clubs/yenisey/events?${new URLSearchParams({ halls: otherHall, kind: 'TRAINING', typeId: type.id })}`);
    assert('в другом зале — нет', !(r.body ?? []).some((event) => event.id === scopedSession));
    r = await call(`/clubs/yenisey/events?${new URLSearchParams({ kind: 'TRAINING', typeId: type.id })}`);
    assert('без фильтра — видно', (r.body ?? []).some((event) => event.id === scopedSession));

    // «Ближайшее» у вида — тем же правилом, что список под ним (05.10.2026):
    // карточка вида в чужом зале не зовёт на занятие пробного.
    const nearestIn = async (halls) =>
      ((await call(`/clubs/yenisey/catalog?${new URLSearchParams({ halls })}`)).body ?? []).find(
        (item) => item.kind === 'TRAINING' && item.typeId === type.id,
      );
    assert('«Ближайшее» в своём зале совпадает со списком', Boolean(firstInHall) && (await nearestIn(probeHall))?.nextStartsAt === firstInHall);
    assert('«Ближайшее» в другом зале его не называет', (await nearestIn(otherHall))?.nextStartsAt !== start.toISOString());
    r = await call('/clubs/yenisey/catalog?halls=,,');
    check('мусор в залах «Ближайшего» отклонён', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/training-sessions/${scopedSession}`, { method: 'DELETE' });
    check('пробное занятие убрано', 204, r.status);
  }
  r = await call('/clubs/yenisey/events?halls=,,');
  check('мусор в фильтре залов отклонён', 400, r.status);

  // --- Тренер: залы.
  r = await asAdmin('/clubs/yenisey/settings/coaches');
  const list = r.body ?? [];
  const coach = list[0];

  if (!coach) {
    console.log('  ПРОПУЩЕНО: в клубе нет тренеров');
  } else {
    const order = list.filter((item) => item.order !== null).map((item) => item.id);
    const hidden = list.filter((item) => item.hidden).map((item) => item.id);
    const coachHalls = coach.hallIds ?? [];
    const putCoach = (hallIds) =>
      asAdmin('/clubs/yenisey/settings/coaches', {
        method: 'PUT',
        json: { coachIds: order, hiddenIds: hidden, coachHalls: [{ coachId: coach.id, hallIds }] },
      });

    r = await putCoach(['chuzhoy-zal']);
    check('тренера к чужому залу не привязать', 400, r.status);

    r = await putCoach([probeHall]);
    check('тренер привязан к пробному залу', 200, r.status);
    assert('в составе видны его залы', (r.body ?? []).some((item) => item.id === coach.id && item.hallIds?.[0] === probeHall));

    r = await call('/clubs/yenisey');
    const shown = (r.body?.coaches ?? []).find((item) => item.id === coach.id);
    assert('залы тренера — на открытой странице', !shown || JSON.stringify(shown.hallIds) === JSON.stringify([probeHall]));

    // --- Строго: в расписании зала только его вид и тренер.
    const rule = (extra) => ({
      tableId: probeTable,
      weekday: 3,
      startMinute: 600,
      endMinute: 690,
      purpose: 'TRAINING',
      coachId: coach.id,
      trainingTypeId: type.id,
      tournamentId: null,
      tournamentTypeId: null,
      ...extra,
    });

    r = await asAdmin(`/clubs/yenisey/halls/${probeHall}/template`, { method: 'PUT', json: { rules: [rule()] } });
    check('свой вид и свой тренер в шаблоне зала приняты', 200, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${probeHall}/template`, { method: 'PUT', json: { rules: [] } });
    r = await putCoach(otherHall ? [otherHall] : ['chuzhoy-zal']);
    r = await asAdmin(`/clubs/yenisey/halls/${probeHall}/template`, { method: 'PUT', json: { rules: [rule()] } });
    check('тренер из другого зала в шаблон не поставлен', 400, r.status);
    assert('в отказе названо, что делать', JSON.stringify(r.body?.message ?? '').includes('не тренирует в этом зале'));

    r = await putCoach([]);
    check('тренер снова во всех залах', 200, r.status);
    r = await asAdmin(`/clubs/yenisey/halls/${probeHall}/template`, { method: 'PUT', json: { rules: [rule()] } });
    check('без привязки — можно в любом зале', 200, r.status);

    // Сужение привязки не запирает то, что уже стоит в зале.
    r = await putCoach(otherHall ? [otherHall] : []);
    r = await asAdmin(`/clubs/yenisey/halls/${probeHall}/template`, {
      method: 'PUT',
      json: { rules: [rule(), rule({ purpose: 'RENT', coachId: null, trainingTypeId: null, startMinute: 700, endMinute: 760 })] },
    });
    check('уже стоявший тренер правку дня не запирает', 200, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${probeHall}/template`, { method: 'PUT', json: { rules: [] } });
    r = await putCoach(coachHalls);
    check('залы тренера возвращены', 200, r.status);
  }

  r = await asAdmin(`/clubs/yenisey/training-types/${type.id}`, { method: 'PATCH', json: typeBody(typeHalls) });
  check('залы вида возвращены', 200, r.status);

  // Уборка своего зала: стол, потом зал (связи уходят каскадом).
  await asAdmin(`/clubs/yenisey/tables/${probeTable}`, { method: 'DELETE' });
  r = await asAdmin(`/clubs/yenisey/halls/${probeHall}`, { method: 'DELETE' });
  check('пробный зал убран вместе со связями', 204, r.status);
}

/**
 * Новости платформы (решение владельца от 26.09.2026): читают все без входа,
 * «Для клубов» — только сотрудники клубов, пишет только владелец платформы.
 * Заголовки — с префиксом уборки «Новость проверки »: упавший прогон не
 * оставит их в ленте.
 */
async function platformNews() {
  console.log('\n=== 42. Новости платформы');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  let r = await call('/news');
  check('лента открыта без входа', 200, r.status);
  assert('гостю — без раздела «Для клубов»', JSON.stringify(r.body?.sections) === JSON.stringify(['GENERAL', 'UPDATES']));

  r = await post('/auth/register', registration({ lastName: 'Новостей', firstName: 'Читатель', middleName: 'Проверки' }));
  check('читатель заведён', 201, r.status);
  const asReader = as(r.body?.accessToken ?? '');
  assert('читатель — не владелец платформы', r.body?.user?.platformOwner === false);

  r = await asReader('/platform/news', { method: 'POST', json: { section: 'GENERAL', title: 'Новость проверки чужая', body: 'x', published: true } });
  check('писать новости может только владелец платформы', 403, r.status);
  r = await asReader('/platform/news');
  check('и редактор ему закрыт', 403, r.status);

  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('     Редактор новостей — ПРОПУЩЕН (нет учётки администратора)');
    return;
  }

  r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asOwner = as(r.body?.accessToken ?? '');

  if (r.body?.user?.platformOwner !== true) {
    console.log('     Редактор новостей — ПРОПУЩЕН (SMOKE_ADMIN не владелец платформы: pnpm db:grant-platform)');
    return;
  }

  const draft = (section, title, published = true) => ({
    section,
    title: `Новость проверки ${RUN} ${title}`,
    body: 'Первый абзац.\n\nВторой абзац.',
    published,
  });

  r = await asOwner('/platform/news', { method: 'POST', json: draft('GENERAL', 'общая') });
  check('общая новость опубликована', 201, r.status);
  const general = r.body;
  assert('у опубликованной есть дата', typeof general?.publishedAt === 'string');
  r = await asOwner('/platform/news', { method: 'POST', json: draft('CLUBS', 'для клубов') });
  check('новость для клубов опубликована', 201, r.status);
  const forClubs = r.body;
  r = await asOwner('/platform/news', { method: 'POST', json: draft('UPDATES', 'черновик', false) });
  check('черновик сохранён', 201, r.status);
  const hidden = r.body;
  assert('у черновика даты нет', hidden?.publishedAt === null);

  r = await asOwner('/platform/news', { method: 'POST', json: { ...draft('GENERAL', ''), title: '   ' } });
  check('без заголовка — нельзя', 400, r.status);
  r = await asOwner('/platform/news', { method: 'POST', json: { ...draft('GENERAL', ''), title: 'Н'.repeat(161) } });
  check('заголовок длиннее 160 — нельзя', 400, r.status);
  r = await asOwner('/platform/news', { method: 'POST', json: { ...draft('GENERAL', ''), section: 'SECRET' } });
  check('раздела «SECRET» нет', 400, r.status);

  const ids = (feed) => (feed?.items ?? []).map((item) => item.id);

  r = await call('/news?limit=50');
  assert('гость видит общую', ids(r.body).includes(general?.id));
  assert('гость не видит «Для клубов» и черновик', !ids(r.body).includes(forClubs?.id) && !ids(r.body).includes(hidden?.id));
  r = await call('/news?section=CLUBS');
  assert('раздел «Для клубов» гостю — пустой, а не ошибка', r.status === 200 && (r.body?.items ?? []).length === 0);
  r = await call(`/news/${forClubs?.id}`);
  check('новость для клубов гостю — как несуществующая', 404, r.status);
  r = await call(`/news/${hidden?.id}`);
  check('черновик — тоже', 404, r.status);
  r = await asReader(`/news/${forClubs?.id}`);
  check('и клиенту «Для клубов» закрыта', 404, r.status);
  r = await call(`/news/${general?.id}`);
  check('общая открывается по ссылке', 200, r.status);
  assert('текст — как написан', r.body?.body === 'Первый абзац.\n\nВторой абзац.');

  r = await asOwner('/news?section=CLUBS');
  assert('сотруднику клуба «Для клубов» видна', ids(r.body).includes(forClubs?.id) && (r.body?.sections ?? []).includes('CLUBS'));

  r = await call('/news?limit=1');
  assert('лента соблюдает limit', (r.body?.items ?? []).length === 1);
  r = await call(`/news?limit=50&before=${encodeURIComponent(general?.publishedAt ?? '')}`);
  assert('«старше чего» не отдаёт саму новость', !ids(r.body).includes(general?.id));
  r = await call('/news?before=vchera');
  check('кривая дата отклонена', 400, r.status);

  r = await asOwner(`/platform/news/${general?.id}`, { method: 'PATCH', json: draft('GENERAL', 'общая (правка)') });
  check('новость поправлена', 200, r.status);
  assert('правка не сдвинула дату публикации', r.body?.publishedAt === general?.publishedAt);
  r = await asOwner(`/platform/news/${general?.id}`, { method: 'PATCH', json: draft('GENERAL', 'общая (правка)', false) });
  assert('снята с публикации — снова черновик', r.body?.publishedAt === null);
  r = await call(`/news/${general?.id}`);
  check('снятая с ленты больше не открывается', 404, r.status);

  r = await asOwner('/platform/news');
  check('редактор владельца открыт', 200, r.status);
  assert('в редакторе видны и черновики', (r.body ?? []).some((item) => item.id === hidden?.id));

  for (const item of [general, forClubs, hidden]) {
    r = await asOwner(`/platform/news/${item?.id}`, { method: 'DELETE' });
    check('новость проверки удалена', 204, r.status);
  }
  r = await asOwner(`/platform/news/${general?.id}`, { method: 'DELETE' });
  check('дважды не удалить', 404, r.status);
}

async function personalData() {
  console.log('\n=== 41. Личные данные, пароль, тарифы');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  const form = registration({ lastName: 'Данных', firstName: 'Проверка', middleName: 'Личных' });
  let r = await post('/auth/register', form);
  check('человек заведён', 201, r.status);
  const firstRefresh = r.body?.refreshToken ?? '';
  const asMe = as(r.body?.accessToken ?? '');

  // --- ФИО и телефон.
  r = await asMe('/auth/me', {
    method: 'PATCH',
    json: { lastName: '  Данных ', firstName: 'Правка', middleName: 'Личных', phone: '+7 (999) 765-43-21', gender: 'FEMALE' },
  });
  check('ФИО, телефон и пол сохранены', 200, r.status);
  assert('пол сменился', r.body?.gender === 'FEMALE');
  assert('ФИО собрано заново и без лишних пробелов', r.body?.fullName === 'Данных Правка Личных');
  assert('телефон приведён к +7…', r.body?.phone === '+79997654321');
  assert('почта не тронута', r.body?.email === form.email);

  r = await asMe('/auth/me', {
    method: 'PATCH',
    json: { lastName: 'Данных', firstName: 'Правка', middleName: 'Личных', phone: '+79997654321', gender: 'FEMALE', email: 'chuzhoy@example.com' },
  });
  check('почту правкой профиля не сменить', 400, r.status);

  r = await asMe('/auth/me', {
    method: 'PATCH',
    json: { lastName: 'Данных', firstName: 'Правка', middleName: 'Личных', phone: '+79997654321', gender: 'FEMALE', birthDate: '2015-01-01' },
  });
  check('дату рождения правкой профиля не сменить', 400, r.status);

  r = await asMe('/auth/me', { method: 'PATCH', json: { lastName: '1', firstName: 'Правка', middleName: 'Личных', phone: '+79997654321', gender: 'FEMALE' } });
  check('негодная фамилия отклонена', 400, r.status);

  r = await asMe('/auth/me', { method: 'PATCH', json: { lastName: 'Данных', firstName: 'Правка', middleName: 'Личных', phone: '+79997654321' } });
  check('правка без пола отклонена', 400, r.status);

  r = await asMe('/auth/me');
  assert('пол виден в своём профиле', r.body?.gender === 'FEMALE');
  r = await call(`/players/${r.body?.id}`);
  assert('пол отдан на открытой странице игрока — для заглушки аватара', r.body?.gender === 'FEMALE');

  const now = new Date();
  const kidBirth = new Date(Date.UTC(now.getUTCFullYear() - 12, now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  r = await post('/auth/register', registration({ lastName: 'Данных', firstName: 'Ребёнок', birthDate: kidBirth }));
  const asKid = as(r.body?.accessToken ?? '');
  r = await asKid('/auth/me', { method: 'PATCH', json: { lastName: 'Данных', firstName: 'Сам', middleName: 'Себе', phone: '+79990000000', gender: 'MALE' } });
  check('младше 14 данные сам не правит', 403, r.status);

  // --- Пароль.
  r = await asMe('/auth/password', { method: 'POST', json: { currentPassword: 'не-тот-пароль', newPassword: 'NovyiParol-2026' } });
  check('неверный текущий пароль — 400, не 401', 400, r.status);

  r = await asMe('/auth/password', { method: 'POST', json: { currentPassword: form.password, newPassword: 'korotk' } });
  check('короткий новый пароль отклонён', 400, r.status);

  r = await asMe('/auth/password', { method: 'POST', json: { currentPassword: form.password, newPassword: form.password } });
  check('тот же пароль не принимается за новый', 400, r.status);

  r = await asMe('/auth/password', {
    method: 'POST',
    json: { currentPassword: form.password, newPassword: 'NovyiParol-2026' },
  });
  check('пароль сменён', 200, r.status);
  assert('вместе со сменой выдана новая сессия', typeof r.body?.accessToken === 'string');

  r = await post('/auth/refresh', { refreshToken: firstRefresh });
  check('прежняя сессия погашена', 401, r.status);

  r = await post('/auth/login', { email: form.email, password: form.password });
  check('старый пароль больше не подходит', 401, r.status);

  r = await post('/auth/login', { email: form.email, password: 'NovyiParol-2026' });
  check('новый пароль подходит', 200, r.status);
  const asAgain = as(r.body?.accessToken ?? '');

  // --- Тарифы клубов для пустых абонементов.
  r = await asAgain('/me/subscriptions');
  assert('абонементов у новичка нет', Array.isArray(r.body) && r.body.length === 0);

  r = await asAgain('/me/subscriptions/offers');
  check('тарифы моих клубов читаются', 200, r.status);
  const offers = r.body ?? [];
  assert('клуб регистрации среди предложений, если у него есть тарифы', offers.every((offer) => typeof offer.club?.slug === 'string'));
  assert(
    'в предложениях только действующие тарифы с ценой',
    offers.every((offer) => offer.plans.length > 0 && offer.plans.every((plan) => Number.isInteger(plan.price))),
  );

  r = await call('/me/subscriptions/offers');
  check('тарифы «моих клубов» без входа не отдаются', 401, r.status);

  // --- В кабинете 3–5 основных тарифов, остальные — на странице клуба.
  assert(
    'в предложении клуба не больше пяти тарифов, и сказано, сколько всего',
    offers.every((offer) => offer.plans.length <= 5 && offer.totalPlans >= offer.plans.length),
  );

  r = await call('/clubs/yenisey/plans');
  check('прайс абонементов клуба открыт без входа', 200, r.status);
  const clubPlans = Array.isArray(r.body) ? r.body : [];
  const yenisey = offers.find((offer) => offer.club.slug === 'yenisey');
  if (yenisey) {
    assert('«всего тарифов» в кабинете совпадает с прайсом клуба', yenisey.totalPlans === clubPlans.length);
    assert(
      'в кабинете — тарифы из того же прайса',
      yenisey.plans.every((plan) => clubPlans.some((item) => item.id === plan.id)),
    );
  }

  r = await call('/clubs/net-takogo-kluba/plans');
  check('прайс несуществующего клуба — 404', 404, r.status);
}

/**
 * Число буквами — для уникальной фамилии: цифр в имени проверка не пропустит.
 * Регистр строчный: «Ученичковбвгд» проходит как одно слово.
 */
function letters(value) {
  return String(value % 10_000_000).replace(/\d/g, (digit) => 'абвгдежзик'[Number(digit)]);
}

/** Вход администратора смоука и фабрика запросов с токеном. */
async function adminSession() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    return null;
  }

  const r = await post('/auth/login', { email: adminEmail, password: adminPassword });

  return withToken(r.body?.accessToken ?? '');
}

const withToken = (token) => (path, options = {}) =>
  call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

/**
 * Свободный час на столе зала через `days` дней — по той же сетке, что видит
 * клиент. Пусто — в тот день свободного часа нет, сценарий не показателен.
 */
async function freeHour(asSomeone, days) {
  let r = await asSomeone('/clubs/yenisey/booking/halls');
  const hall = (r.body ?? []).find((item) => item.bookingStep);

  if (!hall) return null;

  const date = dateIn(hall.timezone, days);
  r = await asSomeone(`/clubs/yenisey/booking/halls/${hall.id}/days/${date}`);

  for (const table of r.body?.tables ?? []) {
    const free = freeMinute(table.busy ?? [], r.body?.earliestMinute ?? 0, r.body?.stepMinutes ?? 30, 60);

    if (free !== null) {
      return {
        hall,
        payload: {
          tableId: table.tableId,
          startsAt: instantAt(date, free, hall.timezone),
          durationMinutes: 60,
          withRobot: false,
        },
      };
    }
  }

  return null;
}

/**
 * Аренда по абонементу и вкладки раздела «Абонементы» (решения владельца от
 * 26.09.2026): бронь любой длины — один визит, отмена возвращает визит,
 * «Действующие» и «Архив».
 *
 * Под постоянной учёткой абонементов, как раздел 34: строка журнала ссылается
 * на бронь, и учётку за ней уборка уже не снесёт.
 */
async function rentalSubscription() {
  const asAdmin = await adminSession();

  if (!asAdmin) {
    console.log('\n=== 43. Аренда по абонементу — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 43. Аренда по абонементу, действующие и архив');

  let r = await post('/auth/login', { email: 'probe-subscriptions@example.com', password: PASSWORD });

  if (r.status !== 200) {
    console.log('  ПРОПУЩЕНО: нет постоянной учётки абонементов (раздел 34 не прошёл)');
    return;
  }

  const clientId = r.body?.user?.id;
  const asClient = withToken(r.body?.accessToken ?? '');

  // Остатки прошлых прогонов гасятся: иначе бронь оплатил бы чужой абонемент.
  for (const stale of (await asClient('/me/subscriptions')).body ?? []) {
    if (stale.club?.slug === 'yenisey' && stale.remainingVisits > 0) {
      await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions/${stale.id}/adjust`, {
        method: 'POST',
        json: { delta: -stale.remainingVisits, reason: 'Уборка перед проверкой' },
      });
    }
  }

  const planBody = {
    name: 'Тариф проверки аренды',
    visitsCount: 2,
    durationDays: 30,
    price: 150000,
    trainingTypeIds: [],
    tournamentTypeIds: [],
    coversTableRental: true,
  };

  r = await asAdmin('/clubs/yenisey/subscription-plans');
  let planId = (r.body ?? []).find((plan) => plan.name === planBody.name)?.id;

  r = planId
    ? await asAdmin(`/clubs/yenisey/subscription-plans/${planId}`, { method: 'PATCH', json: planBody })
    : await asAdmin('/clubs/yenisey/subscription-plans', { method: 'POST', json: planBody });
  assert('тариф только на аренду заведён', r.status === 200 || r.status === 201);
  assert('аренда в покрытии тарифа', r.body?.coversTableRental === true);
  planId = r.body?.id;

  r = await asAdmin('/clubs/yenisey/subscription-plans', {
    method: 'POST',
    json: { ...planBody, name: 'Тариф проверки пустой', coversTableRental: false },
  });
  check('тариф без единой услуги отклонён', 400, r.status);

  r = await call('/clubs/yenisey/plans');
  const shown = (r.body ?? []).find((plan) => plan.id === planId);
  assert('в открытом прайсе аренда названа', shown?.covers?.includes('Аренда стола') === true);
  assert('и помечена ключом TABLE', shown?.typeKeys?.includes('TABLE') === true);

  r = await asAdmin('/clubs/yenisey/halls');
  const hallId = (r.body ?? [])[0]?.id;
  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions`, { method: 'POST', json: { planId, hallId } });
  check('абонемент на аренду продан', 201, r.status);
  const subscriptionId = r.body?.id;

  const remaining = async () =>
    ((await asClient('/me/subscriptions')).body ?? []).find((item) => item.id === subscriptionId)?.remainingVisits;

  r = await asAdmin('/clubs/yenisey/subscriptions/holders?status=active&limit=200&search=Абонементов');
  check('вкладка «Действующие» читается', 200, r.status);
  assert('проданный абонемент в действующих', (r.body?.items ?? []).some((row) => row.subscriptionId === subscriptionId));

  r = await asClient('/clubs/yenisey/subscriptions/holders?status=active');
  check('клиенту вкладки закрыты', 403, r.status);

  r = await asAdmin('/clubs/yenisey/subscriptions/holders?status=nothing');
  check('неизвестная вкладка отклонена', 400, r.status);

  // Далеко вперёд: отмена за неделю ничего не стоит и визит возвращает.
  const slot = await freeHour(asClient, 7);

  if (!slot) {
    console.log('  ПРОПУЩЕНО: через неделю нет свободного часа');
    return;
  }

  r = await asClient('/clubs/yenisey/booking/bookings', { method: 'POST', json: slot.payload });
  check('клиент забронировал стол', 201, r.status);
  const bookingId = r.body?.id;
  assert('бронь оплачена абонементом', r.body?.paidBy?.subscriptionId === subscriptionId);
  assert('отмена по абонементу обещает визит, а не деньги', r.body?.cancelChargePercentNow === null);
  assert('визит списан', (await remaining()) === 1);

  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions/${subscriptionId}/ledger`);
  const charged = (r.body ?? []).find((row) => row.reason === 'VISIT_CHARGED');
  assert('в журнале списание за аренду', charged?.entry?.title?.startsWith('Аренда') === true);

  r = await asClient('/me/bookings');
  const entry = (r.body ?? []).find((item) => item.entryId === bookingId);
  assert('в «Моих записях» аренда по абонементу', entry?.paidBy?.subscriptionId === subscriptionId);

  r = await asAdmin(`/clubs/yenisey/desk/bookings?from=${slot.payload.startsAt.slice(0, 10)}`);
  const seen = (r.body ?? []).find((booking) => booking.id === bookingId);
  assert('на смене — «по абонементу»', seen?.bySubscription === true);

  r = await asClient(`/clubs/yenisey/booking/bookings/${bookingId}`, { method: 'DELETE' });
  check('клиент отменил бронь', 200, r.status);
  assert('визит вернулся', (await remaining()) === 2);

  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions/${subscriptionId}/ledger`);
  assert('в журнале возврат за аренду', (r.body ?? []).some((row) => row.reason === 'VISIT_REFUNDED'));
  assert('журнал сошёлся с остатком', (r.body ?? []).reduce((sum, row) => sum + row.delta, 0) === 2);

  // Со стойки — тот же выбор абонемента: визит списывается и там.
  r = await asAdmin('/clubs/yenisey/desk/bookings', { method: 'POST', json: { ...slot.payload, clientId } });
  check('администратор посадил по абонементу', 201, r.status);
  assert('со стойки тоже по абонементу', r.body?.bySubscription === true);
  assert('визит списан со стойки', (await remaining()) === 1);

  r = await asAdmin(`/clubs/yenisey/desk/bookings/${r.body?.id}/cancel`, { method: 'POST', json: { waiveCharge: false } });
  check('администратор отменил', 201, r.status);
  assert('визит вернулся и со стойки', (await remaining()) === 2);

  // Уборка: остаток до нуля — абонемент уходит в архив, если других нет.
  r = await asAdmin(`/clubs/yenisey/people/${clientId}/subscriptions/${subscriptionId}/adjust`, {
    method: 'POST',
    json: { delta: -2, reason: 'Уборка после проверки' },
  });
  check('остаток погашен', 201, r.status);

  r = await asAdmin('/clubs/yenisey/subscriptions/holders?status=active&limit=200&search=Абонементов');
  assert('погашенный из действующих ушёл', !(r.body?.items ?? []).some((row) => row.subscriptionId === subscriptionId));

  r = await asAdmin('/clubs/yenisey/subscriptions/holders?status=archive&limit=200');
  check('вкладка «Архив» читается', 200, r.status);
  assert(
    'в архиве у каждого одна строка',
    new Set((r.body?.items ?? []).map((row) => row.person.id)).size === (r.body?.items ?? []).length,
  );
  assert('у архивной строки есть дата конца', (r.body?.items ?? []).every((row) => row.endedAt !== null));
}

/**
 * Типы спаррингов и спарринг с учеником (решение владельца от 26.09.2026):
 * ученик платит цену типа, возраст проверяется на день спарринга, отмена
 * тренером ученику бесплатна.
 */
async function sparringTypes() {
  const asAdmin = await adminSession();

  if (!asAdmin) {
    console.log('\n=== 44. Типы спаррингов — ПРОПУЩЕНЫ (нет учётки администратора)');
    return;
  }

  console.log('\n=== 44. Типы спаррингов и спарринг с учеником');

  let r = await post('/auth/register', registration({ lastName: 'Спаррингов', firstName: 'Тренер' }));
  const coachId = r.body?.user?.id;
  const asCoach = withToken(r.body?.accessToken ?? '');
  await asAdmin(`/clubs/yenisey/people/${coachId}/roles`, { method: 'PUT', json: { roles: ['COACH'] } });

  const studentLast = `Ученичков${letters(RUN)}`;
  r = await post('/auth/register', registration({ lastName: studentLast, firstName: 'Ученик' }));
  const studentId = r.body?.user?.id;
  const asStudent = withToken(r.body?.accessToken ?? '');

  // Имена — с префиксом уборки «Тип спарринга проверки ».
  const adult = { name: `Тип спарринга проверки взрослый ${RUN}`, hourPrice: 150000, minAge: 18 };
  const kids = { name: `Тип спарринга проверки детский ${RUN}`, hourPrice: 80000, maxAge: 13 };

  r = await asStudent('/clubs/yenisey/sparring-types', { method: 'POST', json: adult });
  check('клиент типы не заводит', 403, r.status);

  r = await asAdmin('/clubs/yenisey/sparring-types', { method: 'POST', json: { ...adult, minAge: 20, maxAge: 10 } });
  check('«от» больше «до» отклонено', 400, r.status);

  r = await asAdmin('/clubs/yenisey/sparring-types', { method: 'POST', json: adult });
  check('взрослый тип заведён', 201, r.status);
  const adultId = r.body?.id;

  r = await asAdmin('/clubs/yenisey/sparring-types', { method: 'POST', json: adult });
  check('второй с тем же названием — конфликт', 409, r.status);

  r = await asAdmin('/clubs/yenisey/sparring-types', { method: 'POST', json: kids });
  const kidsId = r.body?.id;

  r = await asCoach('/clubs/yenisey/sparring-types');
  check('тренер видит типы', 200, r.status);
  assert('и заведённые среди них', (r.body ?? []).some((type) => type.id === adultId));

  r = await asStudent(`/clubs/yenisey/coach/students?search=${encodeURIComponent(studentLast)}`);
  check('клиенту поиск учеников закрыт', 403, r.status);

  r = await asCoach('/clubs/yenisey/coach/students?search=У');
  check('поиск от одной буквы отклонён', 400, r.status);

  r = await asCoach(`/clubs/yenisey/coach/students?search=${encodeURIComponent(studentLast)}`);
  const found = (r.body ?? []).find((person) => person.id === studentId);
  assert('тренер нашёл ученика с возрастом', typeof found?.age === 'number' && found.age >= 18);

  r = await asCoach(`/clubs/yenisey/coach/sparring/quote?sparringTypeId=${adultId}&durationMinutes=90`);
  assert('цена спарринга — полторы цены часа', r.body?.price === 225000);

  const slot = await freeHour(asCoach, 8);

  if (!slot) {
    console.log('  ПРОПУЩЕНО: через восемь дней нет свободного часа');
    return;
  }

  r = await asCoach('/clubs/yenisey/coach/sparring', { method: 'POST', json: { ...slot.payload, studentId } });
  check('ученик без типа отклонён', 400, r.status);

  r = await asCoach('/clubs/yenisey/coach/sparring', {
    method: 'POST',
    json: { ...slot.payload, studentId, sparringTypeId: kidsId },
  });
  check('детский тип взрослому — отказ', 400, r.status);

  r = await asCoach('/clubs/yenisey/coach/sparring', {
    method: 'POST',
    json: { ...slot.payload, studentId: coachId, sparringTypeId: adultId },
  });
  check('сам себе учеником — отказ', 400, r.status);

  r = await asStudent('/clubs/yenisey/booking/bookings', {
    method: 'POST',
    json: { ...slot.payload, studentId: coachId, sparringTypeId: adultId },
  });
  check('клиент ученика себе не назначает', 400, r.status);

  r = await asCoach('/clubs/yenisey/coach/sparring', {
    method: 'POST',
    json: { ...slot.payload, studentId, sparringTypeId: adultId },
  });
  check('спарринг с учеником заведён', 201, r.status);
  const sparringId = r.body?.id;
  assert('цена — по типу, а не аренда', r.body?.price === 150000);
  assert('тренер видит ученика полным именем', r.body?.sparring?.partner?.startsWith(studentLast) === true);
  assert('и тип', r.body?.sparring?.typeName === adult.name);

  r = await asStudent('/me/bookings');
  const entry = (r.body ?? []).find((item) => item.entryId === sparringId);
  assert('ученик видит спарринг в «Моих записях»', entry?.title?.startsWith('Спарринг') === true);
  assert('с тренером в подписи', entry?.subtitle?.includes('Тренер: Спаррингов') === true);

  r = await asAdmin(`/clubs/yenisey/desk/bookings?from=${slot.payload.startsAt.slice(0, 10)}`);
  const seen = (r.body ?? []).find((booking) => booking.id === sparringId);
  assert('на смене за столом ученик', seen?.client?.userId === studentId);
  assert('и названы тренер и тип', seen?.coachName?.startsWith('Спаррингов') === true && seen?.sparringType === adult.name);

  r = await asCoach(`/clubs/yenisey/coach/sparring/${sparringId}`, { method: 'DELETE' });
  check('тренер отменил спарринг', 200, r.status);
  assert('ученику отмена тренером ничего не стоит', r.body?.chargePercent === 0);

  r = await asCoach('/clubs/yenisey/coach/sparring', {
    method: 'POST',
    json: { ...slot.payload, studentId, sparringTypeId: adultId },
  });
  const again = r.body?.id;

  r = await asStudent(`/clubs/yenisey/booking/bookings/${again}`, { method: 'DELETE' });
  check('ученик сам отменил свой спарринг', 200, r.status);
  assert('по политике клуба — за неделю бесплатно', r.body?.chargePercent === 0);

  r = await asAdmin(`/clubs/yenisey/sparring-types/${adultId}`, { method: 'PATCH', json: { ...adult, isActive: false } });
  check('тип снят', 200, r.status);

  r = await asCoach('/clubs/yenisey/coach/sparring', {
    method: 'POST',
    json: { ...slot.payload, studentId, sparringTypeId: adultId },
  });
  check('снятым типом спарринг не заводится', 404, r.status);

  r = await asCoach('/clubs/yenisey/coach/sparring', { method: 'POST', json: slot.payload });
  check('без ученика — стол под спарринг, как прежде', 201, r.status);
  assert('по цене аренды и без ученика', r.body?.sparring?.partner === null && r.body?.sparring?.typeName === null);
  await asCoach(`/clubs/yenisey/coach/sparring/${r.body?.id}`, { method: 'DELETE' });
}

/** Рейтинг посещений (решение владельца от 26.09.2026): открыт, с выключателем. */
async function visitRating() {
  console.log('\n=== 45. Рейтинг посещений');

  let r = await call('/clubs/yenisey/rating');
  check('рейтинг открыт без входа', 200, r.status);
  assert('по умолчанию — месяц с первого числа', r.body?.period === 'month' && /-01$/.test(r.body?.since ?? ''));
  assert('анониму ни места, ни выключателя', r.body?.me === null && r.body?.meHidden === null);
  assert(
    'места не убывают',
    (r.body?.rows ?? []).every((row, index, rows) => index === 0 || rows[index - 1].place <= row.place),
  );

  r = await call('/clubs/yenisey/rating?period=week');
  check('неизвестный период отклонён', 400, r.status);

  r = await call('/clubs/yenisey/rating?period=all');
  assert('«всё время» без начала', r.status === 200 && r.body?.since === null);

  // Постоянная учётка абонементов есть после раздела 34, но там проверяются
  // неявка и её прощение: ни одна из этих отметок не считается посещением.
  r = await post('/auth/login', { email: 'probe-subscriptions@example.com', password: PASSWORD });

  if (r.status !== 200) {
    console.log('  ПРОПУЩЕНО: нет постоянной учётки абонементов');
    return;
  }

  const asClient = withToken(r.body?.accessToken ?? '');
  const inRating = async () =>
    ((await asClient('/clubs/yenisey/rating?period=all')).body?.rows ?? []).some((row) => row.name === 'Абонементов Р.');

  r = await asClient('/clubs/yenisey/rating?period=all');
  assert('вошедшему — выключатель', r.body?.meHidden === false);

  r = await call('/me/rating', { method: 'PUT', json: { hidden: true } });
  check('без входа скрыться нельзя', 401, r.status);

  // «Больше всего посещений» в профиле (решение владельца от 30.09.2026).
  const meId = (await asClient('/auth/me')).body?.id;
  const asAdmin = await adminSession();
  if (asAdmin && meId) {
    r = await asAdmin('/clubs/yenisey/desk/visits', {
      method: 'POST',
      json: { clientId: meId, visitedAt: new Date(Date.now() - 60_000).toISOString(), note: 'Проверка рейтинга посещений' },
    });
    check('визит для проверки рейтинга внесён', 201, r.status);
  }

  r = await call(`/players/${meId}`);
  assert(
    'в профиле — клубы по посещениям',
    Array.isArray(r.body?.visits?.all) && r.body.visits.all.some((club) => club.slug === 'yenisey' && club.visits > 0),
  );
  assert('месяц не больше года, год не больше всего времени', (() => {
    const of = (rows) => rows.find((club) => club.slug === 'yenisey')?.visits ?? 0;
    const v = r.body?.visits;
    return v && of(v.month) <= of(v.year) && of(v.year) <= of(v.all);
  })());

  r = await asClient('/me/rating', { method: 'PUT', json: { hidden: true } });
  check('клиент скрылся из рейтингов', 200, r.status);
  assert('и его в рейтинге нет', !(await inRating()));

  r = await call(`/players/${meId}`);
  assert('посторонний не видит его посещений', r.status === 200 && r.body?.visits === null);

  r = await asClient(`/players/${meId}`);
  assert('а сам — видит, с пометкой', r.body?.visits?.hiddenFromOthers === true);

  r = await asClient('/me/rating', { method: 'PUT', json: { hidden: false } });
  check('и вернулся', 200, r.status);
}

/** Лента клуба (решение владельца от 26.09.2026): пишут руководство и администраторы. */
async function clubPosts() {
  const asAdmin = await adminSession();

  if (!asAdmin) {
    console.log('\n=== 46. Лента клуба — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 46. Лента клуба');

  let r = await post('/auth/register', registration({ lastName: 'Читателев', firstName: 'Клиент' }));
  const asClient = withToken(r.body?.accessToken ?? '');

  // Заголовок — с префиксом уборки «Публикация проверки ».
  const draft = { title: `Публикация проверки ${RUN}`, body: 'Скидка на аренду.\n\nПодробности у стойки.', published: false };

  r = await asClient('/clubs/yenisey/manage/posts', { method: 'POST', json: draft });
  check('клиент не публикует', 403, r.status);

  r = await asAdmin('/clubs/yenisey/manage/posts', { method: 'POST', json: { ...draft, title: '   ' } });
  check('пустой заголовок отклонён', 400, r.status);

  // Приветствие клуба (решение владельца от 30.09.2026): есть у каждого клуба.
  r = await call('/clubs/yenisey/posts');
  const pinned = r.body?.pinned;
  assert('закреплено приветствие', pinned?.welcome === true && typeof pinned?.id === 'string');
  assert('его нет среди обычных публикаций', !(r.body?.items ?? []).some((post) => post.welcome));
  assert('анониму ничего не горит', r.body?.unreadCount === 0 && pinned?.unread === false);

  r = await call('/clubs/sayany/posts');
  assert('у соседнего клуба — своё приветствие', r.body?.pinned?.welcome === true && r.body.pinned.id !== pinned?.id);

  r = await asClient('/clubs/yenisey/posts');
  assert('новичку приветствие горит непрочитанным', r.body?.pinned?.unread === true && r.body?.unreadCount >= 1);

  r = await asClient('/me/clubs/yenisey', { method: 'PUT' });
  check('клуб стал своим', 200, r.status);

  r = await asClient('/me/club-posts/unread');
  check('непрочитанное по моим клубам', 200, r.status);
  const unreadBefore = (r.body?.clubs ?? []).find((club) => club.slug === 'yenisey')?.unread ?? 0;
  assert('«Енисей» в нём со счётчиком', unreadBefore >= 1);

  r = await asClient('/clubs/yenisey/posts/read', { method: 'POST', json: { ids: [pinned?.id] } });
  check('приветствие прочитано', 204, r.status);

  r = await asClient('/clubs/yenisey/posts');
  assert('и больше не горит', r.body?.pinned?.unread === false);

  r = await asClient('/me/club-posts/unread');
  assert(
    'счётчик клуба уменьшился',
    ((r.body?.clubs ?? []).find((club) => club.slug === 'yenisey')?.unread ?? 0) === unreadBefore - 1,
  );

  r = await call('/clubs/yenisey/posts/read', { method: 'POST', json: { ids: [pinned?.id] } });
  check('без входа отметить нельзя', 401, r.status);

  r = await asClient('/clubs/yenisey/posts/read', { method: 'POST', json: { ids: [] } });
  check('пустая пачка отклонена', 400, r.status);

  r = await asAdmin(`/clubs/yenisey/manage/posts/${pinned?.id}`, { method: 'DELETE' });
  check('приветствие не удаляется', 409, r.status);

  r = await asAdmin('/clubs/yenisey/manage/posts/welcome/default');
  check('текст приветствия по умолчанию', 200, r.status);
  assert('собран из данных клуба', /^Добро пожаловать в «/.test(r.body?.title ?? '') && /Где мы играем/.test(r.body?.body ?? ''));

  r = await asAdmin('/clubs/yenisey/manage/posts');
  const welcomeBefore = (r.body ?? []).find((post) => post.welcome);
  assert('в редакторе приветствие первым', r.body?.[0]?.welcome === true);

  r = await asAdmin(`/clubs/yenisey/manage/posts/${pinned?.id}`, {
    method: 'PATCH',
    json: { title: `Привет от проверки ${RUN}`, body: '**Свой** текст приветствия.', published: true, auto: false },
  });
  check('своё приветствие сохранено', 200, r.status);
  assert('и собирать перестало', r.body?.autoBody === false);

  r = await call('/clubs/yenisey/posts');
  assert('на странице — свой текст', r.body?.pinned?.body === '**Свой** текст приветствия.');

  r = await asAdmin(`/clubs/yenisey/manage/posts/${pinned?.id}`, {
    method: 'PATCH',
    json: { title: 'x', body: 'x', published: true, auto: true },
  });
  assert('«вернуть исходный» — снова из данных клуба', r.body?.autoBody === true && /Где мы играем/.test(r.body?.body ?? ''));

  // Приветствие — как было до проверки: клуб мог написать своё.
  if (welcomeBefore) {
    r = await asAdmin(`/clubs/yenisey/manage/posts/${pinned?.id}`, {
      method: 'PATCH',
      json: {
        title: welcomeBefore.title,
        body: welcomeBefore.body,
        published: welcomeBefore.publishedAt !== null,
        auto: welcomeBefore.autoBody,
      },
    });
    check('приветствие возвращено как было', 200, r.status);
  }

  r = await asAdmin('/clubs/yenisey/manage/posts', { method: 'POST', json: draft });
  check('черновик заведён', 201, r.status);
  const postId = r.body?.id;
  assert('у черновика нет даты публикации', r.body?.publishedAt === null);

  r = await call(`/clubs/yenisey/posts/${postId}`);
  check('черновик снаружи не найден', 404, r.status);

  r = await asAdmin(`/clubs/yenisey/manage/posts/${postId}`, { method: 'PATCH', json: { ...draft, published: true } });
  check('опубликовано', 200, r.status);
  const publishedAt = r.body?.publishedAt;

  r = await call('/clubs/yenisey/posts');
  assert('в открытой ленте клуба есть', (r.body?.items ?? []).some((post) => post.id === postId));
  assert('автор подписан сокращённо', (r.body?.items ?? []).every((post) => /^\S+ [А-ЯЁA-Z]\.( [А-ЯЁA-Z]\.)?$/.test(post.author)));

  r = await asClient('/me/club-posts?limit=5');
  check('«новости моих клубов» читаются', 200, r.status);
  assert('и новая публикация в них', (r.body ?? []).some((post) => post.id === postId && post.club?.slug === 'yenisey'));
  assert('и горит новой', (r.body ?? []).some((post) => post.id === postId && post.unread === true));
  assert('приветствий в ленте стартовой нет', (r.body ?? []).every((post) => !post.welcome));

  r = await asClient('/clubs/yenisey/posts/read', { method: 'POST', json: { ids: [postId] } });
  check('публикация прочитана', 204, r.status);

  r = await asClient('/me/club-posts?limit=5');
  assert('и больше не горит', (r.body ?? []).some((post) => post.id === postId && post.unread === false));

  r = await asAdmin(`/clubs/yenisey/manage/posts/${postId}`, {
    method: 'PATCH',
    json: { ...draft, body: 'Исправленный текст.', published: true },
  });
  assert('правка не сдвигает дату публикации', r.body?.publishedAt === publishedAt);

  r = await asAdmin('/clubs/sayany/manage/posts');
  assert('чужой клуб ленту не отдаёт', r.status === 403 || r.status === 404, `получено ${r.status}`);

  r = await asAdmin(`/clubs/yenisey/manage/posts/${postId}`, { method: 'DELETE' });
  check('публикация удалена', 204, r.status);

  r = await call(`/clubs/yenisey/posts/${postId}`);
  check('и больше не находится', 404, r.status);
}

/** «Состав клуба»: дни рождения месяца, возраст и поиск по дате рождения. */
async function peopleBirthdays() {
  const asAdmin = await adminSession();

  if (!asAdmin) {
    console.log('\n=== 47. Дни рождения в составе клуба — ПРОПУЩЕНЫ (нет учётки администратора)');
    return;
  }

  console.log('\n=== 47. Дни рождения в составе клуба');

  const lastName = `Именинников${letters(RUN)}`;
  let r = await post('/auth/register', registration({ lastName, firstName: 'Май', birthDate: '2001-05-17' }));
  const personId = r.body?.user?.id;

  r = await asAdmin(`/clubs/yenisey/people?birthMonth=5&search=${encodeURIComponent(lastName)}`);
  assert('май находит родившегося 17 мая', (r.body?.items ?? []).some((person) => person.id === personId));

  r = await asAdmin(`/clubs/yenisey/people?birthMonth=6&search=${encodeURIComponent(lastName)}`);
  assert('июнь — нет', (r.body?.items ?? []).length === 0);

  r = await asAdmin('/clubs/yenisey/people?birthMonth=5&limit=200');
  const days = (r.body?.items ?? []).map((person) => person.birthDate.slice(5));
  assert('месяц идёт по дню рождения', days.every((day, index) => index === 0 || days[index - 1] <= day));
  assert('заглушка 1 января в май не попала', days.every((day) => day.startsWith('05-')));

  r = await asAdmin('/clubs/yenisey/people?search=17.05.2001&limit=200');
  assert('поиск по дате рождения', (r.body?.items ?? []).some((person) => person.id === personId));

  r = await asAdmin('/clubs/yenisey/people?search=17.05&limit=200');
  assert('и по дню рождения без года', (r.body?.items ?? []).every((person) => person.birthDate.slice(5) === '05-17'));

  r = await asAdmin(`/clubs/yenisey/people?ageFrom=90&search=${encodeURIComponent(lastName)}`);
  assert('возраст «от 90» его не берёт', (r.body?.items ?? []).length === 0);

  r = await asAdmin(`/clubs/yenisey/people?ageFrom=18&ageTo=40&search=${encodeURIComponent(lastName)}`);
  assert('а «18–40» берёт', (r.body?.items ?? []).some((person) => person.id === personId));

  r = await asAdmin('/clubs/yenisey/people?birthMonth=13');
  check('тринадцатый месяц отклонён', 400, r.status);
}

/**
 * Часы работы зала и фильтр рейтинга по полу (решения владельца от
 * 27.09.2026). Часы — через ту же очередь настроек, что и всё о зале: смоук
 * применяет её сразу (`call` → apply-now).
 */
async function hallHoursAndRatingGender() {
  const asAdmin = await adminSession();

  if (!asAdmin) {
    console.log('\n=== 48. Часы работы зала — ПРОПУЩЕНЫ (нет учётки администратора)');
    return;
  }

  console.log('\n=== 48. Часы работы зала и рейтинг по полу');

  let r = await asAdmin('/clubs/yenisey/halls');
  // Правка зала требует адрес: залы, заведённые до 25.09.2026, без него не правятся.
  const hall = (r.body ?? []).find((item) => item.addressFiasId);

  if (!hall) {
    console.log('  ПРОПУЩЕНО: у клуба нет зала с адресом');
  } else {
    const before = hall.workingHours ?? null;
    const day = (open, close) => ({ open, close });
    const week = [...[0, 1, 2, 3, 4].map(() => day('08:00', '23:00')), day('10:00', '24:00'), null];

    r = await asAdmin(`/clubs/yenisey/halls/${hall.id}`, {
      method: 'PATCH',
      json: { workingHours: [...week.slice(0, 5), day('22:00', '02:00'), null] },
    });
    check('закрытие раньше открытия отклонено', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hall.id}`, { method: 'PATCH', json: { workingHours: week.slice(0, 6) } });
    check('шесть дней вместо семи отклонены', 400, r.status);

    r = await asAdmin(`/clubs/yenisey/halls/${hall.id}`, { method: 'PATCH', json: { workingHours: week } });
    check('часы работы сохранены', 200, r.status);

    // Бронь клиента — только в часах работы (решение от 12.10.2026).
    const days = [1, 2, 3, 4, 5, 6, 7].map((offset) => dateIn(hall.timezone, offset));
    const weekdayOf = (date) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
    const workday = days.find((date) => weekdayOf(date) < 5);
    const sunday = days.find((date) => weekdayOf(date) === 6);

    r = await call(`/clubs/yenisey/booking/halls/${hall.id}/days/${workday}/board`);
    check('сетка брони открыта', 200, r.status);
    assert('сетка клиента — с открытия зала до закрытия', r.body?.openMinute === 8 * 60 && r.body?.closeMinute === 23 * 60 && r.body?.closedDay === false);
    r = await call(`/clubs/yenisey/booking/halls/${hall.id}/days/${sunday}/board`);
    assert('в выходной сетки нет', r.body?.closedDay === true);

    r = await post('/auth/register', registration({ lastName: 'Ранний' }));
    const earlyToken = r.body?.accessToken ?? '';
    const asEarly = (path, options = {}) =>
      call(path, { ...options, headers: { Authorization: `Bearer ${earlyToken}`, ...(options.headers ?? {}) } });
    const tableId = (await asEarly(`/clubs/yenisey/booking/halls/${hall.id}/days/${workday}`)).body?.tables?.[0]?.tableId;

    r = await asEarly('/clubs/yenisey/booking/bookings', {
      method: 'POST',
      json: { tableId, startsAt: instantAt(workday, 7 * 60, hall.timezone), durationMinutes: 60, withRobot: false },
    });
    check('бронь до открытия зала отклонена', 400, r.status);
    assert('с часами работы в ответе', /08:00 до 23:00/.test(JSON.stringify(r.body ?? '')));
    r = await asEarly('/clubs/yenisey/booking/bookings', {
      method: 'POST',
      json: { tableId, startsAt: instantAt(sunday, 12 * 60, hall.timezone), durationMinutes: 60, withRobot: false },
    });
    check('бронь в выходной отклонена', 400, r.status);

    r = await call('/clubs/yenisey');
    const shown = (r.body?.halls ?? []).find((item) => item.id === hall.id);
    assert('в открытой карточке зала — часы', JSON.stringify(shown?.workingHours) === JSON.stringify(week));

    r = await asAdmin(`/clubs/yenisey/halls/${hall.id}`, { method: 'PATCH', json: { workingHours: before } });
    check('часы возвращены как были', 200, r.status);

    r = await call('/clubs/yenisey');
    assert(
      'и в карточке — прежние',
      JSON.stringify((r.body?.halls ?? []).find((item) => item.id === hall.id)?.workingHours ?? null) ===
        JSON.stringify(before),
    );
  }

  r = await call('/clubs/yenisey/rating?period=all&gender=FEMALE');
  check('рейтинг по полу открыт', 200, r.status);
  assert('отбор назван в ответе', r.body?.gender === 'FEMALE');

  r = await call('/clubs/yenisey/rating?period=all&gender=OTHER');
  check('неизвестный пол отклонён', 400, r.status);

  // Постоянная учётка абонементов — мужчина и старше 14: в «Мужчинах» она есть.
  r = await call('/clubs/yenisey/rating?period=all&gender=MALE');
  assert('в «Мужчинах» только взрослые с фото или без', (r.body?.rows ?? []).every((row) => row.userId !== null));
}

/**
 * Мои тренеры (решение владельца от 02.10.2026): сердечко на странице
 * тренера, плитка на стартовой, ближайшие занятия по всем его клубам.
 * Отметить можно только действующего тренера и не себя; повтор — не ошибка.
 */
async function favouriteCoaches() {
  console.log('\n=== 49. Мои тренеры');

  let r = await call('/clubs/yenisey');
  const coach = (r.body?.coaches ?? [])[0];

  if (!coach) {
    console.log('  ПРОПУЩЕНО: у клуба нет тренеров на странице');
    return;
  }

  r = await call(`/me/coaches/${coach.id}`, { method: 'PUT' });
  check('гость тренера не отмечает', 401, r.status);

  r = await post('/auth/register', registration({ lastName: 'Болельщиков', firstName: 'Тренер' }));
  const fanId = r.body?.user?.id ?? '';
  const fanToken = r.body?.accessToken ?? '';
  const fan = (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${fanToken}`, ...(options.headers ?? {}) } });

  r = await fan('/me/coaches');
  check('список моих тренеров читается', 200, r.status);
  assert('у нового человека избранных тренеров нет', Array.isArray(r.body) && r.body.length === 0);

  r = await fan(`/me/coaches/${coach.id}`, { method: 'PUT' });
  check('тренер отмечен', 200, r.status);
  const mine = (r.body ?? []).find((item) => item.id === coach.id);
  assert('тренер в списке', Boolean(mine));
  assert(`имя сокращено: «${mine?.name}»`, /^\S+ [А-ЯЁA-Z]\.$/.test(mine?.name ?? ''));
  assert('у тренера названы клубы', (mine?.clubs ?? []).some((club) => club.slug === 'yenisey'));
  assert(
    'ближайшее занятие — его, или его нет',
    mine?.next === null || (mine?.next?.kind === 'TRAINING' && typeof mine?.next?.club?.slug === 'string'),
  );

  r = await fan(`/me/coaches/${coach.id}`, { method: 'PUT' });
  check('повторная отметка — не ошибка', 200, r.status);
  assert('тренер не задвоился', (r.body ?? []).filter((item) => item.id === coach.id).length === 1);

  r = await fan(`/me/coaches/${fanId}`, { method: 'PUT' });
  check('себя в избранные тренеры не отмечают', 400, r.status);

  r = await post('/auth/register', registration({ lastName: 'Нетренеров', firstName: 'Клиент' }));
  const notCoachId = r.body?.user?.id ?? '';

  r = await fan(`/me/coaches/${notCoachId}`, { method: 'PUT' });
  check('не тренера отметить нельзя — его как тренера нет', 404, r.status);

  r = await call(`/coaches/${coach.id}/upcoming`);
  check('ближайшие занятия тренера открыты без входа', 200, r.status);
  assert(
    'это занятия с клубом, не больше пяти, по времени',
    Array.isArray(r.body) &&
      r.body.length <= 5 &&
      r.body.every((event) => event.kind === 'TRAINING' && typeof event.club?.slug === 'string') &&
      r.body.every((event, index, list) => index === 0 || list[index - 1].startsAt <= event.startsAt),
  );

  r = await call(`/coaches/${notCoachId}/upcoming`);
  check('у не тренера ближайших занятий нет — как и страницы', 404, r.status);

  r = await fan(`/me/coaches/${coach.id}`, { method: 'DELETE' });
  check('отметка снята', 200, r.status);
  assert('список снова пуст', Array.isArray(r.body) && r.body.length === 0);
}

/**
 * Подписка клуба на КНТ (ТЗ → «Монетизация платформы», решения владельца от
 * 02.10.2026): пробные 7 дней, оплата картой и по счёту, акты раз в месяц,
 * просрочка — 3 дня, потом приостановка с отменой будущих записей.
 *
 * Приостановка отменяет записи клуба, поэтому переходы проверяются на
 * постоянном пробном клубе `probe-billing` (его заводит и сбрасывает
 * `/dev/billing/probe-club`), а не на «Енисее». Нужны поддельный шлюз (вне
 * production без ключей ЮKassa) и учётка смоука — владелец платформы.
 */
async function platformBilling() {
  const asAdmin = await adminSession();

  if (!asAdmin) {
    console.log('\n=== 50. Подписка на КНТ — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 50. Подписка клуба на КНТ');
  const DAY = 24 * 60 * 60 * 1000;

  let r = await asAdmin('/clubs/yenisey/billing');
  check('руководитель видит подписку', 200, r.status);
  assert('«Енисей» — пилотный, без оплаты', r.body?.status === 'EXEMPT');
  const plans = r.body?.plans ?? [];
  const month = plans.find((plan) => plan.periodMonths === 1);
  const year = plans.find((plan) => plan.periodMonths === 12);
  assert(
    'тарифы из ТЗ: 5 000, 50 000 и 130 000 ₽',
    plans.map((plan) => plan.price).join(',') === '500000,5000000,13000000',
  );
  assert('год — 4 167 ₽ в месяц, выгода 17 %', year?.perMonth === 416700 && year?.savingPercent === 17);

  r = await asAdmin('/clubs/yenisey/billing/card', { method: 'POST', json: { planId: month?.id } });
  check('пилотному клубу платить не нужно', 409, r.status);

  r = await post('/auth/register', registration({ lastName: 'Подписочный', firstName: 'Клиент' }));
  const clientId = r.body?.user?.id ?? '';
  const clientToken = r.body?.accessToken ?? '';
  const asClient = (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${clientToken}`, ...(options.headers ?? {}) } });

  r = await asClient('/clubs/yenisey/billing');
  check('клиенту подписка клуба закрыта', 403, r.status);
  r = await asClient('/platform/clubs');
  check('клубы и подписки — только владельцу платформы', 403, r.status);

  r = await asAdmin('/auth/me');
  const adminId = r.body?.id ?? '';

  r = await call('/dev/billing/probe-club', { method: 'POST', json: { ownerId: adminId, clientId } });
  if (r.status === 404) {
    console.log('  ПРОПУЩЕНО: поддельного шлюза нет (заданы ключи ЮKassa или production)');
    return;
  }
  check('пробный клуб заведён', 200, r.status);
  const slug = r.body?.slug;
  const bookingId = r.body?.bookingId;

  r = await asAdmin(`/clubs/${slug}/billing`);
  check('подписка пробного клуба читается', 200, r.status);
  assert('новый клуб — на пробном периоде', r.body?.status === 'TRIAL');
  const trialEnds = new Date(r.body?.trialEndsAt ?? 0).getTime();
  assert('пробный период — 7 дней', Math.abs(trialEnds - Date.now() - 7 * DAY) < 60 * 60 * 1000);

  r = await asAdmin('/platform/clubs');
  check('владелец платформы видит клубы', 200, r.status);
  assert('и пробный клуб среди них', (r.body ?? []).some((row) => row.slug === slug && row.status === 'TRIAL'));

  // --- Счёт для юрлица.
  r = await asAdmin(`/clubs/${slug}/billing/invoice`, { method: 'POST', json: { planId: year?.id } });
  check('счёт без реквизитов не выставляется', 400, r.status);

  r = await asAdmin(`/clubs/${slug}/billing/requisites`, {
    method: 'PUT',
    json: { legalName: 'ООО «Проверка»', inn: '123456789', address: 'г. Красноярск, ул. Мира, 1', email: 'buh@example.com' },
  });
  check('ИНН из девяти цифр отклонён', 400, r.status);

  r = await asAdmin(`/clubs/${slug}/billing/requisites`, {
    method: 'PUT',
    json: { legalName: 'ООО «Проверка»', inn: '2465000000', kpp: '246501001', address: 'г. Красноярск, ул. Мира, 1', email: 'buh@example.com' },
  });
  check('реквизиты сохранены', 200, r.status);

  // Письма о деньгах уходят только на подтверждённую почту (12.10.2026).
  const mailOn = (await call('/auth/mail-status')).body?.enabled === true;
  if (mailOn) await call('/dev/mail/verified', { method: 'POST', json: { email: process.env.SMOKE_ADMIN_EMAIL } });

  r = await asAdmin(`/clubs/${slug}/billing/invoice`, { method: 'POST', json: { planId: year?.id } });
  check('счёт выставлен', 201, r.status);
  const invoice = (r.body?.payments ?? []).find((payment) => payment.method === 'INVOICE' && payment.status === 'PENDING');
  assert('счёт с номером и суммой года', typeof invoice?.invoiceNumber === 'number' && invoice?.amount === 5000000);

  if (mailOn) {
    await call('/dev/mail/dispatch', { method: 'POST' });
    const letters = (await call(`/dev/mail/sent?to=${encodeURIComponent(process.env.SMOKE_ADMIN_EMAIL)}`)).body ?? [];
    const letter = letters.find((item) => item.subject.startsWith(`Счёт № ${invoice?.invoiceNumber} на подписку КНТ`));
    assert('счёт пришёл руководителю письмом', Boolean(letter));
    assert('со ссылкой на документ', (letter?.text ?? '').includes(`/billing/documents/INVOICE/${invoice?.id}`));
  }

  r = await asAdmin(`/clubs/${slug}/billing/documents/INVOICE/${invoice?.id}`);
  check('счёт открывается для печати', 200, r.status);
  assert('в счёте покупатель — клуб', r.body?.buyer?.inn === '2465000000' && r.body?.number === invoice?.invoiceNumber);

  // --- Конец пробного периода: напоминание, просрочка, приостановка.
  const run = (offset) =>
    call('/dev/billing/run', { method: 'POST', json: { slug, now: new Date(trialEnds + offset).toISOString() } });

  r = await run(-12 * 60 * 60 * 1000);
  check('проход за полдня до конца пробного', 200, r.status);
  assert('руководителю — напоминание', r.body?.steps?.remind === 1);

  r = await run(60 * 60 * 1000);
  assert('пробный кончился — просрочка', r.body?.steps?.past_due === 1);
  r = await asAdmin(`/clubs/${slug}/billing`);
  assert('статус — не оплачена', r.body?.status === 'PAST_DUE');
  assert(
    'клуб работает ещё три дня',
    new Date(r.body?.graceUntil ?? 0).getTime() === trialEnds + 3 * DAY,
  );

  r = await run(2 * DAY);
  assert('на льготных днях клуб не закрывается', r.body?.steps?.none === 1);

  r = await run(3 * DAY + 60 * 60 * 1000);
  assert('через три дня — приостановка', r.body?.steps?.suspend === 1);

  r = await call(`/clubs/${slug}`);
  assert('открытая карточка знает о приостановке', r.body?.suspended === true);

  r = await asClient('/me/bookings');
  const cancelled = (r.body ?? []).find((entry) => entry.id === bookingId);
  assert(
    `будущая бронь отменена без оплаты (${cancelled?.status}, ${cancelled?.chargePercent})`,
    cancelled?.status === 'CANCELLED' && (cancelled?.chargePercent ?? 0) === 0,
  );

  r = await asClient(`/clubs/${slug}/booking/bookings`, { method: 'POST', json: {} });
  check('приостановленный клуб записей не принимает', 403, r.status);

  r = await asAdmin(`/clubs/${slug}/billing`);
  check('страница подписки открыта и при приостановке', 200, r.status);
  assert('статус — приостановлена', r.body?.status === 'SUSPENDED');

  // --- Счёт оплачен — доступ вернулся, акты по месяцам.
  r = await asClient(`/platform/clubs/invoices/${invoice?.id}/paid`, { method: 'POST' });
  check('отметить оплату может только владелец платформы', 403, r.status);

  r = await asAdmin(`/platform/clubs/invoices/${invoice?.id}/paid`, { method: 'POST' });
  check('владелец платформы отметил счёт оплаченным', 200, r.status);

  r = await asAdmin(`/clubs/${slug}/billing`);
  assert('подписка снова активна', r.body?.status === 'ACTIVE');
  const paid = (r.body?.payments ?? []).find((payment) => payment.id === invoice?.id);
  assert('счёт оплачен', paid?.status === 'SUCCEEDED');
  assert('за год — двенадцать актов', paid?.acts?.length === 12);
  assert(
    'сумма актов равна сумме счёта',
    (paid?.acts ?? []).reduce((sum, act) => sum + act.amount, 0) === 5000000,
  );
  const paidUntil = new Date(r.body?.paidUntil ?? 0).getTime();

  r = await asAdmin(`/clubs/${slug}/billing/documents/ACT/${paid?.acts?.[0]?.id}`);
  check('акт открывается для печати', 200, r.status);

  r = await asAdmin(`/platform/clubs/invoices/${invoice?.id}/paid`, { method: 'POST' });
  check('второй раз тот же счёт не проводится', 409, r.status);

  r = await call(`/clubs/${slug}`);
  assert('карточка клуба снова открыта для записи', r.body?.suspended === false);

  // --- Карта: первая оплата сохраняет карту, продление — с конца срока.
  r = await asAdmin(`/clubs/${slug}/billing/card`, { method: 'POST', json: { planId: month?.id } });
  check('оплата картой начата', 201, r.status);
  const confirmation = new URL(r.body?.confirmationUrl ?? 'http://x/');
  const providerId = confirmation.searchParams.get('testPayment');
  assert('страница оплаты ведёт обратно на подписку', confirmation.pathname === `/clubs/${slug}/billing` && Boolean(providerId));

  r = await call(`/dev/payments/${providerId}/succeed`, { method: 'POST' });
  check('тестовая оплата прошла', 200, r.status);

  r = await asAdmin(`/clubs/${slug}/billing`);
  assert('карта сохранена', typeof r.body?.paymentMethodTitle === 'string' && r.body.paymentMethodTitle.includes('4242'));
  const extended = new Date(r.body?.paidUntil ?? 0).getTime();
  assert('месяц добавлен к концу оплаченного года', extended - paidUntil >= 28 * DAY && extended - paidUntil <= 31 * DAY);
  assert('следующее списание — в конце срока', r.body?.nextCharge?.amount === 500000);

  // --- Автосписание не прошло — просрочка; повтор через сутки прошёл.
  r = await call('/dev/payments/next-charge', { method: 'POST', json: { result: 'canceled' } });
  check('следующее автосписание откажет', 200, r.status);
  r = await call('/dev/billing/run', { method: 'POST', json: { slug, now: new Date(extended + 60 * 1000).toISOString() } });
  assert('в конце срока — автосписание', r.body?.steps?.charge === 1);
  r = await asAdmin(`/clubs/${slug}/billing`);
  assert('отказ банка — просрочка', r.body?.status === 'PAST_DUE');
  assert(
    'причина отказа видна руководителю',
    (r.body?.payments ?? []).some((payment) => payment.autoCharge && payment.status === 'FAILED' && payment.failureReason),
  );

  r = await call('/dev/billing/run', { method: 'POST', json: { slug, now: new Date(extended + DAY + 2 * 60 * 1000).toISOString() } });
  assert('через сутки — повтор списания', r.body?.steps?.charge === 1);
  r = await asAdmin(`/clubs/${slug}/billing`);
  assert('повтор прошёл — подписка активна', r.body?.status === 'ACTIVE');

  // --- Ручные действия владельца платформы.
  r = await asAdmin(`/platform/clubs/${slug}/extend`, { method: 'POST', json: { days: 7 } });
  check('продление вручную', 200, r.status);
  r = await asAdmin(`/platform/clubs/${slug}/exempt`, { method: 'PUT', json: { exempt: true } });
  check('клуб переведён «без оплаты»', 200, r.status);
  assert('и он без оплаты', (r.body ?? []).some((row) => row.slug === slug && row.status === 'EXEMPT'));
  r = await asAdmin(`/platform/clubs/${slug}/exempt`, { method: 'PUT', json: { exempt: false } });
  assert('снятие «без оплаты» возвращает оплаченный срок', (r.body ?? []).some((row) => row.slug === slug && row.status === 'ACTIVE'));

  // --- Обратно в черновик: служебный клуб не висит в поиске между прогонами
  // (17.10.2026); следующий прогон откроет его тем же `probe-club`.
  r = await asAdmin(`/platform/club-setup/${slug}/published`, { method: 'PUT', json: { published: false } });
  check('пробный клуб подписки возвращён в черновик', 200, r.status);
  r = await call(`/clubs?query=${encodeURIComponent('Клуб проверки подписки')}`);
  assert('и в поиске его нет', !(r.body ?? []).some((club) => club.slug === slug));
}

/**
 * Заявки клубов на подключение и открытые тарифы (решение владельца от
 * 03.10.2026): форма без входа, ловушка для ботов, список и статусы у
 * владельца платформы. Имена — с префиксом уборки «Клуб проверки заявки ».
 */
async function clubApplications() {
  console.log('\n=== 51. «Подключить свой клуб»: тарифы и заявки');
  const clubName = `Клуб проверки заявки ${RUN}`;
  const form = (over = {}) => ({ contactName: 'Заявкин Пётр', clubName, consent: true, ...over });

  let r = await call('/platform/plans');
  check('тарифы КНТ открыты без входа', 200, r.status);
  assert(
    'тарифы — те же, что у подписки клуба, с выгодой за год',
    Array.isArray(r.body) && r.body.some((plan) => plan.periodMonths === 12 && plan.savingPercent > 0),
  );

  r = await post('/club-applications', form());
  check('заявка без телефона и почты отклонена', 400, r.status);

  r = await post('/club-applications', form({ phone: '8 391 200' }));
  check('телефон не по формату отклонён', 400, r.status);

  r = await post('/club-applications', form({ email: 'zayavka@example.com', consent: undefined }));
  check('заявка без согласия на обработку данных отклонена', 400, r.status);

  r = await post('/club-applications', form({ phone: '+7 (999) 123-45-67', email: 'Zayavka@Example.com', halls: 2, tables: 12, comment: 'Хотим попробовать' }));
  check('заявка принята', 201, r.status);

  r = await post('/club-applications', form({ clubName: `${clubName} бот`, email: 'bot@example.com', website: 'https://spam.example' }));
  check('боту — тот же ответ, что человеку', 201, r.status);

  // «Заявка получена» — заявителю на почту (12.10.2026); боту — ничего.
  if ((await call('/auth/mail-status')).body?.enabled) {
    await call('/dev/mail/dispatch', { method: 'POST' });
    const toApplicant = (await call('/dev/mail/sent?to=zayavka@example.com')).body ?? [];
    assert(
      'заявителю пришло «заявка получена» (адрес — строчными)',
      toApplicant.some((letter) => letter.subject === `Заявка клуба «${clubName}» получена`),
    );
    const toBot = (await call('/dev/mail/sent?to=bot@example.com')).body ?? [];
    assert('боту письма нет', !toBot.some((letter) => letter.subject.includes(clubName)));
  }

  r = await call('/platform/club-applications');
  check('список заявок без входа закрыт', 401, r.status);

  r = await post('/auth/register', registration({ lastName: 'Заявкин', firstName: 'Клиент' }));
  r = await withToken(r.body?.accessToken ?? '')('/platform/club-applications');
  check('список заявок — не клиенту', 403, r.status);

  const asAdmin = await adminSession();
  r = asAdmin ? await asAdmin('/auth/me') : null;

  if (!asAdmin || r?.body?.platformOwner !== true) {
    console.log('     Заявки у владельца — ПРОПУЩЕНЫ (SMOKE_ADMIN не владелец платформы: pnpm db:grant-platform)');
    return;
  }

  r = await asAdmin('/platform/club-applications');
  check('владелец платформы видит заявки', 200, r.status);
  const mine = (r.body ?? []).filter((item) => item.clubName === clubName);
  assert(
    'заявка — с контактами в общем виде и размером клуба',
    mine.length === 1 && mine[0].phone === '+79991234567' && mine[0].email === 'zayavka@example.com' && mine[0].tables === 12 && mine[0].status === 'NEW',
  );
  assert('заявка бота не сохранилась', !(r.body ?? []).some((item) => item.clubName === `${clubName} бот`));

  r = await asAdmin(`/platform/club-applications/${mine[0]?.id}`, { method: 'PATCH', json: { status: 'IN_PROGRESS', note: 'Созвонились, ждут договор' } });
  check('статус заявки сменён', 200, r.status);
  assert('статус и заметка сохранены', r.body?.status === 'IN_PROGRESS' && r.body?.note === 'Созвонились, ждут договор');

  r = await asAdmin(`/platform/club-applications/${mine[0]?.id}`, { method: 'PATCH', json: { status: 'ARCHIVED', note: null } });
  check('неизвестный статус отклонён', 400, r.status);

  r = await asAdmin('/platform/club-applications/net-takoy-zayavki', { method: 'PATCH', json: { status: 'DECLINED', note: null } });
  check('несуществующая заявка', 404, r.status);
}

/**
 * Клуб отменяет занятие и турнир (решения владельца от 10.10.2026).
 *
 * Мероприятия стоят в сетке настоящего зала на дальний день: отмена решает,
 * что делать с окнами, и проверить это без окон нельзя. День берётся только
 * неотвязанный — возврат к шаблону в конце не должен снести расписание клуба.
 * Записываются две пробные учётки; одна привязана к поддельному MAX — сообщение
 * с причиной должно дойти.
 */
async function eventCancellation() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 52. Отмена занятия и турнира клубом — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 52. Отмена занятия и турнира клубом');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asAdmin = as(r.body?.accessToken ?? '');

  const coachId = (await asAdmin('/clubs/yenisey/coaches')).body?.[0]?.id;
  const trainingTypeId = (await asAdmin('/clubs/yenisey/training-types')).body?.find((type) => type.isActive)?.id;
  const tournamentTypeId = (await asAdmin('/clubs/yenisey/tournament-types')).body?.find((type) => type.isActive)?.id;
  const hall = (await asAdmin('/clubs/yenisey/halls')).body?.[0];
  const tableId = ((await asAdmin('/clubs/yenisey/tables')).body ?? []).find((table) => table.hallId === hall?.id)?.id;

  if (!coachId || !trainingTypeId || !tournamentTypeId || !hall || !tableId) {
    console.log('     в клубе нет тренера, типов, зала или стола — сценарий пропущен');
    return;
  }

  // Первый неотвязанный день, начиная с 56-го: возврат к шаблону в конце не
  // должен снести расписание, которое клуб составил руками.
  let date = null;

  for (let offset = 56; offset < 76 && date === null; offset += 1) {
    const candidate = dayAhead(offset);

    if ((await asAdmin(`/clubs/yenisey/halls/${hall.id}/days/${candidate}`)).body?.customised === false) {
      date = candidate;
    }
  }

  if (date === null) {
    check('нашёлся неотвязанный день для отмены', true, false);
    return;
  }

  const dayPath = `/clubs/yenisey/halls/${hall.id}/days/${date}`;

  // Уборка дня — даже если сценарий упадёт посередине: иначе следующий прогон
  // найдёт день отвязанным, а клуб — с чужими окнами.
  try {
    await cancellationScenario({ asAdmin, as, coachId, trainingTypeId, tournamentTypeId, tableId, date, dayPath });
  } finally {
    r = await asAdmin(dayPath, { method: 'DELETE' });
    check('день возвращён к шаблону', 200, r.status);
  }
}

async function cancellationScenario({ asAdmin, as, coachId, trainingTypeId, tournamentTypeId, tableId, date, dayPath }) {
  let r = await asAdmin('/clubs/yenisey/training-sessions', {
    method: 'POST',
    json: { trainingTypeId, coachId, startsAt: `${date}T10:00:00.000Z`, endsAt: `${date}T12:00:00.000Z`, capacity: 5 },
  });
  check('занятие для отмены заведено', 201, r.status);
  const sessionId = r.body?.id;

  r = await asAdmin('/clubs/yenisey/tournaments', {
    method: 'POST',
    json: { tournamentTypeId, startsAt: `${date}T03:00:00.000Z`, endsAt: `${date}T06:00:00.000Z` },
  });
  check('турнир для отмены заведён', 201, r.status);
  const cupId = r.body?.id;

  r = await asAdmin(dayPath, {
    method: 'PUT',
    json: {
      closures: [
        { tableId, startMinute: 600, endMinute: 780, purpose: 'TOURNAMENT', coachId: null, tournamentId: cupId },
        { tableId, startMinute: 1020, endMinute: 1140, purpose: 'TRAINING', coachId, trainingTypeId, trainingSessionId: sessionId },
      ],
    },
  });
  check('занятие и турнир поставлены в сетку', 200, r.status);

  // --- Записались двое; первый слушает поддельный MAX, если он есть.
  const maxOn = (await call('/dev/max/sent?maxUserId=0')).status === 200;
  const maxId = (RUN % 1_000_000_000) * 10 + 8;

  r = await post('/auth/register', registration({ lastName: 'Отменов' }));
  const asFirst = as(r.body?.accessToken ?? '');

  if (maxOn) {
    r = await asFirst('/me/notifications/max', { method: 'POST' });
    const token = new URL(r.body?.url ?? 'https://x.invalid').searchParams.get('start');
    await call('/dev/max/events', {
      method: 'POST',
      json: {
        update_type: 'bot_started',
        timestamp: Date.now(),
        chat_id: maxId,
        user: { user_id: maxId, first_name: 'Проба', name: 'Проба', username: null, is_bot: false, last_activity_time: 0 },
        payload: token,
      },
    });
  }

  r = await post('/auth/register', registration({ lastName: 'Отменова', gender: 'FEMALE' }));
  const asSecond = as(r.body?.accessToken ?? '');

  check('первый записался на занятие', 201, (await asFirst(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'POST' })).status);
  check('второй записался на занятие', 201, (await asSecond(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'POST' })).status);
  check('первый записался на турнир', 201, (await asFirst(`/clubs/yenisey/tournaments/${cupId}/registration`, { method: 'POST' })).status);

  // --- Кто и с чем может отменить.
  const cancelSession = (body, who = asAdmin) =>
    who(`/clubs/yenisey/training-sessions/${sessionId}/cancel`, { method: 'POST', json: body });

  r = await cancelSession({ reason: 'Тренер заболел', freeTables: false }, asFirst);
  check('клиенту отмена проведения закрыта', 403, r.status);

  r = await cancelSession({ reason: '  ', freeTables: false });
  check('отмена без причины отклонена', 400, r.status);

  r = await cancelSession({ reason: 'Тренер заболел' });
  check('без решения о столах — отклонена', 400, r.status);

  // --- Отмена занятия; столы остаются закрытыми.
  r = await cancelSession({ reason: '  Тренер заболел  ', freeTables: false });
  check('занятие отменено', 200, r.status);
  assert('отменены обе записи', r.body?.cancelledEntries === 2);
  assert('причина сохранена без пустых краёв', r.body?.cancelReason === 'Тренер заболел');

  r = await cancelSession({ reason: 'Ещё раз', freeTables: false });
  check('повторная отмена — 409', 409, r.status);

  r = await asFirst('/me/bookings');
  const entry = (r.body ?? []).find((item) => item.id === sessionId);
  assert('в «Моих записях» запись отменена без списания', entry?.status === 'CANCELLED' && entry?.chargePercent === 0);
  assert('и с причиной клуба', entry?.clubCancelReason === 'Тренер заболел');

  r = await asSecond(`/clubs/yenisey/trainings/${sessionId}/booking`, { method: 'POST' });
  check('на отменённое занятие не записаться', 400, r.status);

  r = await call(`/clubs/yenisey/events/training/${sessionId}`);
  check('окно отменённого занятия открывается', 200, r.status);
  assert('окно говорит причину', r.body?.cancelReason === 'Тренер заболел');

  r = await call(`/clubs/yenisey/events?${new URLSearchParams({ from: `${date}T00:00:00.000Z`, to: `${date}T23:59:00.000Z` })}`);
  assert('из открытого списка занятие ушло', !(r.body ?? []).some((event) => event.id === sessionId));

  r = await asAdmin(dayPath);
  const kept = (r.body?.closures ?? []).find((closure) => closure.startMinute === 1020);
  assert('окно занятия осталось закрытым как «Стол занят»', kept?.purpose === 'OTHER' && kept?.trainingSessionId === null);

  r = await asAdmin('/clubs/yenisey/training-sessions');
  const listed = (r.body ?? []).find((item) => item.id === sessionId);
  assert('у клуба занятие — отменённым, с причиной', Boolean(listed?.cancelledAt) && listed?.cancelReason === 'Тренер заболел');

  r = await asAdmin(`/clubs/yenisey/training-sessions/${sessionId}`, {
    method: 'PATCH',
    json: { trainingTypeId, coachId, startsAt: `${date}T10:00:00.000Z`, endsAt: `${date}T12:00:00.000Z`, capacity: 6 },
  });
  check('отменённое занятие не правится', 409, r.status);

  // Действие клуба ночью ждёт 08:00 по поясу зала (раздел 37 и память о
  // ночном смоуке): днём сообщение уходит сразу и проверяется.
  const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Asia/Krasnoyarsk' }).format(new Date()));
  const quiet = hour >= 22 || hour < 8;

  if (maxOn && quiet) {
    console.log('     тихие часы в Красноярске — сообщение об отмене встало на 08:00, проверка MAX пропущена');
  }

  if (maxOn && !quiet) {
    await call('/dev/max/dispatch', { method: 'POST' });
    const sent = (await call(`/dev/max/sent?maxUserId=${maxId}`)).body ?? [];
    const text = sent.map((message) => message.text).find((item) => /^Клуб отменил занятие/.test(item)) ?? '';
    assert('в MAX пришло «Клуб отменил занятие» с причиной', text.includes('Причина: Тренер заболел'));
    assert('и без денег', text.includes('Платить за неё ничего не нужно'));
  }

  // --- Отмена турнира; столы освобождаются.
  r = await asAdmin(`/clubs/yenisey/tournaments/${cupId}/cancel`, {
    method: 'POST',
    json: { reason: 'Зал закрыт на ремонт', freeTables: true },
  });
  check('турнир отменён', 200, r.status);
  assert('отменена одна запись', r.body?.cancelledEntries === 1);

  r = await asAdmin(dayPath);
  assert('окна турнира сняты — столы свободны', !(r.body?.closures ?? []).some((closure) => closure.startMinute === 600));

  r = await asFirst(`/clubs/yenisey/tournaments/${cupId}/registration`, { method: 'POST' });
  check('на отменённый турнир не записаться', 400, r.status);

  // Проведения без окон уберёт clean-probes вместе с пробными учётками.
}

/**
 * Клуб записывает человека и отменяет его запись — по звонку (решения
 * владельца от 10.10.2026). Учётка смоука — руководитель: правило смены его
 * пускает всегда. Мероприятия вне сетки: запись от сетки не зависит.
 */
async function clubEntries() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 53. Запись и отмена клубом — ПРОПУЩЕНА (нет учётки администратора)');
    return;
  }

  console.log('\n=== 53. Запись и отмена клубом');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asAdmin = as(r.body?.accessToken ?? '');
  const coachId = (await asAdmin('/clubs/yenisey/coaches')).body?.[0]?.id;
  const trainingTypeId = (await asAdmin('/clubs/yenisey/training-types')).body?.find((type) => type.isActive)?.id;
  const tournamentTypeId = (await asAdmin('/clubs/yenisey/tournament-types')).body?.find((type) => type.isActive)?.id;

  if (!coachId || !trainingTypeId || !tournamentTypeId) {
    console.log('     в клубе нет тренера или действующих типов — сценарий пропущен');
    return;
  }

  // Клиенты — пробные, привязаны к клубу регистрацией: администратор ищет
  // только людей своего клуба.
  r = await post('/auth/register', registration({ lastName: 'Звонков' }));
  const asFirst = as(r.body?.accessToken ?? '');
  const firstId = (await asFirst('/auth/me')).body?.id;
  r = await post('/auth/register', registration({ lastName: 'Звонкова', gender: 'FEMALE' }));
  const secondId = (await as(r.body?.accessToken ?? '')('/auth/me')).body?.id;

  const week = new Date(Date.now() + 7 * 24 * 3600_000);
  r = await asAdmin('/clubs/yenisey/training-sessions', {
    method: 'POST',
    json: {
      trainingTypeId,
      coachId,
      startsAt: week.toISOString(),
      endsAt: new Date(week.getTime() + 90 * 60_000).toISOString(),
      capacity: 1,
    },
  });
  check('занятие на одного заведено', 201, r.status);
  const sessionId = r.body?.id;

  const enroll = (json, who = asAdmin) => who('/clubs/yenisey/desk/event-entries', { method: 'POST', json });
  const cancel = (json, who = asAdmin) => who('/clubs/yenisey/desk/event-entries/cancel', { method: 'POST', json });

  // --- Запись по звонку.
  r = await enroll({ kind: 'TRAINING', eventId: sessionId, clientId: secondId }, asFirst);
  check('клиенту запись за другого закрыта', 403, r.status);

  r = await enroll({ kind: 'TRAINING', eventId: sessionId, clientId: firstId });
  check('клуб записал человека на занятие', 201, r.status);
  assert('запись — его и действующая', r.body?.status === 'BOOKED' && r.body?.id === sessionId);
  const entryId = r.body?.entryId;

  r = await enroll({ kind: 'TRAINING', eventId: sessionId, clientId: firstId });
  check('повторно того же — 409', 409, r.status);

  r = await enroll({ kind: 'TRAINING', eventId: sessionId, clientId: secondId });
  check('в полную группу клуб тоже не записывает', 409, r.status);

  r = await asFirst('/me/bookings');
  assert('человек видит запись у себя', (r.body ?? []).some((item) => item.entryId === entryId && item.status === 'BOOKED'));

  // --- Отмена по звонку: без списания.
  r = await cancel({ kind: 'TRAINING', entryId }, asFirst);
  check('клиенту отмена клубным маршрутом закрыта', 403, r.status);

  r = await cancel({ kind: 'TRAINING', entryId, waiveCharge: true });
  check('клуб отменил запись', 200, r.status);
  assert('отменена без списания', r.body?.status === 'CANCELLED' && r.body?.chargePercent === 0);

  r = await cancel({ kind: 'TRAINING', entryId, waiveCharge: true });
  check('повторная отмена — 400', 400, r.status);

  r = await enroll({ kind: 'TRAINING', eventId: sessionId, clientId: secondId });
  check('освободившееся место клуб отдал другому', 201, r.status);

  // --- Турнир: запись клубом и отмена по правилам (за неделю — 0 %).
  r = await asAdmin('/clubs/yenisey/tournaments', {
    method: 'POST',
    json: { tournamentTypeId, startsAt: week.toISOString(), endsAt: new Date(week.getTime() + 3 * 3600_000).toISOString() },
  });
  check('турнир для записи клубом заведён', 201, r.status);
  const cupId = r.body?.id;

  r = await enroll({ kind: 'TOURNAMENT', eventId: cupId, clientId: firstId });
  check('клуб записал человека на турнир', 201, r.status);

  r = await cancel({ kind: 'TOURNAMENT', entryId: r.body?.entryId });
  check('клуб отменил запись на турнир по правилам', 200, r.status);
  assert('за неделю — без списания и по правилам', r.body?.chargePercent === 0);

  // --- Уже началось: запись клубом — сразу «пришёл», отменить её нельзя.
  const began = new Date(Date.now() - 10 * 60_000);
  r = await asAdmin('/clubs/yenisey/training-sessions', {
    method: 'POST',
    json: { trainingTypeId, coachId, startsAt: began.toISOString(), endsAt: new Date(began.getTime() + 3600_000).toISOString(), capacity: 4 },
  });
  check('начавшееся занятие заведено', 201, r.status);
  const startedId = r.body?.id;

  r = await asFirst(`/clubs/yenisey/trainings/${startedId}/booking`, { method: 'POST' });
  check('сам на начавшееся не записаться', 400, r.status);

  r = await enroll({ kind: 'TRAINING', eventId: startedId, clientId: firstId });
  check('клуб записал на начавшееся', 201, r.status);
  assert('и сразу «пришёл»', r.body?.status === 'ATTENDED');

  r = await cancel({ kind: 'TRAINING', entryId: r.body?.entryId });
  check('отметку отменой не снять', 400, r.status);

  // --- Отменённое клубом — не записать и клубу.
  r = await asAdmin(`/clubs/yenisey/training-sessions/${startedId}/cancel`, {
    method: 'POST',
    json: { reason: 'Проверка записи на отменённое', freeTables: true },
  });
  check('начавшееся занятие отменено', 200, r.status);

  r = await enroll({ kind: 'TRAINING', eventId: startedId, clientId: secondId });
  check('на отменённое клуб не записывает', 400, r.status);
}

/**
 * Заведение клуба и черновик (решения владельца от 11.10.2026).
 *
 * Клубы не удаляются (Restrict везде), поэтому клуб один и постоянный —
 * `probe-draft`, как `probe-billing` у подписки: первый прогон его заводит,
 * следующие получают 409 и работают с ним. Руководитель — учётка смоука (она
 * же владелец платформы). В конце клуб снова черновик — следующий прогон
 * проверит то же самое.
 */
async function clubSetup() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 54. Заведение клуба — ПРОПУЩЕНО (нет учётки администратора)');
    return;
  }

  console.log('\n=== 54. Заведение клуба и черновик');

  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asOwner = as(r.body?.accessToken ?? '');

  if (r.body?.user?.platformOwner !== true) {
    console.log('     Заведение клуба — ПРОПУЩЕНО (SMOKE_ADMIN не владелец платформы: pnpm db:grant-platform)');
    return;
  }

  const slug = 'probe-draft';
  const city = (await call(`/cities?${new URLSearchParams({ query: 'Красноярск' })}`)).body?.[0];

  r = await post('/auth/register', registration({ lastName: 'Посторонний', tenantSlug: undefined }));
  const asStranger = as(r.body?.accessToken ?? '');

  r = await asStranger('/platform/club-setup', { method: 'POST', json: { name: 'Клуб проверки черновика', slug, cityId: city?.id, ownerEmail: adminEmail } });
  check('клуб заводит только владелец платформы', 403, r.status);

  r = await asOwner('/platform/club-setup', { method: 'POST', json: { name: 'Клуб проверки черновика', slug: 'Probe Draft', cityId: city?.id, ownerEmail: adminEmail } });
  check('код клуба с заглавными и пробелом отклонён', 400, r.status);

  r = await asOwner('/platform/club-setup', { method: 'POST', json: { name: 'Клуб проверки черновика', slug: 'probe-draft-x', cityId: city?.id, ownerEmail: 'net-takoy-uchetki@example.com' } });
  check('руководитель — только существующая учётка', 400, r.status);

  r = await asOwner('/platform/club-setup', { method: 'POST', json: { name: 'Клуб проверки черновика', slug, cityId: city?.id, ownerEmail: adminEmail } });
  assert('клуб-черновик заведён или уже был', r.status === 201 || r.status === 409);

  // Прошлый прогон мог упасть с открытым клубом — сначала в черновик.
  r = await asOwner(`/platform/club-setup/${slug}/published`, { method: 'PUT', json: { published: false } });
  check('владелец платформы возвращает клуб в черновик', 200, r.status);

  // --- Черновик видят только свои.
  r = await call(`/clubs/${slug}`);
  check('посторонний без входа черновика не находит', 404, r.status);
  r = await asStranger(`/clubs/${slug}`);
  check('и вошедший посторонний — тоже', 404, r.status);
  r = await call(`/clubs?${new URLSearchParams({ query: 'проверки черновика' })}`);
  assert('в поиске черновика нет', !(r.body ?? []).some((club) => club.slug === slug));
  r = await asOwner(`/clubs/${slug}`);
  check('руководитель черновик видит', 200, r.status);
  assert('и знает, что это черновик', r.body?.draft === true);

  // --- Настройки черновика — сразу, без полуночи.
  r = await asOwner(`/clubs/${slug}/address-suggestions?${new URLSearchParams({ query: 'Партизана Железняка 25' })}`);
  const address = r.body?.[0] ?? null;
  r = await asOwner(`/clubs/${slug}/halls`);
  let hall = (r.body ?? [])[0];

  if (!hall) {
    r = await asOwner(`/clubs/${slug}/halls`, {
      method: 'POST',
      deferred: true,
      json: {
        name: 'Зал черновика',
        timezone: 'Asia/Krasnoyarsk',
        cityId: null,
        addressFiasId: address?.fiasId,
        bookingStep: 'HOUR_1',
        tableHourPrice: 30000,
        tableExtra30MinPrice: 15000,
        hasRobotOption: false,
        robot30MinPrice: null,
        robot60MinPrice: null,
        robotExtra30MinPrice: null,
        tableCount: 2,
      },
    });
    check('зал черновика сохранён', 201, r.status);
    r = await asOwner(`/clubs/${slug}/halls`);
    hall = (r.body ?? [])[0];
    assert('и появился сразу, без полуночи', Boolean(hall));
  }

  r = await asOwner(`/clubs/${slug}/opening`);
  check('открытие клуба читается', 200, r.status);
  assert('с залом и столами открывать можно', r.body?.publishedAt === null && (r.body?.problems ?? []).length === 0);

  r = await asStranger(`/clubs/${slug}/opening`, { method: 'POST' });
  check('посторонний клуб не откроет', 404, r.status);

  r = await asOwner(`/clubs/${slug}/opening`, { method: 'POST' });
  check('руководитель открыл клуб', 200, r.status);
  assert('момент открытия записан', typeof r.body?.publishedAt === 'string');

  r = await asOwner(`/clubs/${slug}/opening`, { method: 'POST' });
  check('открыть второй раз — 409', 409, r.status);

  r = await call(`/clubs/${slug}`);
  check('открытый клуб виден всем', 200, r.status);
  assert('уже не черновик', r.body?.draft === false);

  r = await asOwner('/platform/clubs');
  const row = (r.body ?? []).find((club) => club.slug === slug);
  assert('пробный период пошёл с открытия', row?.published === true && row?.status === 'TRIAL' && Date.parse(row?.trialEndsAt ?? '') > Date.now() + 6 * 86_400_000);

  // --- Обратно в черновик — следующий прогон начнёт с того же.
  r = await asOwner(`/platform/club-setup/${slug}/published`, { method: 'PUT', json: { published: false } });
  check('клуб снова черновик', 200, r.status);
  r = await call(`/clubs/${slug}`);
  check('и снова скрыт от посторонних', 404, r.status);
}

/**
 * Права на устройство клуба (решения владельца от 11.10.2026): цены, процент
 * неявки, тарифы и удаление залов и столов — только руководство; управляющий
 * правит только свои залы — и в настройках, и в «Расписании залов».
 *
 * На черновике `probe-draft` из раздела 54: его настройки применяются сразу,
 * а залы и типы — постоянные (клубы и залы с историей не удаляются). Чистые
 * администратор и управляющий — пробные учётки: учётка смоука — руководитель
 * и администратор сразу, и отказ ей не проверить.
 */
async function settingsRights() {
  const adminEmail = process.env.SMOKE_ADMIN_EMAIL;
  const adminPassword = process.env.SMOKE_ADMIN_PASSWORD;

  if (!adminEmail || !adminPassword) {
    console.log('\n=== 55. Права на устройство клуба — ПРОПУЩЕНО (нет учётки администратора)');
    return;
  }

  console.log('\n=== 55. Права на устройство клуба');

  const slug = 'probe-draft';
  const club = `/clubs/${slug}`;
  const as = (token) => (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers ?? {}) } });

  let r = await post('/auth/login', { email: adminEmail, password: adminPassword });
  const asOwner = as(r.body?.accessToken ?? '');

  r = await asOwner(`${club}/halls`);

  if (r.status !== 200) {
    assert('черновик probe-draft из раздела 54 на месте', false);
    return;
  }

  // Второй зал — «чужой» для управляющего. Заводится один раз.
  let own = (r.body ?? []).find((hall) => hall.name === 'Зал черновика');
  let other = (r.body ?? []).find((hall) => hall.name === 'Зал проверки прав');

  if (own && !other) {
    r = await asOwner(`${club}/halls`, {
      method: 'POST',
      deferred: true,
      json: {
        name: 'Зал проверки прав',
        timezone: own.timezone,
        cityId: own.cityId,
        addressFiasId: own.addressFiasId,
        bookingStep: 'HOUR_1',
        tableHourPrice: 30000,
        tableExtra30MinPrice: 15000,
        hasRobotOption: false,
        robot30MinPrice: null,
        robot60MinPrice: null,
        robotExtra30MinPrice: null,
        tableCount: 1,
      },
    });
    check('второй зал заведён руководителем', 201, r.status);
    r = await asOwner(`${club}/halls`);
    other = (r.body ?? []).find((hall) => hall.name === 'Зал проверки прав');
  }

  if (!own || !other) {
    assert('у черновика два зала для проверки', false);
    return;
  }

  // Вид занятия — для цены вида. Тоже постоянный.
  r = await asOwner(`${club}/training-types`);
  let type = (r.body ?? []).find((item) => item.name === 'Вид проверки прав');

  if (!type) {
    r = await asOwner(`${club}/training-types`, { method: 'POST', json: { name: 'Вид проверки прав', price: 50000 } });
    check('руководитель заводит вид с ценой', 201, r.status);
    type = r.body;
  }

  r = await asOwner(`${club}/tables`);
  const otherTable = (r.body ?? []).find((table) => table.hallId === other.id);

  r = await asOwner(`${club}/settings`);
  const settings = r.body ?? {};
  const someDay = dateIn(own.timezone, 40);

  // --- Пробные администратор и управляющий черновика.
  r = await post('/auth/register', registration({ lastName: 'Черновиков', tenantSlug: slug }));
  check('регистрация в черновик клуба не проходит — его как будто нет', 409, r.status);

  const people = [];

  for (const lastName of ['Администраторов', 'Управляющий']) {
    r = await post('/auth/register', registration({ lastName, tenantSlug: undefined }));
    const person = { id: r.body?.user?.id, token: r.body?.accessToken ?? '' };
    r = await asOwner(`${club}/people/${person.id}/attach`, { method: 'POST' });
    check(`«${lastName}» привязан к черновику`, 200, r.status);
    people.push(person);
  }

  const [admin, manager] = people;

  r = await asOwner(`${club}/people/${admin.id}/roles`, { method: 'PUT', json: { roles: ['ADMIN'] } });
  check('назначен чистый администратор', 200, r.status);
  r = await asOwner(`${club}/people/${manager.id}/roles`, { method: 'PUT', json: { roles: ['MANAGER'] } });
  check('назначен чистый управляющий', 200, r.status);
  r = await asOwner(`${club}/halls/${own.id}/manager`, { method: 'PUT', json: { managerId: manager.id } });
  check('управляющий поставлен на «Зал черновика»', 200, r.status);

  const asAdminProbe = as(admin.token);
  const asManager = as(manager.token);

  try {
    // --- Администратор: всё, кроме денег и удаления.
    r = await asAdminProbe(`${club}/settings`, { method: 'PATCH', json: { noShowChargePercent: settings.noShowChargePercent === 100 ? 90 : 100 } });
    check('администратор процент неявки не меняет', 403, r.status);
    r = await asAdminProbe(`${club}/settings`, { method: 'PATCH', json: { subscriptionBurnsOnNoShowOnly: !settings.subscriptionBurnsOnNoShowOnly } });
    check('и правило визита абонемента — тоже', 403, r.status);
    r = await asAdminProbe(`${club}/settings`, { method: 'PATCH', json: { noShowChargePercent: settings.noShowChargePercent, phone: settings.phone } });
    check('прежний процент рядом с другой правкой — не отказ', 200, r.status);

    // --- Способ оплаты клиентов (решение от 26.10.2026): деньги клуба, и пока
    // онлайн-оплаты нет — только «на месте».
    assert('у клуба способ оплаты — «на месте»', settings.paymentMode === 'ON_SITE');
    r = await asAdminProbe(`${club}/settings`, { method: 'PATCH', json: { paymentMode: 'HYBRID' } });
    check('администратор способ оплаты не меняет', 403, r.status);
    r = await asOwner(`${club}/settings`, { method: 'PATCH', json: { paymentMode: 'ONLINE' } });
    check('онлайн без подключённой оплаты — отказ', 400, r.status);
    r = await asOwner(`${club}/settings`, { method: 'PATCH', json: { paymentMode: 'HYBRID' } });
    check('и гибрид — тоже', 400, r.status);
    r = await asOwner(`${club}/settings`, { method: 'PATCH', json: { paymentMode: 'CASH' } });
    check('выдуманный способ — отказ', 400, r.status);
    r = await asAdminProbe(`${club}/settings`, { method: 'PATCH', json: { paymentMode: 'ON_SITE', phone: settings.phone } });
    check('прежний способ рядом с другой правкой — не отказ', 200, r.status);
    r = await asOwner(club);
    check('карточка клуба открывается', 200, r.status);
    assert('карточка клуба несёт способ оплаты', r.body?.paymentMode === 'ON_SITE');

    // --- Залы администратора (решение от 12.10.2026): без отметки — ни одного.
    r = await asAdminProbe(`${club}/halls/${other.id}`, { method: 'PATCH', json: { name: other.name } });
    check('администратор без отмеченных залов зал не правит', 403, r.status);
    r = await asAdminProbe(`${club}/halls/${other.id}/days/${someDay}`, { method: 'DELETE' });
    check('и его расписание — тоже', 403, r.status);
    r = await asAdminProbe(`${club}/people/${admin.id}/halls`, { method: 'PUT', json: { hallIds: [other.id] } });
    check('себе залы администратор не отмечает', 403, r.status);
    r = await asOwner(`${club}/people/${admin.id}/halls`, { method: 'PUT', json: { hallIds: [other.id] } });
    check('руководитель отмечает администратору зал', 200, r.status);
    assert('у администратора — отмеченный зал', JSON.stringify(r.body?.adminHallIds) === JSON.stringify([other.id]));
    r = await asOwner(`${club}/people/${manager.id}/halls`, { method: 'PUT', json: { hallIds: [own.id] } });
    check('залы отмечают только администратору', 400, r.status);
    r = await asOwner(`${club}/people/${admin.id}/halls`, { method: 'PUT', json: { hallIds: ['net-takogo-zala'] } });
    check('чужой или выдуманный зал не отмечается', 400, r.status);

    r = await asAdminProbe(`${club}/halls/${own.id}`, { method: 'PATCH', json: { name: own.name } });
    check('неотмеченный зал администратор не правит', 403, r.status);
    r = await asAdminProbe(`${club}/halls/${own.id}/days/${someDay}`, { method: 'DELETE' });
    check('и его расписание — тоже', 403, r.status);
    r = await asAdminProbe(`${club}/tables`, { method: 'POST', json: { hallId: own.id, label: 'Стол проверки прав' } });
    check('и столы в нём не заводит', 403, r.status);

    r = await asAdminProbe(`${club}/halls/${other.id}`, { method: 'PATCH', json: { tableHourPrice: other.tableHourPrice + 100 } });
    check('администратор цену зала не меняет', 403, r.status);
    r = await asAdminProbe(`${club}/halls/${other.id}`, { method: 'PATCH', json: { hasRobotOption: !other.hasRobotOption } });
    check('и аренду с роботом не включает', 403, r.status);
    r = await asAdminProbe(`${club}/halls/${other.id}`, { method: 'PATCH', json: { name: other.name, tableHourPrice: other.tableHourPrice } });
    check('правку зала без новых цен администратор делает', 200, r.status);
    r = await asAdminProbe(`${club}/halls`, { method: 'POST', json: {} });
    check('новый зал администратор не заводит', 403, r.status);
    r = await asAdminProbe(`${club}/halls/${other.id}`, { method: 'DELETE' });
    check('и зал не удаляет', 403, r.status);
    r = await asAdminProbe(`${club}/tables/${otherTable?.id}`, { method: 'DELETE' });
    check('и стол не удаляет', 403, r.status);

    r = await asAdminProbe(`${club}/training-types`, { method: 'POST', json: { name: 'Вид проверки прав 2', price: 100 } });
    check('новый вид (это и цена) администратор не заводит', 403, r.status);
    r = await asAdminProbe(`${club}/training-types/${type?.id}`, { method: 'PATCH', json: { name: type?.name, price: (type?.price ?? 0) + 100, hallIds: [] } });
    check('цену вида администратор не меняет', 403, r.status);
    r = await asAdminProbe(`${club}/training-types/${type?.id}`, { method: 'PATCH', json: { name: type?.name, price: type?.price, hallIds: [] } });
    check('вид с прежней ценой правит', 200, r.status);
    r = await asAdminProbe(`${club}/subscription-plans`, { method: 'POST', json: {} });
    check('тариф абонемента администратор не заводит', 403, r.status);
    r = await asAdminProbe(`${club}/sparring-types`, { method: 'POST', json: {} });
    check('и тип спарринга — тоже', 403, r.status);

    r = await asAdminProbe(`${club}/halls/${other.id}/days/${someDay}`, { method: 'DELETE' });
    check('расписание отмеченного зала администратор правит', 200, r.status);

    // --- Управляющий: деньги — да, но только в своём зале.
    r = await asManager(`${club}/halls/${own.id}`, { method: 'PATCH', json: { tableHourPrice: own.tableHourPrice + 100 } });
    check('управляющий меняет цену своего зала', 200, r.status);
    r = await asManager(`${club}/halls/${own.id}`, { method: 'PATCH', json: { tableHourPrice: own.tableHourPrice } });
    check('и возвращает её', 200, r.status);
    r = await asManager(`${club}/halls/${other.id}`, { method: 'PATCH', json: { name: other.name } });
    check('чужой зал управляющий не правит', 403, r.status);
    r = await asManager(`${club}/tables`, { method: 'POST', json: { hallId: other.id, label: 'Стол проверки прав' } });
    check('и столы в чужом зале не заводит', 403, r.status);
    r = await asManager(`${club}/tables/${otherTable?.id}`, { method: 'DELETE' });
    check('и не удаляет', 403, r.status);
    r = await asManager(`${club}/halls/${other.id}/template`, { method: 'PUT', json: { rules: [] } });
    check('шаблон недели чужого зала управляющему закрыт', 403, r.status);
    r = await asManager(`${club}/halls/${other.id}/days/${someDay}`, { method: 'PUT', json: { closures: [] } });
    check('и день чужого зала — тоже', 403, r.status);
    r = await asManager(`${club}/halls/${own.id}/days/${someDay}`, { method: 'DELETE' });
    check('расписание своего зала правит', 200, r.status);
    r = await asManager(`${club}/halls`, { method: 'POST', json: {} });
    check('новый зал управляющий не заводит', 403, r.status);

    r = await asManager(`${club}/settings`, { method: 'PATCH', json: { noShowChargePercent: settings.noShowChargePercent === 100 ? 90 : 100 } });
    check('процент неявки управляющий меняет', 200, r.status);
    r = await asManager(`${club}/settings`, { method: 'PATCH', json: { noShowChargePercent: settings.noShowChargePercent } });
    check('и возвращает', 200, r.status);
    r = await asManager(`${club}/training-types/${type?.id}`, { method: 'PATCH', json: { name: type?.name, price: type?.price, hallIds: [] } });
    check('вид клуба управляющий правит', 200, r.status);

    // --- Залы администратора отмечает и управляющий — только свои.
    r = await asManager(`${club}/people/${admin.id}/halls`, { method: 'PUT', json: { hallIds: [other.id, own.id] } });
    check('управляющий добавляет администратору свой зал', 200, r.status);
    r = await asManager(`${club}/people/${admin.id}/halls`, { method: 'PUT', json: { hallIds: [own.id] } });
    check('а чужой зал у администратора не снимает', 403, r.status);
    r = await asAdminProbe(`${club}/halls/${own.id}/days/${someDay}`, { method: 'DELETE' });
    check('теперь администратор правит и этот зал', 200, r.status);

    // Снятая роль снимает и залы: вернувшись, администратор начнёт без них.
    r = await asOwner(`${club}/people/${admin.id}/roles`, { method: 'PUT', json: { roles: ['CLIENT'] } });
    check('роль администратора снята', 200, r.status);
    assert('вместе с ролью сняты и залы', (r.body?.adminHallIds ?? ['?']).length === 0);
  } finally {
    // Пробные учётки уберёт clean-probes, а управляющего зала — нет:
    // зал ссылается на привязку.
    r = await asOwner(`${club}/halls/${own.id}/manager`, { method: 'PUT', json: { managerId: null } });
    check('управляющий снят с зала', 200, r.status);
  }
}

/**
 * Служебные письма (решения владельца от 12.10.2026): подтверждение почты,
 * «забыли пароль», новый пароль по ссылке, «пароль изменён». Через
 * поддельную почту `/dev/mail/*`: в разработке без провайдера письма копятся
 * в памяти API, ключ ссылки достаётся из текста письма.
 */
async function serviceMail() {
  console.log('\n=== 56. Служебные письма');

  const status = await call('/auth/mail-status');
  check('состояние почты открыто', 200, status.status);

  if (status.body?.enabled !== true) {
    console.log('     почта выключена (production без SMTP_URL) — раздел пропущен');
    return;
  }

  const dispatch = () => call('/dev/mail/dispatch', { method: 'POST' });
  const lettersTo = async (email) => (await call(`/dev/mail/sent?to=${encodeURIComponent(email)}`)).body ?? [];
  const tokenFrom = (letter, page) => new RegExp(`/${page}[?]token=([A-Za-z0-9_-]+)`).exec(letter?.text ?? '')?.[1] ?? null;

  // --- Регистрация → письмо подтверждения.
  const account = registration({ lastName: 'Почтовый' });
  let r = await post('/auth/register', account);
  check('регистрация', 201, r.status);
  const access = r.body?.accessToken ?? '';
  const asUser = (path, options = {}) =>
    call(path, { ...options, headers: { Authorization: `Bearer ${access}`, ...(options.headers ?? {}) } });
  const firstRefresh = r.body?.refreshToken;
  assert('сразу после регистрации почта не подтверждена', r.body?.user?.emailVerified === false);

  await dispatch();
  let letters = await lettersTo(account.email);
  const welcome = letters.find((letter) => letter.subject === 'Подтвердите почту в КНТ');
  assert('пришло письмо подтверждения', Boolean(welcome));
  assert('у письма есть HTML и текстовая версия', /<table/.test(welcome?.html ?? '') && /Подтвердить почту: http/.test(welcome?.text ?? ''));
  const verifyToken = tokenFrom(welcome, 'verify-email');

  r = await post('/auth/email/verify', { token: 'net-takoy-ssylki' });
  check('чужая ссылка подтверждения — отказ', 400, r.status);
  r = await post('/auth/email/verify', { token: verifyToken });
  check('почта подтверждена по ссылке', 204, r.status);
  r = await post('/auth/email/verify', { token: verifyToken });
  check('та же ссылка второй раз — отказ', 400, r.status);
  r = await asUser('/auth/me');
  assert('в профиле почта подтверждена', r.body?.emailVerified === true);
  r = await asUser('/auth/email/resend', { method: 'POST' });
  check('подтверждённой почте письмо ещё раз не шлётся', 409, r.status);

  // --- «Забыли пароль?» — ответ одинаковый.
  const unknown = await post('/auth/password/forgot', { email: `net-takogo-${RUN}@example.com` });
  r = await post('/auth/password/forgot', { email: account.email.toUpperCase() });
  check('«забыли пароль» отвечает 202', 202, r.status);
  assert('и одинаково для чужой и своей почты', unknown.status === r.status && JSON.stringify(unknown.body) === JSON.stringify(r.body));
  r = await post('/auth/password/forgot', { email: account.email });
  check('повтор через секунду — тот же ответ', 202, r.status);

  await dispatch();
  letters = await lettersTo(account.email);
  const resets = letters.filter((letter) => letter.subject === 'Восстановление пароля в КНТ');
  assert('пришло одно письмо со ссылкой — не чаще раза в минуту', resets.length === 1);
  const resetToken = tokenFrom(resets[0], 'reset-password');

  r = await post('/auth/password/reset', { token: resetToken, password: 'korotk' });
  check('короткий новый пароль отклонён', 400, r.status);
  const newPassword = `${PASSWORD}-novyi`;
  r = await post('/auth/password/reset', { token: resetToken, password: newPassword });
  check('новый пароль по ссылке — и сразу вход', 200, r.status);
  assert('выдана новая сессия', typeof r.body?.accessToken === 'string');

  r = await post('/auth/refresh', { refreshToken: firstRefresh });
  check('прежняя сессия погашена', 401, r.status);
  r = await post('/auth/login', { email: account.email, password: PASSWORD });
  check('старый пароль больше не подходит', 401, r.status);
  r = await post('/auth/login', { email: account.email, password: newPassword });
  check('новый подходит', 200, r.status);
  r = await post('/auth/password/reset', { token: resetToken, password: `${newPassword}-2` });
  check('ссылка восстановления второй раз — отказ', 400, r.status);

  await dispatch();
  letters = await lettersTo(account.email);
  assert('пришло «пароль изменён»', letters.some((letter) => letter.subject === 'Пароль в КНТ изменён'));
}

/**
 * Рассылки (решения владельца от 12.10.2026): согласие при регистрации и в
 * кабинете, новость письмом — один раз и только согласившимся с
 * подтверждённой почтой, «Для клубов» — сотрудникам и заявителям с галочкой,
 * отписка в одно нажатие по подписанной ссылке. Новости — с префиксом уборки
 * «Новость проверки ».
 */
async function newsletters() {
  console.log('\n=== 57. Рассылки');

  if ((await call('/auth/mail-status')).body?.enabled !== true) {
    console.log('     почта выключена — раздел пропущен');
    return;
  }

  const asOwner = await adminSession();
  const me = asOwner ? (await asOwner('/auth/me')).body : null;

  if (!asOwner || me?.platformOwner !== true) {
    console.log('     ПРОПУЩЕНО (SMOKE_ADMIN не владелец платформы)');
    return;
  }

  const dispatch = () => call('/dev/mail/dispatch', { method: 'POST' });
  const lettersTo = async (email) => (await call(`/dev/mail/sent?to=${encodeURIComponent(email)}`)).body ?? [];
  const markVerified = (email) => call('/dev/mail/verified', { method: 'POST', json: { email } });

  // --- Трое: согласие и подтверждённая почта; согласие без подтверждения; без согласия.
  const fan = registration({ lastName: 'Рассылкин', newsConsent: true });
  let r = await post('/auth/register', fan);
  check('регистрация с галочкой новостей', 201, r.status);
  assert('согласие на новости записано', r.body?.user?.newsEmail === true);
  const asFan = withToken(r.body?.accessToken ?? '');
  await markVerified(fan.email);

  const unverified = registration({ lastName: 'Неподтверждённый', newsConsent: true });
  await post('/auth/register', unverified);

  const silent = registration({ lastName: 'Молчаливый' });
  r = await post('/auth/register', silent);
  assert('без галочки согласия нет', r.body?.user?.newsEmail === false);
  await markVerified(silent.email);

  // --- Новость письмом.
  const title = `Новость проверки письмом ${RUN}`;
  r = await asOwner('/platform/news', { method: 'POST', json: { section: 'GENERAL', title, body: '**Новое** в КНТ', published: true } });
  check('новость опубликована', 201, r.status);
  const newsId = r.body?.id;

  r = await asFan(`/platform/news/${newsId}/email`, { method: 'POST' });
  check('рассылать может только владелец платформы', 403, r.status);
  r = await asOwner(`/platform/news/${newsId}/email`);
  assert('число получателей видно до отправки', typeof r.body?.recipients === 'number' && r.body.recipients >= 1 && r.body.emailedAt === null);
  r = await asOwner(`/platform/news/${newsId}/email`, { method: 'POST' });
  check('новость разослана', 200, r.status);
  r = await asOwner(`/platform/news/${newsId}/email`, { method: 'POST' });
  check('второй раз — нельзя', 409, r.status);

  await dispatch();
  const fanLetter = (await lettersTo(fan.email)).find((letter) => letter.subject === title);
  assert('согласившемуся с подтверждённой почтой — письмо', Boolean(fanLetter));
  assert('с кнопкой отписки почтовика', /\/api\/mail\/unsubscribe\?t=/.test(fanLetter?.headers?.['List-Unsubscribe'] ?? ''));
  assert('неподтверждённой почте — нет', !(await lettersTo(unverified.email)).some((letter) => letter.subject === title));
  assert('без согласия — нет', !(await lettersTo(silent.email)).some((letter) => letter.subject === title));

  // --- Отписка в одно нажатие.
  const token = /\/unsubscribe\?t=([A-Za-z0-9_.-]+)/.exec(fanLetter?.text ?? '')?.[1] ?? '';
  r = await call('/mail/unsubscribe?t=poddelka.xxx', { method: 'POST' });
  check('поддельная ссылка отписки — отказ', 400, r.status);
  r = await call(`/mail/unsubscribe?t=${token}`, { method: 'POST' });
  check('отписка по ссылке без входа', 200, r.status);
  assert('отписан именно этот адрес', r.body?.email === fan.email.toLowerCase());
  r = await asFan('/auth/me');
  assert('согласие снято', r.body?.newsEmail === false);

  const second = `Новость проверки письмом вторая ${RUN}`;
  r = await asOwner('/platform/news', { method: 'POST', json: { section: 'GENERAL', title: second, body: 'Ещё', published: true } });
  await asOwner(`/platform/news/${r.body?.id}/email`, { method: 'POST' });
  await dispatch();
  assert('отписавшемуся следующая новость не приходит', !(await lettersTo(fan.email)).some((letter) => letter.subject === second));

  r = await asFan('/me/notifications/email-news', { method: 'PUT', json: { enabled: true } });
  check('согласие снова включено в кабинете', 204, r.status);
  r = await asFan('/auth/me');
  assert('и записано', r.body?.newsEmail === true);

  // --- «Для клубов»: сотрудникам и заявителям с галочкой.
  const applicant = 'zayavka-news@example.com';
  r = await post('/club-applications', {
    contactName: 'Новостной Пётр',
    clubName: `Клуб проверки заявки новости ${RUN}`,
    email: applicant,
    consent: true,
    newsConsent: true,
  });
  check('заявка с галочкой новостей', 201, r.status);

  const forClubs = `Новость проверки для клубов ${RUN}`;
  r = await asOwner('/platform/news', { method: 'POST', json: { section: 'CLUBS', title: forClubs, body: 'Клубам', published: true } });
  await asOwner(`/platform/news/${r.body?.id}/email`, { method: 'POST' });
  await dispatch();
  assert('заявителю с галочкой — письмо «для клубов»', (await lettersTo(applicant)).some((letter) => letter.subject === forClubs));
  assert('клиенту без роли сотрудника — нет', !(await lettersTo(fan.email)).some((letter) => letter.subject === forClubs));
}
