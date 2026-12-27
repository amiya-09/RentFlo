# One image for the API, the worker, the migrations and the first Owner account; deploy/compose.yml
# says which of them a container runs. Built from this folder: docker build backend

FROM node:24-slim AS base
WORKDIR /app
# Prisma's migration engine needs it, and the slim image has none.
RUN apt-get update && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma

# TypeScript to JavaScript. Nothing of this stage but dist/ goes any further.
FROM base AS build
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# Only what runs. The Prisma CLI stays, because it applies the migrations.
FROM base AS packages
RUN npm ci --omit=dev

FROM base
ENV NODE_ENV=production
COPY --from=packages /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY assets ./assets
# Everything above belongs to root, so the app can read its own code and not change it.
USER node
EXPOSE 4000
# Not `npm start`: npm would sit between Docker and the app, and SIGTERM wouldn't arrive.
CMD ["node", "--enable-source-maps", "dist/src/server.js"]
