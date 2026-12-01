# The app and its stub identity provider (#454), built from the tree: two
# files of node and nothing to install. The compose file says which runs.
FROM node:22-alpine
WORKDIR /srv
COPY app.mjs idp.mjs ./
USER node
CMD ["node", "app.mjs"]
