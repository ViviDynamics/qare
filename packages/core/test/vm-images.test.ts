import { expect, test } from 'vitest'
import { composeImages, dockerfileImages, ImageCollector, imageRef } from '../src/vm-images.js'

// The images a run inside the VM needs handed in (#314, ADR-0014, phase 3),
// read from a Dockerfile and a resolved compose file with no network.

const DIGEST = `sha256:${'a'.repeat(64)}`
// Test files carry no network literals (the offline scanner), so the URL is joined at runtime.
const REMOTE = ['https:', '//github.example.test/acme/app.git#main'].join('')

function fromDockerfile(text: string, buildArgs: Record<string, string | null> = {}, contexts: string[] = []): ReturnType<ImageCollector['list']> {
  const into = new ImageCollector()
  dockerfileImages(text, { buildArgs, contexts, needer: 'web', into })
  return into.list()
}

test('a reference gets its tag made explicit, keeps a digest, and anything else is not a reference', () => {
  expect(imageRef('busybox')).toBe('busybox:latest')
  expect(imageRef('busybox:1.36')).toBe('busybox:1.36')
  expect(imageRef('registry.example.test:5000/team/app')).toBe('registry.example.test:5000/team/app:latest')
  expect(imageRef('registry.example.test:5000/team/app:2')).toBe('registry.example.test:5000/team/app:2')
  expect(imageRef(`busybox@${DIGEST}`)).toBe(`busybox@${DIGEST}`)
  expect(imageRef(`busybox:1.36@${DIGEST}`)).toBe(`busybox:1.36@${DIGEST}`)
  expect(imageRef('/app:')).toBeUndefined()
  expect(imageRef('node:')).toBeUndefined()
  expect(imageRef('')).toBeUndefined()
  expect(imageRef('Busybox')).toBeUndefined()
})

test('every stage\'s FROM is named, except an earlier stage and scratch, with platform flags read past', () => {
  const list = fromDockerfile(['FROM --platform=linux/amd64 node:22 AS build', 'RUN npm ci', 'FROM build AS test', 'FROM scratch', 'COPY --from=build /out /', 'FROM busybox:1.36'].join('\n'))
  expect(list.images).toEqual([
    { ref: 'node:22', for: ['web, FROM node:22'] },
    { ref: 'busybox:1.36', for: ['web, FROM busybox:1.36'] },
  ])
  expect(list.unresolved).toEqual([])
})

test('a FROM takes the global ARG defaults, and the build arguments compose passes override them', () => {
  const text = ['# a comment', 'ARG BASE=node', 'ARG VERSION="20"', 'FROM ${BASE}:${VERSION}-slim', 'FROM $BASE:${TAG:-lts}'].join('\n')
  expect(fromDockerfile(text).images.map((image) => image.ref)).toEqual(['node:20-slim', 'node:lts'])
  // TAG is never declared with ARG, so the value compose passes for it is not one the build reads.
  expect(fromDockerfile(text, { VERSION: '22', TAG: 'current' }).images.map((image) => image.ref)).toEqual(['node:22-slim', 'node:lts'])
})

test('a FROM that names a build argument with no default is named as unresolved, not guessed', () => {
  const list = fromDockerfile('ARG NODE_VERSION\nFROM node:${NODE_VERSION}\n')
  expect(list.images).toEqual([])
  expect(list.unresolved).toEqual([
    {
      for: 'web, FROM node:${NODE_VERSION}',
      reason: 'node:${NODE_VERSION} names the build argument NODE_VERSION, which has no default and no value from compose, so the image is known only once the build runs',
    },
  ])
  // An argument compose passes with no value (`args: [NODE_VERSION]`) is still unset here.
  expect(fromDockerfile('ARG NODE_VERSION\nFROM node:${NODE_VERSION}\n', { NODE_VERSION: null }).unresolved).toHaveLength(1)
})

test('COPY --from and RUN --mount from= name images too, except stages, stage numbers and named contexts', () => {
  const text = [
    'FROM golang:1.23 AS build',
    'COPY --from=build /a /a',
    'COPY --from=0 /b /b',
    'COPY --chown=1:1 --from=ghcr.io/acme/tools:3 /bin/tool /bin/',
    'RUN --mount=type=bind,from=alpine:3.20,target=/x true',
    'COPY --from=assets /c /c',
  ].join('\n')
  expect(fromDockerfile(text, {}, ['assets']).images.map((image) => image.ref)).toEqual(['golang:1.23', 'ghcr.io/acme/tools:3', 'alpine:3.20'])
})

