#!/usr/bin/env bash
# Puts static jq and git where qare's own unit-test check (#548) finds them in
# the build it is handed. Run by the build job of .github/workflows/qare.yml,
# from the repository root, before the workspace is packed:
#
#   bash .qa/checks/static-tools.sh .qare-tools
#
# The command cell has no network and its image carries neither program, so a
# test that spawns one could not run there. The build job holds no secret and
# may reach the network, so the programs come with the build: each is pinned by
# the version in its name and the SHA-256 committed beside this script in
# static-tools.sha256, and nothing is built or installed until every download
# matches. jq is the jq project's own static release binary. git publishes no
# static binary, so its kernel.org source tarball is built static against musl,
# in an Alpine image pinned by digest, with RUNTIME_PREFIX so it finds its own
# helpers wherever the build is unpacked.
#
# <dest> gets bin/jq, bin/git, git's libexec/git-core and its templates. Each
# program must report its pinned version and be statically linked, or the
# script fails and the build job with it.
set -euo pipefail

dest=${1:?usage: static-tools.sh <dest>}
here=$(cd "$(dirname "$0")" && pwd)
lock="$here/static-tools.sha256"
# Digest of alpine:3.22, the image git is built in.
ALPINE=alpine@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f

[ "$(uname -s)-$(uname -m)" = Linux-x86_64 ] || { echo "static-tools: builds for linux x86_64, the runner the build job uses, not $(uname -s)-$(uname -m)" >&2; exit 1; }

# The versions are read from the pinned names, so the lock is the one place they are written.
jq_file=$(grep -Eo 'jq-[0-9][0-9.]*-linux-amd64' "$lock")
git_file=$(grep -Eo 'git-[0-9][0-9.]*[0-9]\.tar\.xz' "$lock")
jq_version=${jq_file#jq-}; jq_version=${jq_version%-linux-amd64}
git_version=${git_file#git-}; git_version=${git_version%.tar.xz}
[ -n "$jq_version" ] && [ -n "$git_version" ] || { echo "static-tools: $lock names no jq or no git" >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fetch() { curl -fsSL --retry 3 --proto '=https' --tlsv1.2 -o "$work/$1" "$2"; }
fetch "$jq_file" "https://github.com/jqlang/jq/releases/download/jq-$jq_version/jq-linux-amd64"
fetch "$git_file" "https://mirrors.edge.kernel.org/pub/software/scm/git/$git_file"
# --strict: a line of the lock that is not a hash and a name fails the check, never passes it.
(cd "$work" && grep -v '^#' "$lock" | sha256sum --check --strict -)

# Built as root in the container, handed back as the job's own user.
docker run --rm -v "$work:/build" -w /build -e GIT_FILE="$git_file" -e GIT_VERSION="$git_version" -e OWNER="$(id -u):$(id -g)" "$ALPINE" sh -euc '
  apk add --no-cache build-base linux-headers zlib-dev zlib-static >/dev/null
  tar -xJf "$GIT_FILE"
  make -C "git-$GIT_VERSION" -j"$(nproc)" prefix=/usr RUNTIME_PREFIX=YesPlease \
    NO_OPENSSL=1 NO_CURL=1 NO_EXPAT=1 NO_GETTEXT=1 NO_TCLTK=1 NO_PERL=1 NO_PYTHON=1 NO_RUST=1 NO_REGEX=NeedsStartEnd \
    INSTALL_SYMLINKS=1 SKIP_DASHED_BUILT_INS=1 CFLAGS=-O2 LDFLAGS=-static \
    DESTDIR=/build/git-root strip install >/dev/null
  # Everything, the unpacked source too, so the job can remove its scratch directory.
  chown -R "$OWNER" /build
'

rm -rf "$dest"
mkdir -p "$dest/bin"
cp -a "$work/git-root/usr/bin/." "$dest/bin/"
cp -a "$work/git-root/usr/libexec" "$dest/libexec"
mkdir -p "$dest/share"
cp -a "$work/git-root/usr/share/git-core" "$dest/share/git-core"
install -m 0755 "$work/$jq_file" "$dest/bin/jq"

for program in jq git; do
  if readelf -l "$dest/bin/$program" | grep -q 'Requesting program interpreter'; then
    echo "static-tools: $dest/bin/$program is dynamically linked, and the command cell carries no libraries for it" >&2
    exit 1
  fi
done
[ "$("$dest/bin/jq" --version)" = "jq-$jq_version" ] || { echo "static-tools: jq reports $("$dest/bin/jq" --version), not jq-$jq_version" >&2; exit 1; }
[ "$("$dest/bin/git" --version)" = "git version $git_version" ] || { echo "static-tools: git reports $("$dest/bin/git" --version), not git version $git_version" >&2; exit 1; }
echo "static-tools: jq $jq_version and git $git_version, static, in $dest"
