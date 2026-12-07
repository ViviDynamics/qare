# An app whose image build fetches from the internet (#314, phase 3). Inside
# the VM, which has no network interface until the network boundary of
# phase 4, the RUN step reaches nothing, so the build fails and the run
# names it. The base image is pinned by tag and digest, so getting as far as
# the RUN step also shows that an image pinned by digest is handed in whole.
FROM busybox:1.36@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
RUN wget -q -T 5 -O /fetched.html http://example.com/
COPY site /site
CMD ["httpd", "-f", "-p", "3000", "-h", "/site"]