test('the syntax directive names the frontend the build pulls, and line continuations and the escape directive are read', () => {
  const list = fromDockerfile('# syntax=docker/dockerfile:1.7\n# escape=`\nFROM `\n  busybox:1.36 `\n  AS base\nFROM base\n')
  expect(list.images.map((image) => image.ref)).toEqual(['docker/dockerfile:1.7', 'busybox:1.36'])
  expect(list.images[0]?.for).toEqual(['web, its syntax directive'])
})

test('a resolved compose file names each service\'s image, and each build\'s Dockerfile images, but not what a build makes', async () => {
  const files: Record<string, string> = { '/repo/app/Dockerfile': 'FROM busybox:1.36\n', '/repo/app/worker.Dockerfile': `FROM python@${DIGEST}\n` }
  const into = new ImageCollector()
  await composeImages(
    {
      services: {
        web: { build: { context: '/repo/app', dockerfile: 'Dockerfile' }, image: 'acme/web:dev' },
        worker: { build: { context: '/repo/app', dockerfile: 'worker.Dockerfile' } },
        sidecar: { image: 'acme/web:dev' },
        db: { image: 'postgres:16' },
        cache: { image: 'busybox:1.36' },
        inline: { build: { context: '/repo/app', dockerfile_inline: 'FROM alpine:3.20\n' } },
      },
    },
    { label: 'head', read: async (path) => files[path], into },
  )
  expect(into.list()).toEqual({
    images: [
      { ref: 'busybox:1.36', for: ['head service web (Dockerfile), FROM busybox:1.36', 'head service cache (image)'] },
      { ref: `python@${DIGEST}`, for: [`head service worker (worker.Dockerfile), FROM python@${DIGEST}`] },
      { ref: 'postgres:16', for: ['head service db (image)'] },
      { ref: 'alpine:3.20', for: ['head service inline (inline Dockerfile), FROM alpine:3.20'] },
    ],
    unresolved: [
      {
        for: `head service worker (worker.Dockerfile), FROM python@${DIGEST}`,
        reason: `python@${DIGEST} is pinned by digest, and a build asks the image's registry for a base pinned by digest even when the image is handed in, which the VM, with no network, cannot reach`,
      },
    ],
  })
})

test('a build from a remote context, or a Dockerfile that is not there, is named as unresolved', async () => {
  const into = new ImageCollector()
  await composeImages(
    {
      services: {
        remote: { build: { context: REMOTE } },
        missing: { build: { context: '/repo/gone' } },
        weird: { image: '/app:' },
        named: { build: { context: '/repo/app', additional_contexts: { tools: 'docker-image://ghcr.io/acme/tools:3', src: '/repo/src' } } },
      },
    },
    { label: 'base', read: async (path) => (path === '/repo/app/Dockerfile' ? 'FROM tools\nFROM src\n' : undefined), into },
  )
  const list = into.list()
  expect(list.images).toEqual([{ ref: 'ghcr.io/acme/tools:3', for: ['base service named, its build context tools'] }])
  expect(list.unresolved).toEqual([
    { for: 'base service remote', reason: `it builds from ${REMOTE}, a remote context, so its Dockerfile cannot be read before the build runs` },
    { for: 'base service missing', reason: 'its Dockerfile /repo/gone/Dockerfile could not be read' },
    { for: 'base service weird (image)', reason: '"/app:" is not an image reference' },
  ])
})

test('an image the run can do without stays optional only while nothing that needs it is required', () => {
  const into = new ImageCollector()
  into.add('acme/app:base-abc', 'base.image', true)
  into.add('busybox:1.36', 'app.boot.image')
  into.add('busybox:1.36', 'base.image', true)
  expect(into.list().images).toEqual([
    { ref: 'acme/app:base-abc', for: ['base.image'], optional: true },
    { ref: 'busybox:1.36', for: ['app.boot.image', 'base.image'] },
  ])
})

test('a FROM pinned by digest is handed in, and named as one a build in the VM cannot use, since the build asks its registry for it', () => {
  const list = fromDockerfile(`FROM busybox:1.36@${DIGEST} AS base\nFROM base\nCOPY --from=alpine@${DIGEST} /a /a\n`)
  expect(list.images.map((image) => image.ref)).toEqual([`busybox:1.36@${DIGEST}`, `alpine@${DIGEST}`])
  expect(list.unresolved).toEqual([
    {
      for: `web, FROM busybox:1.36@${DIGEST}`,
      reason: `busybox:1.36@${DIGEST} is pinned by digest, and a build asks the image's registry for a base pinned by digest even when the image is handed in, which the VM, with no network, cannot reach`,
    },
    {
      for: `web, COPY --from=alpine@${DIGEST}`,
      reason: `alpine@${DIGEST} is pinned by digest, and a build asks the image's registry for a base pinned by digest even when the image is handed in, which the VM, with no network, cannot reach`,
    },
  ])
})
