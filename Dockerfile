FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Mount your keypair and point STREAMFLOW_KEYPAIR at it, e.g.
# docker run -i -v ~/.config/solana/id.json:/keys/id.json:ro -e STREAMFLOW_KEYPAIR=/keys/id.json streamflow-mcp
ENTRYPOINT ["node", "dist/index.js"]
