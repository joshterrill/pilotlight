#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
  echo "usage: gen-certs.sh <output-dir> <gpu-private-ip> [validity-days]" >&2
  exit 64
}

[ "$#" -ge 2 ] || usage
out=$1
gpu_ip=$2
days=${3:-825}

if ! printf '%s' "$gpu_ip" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}$'; then
  echo "error: gpu-private-ip must be an IPv4 address, got '$gpu_ip'" >&2
  exit 64
fi
if ! printf '%s' "$days" | grep -Eq '^[0-9]{1,5}$' || [ "$days" -lt 1 ]; then
  echo "error: validity-days must be a positive integer" >&2
  exit 64
fi
command -v openssl >/dev/null 2>&1 || { echo "error: openssl is required" >&2; exit 69; }

umask 077
mkdir -p "$out"
if [ -e "$out/ca.key" ]; then
  echo "error: $out/ca.key already exists; refusing to overwrite an existing CA (rotate into a new directory)" >&2
  exit 73
fi

# named_curve matters: LibreSSL (macOS) otherwise writes explicit curve parameters, which OpenSSL 3 rejects in TLS.
new_key() {
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -out "$1" 2>/dev/null
}

cat >"$out/ca.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no
[dn]
CN = ai-research-lab private CA
[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
CNF
new_key "$out/ca.key"
openssl req -x509 -new -key "$out/ca.key" -sha256 -days "$days" -config "$out/ca.cnf" -out "$out/ca.crt"

# leaf <file-stem> <common-name> <extended-key-usage> <subjectAltName or empty>
leaf() {
  new_key "$out/$1.key"
  openssl req -new -key "$out/$1.key" -subj "/CN=$2" -out "$out/$1.csr"
  {
    echo "basicConstraints = critical, CA:FALSE"
    echo "keyUsage = critical, digitalSignature"
    echo "extendedKeyUsage = $3"
    if [ -n "$4" ]; then echo "subjectAltName = $4"; fi
  } >"$out/$1.ext"
  openssl x509 -req -in "$out/$1.csr" -CA "$out/ca.crt" -CAkey "$out/ca.key" -CAcreateserial \
    -sha256 -days "$days" -extfile "$out/$1.ext" -out "$out/$1.crt" 2>/dev/null
  rm -f "$out/$1.csr" "$out/$1.ext"
}

leaf gpu-server lab-gpu serverAuth "IP:$gpu_ip,DNS:lab-gpu"
leaf control-client lab-control clientAuth ""
leaf gateway-client lab-gateway clientAuth ""
rm -f "$out/ca.cnf" "$out/ca.srl"

echo "Wrote CA and leaf certificates to $out (valid $days days)."
echo "Keep $out/ca.key offline; it is never uploaded."
