# An app whose image build fetches from a host its profile declares, on a
# base pinned by digest (#314, phase 4). Inside the VM the fetch leaves
# through the runner's boundary, which holds it to outbound.hosts, and the
# pinned base is read from the images the runner handed in, since a build
# asks a registry for a base pinned by digest and the VM reaches none.
FROM busybox:1.36@sha256:73aaf090f3d85aa34ee199857f03fa3a95c8ede2ffd4cc2cdb5b94e566b11662
RUN wget -q -T 10 -O /fetched.html http://example.com/ && grep -q "Example Domain" /fetched.html
COPY site /site
CMD ["httpd", "-f", "-p", "3000", "-h", "/site"]
