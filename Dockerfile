# Playwright base image so render_reel / render_carousel work inside the container.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-noto-color-emoji fonts-inter \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npx tsc && npm prune --omit=dev
ENV MCP_TRANSPORT=http PORT=8787 DATA_DIR=/data
VOLUME /data
EXPOSE 8787
CMD ["node", "dist/index.js"]
