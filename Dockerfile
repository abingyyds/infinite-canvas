# Railway 默认部署 1.0 托管版。旧镜像仍可用 hosted-legacy 目标构建。
ARG CANVAS_IMAGE=hosted-v1

FROM oven/bun:1.3.13 AS web-build

WORKDIR /app/web
COPY legacy/web/package.json legacy/web/bun.lock ./
RUN bun install
COPY legacy/VERSION /app/VERSION
COPY legacy/CHANGELOG.md /app/CHANGELOG.md
COPY legacy/web ./
RUN bun run build

# 官方插件和应用从同一份源码构建，托管版按本地清单加载。
FROM node:22-alpine AS plugin-build

WORKDIR /app/plugins/canvas
COPY legacy/plugins/canvas ./
RUN npm --prefix registry ci --no-audit --no-fund && npm --prefix registry run build

# 构建 Go 后端入口。
FROM golang:1.25-alpine AS api-build

WORKDIR /app
COPY legacy/go.mod legacy/go.sum ./
COPY legacy/config ./config
COPY legacy/handler ./handler
COPY legacy/middleware ./middleware
COPY legacy/model ./model
COPY legacy/repository ./repository
COPY legacy/router ./router
COPY legacy/service ./service
COPY legacy/main.go ./
RUN go build -o /server .

FROM node:24-bookworm-slim AS v1-web-build

RUN npm install --global pnpm@12.6.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml VERSION CHANGELOG.md ./
COPY apps ./apps
COPY packages ./packages
COPY plugins ./plugins
RUN pnpm install --frozen-lockfile --ignore-scripts --store-dir=/pnpm/store
RUN pnpm --filter @infinite-canvas/web build

FROM nginx:1.27-alpine AS hosted-v1
ENV PORT=3000 API_PORT=18080 CANVAS_HOSTED=true
COPY --from=v1-web-build /app/apps/web/dist /usr/share/nginx/html
# 管理后台仍使用现有界面，共用同源 Go API。
COPY --from=web-build /app/web/dist/index.html /usr/share/nginx/html/admin-legacy.html
COPY --from=web-build /app/web/dist/assets /usr/share/nginx/html/assets
COPY --from=web-build /app/web/dist/icons /usr/share/nginx/html/icons
COPY --from=api-build /server /app/server
COPY legacy/nginx.conf /etc/nginx/templates/default.conf.template
COPY apps/web/docker-entrypoint.sh /docker-entrypoint.d/40-runtime-config.sh
COPY legacy/docker-entrypoint-api.sh /docker-entrypoint.d/50-start-api.sh
RUN chmod +x /docker-entrypoint.d/40-runtime-config.sh /docker-entrypoint.d/50-start-api.sh
EXPOSE 3000

# 运行镜像：nginx 对外提供静态前端，并把 /api/* 转发给容器内的 Go 后端。
FROM nginx:1.27-alpine AS hosted-legacy

ENV PORT=3000
ENV API_PORT=18080

COPY --from=web-build /app/web/dist /usr/share/nginx/html
COPY --from=plugin-build /app/plugins/canvas/registry/dist/ /usr/share/nginx/html/official-plugins/
COPY --from=api-build /server /app/server
# 官方镜像的 20-envsubst-on-templates.sh 会把 ${PORT}/${API_PORT} 渲染进 default.conf。
COPY legacy/nginx.conf /etc/nginx/templates/default.conf.template
COPY legacy/web/docker-entrypoint.sh /docker-entrypoint.d/40-runtime-config.sh
COPY legacy/docker-entrypoint-api.sh /docker-entrypoint.d/50-start-api.sh
RUN chmod +x /docker-entrypoint.d/40-runtime-config.sh /docker-entrypoint.d/50-start-api.sh

EXPOSE 3000

FROM ${CANVAS_IMAGE}
