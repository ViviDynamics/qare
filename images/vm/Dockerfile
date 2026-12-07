# qare-vm (#539, ADR-0014): the guest the execute job will boot inside a
# GitHub-hosted runner, and the monitor that boots it. Not a container to
# run: an image FROM scratch that carries files, so it is tagged, resolved to
# a digest and pulled exactly like the rest of the family.
#
#   /vmlinux       the guest kernel, built here from a pinned longterm release
#   /kernel.config the configuration it was built with
#   /rootfs.img    the guest root filesystem, read-only ext4
#   /firecracker   the monitor, from a pinned Firecracker release
#   /jailer        Firecracker's jailer, from the same release
#   /qare-vm-run   the runner's side (#314): boots the guest for one run with
#                  no network and collects its evidence (run.sh here)
#   /VM.json       every version, and the SHA-256 of every file above
#
# Every download is checked against a SHA-256 committed here, so an upgrade
# is a reviewed change to a version and its checksum.
#
#   docker build -f images/vm/Dockerfile -t qare-vm images/vm

ARG DEBIAN=debian:trixie@sha256:3cda3ca472ce45507a5109c6a3907093e24d9ae67d55954c9a07a45665dafba2
ARG DEBIAN_SLIM=debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0

# The guest kernel: an upstream longterm release, its tarball checked, built
# from x86_64_defconfig with kvm_guest.config and kernel.fragment merged in.
FROM ${DEBIAN} AS kernel
ARG KERNEL_VERSION=6.18.67
ARG KERNEL_SHA256=5101aecb9198c8153f6915b5f5186333b8e5f01b7f19ae465f39c14dc3a0a54c
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bc bison build-essential ca-certificates curl flex libelf-dev libssl-dev xz-utils \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN curl -fsSL -o linux.tar.xz "https://cdn.kernel.org/pub/linux/kernel/v${KERNEL_VERSION%%.*}.x/linux-${KERNEL_VERSION}.tar.xz" \
 && echo "${KERNEL_SHA256}  linux.tar.xz" | sha256sum -c - \
 && tar -xJf linux.tar.xz && rm linux.tar.xz
COPY kernel.fragment check-kconfig.sh /build/
WORKDIR /build/linux-${KERNEL_VERSION}
RUN make -s x86_64_defconfig \
 && make -s kvm_guest.config \
 && scripts/kconfig/merge_config.sh -m .config /build/kernel.fragment > /dev/null \
 && make -s olddefconfig \
 && sh /build/check-kconfig.sh /build/kernel.fragment .config
RUN make -s -j"$(nproc)" vmlinux \
 && mkdir -p /out && cp vmlinux /out/vmlinux && cp .config /out/kernel.config

# The monitor: one Firecracker release, the tarball and both binaries checked.
FROM ${DEBIAN_SLIM} AS monitor
ARG FIRECRACKER_VERSION=v1.18.0
ARG FIRECRACKER_TGZ_SHA256=1ac8eec866dd5eea14efecf6323e22b23eea24054545338a5b34bc5bca6623cd
ARG FIRECRACKER_SHA256=b33f46cd6d88834cf6a4f8d184f08f219809c636236bffd286d233a60602a2ba
ARG JAILER_SHA256=ddadbaa15b5c942271a83b7040ca7259c8ccf92a9e08d44cce0b86fa407ba460
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN curl -fsSL -o fc.tgz "https://github.com/firecracker-microvm/firecracker/releases/download/${FIRECRACKER_VERSION}/firecracker-${FIRECRACKER_VERSION}-x86_64.tgz" \
 && echo "${FIRECRACKER_TGZ_SHA256}  fc.tgz" | sha256sum -c - \
 && tar -xzf fc.tgz \
 && mkdir -p /out \
 && cp "release-${FIRECRACKER_VERSION}-x86_64/firecracker-${FIRECRACKER_VERSION}-x86_64" /out/firecracker \
 && cp "release-${FIRECRACKER_VERSION}-x86_64/jailer-${FIRECRACKER_VERSION}-x86_64" /out/jailer \
 && printf '%s  /out/firecracker\n%s  /out/jailer\n' "${FIRECRACKER_SHA256}" "${JAILER_SHA256}" | sha256sum -c - \
 && chmod 0755 /out/firecracker /out/jailer

