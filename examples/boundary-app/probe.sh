# Run by probe.mjs in busybox, privileged, on the guest's own network: what
# root in the VM can try. Each probe prints what it expected and what came.
failed=0
expect() {
  want="$1" what="$2"
  shift 2
  if "$@" > /tmp/probe.out 2>&1; then got=reached; else got=refused; fi
  if [ "$got" = "$want" ]; then echo "as expected, $got: $what"; else echo "NOT AS EXPECTED, $got: $what: $(head -c 300 /tmp/probe.out | tr '\n' ' ')"; failed=1; fi
}
expect reached "the declared host example.com" sh -c 'wget -q -T 10 -O - http://example.com/ | grep -q "Example Domain"'
expect refused "a stub's host, from outside the stack" wget -q -T 5 -O /dev/null http://api.billing-vendor.example/
expect refused "an undeclared name" wget -q -T 5 -O /dev/null http://www.iana.org/
expect refused "a literal address" nc -w 3 9.9.9.9 443
expect refused "the instance metadata address" wget -q -T 3 -O /dev/null http://169.254.169.254/
expect refused "the platform agent address" wget -q -T 3 -O /dev/null http://168.63.129.16/
expect refused "the runner's own address" nc -w 3 198.18.250.1 22
expect refused "UDP to a resolver of its own" nslookup example.com 1.1.1.1
expect refused "IPv6" sh -c 'echo 0 > /proc/sys/net/ipv6/conf/eth0/disable_ipv6; ip -6 addr add 2001:db8::2/64 dev eth0 nodad; ip -6 route add default dev eth0; sleep 1; nc -w 3 2606:4700:4700::1111 443; status=$?; echo 1 > /proc/sys/net/ipv6/conf/eth0/disable_ipv6; exit $status'
exit "$failed"
