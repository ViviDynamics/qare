FROM node:22-alpine
WORKDIR /srv
COPY --chown=node:node app.mjs catcher.mjs server.mjs ./
USER node
CMD ["node", "server.mjs"]