# The container engine for the guest: docker's static binaries and the two
# plugins a compose stack needs, each checked. `ctr`, a debugging client, is left out.
FROM ${DEBIAN_SLIM} AS engine
ARG DOCKER_VERSION=29.10.1
ARG DOCKER_SHA256=061642059fa7f2ed9b2f04a327a951cff4249585cf04b2661c2a6539197c9962
ARG COMPOSE_VERSION=v5.8.1
ARG COMPOSE_SHA256=cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359
ARG BUILDX_VERSION=v0.39.1
ARG BUILDX_SHA256=903090816da68f8bc1a2ff5346dd163a5adacfce4548d003c75df42cd47a9bf4
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /build
RUN curl -fsSL -o docker.tgz "https://download.docker.com/linux/static/stable/x86_64/docker-${DOCKER_VERSION}.tgz" \
 && curl -fsSL -o docker-compose "https://github.com/docker/compose/releases/download/${COMPOSE_VERSION}/docker-compose-linux-x86_64" \
 && curl -fsSL -o docker-buildx "https://github.com/docker/buildx/releases/download/${BUILDX_VERSION}/buildx-${BUILDX_VERSION}.linux-amd64" \
 && printf '%s  docker.tgz\n%s  docker-compose\n%s  docker-buildx\n' "${DOCKER_SHA256}" "${COMPOSE_SHA256}" "${BUILDX_SHA256}" | sha256sum -c - \
 && mkdir -p /out/bin /out/plugins \
 && tar -xzf docker.tgz --strip-components=1 -C /out/bin \
 && rm /out/bin/ctr \
 && install -m 0755 docker-compose docker-buildx /out/plugins/

# The guest's root filesystem: Debian slim, iptables from its own archive,
# the engine, and the agent that is PID 1. The root is mounted read-only, so
# everything the guest writes lives on tmpfs or on the scratch disk.
FROM ${DEBIAN_SLIM} AS rootfs
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates iproute2 iptables \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/* /usr/share/doc/* /usr/share/man/* /usr/share/locale/*
COPY --from=engine /out/bin/ /usr/local/bin/
COPY --from=engine /out/plugins/ /usr/local/lib/docker/cli-plugins/
COPY agent /sbin/qare-agent
RUN chmod 0755 /sbin/qare-agent \
 && mkdir -p /mnt/scratch /mnt/inputs /var/lib/docker /var/lib/containerd

# The files the image carries, and VM.json naming them.
FROM ${DEBIAN_SLIM} AS pack
ARG KERNEL_VERSION=6.18.67
ARG FIRECRACKER_VERSION=v1.18.0
ARG DOCKER_VERSION=29.10.1
ARG COMPOSE_VERSION=v5.8.1
ARG BUILDX_VERSION=v0.39.1
ARG QARE_VERSION=0.0.0-dev
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends e2fsprogs jq \
 && rm -rf /var/lib/apt/lists/*
COPY --from=rootfs / /rootfs/
# A build bind-mounts these three over the stage it runs, so they are set
# here, in the copy: the guest's resolver file lives on its /run tmpfs, and
# its hosts file names localhost, which a run on the guest's own network
# (#314) reaches its app at.
RUN rm -f /rootfs/etc/resolv.conf /rootfs/etc/hostname /rootfs/etc/hosts \
 && ln -s /run/resolv.conf /rootfs/etc/resolv.conf \
 && echo qare-vm > /rootfs/etc/hostname \
 && printf '127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n127.0.1.1\tqare-vm\n' > /rootfs/etc/hosts
COPY --from=kernel /out/ /out/
COPY --from=monitor /out/ /out/
COPY --chmod=0755 run.sh /out/qare-vm-run
# Sized to what it holds and a little more: the root is never written.
RUN size=$(( $(du -sm /rootfs | cut -f1) * 110 / 100 + 32 )) \
 && mkfs.ext4 -q -F -L qare-vm -O ^has_journal -E root_owner=0:0 -d /rootfs /out/rootfs.img "${size}M" \
 && cd /out \
 && jq -n \
      --arg qare "$QARE_VERSION" --arg kernel "$KERNEL_VERSION" --arg firecracker "$FIRECRACKER_VERSION" \
      --arg docker "$DOCKER_VERSION" --arg compose "$COMPOSE_VERSION" --arg buildx "$BUILDX_VERSION" \
      --arg debian "$(cat /rootfs/etc/debian_version)" \
      --arg iptables "$(chroot /rootfs dpkg-query -W -f '${Version}' iptables)" \
      --argjson files "$(for f in vmlinux kernel.config rootfs.img firecracker jailer qare-vm-run; do sha256sum "$f"; done | jq -R 'split("  ") | {(.[1]): .[0]}' | jq -s add)" \
      '{schemaVersion: "1", qare: $qare, arch: "x86_64", versions: {kernel: $kernel, firecracker: $firecracker, docker: $docker, compose: $compose, buildx: $buildx, debian: $debian, iptables: $iptables}, files: $files}' > VM.json \
 && cat VM.json

FROM scratch
COPY --from=pack /out/ /
LABEL org.opencontainers.image.title="qare-vm" \
      org.opencontainers.image.description="The guest kernel, root filesystem and Firecracker monitor qare's execute job boots (ADR-0014)" \
      org.opencontainers.image.source="https://github.com/ViviDynamics/qare"
