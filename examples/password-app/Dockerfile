# The password sign-in example (#488): one file of node and nothing to install.
FROM node:22-alpine
WORKDIR /srv
COPY app.mjs ./
USER node
CMD ["node", "app.mjs"]
