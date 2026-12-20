# Build context: repository root.
#   docker build -f apps/nuxt/Dockerfile --target static -t wfb/nuxt:static .
#   docker build -f apps/nuxt/Dockerfile --target server -t wfb/nuxt:server .
# The layout under /repo mirrors the repository so nuxt.config.ts and server/utils/data.ts find ../../content/posts.json.

FROM node:26.13.0-slim@sha256:5adad64f9a1fca2d51972caa65983634c8a774eb300d72b20f7f2a0f60368072 AS deps
WORKDIR /repo/apps/nuxt
COPY apps/nuxt/package.json apps/nuxt/package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS source
COPY content/posts.json /repo/content/posts.json
COPY apps/nuxt/nuxt.config.ts ./
COPY apps/nuxt/app ./app
COPY apps/nuxt/server ./server
# The shared files are copied in at build time, never committed under apps/nuxt/public.
COPY shared/public/ ./public/
# The host umask is 077: make every copied file readable.
RUN chmod -R a+rX /repo/content /repo/apps/nuxt/app /repo/apps/nuxt/server /repo/apps/nuxt/public /repo/apps/nuxt/nuxt.config.ts

FROM source AS build-static
RUN npm run generate

FROM source AS build-server
RUN npm run build

FROM nginx:1.30-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce AS static
COPY shared/nginx/static.conf /etc/nginx/conf.d/default.conf
COPY shared/public/ /usr/share/nginx/html/
COPY --from=build-static /repo/apps/nuxt/.output/public/ /usr/share/nginx/html/
RUN chmod -R a+rX /usr/share/nginx/html /etc/nginx/conf.d

FROM node:26.13.0-slim@sha256:5adad64f9a1fca2d51972caa65983634c8a774eb300d72b20f7f2a0f60368072 AS server
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY --from=build-server /repo/apps/nuxt/.output ./.output
RUN chmod -R a+rX /app
USER node
EXPOSE 8080
CMD ["node", ".output/server/index.mjs"]
