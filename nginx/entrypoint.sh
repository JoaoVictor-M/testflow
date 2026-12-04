#!/bin/sh
set -eu

# Modo de transporte explícito: "https" (padrão seguro) ou "http" (somente opt-in explícito).
TLS_MODE=$(printf '%s' "${NGINX_TLS_MODE:-https}" | tr 'A-Z' 'a-z')
case "$TLS_MODE" in
    https|http) ;;
    *)
        echo 'NGINX_TLS_MODE must be "https" or "http".' >&2
        exit 1
        ;;
esac

# Detecta o resolver DNS do ambiente (Docker embedded DNS 127.0.0.11 por padrão) sem aceitar injeção.
NGINX_RESOLVER=$(awk '/^nameserver[[:space:]]+[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/ { print $2; exit }' /etc/resolv.conf 2>/dev/null || true)
if [ -z "$NGINX_RESOLVER" ]; then
    NGINX_RESOLVER="127.0.0.11"
fi

echo "Iniciando Nginx Entrypoint (modo: $TLS_MODE, resolver: $NGINX_RESOLVER)..."

if [ "$TLS_MODE" = "https" ]; then
    # Only deployment configuration supplies absolute redirect origins.
    NGINX_PUBLIC_ORIGIN=$(sh /etc/nginx/public-origin.sh)

    CERT_DIR="/etc/nginx/ssl"
    if [ -d "$CERT_DIR" ] && { [ ! -r "$CERT_DIR" ] || [ ! -x "$CERT_DIR" ]; }; then
        echo 'TLS certificate directory must be readable and searchable by nginx (GID 101).' >&2
        exit 1
    fi

    CERT_CRT=
    CERT_KEY=
    for candidate in "$CERT_DIR"/*.crt; do [ ! -e "$candidate" ] || { CERT_CRT=$candidate; break; }; done
    for candidate in "$CERT_DIR"/*.key; do [ ! -e "$candidate" ] || { CERT_KEY=$candidate; break; }; done

    if [ -z "$CERT_CRT" ] && [ -z "$CERT_KEY" ]; then
        echo 'TLS mode is "https" but no .crt/.key certificates were found in /etc/nginx/ssl. Mount valid certificates or set NGINX_TLS_MODE=http explicitly.' >&2
        exit 1
    fi
    if [ -z "$CERT_CRT" ] || [ -z "$CERT_KEY" ]; then
        echo 'TLS requires both a .crt certificate and a .key private key.' >&2
        exit 1
    fi
    if [ ! -r "$CERT_CRT" ] || [ ! -r "$CERT_KEY" ]; then
        echo 'TLS certificate and private key must be readable by nginx (GID 101); migrate root:root 0600 files to root:101 0640.' >&2
        exit 1
    fi

    echo "Certificados SSL encontrados (HTTPS ativado)."
    sed -e "s|ssl_certificate /etc/nginx/ssl/testflow.crt;|ssl_certificate $CERT_CRT;|" \
        -e "s|ssl_certificate_key /etc/nginx/ssl/testflow.key;|ssl_certificate_key $CERT_KEY;|" \
        -e "s|__PUBLIC_ORIGIN__|$NGINX_PUBLIC_ORIGIN|g" \
        -e "s|__NGINX_RESOLVER__|$NGINX_RESOLVER|g" \
        /etc/nginx/nginx-ssl.conf.template > /tmp/testflow-nginx.conf
else
    echo "Iniciando Nginx em modo HTTP explícito (NGINX_TLS_MODE=http)."
    sed -e "s|__NGINX_RESOLVER__|$NGINX_RESOLVER|g" \
        /etc/nginx/nginx-http.conf.template > /tmp/testflow-nginx.conf
fi

# Valida configuração e par certificado/chave antes de aceitar tráfego.
nginx -t -c /tmp/testflow-nginx.conf >/dev/null

exec nginx -c /tmp/testflow-nginx.conf -g "daemon off;"
