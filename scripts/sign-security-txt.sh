#!/usr/bin/env bash
# Regenerates manifests/traefik-config/configmap-security-txt.yaml with one
# clearsigned security.txt entry for each host in security-txt-nginx.conf,
# plus the matching armored public key in pgp-key.txt.
#
# Run this on a host that holds the dedicated security.txt signing-only key
# (ed25519 [SC], no [E] subkey). Keep the Proton Mail encryption key offline;
# Encryption: continues to point at Proton Mail's WKD/PKS lookup.
#
# Usage:
#   scripts/sign-security-txt.sh [GPG_KEY_ID]
#
# Environment overrides:
#   SECURITY_TXT_GPG_KEY     GPG key fingerprint or ID (default: A80F9F6F5E691C9606B305CD54E098CFFEF05D3A)
#   SECURITY_TXT_CONTACT     Contact address (default: mailto:security@yornik.nl)
#   SECURITY_TXT_ENCRYPTION  Encryption key URL (default: https://api.protonmail.ch/pks/lookup?op=get&search=security@yornik.nl)
#   SECURITY_TXT_EXPIRES     RFC 9116 expiry timestamp (default: 2027-10-12T00:00:00.000Z)
#   SECURITY_TXT_LANGUAGES   Preferred-Languages value (default: en, nl)
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
nginx_file="${repo_root}/manifests/traefik-config/security-txt-nginx.conf"
config_file="${repo_root}/manifests/traefik-config/configmap-security-txt.yaml"

key_id="${1:-${SECURITY_TXT_GPG_KEY:-A80F9F6F5E691C9606B305CD54E098CFFEF05D3A}}"
contact="${SECURITY_TXT_CONTACT:-mailto:security@yornik.nl}"
encryption="${SECURITY_TXT_ENCRYPTION:-https://api.protonmail.ch/pks/lookup?op=get&search=security@yornik.nl}"
expires="${SECURITY_TXT_EXPIRES:-2027-10-12T00:00:00.000Z}"
languages="${SECURITY_TXT_LANGUAGES:-en, nl}"

if [[ ! -f "$nginx_file" ]]; then
  echo "nginx host map not found: $nginx_file" >&2
  exit 1
fi

if ! gpg --list-secret-keys "$key_id" >/dev/null 2>&1; then
  echo "GPG secret key not found in local keyring: $key_id" >&2
  echo "Import the v4 ed25519 private key first: gpg --import privatekey.security@yornik.nl.asc" >&2
  exit 1
fi

hosts=()
while IFS= read -r host; do
  [[ -n "$host" ]] && hosts+=("$host")
done < <(awk '/^  [a-z0-9.-]+ "[a-z0-9.-]+\.security\.txt";$/ { print $1 }' "$nginx_file" | sort)

if [[ "${#hosts[@]}" -eq 0 ]]; then
  echo "no hosts found in $nginx_file" >&2
  exit 1
fi

tmp_file="$(mktemp)"
trap 'rm -f "$tmp_file"' EXIT

cat > "$tmp_file" <<'HEADER'
# Each public host serves its own clearsigned security.txt file.
# Splitting by host keeps one domain from listing every other domain
# in the cluster. nginx selects the file from the Host header using
# security-txt-nginx.conf.
apiVersion: v1
kind: ConfigMap
metadata:
  name: security-txt
  namespace: traefik
data:
HEADER

for host in "${hosts[@]}"; do
  plain="$(printf 'Contact: %s\nEncryption: %s\nExpires: %s\nPreferred-Languages: %s\nCanonical: https://%s/.well-known/security.txt\n' \
    "$contact" "$encryption" "$expires" "$languages" "$host")"
  signed="$(printf '%s\n' "$plain" | gpg --batch --clearsign --local-user "$key_id")"

  printf '  %s.security.txt: |\n' "$host" >> "$tmp_file"
  while IFS= read -r line; do
    if [[ -z "$line" ]]; then
      printf '\n' >> "$tmp_file"
    else
      printf '    %s\n' "$line" >> "$tmp_file"
    fi
  done <<< "$signed"
  printf '\n' >> "$tmp_file"
done

pub_key="$(gpg --armor --export "$key_id")"
if [[ -z "$pub_key" ]]; then
  echo "failed to export public key for $key_id" >&2
  exit 1
fi

printf '  pgp-key.txt: |\n' >> "$tmp_file"
while IFS= read -r line; do
  if [[ -z "$line" ]]; then
    printf '\n' >> "$tmp_file"
  else
    printf '    %s\n' "$line" >> "$tmp_file"
  fi
done <<< "$pub_key"

mv "$tmp_file" "$config_file"
trap - EXIT

echo "Wrote ${#hosts[@]} signed security.txt entries to $config_file using key $key_id"
if date -u -d "2027-01-01" >/dev/null 2>&1; then
  "${repo_root}/.github/scripts/validate-security-txt.sh" "$config_file" "$nginx_file" "${repo_root}/manifests"
else
  echo "GNU date not available locally; skipping validate-security-txt.sh (CI will validate on push)."
fi
