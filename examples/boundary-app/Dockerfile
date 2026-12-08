# The app the boundary example boots: a page behind an HTTP server. What it
# exists for is its suite, probe.mjs (#314, phase 4).
FROM busybox:1.36
COPY site /site
CMD ["httpd", "-f", "-p", "3000", "-h", "/site"]
