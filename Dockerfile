# Playwright base image so render_carousel works inside the container.
FROM mcr.microsoft.com/playwright:v1.63.0-noble
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npx tsc && npm prune --omit=dev
ENV MCP_TRANSPORT=http PORT=8787 DATA_DIR=/data
VOLUME /data
EXPOSE 8787
CMD ["node", "dist/index.js"]
