# One image for production: Express serves both the API (/v1) and the built
# web app, so the browser talks to a single origin (no CORS).
# node:22-slim, not Alpine: bcrypt's native module builds and runs cleanly on
# Debian's glibc.

# Stage 1: install everything (including dev tools) and build both workspaces.
FROM node:22-slim AS build
WORKDIR /app
# Copy only the package files first, so Docker can reuse the cached
# `npm ci` layer when only source code changed.
COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
RUN npm ci
COPY tsconfig.base.json ./
COPY api api
COPY web web
RUN npm run build -w web && npm run build -w api

# Stage 2: the image that runs. Production dependencies only, no compilers,
# no TypeScript, no tests: smaller and less to attack.
FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json api/
COPY web/package.json web/
RUN npm ci --omit=dev -w api && npm cache clean --force
COPY --from=build /app/api/dist api/dist
COPY --from=build /app/api/migrations api/migrations
COPY --from=build /app/web/dist web/dist
ENV WEB_DIST_DIR=/app/web/dist
# Don't run as root inside the container.
USER node
WORKDIR /app/api
EXPOSE 3000
CMD ["node", "dist/index.js"]
