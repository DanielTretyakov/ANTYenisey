# API «Енисея»: NestJS, собранный из монорепозитория.
#
# Собирается ИЗ КОРНЯ репозитория, а не из apps/api:
#   docker build -f apps/api/Dockerfile .
# Иначе в контекст сборки не попадут ни lock-файл, ни пакеты workspace, без
# которых установка зависимостей невоспроизводима.

FROM node:24-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
ENV COREPACK_HOME=/opt/corepack
# Prisma и argon2 тянут за собой нативные сборки, а OpenSSL нужен клиенту
# Prisma в рантайме — в slim-образе его нет.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /repo

# --- Зависимости ------------------------------------------------------------
# Сначала одни манифесты: слой с установкой переживает правку кода и
# пересобирается только когда меняется сам список зависимостей.
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/types/package.json packages/types/
COPY packages/database/package.json packages/database/
RUN pnpm install --frozen-lockfile

# --- Сборка -----------------------------------------------------------------
FROM deps AS build
COPY . .
# Клиент Prisma в git не попадает, и сгенерировать его нужно до сборки: без
# него не сойдутся типы. К базе генерация не обращается, но переменная должна
# существовать — datasource объявляет её в схеме.
ENV DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build
ENV SHADOW_DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build_shadow
RUN pnpm db:generate \
  && pnpm exec turbo run build --filter=@yenisey/api...

# --- Рантайм ----------------------------------------------------------------
# Сохраняем расположение pnpm node_modules и workspace-пакетов: ссылки
# между ними нужны API и командам Prisma. Исходники веба, документация и
# локальная конфигурация в финальный образ не попадают.
FROM base AS runtime
ENV NODE_ENV=production
COPY --from=deps /opt/corepack /opt/corepack
COPY --from=build /repo/package.json /repo/pnpm-lock.yaml /repo/pnpm-workspace.yaml ./
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/apps/api/package.json ./apps/api/
COPY --from=build /repo/apps/api/node_modules ./apps/api/node_modules
COPY --from=build /repo/apps/api/dist ./apps/api/dist
COPY --from=build /repo/apps/api/scripts/create-admin.ts /repo/apps/api/scripts/grant-platform.ts /repo/apps/api/scripts/demo-world.ts ./apps/api/scripts/
COPY --from=build /repo/apps/api/src/auth/birth-date.ts /repo/apps/api/src/auth/password.ts ./apps/api/src/auth/
COPY --from=build /repo/apps/api/src/booking/pricing.ts ./apps/api/src/booking/
COPY --from=build /repo/packages/database/package.json ./packages/database/
COPY --from=build /repo/packages/database/node_modules ./packages/database/node_modules
COPY --from=build /repo/packages/database/generated ./packages/database/generated
COPY --from=build /repo/packages/database/prisma ./packages/database/prisma
COPY --from=build /repo/packages/types/package.json ./packages/types/
COPY --from=build /repo/packages/types/dist ./packages/types/dist

# Не root: процесс, пробитый через уязвимость в зависимости, не должен получать
# машину целиком. Пользователь node есть в образе изначально.
RUN chown -R node:node /repo
USER node

WORKDIR /repo/apps/api
EXPOSE 3001

# Миграции накатывает выкладка, а не старт контейнера: два экземпляра,
# поднявшись одновременно, налетели бы друг на друга, а неудачная миграция
# уронила бы приложение вместо того, чтобы остановить выкладку.
CMD ["node", "dist/main.js"]
