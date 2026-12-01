# Playwright base image so render_reel / render_carousel work inside the container.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-noto-color-emoji fonts-inter python3 python3-pip \
 && rm -rf /var/lib/apt/lists/*
# Free, local speech-to-text for studying reels (model downloads once into /data/models),
# and OpenCV face finding so B-roll text never sits on a face.
RUN pip3 install --no-cache-dir --break-system-packages faster-whisper==1.2.1 numpy opencv-python-headless==4.10.0.84
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
COPY scripts ./scripts
RUN npx tsc && npm prune --omit=dev
ENV MCP_TRANSPORT=http PORT=8787 DATA_DIR=/data
VOLUME /data
EXPOSE 8787
CMD ["node", "dist/index.js"]
