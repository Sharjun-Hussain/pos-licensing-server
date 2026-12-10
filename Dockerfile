FROM node:20-slim

WORKDIR /app

# Build tools in case sqlite3 needs native compilation
RUN apt-get update && apt-get install -y python3 make g++ tzdata && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

RUN mkdir -p /app/data /app/keys /app/backups /app/logs

ENV NODE_ENV=production
ENV PORT=5050
ENV DB_STORAGE=/app/data/database.sqlite

EXPOSE 5050

CMD ["node", "server.js"]

