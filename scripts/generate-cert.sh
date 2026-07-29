#!/usr/bin/env bash
set -euo pipefail

IP="${1:-}"
if [[ -z "$IP" ]]; then
  echo "Uso: $0 <IP_DEL_PC>"
  echo "Esempio: $0 192.168.1.50"
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CONF="$(mktemp)"
trap 'rm -f "$CONF"' EXIT

cat > "$CONF" <<CFG
[req]
distinguished_name=dn
x509_extensions=v3_req
prompt=no

[dn]
CN=$IP

[v3_req]
subjectAltName=@alt_names
keyUsage=digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth

[alt_names]
IP.1=$IP
DNS.1=localhost
CFG

openssl req -x509 -nodes -newkey rsa:2048 \
  -keyout "$ROOT/key.pem" \
  -out "$ROOT/cert.pem" \
  -days 365 \
  -config "$CONF"

chmod 600 "$ROOT/key.pem"
echo "Creati: $ROOT/cert.pem e $ROOT/key.pem"
echo "Avvia con: make serve"
echo "HTTPS: https://$IP:8443"
