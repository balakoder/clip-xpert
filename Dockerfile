# ClipXpert — local video editor (Express + ffmpeg)
# ffmpeg/ffprobe are required at runtime, so they're installed into the image.

FROM node:20-slim

# Install ffmpeg (provides both ffmpeg and ffprobe).
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install dependencies first for better layer caching.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Copy the application source.
COPY . .

# Runtime data directories (also created by the app, but declared as volumes
# so generated media can persist / be mounted from the host).
RUN mkdir -p uploads output trash
VOLUME ["/app/uploads", "/app/output", "/app/trash"]

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
