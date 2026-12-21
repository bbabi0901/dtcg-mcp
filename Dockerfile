FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci && npx tsc && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY examples ./examples
# Serves the bundled example tokens. Mount your own and override, e.g.
#   docker run -i -v "$PWD/tokens:/tokens" dtcg-mcp --tokens /tokens
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["--tokens", "examples/tokens/ds.resolver.json", "--rules", "examples/rules"]
