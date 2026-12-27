# One image for the three processes of this project:
#   worker     (default)
#   handover   node --import tsx src/handover/main.ts
#              (not through npm run, which does not pass SIGTERM on and so cuts running calls)
#   setup      npm run sip:setup      once, and again when a setting changes
#
# Build it from a copy of this project outside the Curb repository. There, first take Curb from npm
# and write the lockfile that `npm ci` installs from:
#   npm pkg set dependencies.curb=npm:curb.js@latest && npm install
#   docker build -t front-desk .
# Settings and keys come from the environment when the container starts, never from the image.
FROM node:22-bookworm-slim
# The LiveKit client checks a wss:// server against the system's certificates.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node . .
RUN chown node:node /app
USER node
CMD ["node_modules/.bin/curb", "start"]
