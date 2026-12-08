# An app whose image build fetches from a host its profile does not declare
# (#314). Inside the VM the runner's resolver refuses the lookup, so the RUN
# step reaches nothing, the build fails, and the run is refused, naming the
# host.
FROM busybox:1.36
RUN wget -q -T 5 -O /fetched.html http://example.com/
COPY site /site
CMD ["httpd", "-f", "-p", "3000", "-h", "/site"]
