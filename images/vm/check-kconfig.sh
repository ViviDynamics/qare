#!/bin/sh
# Hold a built kernel configuration to the fragment it was merged from
# (#539): every option the fragment sets must be set the same way in the
# result, so a line olddefconfig silently dropped (a dependency not met, an
# option renamed upstream) fails the build instead of shipping a guest that
# lacks it.
#
#   check-kconfig.sh <fragment> <.config>
set -eu
fragment="$1"
config="$2"
missing=0
while IFS= read -r line; do
  case "$line" in
    CONFIG_*=*)
      grep -qxF "$line" "$config" || { echo "kernel config: $line did not take (got: $(grep -E "^(# )?${line%%=*}[= ]" "$config" || echo unset))" >&2; missing=1; }
      ;;
    "# CONFIG_"*" is not set")
      name="${line#\# }"; name="${name%% *}"
      if grep -qE "^${name}=" "$config"; then
        echo "kernel config: $name must not be set (got: $(grep -E "^${name}=" "$config"))" >&2; missing=1
      fi
      ;;
  esac
done < "$fragment"
exit "$missing"
