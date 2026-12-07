# An app whose image build fetches from the internet (#314, phase 3). Inside
# the VM, which has no network interface until the network boundary of
# phase 4, the RUN step reaches nothing, so the build fails and the run
# names it.
FROM busybox:1.36
RUN wget -q -T 5 -O /fetched.html http://example.com/
COPY site /site
CMD ["httpd", "-f", "-p", "3000", "-h", "/site"]
