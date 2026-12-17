# bank-worker (and bank-proxy, same image): Node + playwright-core only.
# No Playwright browser download: Chrome runs in bank-chrome. Base image
# pinned by digest (see ../DEPENDENCIES.json).
FROM node:24-trixie-slim@sha256:af02d57b57719b9657a45199a79264a9437940cd55b3c7b3fc99615654f124a0
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 NODE_ENV=production
WORKDIR /worker
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev && npm cache clean --force
COPY src ./src
CMD ["node", "src/main.ts"]
