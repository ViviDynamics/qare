# The core image (#88): the smallest thing that runs QARE at all. The CLI,
# the ledger, the judge, the command and mail checks, the exploration tool
# servers qare ships, and a pinned nare. No client driver: the flavours build
# FROM this and add one driver family each, so nothing is installed twice.
#
# The stable paths, the entry point and the user are the image extension
# contract (docs/images.md): /opt/qare/bin on PATH, the qare user at uid and
# gid 1000, and the writable paths /opt/qare/cache and /work.
#
# The base is python 3.12 because the pinned nare requires it, with node 22
# beside it: Python is digest-pinned; node stays on its declared major. The build is
# two stages: the workspace compiles in the builder with its full dev tree,
# and the runtime stage receives only the compiled output and the production
# dependencies — no typescript, no eslint, no test runners, no npm, no pnpm.
# A layer never deletes what an earlier layer wrote, so every byte the
# runtime stage keeps has to be written there only once, which is why the
# workspace lands as a single COPY that is already owned by the qare user.
FROM python:3.12-slim-bookworm@sha256:34386ef0cb081344d7ec1c103ba398e6e9f64e9ab3a1509accc92a4e24a07258 AS builder

ARG NODE_MAJOR=22

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl gnupg binutils \
 && mkdir -p /etc/apt/keyrings \
 && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends nodejs \
 && strip --strip-unneeded /usr/bin/node \
 && rm -rf /var/lib/apt/lists*

# QARE itself: the workspace is copied unbuilt and built here, so the image
# never ships a stale dist and every architecture compiles its own native
# code during a multi-architecture build. After the build node_modules is
# pruned to production. The runtime needs the compiled JavaScript and package
# manifests. Type declarations and maps to the discarded sources stay out.
WORKDIR /opt/qare/lib
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages ./packages
RUN corepack enable \
 && pnpm install --frozen-lockfile \
 && pnpm build \
 && pnpm install --frozen-lockfile --prod \
 && pnpm prune --prod \
 && find packages/*/dist -type f \( -name '*.d.ts' -o -name '*.js.map' \) -delete \
 && rm -rf packages/*/src packages/*/test packages/*/fixtures packages/*/tsconfig.json

# The runtime stage. The image runs on the builder's node, copied over as a
# bare binary: the slim base already carries the runtime libraries node
# needs, so no package toolchain is installed into the final image at all.
FROM python:3.12-slim-bookworm@sha256:34386ef0cb081344d7ec1c103ba398e6e9f64e9ab3a1509accc92a4e24a07258

ARG NARE_WHEEL=https://github.com/ViviDynamics/nare/releases/download/2026.12.14/nare-2026.12.14-py3-none-any.whl
ARG NARE_SHA256=73847f38b84232af1f9ec8eec353922fb6e138faf1ca061b36bab90636c59d84
ARG IMAGE_NAME=qare-core

LABEL org.opencontainers.image.title=$IMAGE_NAME \
      org.opencontainers.image.description="QARE core: the smallest image that runs QARE at all" \
      org.opencontainers.image.source=https://github.com/ViviDynamics/qare

COPY --from=builder /usr/bin/node /usr/bin/node

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists*

# The contract's qare user, before anything of QARE's lands, so every copy
# that follows can arrive owned by it.
RUN groupadd --gid 1000 qare \
 && useradd --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin qare \
 && mkdir -p /opt/qare/bin /opt/qare/cache /opt/qare/drivers /opt/qare/tools /work \
 && chown qare:qare /opt/qare/cache /opt/qare/drivers /opt/qare/tools /work

COPY --from=builder --chown=qare:qare /opt/qare/lib /opt/qare/lib

# pip and its vendored certifi from verified wheels first: the base image's pip
# still trusts the distrusted emSign CAs (#345).
RUN python3 -m pip install --no-cache-dir --no-deps --no-compile --break-system-packages \
    "pip @ https://files.pythonhosted.org/packages/3f/06/3e4420302363fbb71be3c7f35ce042f54bfca330e3e66b3a2e3c4cca579f/pip-26.2.2-py3-none-any.whl#sha256=fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70" \
    "certifi @ https://files.pythonhosted.org/packages/c4/51/29046e48f693c54e5b7412216d447a1d8362c9653148d98c02cdf65fa733/certifi-2026.10.19-py3-none-any.whl#sha256=42d35340cc5b9ba78e818ddbff0c5b1c2b779de448a340fd1b989f5fa8670e1b"

# The hash-verified nare: the same wheel the pipeline's plan and judge steps pin, so
# a container run and a host run speak one nare contract. Bytecode is not
# precompiled: the first run in a container writes its own cache.
RUN wheel="$(basename "${NARE_WHEEL%%\?*}")" \
 && mkdir -p /tmp/qare-nare \
 && python3 -c 'import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])' "$NARE_WHEEL" "/tmp/qare-nare/$wheel" \
 && printf '%s  %s\n' "$NARE_SHA256" "/tmp/qare-nare/$wheel" | sha256sum --check --strict - \
 && python3 -m pip install --no-compile --no-cache-dir --break-system-packages "/tmp/qare-nare/$wheel" \
 && rm -rf /tmp/qare-nare

# The image's own record: what a run reads into its evidence. Every version
# the image ships is pinned and named here, so evidence names the versions
# that produced it.
WORKDIR /opt/qare/lib
COPY images/core/image-info.mjs images/core/image-info.mjs
RUN mkdir -p /opt/qare/config \
 && node images/core/image-info.mjs "$IMAGE_NAME" > /opt/qare/config/IMAGE.json

COPY images/core/entry.sh /opt/qare/bin/qare
RUN chmod 755 /opt/qare/bin/qare

ENV PATH=/opt/qare/bin:/usr/local/bin:/usr/bin:/bin
ENV QARE_CONTAINER=1
ENV QARE_FLAVOUR=core

USER qare
WORKDIR /work
