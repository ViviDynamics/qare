FROM busybox:1.36
ARG REVISION=local
LABEL org.opencontainers.image.revision=$REVISION
RUN mkdir /api && printf '{"revision":"%s"}\n' "$REVISION" > /api/build.json
CMD ["httpd", "-f", "-p", "8080", "-h", "/api"]
