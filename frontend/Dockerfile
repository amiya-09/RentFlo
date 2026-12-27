# The built app, served by Caddy, which also passes /api on to the backend (deploy/Caddyfile).
# No settings go in: the app calls its own address.

FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM caddy:2-alpine
COPY --from=build /app/dist /srv
# Caddy keeps its certificates in /data. The volumes take over these folders' owner.
RUN adduser -D -u 1000 web && chown -R web:web /data /config
USER web
