#!/usr/bin/env bash
set -euo pipefail

config_file="${1:-manifests/traefik-config/configmap-security-txt.yaml}"
nginx_file="${2:-manifests/traefik-config/configmap-security-txt-nginx.yaml}"

if [[ ! -f "$config_file" ]]; then
  echo "security.txt config file not found: $config_file" >&2
  exit 1
fi

if [[ ! -f "$nginx_file" ]]; then
  echo "security.txt nginx config file not found: $nginx_file" >&2
  exit 1
fi

workdir="$(mktemp -d)"
trap 'rm -rf "$workdir"' EXIT

extract_block() {
  local block_name="$1"

  awk -v block_name="$block_name" '
    $0 == "  " block_name ": |" { in_block = 1; next }
    in_block && $0 ~ /^  [^ ]/ { exit }
    in_block {
      if ($0 == "") {
        print ""
        next
      }
      if (substr($0, 1, 4) != "    ") {
        print "invalid indentation in block " block_name > "/dev/stderr"
        exit 2
      }
      print substr($0, 5)
    }
  ' "$config_file"
}

pgp_key="$workdir/pgp-key.txt"
gnupg_home="$workdir/gnupg"

extract_block "pgp-key.txt" > "$pgp_key"
[[ -s "$pgp_key" ]] || { echo "pgp-key.txt block is empty" >&2; exit 1; }

grep -q '^-----BEGIN PGP PUBLIC KEY BLOCK-----$' "$pgp_key" || {
  echo "pgp-key.txt does not contain an armored public key" >&2
  exit 1
}

mkdir -p "$gnupg_home"
chmod 700 "$gnupg_home"
GNUPGHOME="$gnupg_home" gpg --batch --import "$pgp_key" >/dev/null 2>&1

mapfile -t blocks < <(awk '/^  [a-z0-9.-]+\.security\.txt: \|$/ { sub(/^  /, ""); sub(/: \|$/, ""); print }' "$config_file")

if [[ "${#blocks[@]}" -eq 0 ]]; then
  echo "no per-host *.security.txt blocks found in $config_file" >&2
  exit 1
fi

mapfile -t nginx_mapped < <(awk '/^      [a-z0-9.-]+ "[a-z0-9.-]+\.security\.txt";$/ { gsub(/[";]/, "", $2); print $2 }' "$nginx_file" | sort)
mapfile -t sorted_blocks < <(printf '%s\n' "${blocks[@]}" | sort)

if [[ "$(printf '%s\n' "${sorted_blocks[@]}")" != "$(printf '%s\n' "${nginx_mapped[@]}")" ]]; then
  echo "mismatch between security.txt ConfigMap keys and nginx host map" >&2
  diff -u <(printf '%s\n' "${sorted_blocks[@]}") <(printf '%s\n' "${nginx_mapped[@]}") >&2 || true
  exit 1
fi

now_epoch="$(date -u +%s)"
min_days_left=999999

for block in "${blocks[@]}"; do
  host="${block%.security.txt}"
  security_txt="$workdir/${block}"
  plain_txt="$workdir/${host}.plain.txt"

  extract_block "$block" > "$security_txt"
  [[ -s "$security_txt" ]] || { echo "$block is empty" >&2; exit 1; }

  grep -q '^-----BEGIN PGP SIGNED MESSAGE-----$' "$security_txt" || {
    echo "$block is not a clearsigned message" >&2
    exit 1
  }

  GNUPGHOME="$gnupg_home" gpg --batch --verify "$security_txt" >/dev/null 2>&1 || {
    echo "PGP signature verification failed for $block" >&2
    exit 1
  }
  GNUPGHOME="$gnupg_home" gpg --batch --decrypt "$security_txt" > "$plain_txt" 2>/dev/null

  grep -q '^Contact: ' "$plain_txt" || { echo "$block: missing Contact field" >&2; exit 1; }
  grep -q '^Expires: ' "$plain_txt" || { echo "$block: missing Expires field" >&2; exit 1; }

  # RFC 9116 says a security.txt past its Expires is invalid, and nothing renews
  # these files - the date is written by hand into the ConfigMap. Fail the build
  # with enough notice to renew and re-sign before expiry.
  expires_raw="$(grep -m1 '^Expires: ' "$plain_txt" | cut -d' ' -f2-)"
  if ! expires_epoch="$(date -u -d "$expires_raw" +%s 2>/dev/null)"; then
    echo "$block: Expires is not a date this system can parse: $expires_raw" >&2
    exit 1
  fi
  days_left=$(( (expires_epoch - now_epoch) / 86400 ))

  if [ "$days_left" -le 0 ]; then
    echo "$block: expired ${days_left#-} day(s) ago ($expires_raw); RFC 9116 makes it invalid" >&2
    exit 1
  fi
  if [ "$days_left" -lt "${SECURITY_TXT_MIN_DAYS:-30}" ]; then
    echo "$block: expires in ${days_left} day(s) ($expires_raw) - renew and re-sign it" >&2
    exit 1
  fi
  if [ "$days_left" -lt "$min_days_left" ]; then
    min_days_left="$days_left"
  fi

  grep -q '^Encryption: https://.*' "$plain_txt" || { echo "$block: missing valid Encryption field" >&2; exit 1; }

  expected_canonical="Canonical: https://${host}/.well-known/security.txt"
  canonical_count="$(grep -c '^Canonical: ' "$plain_txt" || true)"
  if [[ "$canonical_count" -ne 1 ]]; then
    echo "$block: expected exactly 1 Canonical field, found $canonical_count" >&2
    exit 1
  fi
  actual_canonical="$(grep -m1 '^Canonical: ' "$plain_txt")"
  if [[ "$actual_canonical" != "$expected_canonical" ]]; then
    echo "$block: expected '$expected_canonical', got '$actual_canonical'" >&2
    exit 1
  fi
done

echo "validated ${#blocks[@]} per-host security.txt files (earliest expiry in ${min_days_left} day(s))"
echo "security.txt signature and required fields are valid"
