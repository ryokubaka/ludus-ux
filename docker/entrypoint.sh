#!/bin/sh
set -e

# .env files created on Windows have CRLF line endings; Docker Compose passes
# the \r through into the container environment, silently breaking /etc/hosts
# entries, case patterns, and openssl SAN parsing. Clean the values before
# anything below, and the app itself, reads them.
strip_cr() {
    printf '%s' "${1:-}" | tr -d '\r'
}

LUDUS_SSH_HOST=$(strip_cr "$LUDUS_SSH_HOST")
GOAD_SSH_HOST=$(strip_cr "$GOAD_SSH_HOST")
LUDUS_SERVER_IP=$(strip_cr "$LUDUS_SERVER_IP")
LUDUS_URL=$(strip_cr "$LUDUS_URL")
LUDUS_ADMIN_URL=$(strip_cr "$LUDUS_ADMIN_URL")
TLS_HOSTNAME=$(strip_cr "$TLS_HOSTNAME")
DISABLE_HTTPS=$(strip_cr "$DISABLE_HTTPS")

# ---------------------------------------------------------------------------
# Hostname resolution helper
#
# When LUDUS_SSH_HOST is a DNS name, lookups inside the container go through
# Docker's resolver. A temporary failure comes back as getaddrinfo EAI_AGAIN
# and every Ludus API call fails until DNS answers again.
#
# Fix: set LUDUS_SERVER_IP=<ip> in your .env. This entrypoint always pins that
# name in /etc/hosts, even if DNS happens to work at startup.
# ---------------------------------------------------------------------------

inject_host() {
    local HOST="$1"
    local IP="$2"
    local tmp
    if [ -z "$HOST" ] || [ -z "$IP" ]; then
        return
    fi
    # Always pin. A successful lookup at startup used to skip this, so a later
    # DNS blip (getaddrinfo EAI_AGAIN) still broke every Ludus API call.
    tmp=$(mktemp)
    awk -v host="$HOST" '
        {
            for (i = 2; i <= NF; i++) if ($i == host) next
            print
        }
    ' /etc/hosts > "$tmp"
    printf '%s %s\n' "$IP" "$HOST" >> "$tmp"
    cat "$tmp" > /etc/hosts
    rm -f "$tmp"
    echo "[entrypoint] Pinned hosts entry: $HOST -> $IP"
}

if [ -n "$LUDUS_SERVER_IP" ]; then
    # Always inject LUDUS_SSH_HOST
    inject_host "$LUDUS_SSH_HOST" "$LUDUS_SERVER_IP"
    inject_host "$GOAD_SSH_HOST"  "$LUDUS_SERVER_IP"

    # Also inject the hostname from LUDUS_URL and LUDUS_ADMIN_URL in case they
    # differ from LUDUS_SSH_HOST (e.g. using a different domain alias).
    for URL in "$LUDUS_URL" "$LUDUS_ADMIN_URL"; do
        if [ -n "$URL" ]; then
            # Strip scheme (https?://) then grab everything up to : or /
            URL_HOST=$(echo "$URL" | sed 's|https\?://||' | cut -d: -f1 | cut -d/ -f1)
            inject_host "$URL_HOST" "$LUDUS_SERVER_IP"
        fi
    done
fi

# ---------------------------------------------------------------------------
# TLS certificate auto-generation
#
# If the user hasn't placed their own cert+key at the configured paths
# (defaults: /app/certificates/cert.pem and /app/certificates/key.pem; only when
# Node serves HTTPS — not used with bundled nginx, which uses docker/nginx/certificates/ on the host),
# generate a self-signed certificate so the app serves HTTPS.
# The /app/certificates path may be volume-mounted when running TLS in the app container.
#
# Set DISABLE_HTTPS=true to skip TLS entirely and run on plain HTTP.
# This is useful for local/localhost testing where browser self-signed cert
# bypass behaviour is unreliable.
# ---------------------------------------------------------------------------

TLS_CERT="${TLS_CERT_PATH:-/app/certificates/cert.pem}"
TLS_KEY="${TLS_KEY_PATH:-/app/certificates/key.pem}"

if [ "${DISABLE_HTTPS:-false}" = "true" ]; then
    echo "[entrypoint] DISABLE_HTTPS=true — skipping TLS, running on plain HTTP"
    # Remove any existing cert so ws-server.ts falls back to HTTP mode
    rm -f "$TLS_CERT" "$TLS_KEY"
else

mkdir -p "$(dirname "$TLS_CERT")" "$(dirname "$TLS_KEY")"

# Returns 0 if $1 looks like an IPv4 address (digits and dots only, n.n.n.n).
# Uses shell case patterns — no grep, no external tools, immune to CRLF/locale.
is_ip() {
    local v
    v=$(strip_cr "$1")
    case "$v" in
        *[!0-9.]*              ) return 1 ;;   # non-digit/dot character present
        [0-9]*.[0-9]*.[0-9]*.[0-9]*) return 0 ;;   # matches n.n.n.n shape
        *                      ) return 1 ;;
    esac
}

# Appends a value to the SAN string, choosing IP: or DNS: based on its format.
add_san() {
    local VALUE
    VALUE=$(strip_cr "$1")
    [ -z "$VALUE" ] && return
    if is_ip "$VALUE"; then
        SAN="$SAN,IP:$VALUE"
    else
        SAN="$SAN,DNS:$VALUE"
    fi
}

# Returns 0 if the cert has an iPAddress SAN covering the given IP.
cert_covers_ip() {
    openssl x509 -in "$TLS_CERT" -noout -ext subjectAltName 2>/dev/null \
        | grep -q "IP Address:$1"
}

# ---------------------------------------------------------------------------
# Determine the Docker host gateway IP.
# docker-compose.yml maps host.docker.internal → host-gateway, so this
# resolves to the host machine's LAN IP without any extra configuration.
# ---------------------------------------------------------------------------
HOST_GW_IP=$(getent hosts host.docker.internal 2>/dev/null | awk '{print $1}')

# ---------------------------------------------------------------------------
# Decide whether to (re-)generate the certificate.
#
# We regenerate if:
#   a) No cert/key files exist yet, OR
#   b) An existing cert is missing an iPAddress SAN for an IP we need —
#      e.g. it was previously generated with DNS:x.x.x.x instead of IP:x.x.x.x
#      (caused by CRLF-corrupted env vars breaking the old is_ip check).
# ---------------------------------------------------------------------------
NEEDS_REGEN=false

if [ ! -f "$TLS_CERT" ] || [ ! -f "$TLS_KEY" ]; then
    NEEDS_REGEN=true
else
    for CHECK_IP in "$LUDUS_SSH_HOST" "$TLS_HOSTNAME"; do
        if [ -n "$CHECK_IP" ] && is_ip "$CHECK_IP" && ! cert_covers_ip "$CHECK_IP"; then
            echo "[entrypoint] Cert missing iPAddress SAN for $CHECK_IP — regenerating"
            rm -f "$TLS_CERT" "$TLS_KEY"
            NEEDS_REGEN=true
            break
        fi
    done
fi

if [ "$NEEDS_REGEN" = "true" ]; then
    # Build Subject Alternative Names:
    #   DNS:localhost / IP:127.0.0.1  — always
    #   LUDUS_SSH_HOST                — IP: or DNS: auto-detected
    #   LUDUS_SERVER_IP               — always IP:
    #   TLS_HOSTNAME                  — IP: or DNS: auto-detected
    #   HOST_GW_IP                    — Docker host LAN IP, always IP:
    SAN="DNS:localhost,IP:127.0.0.1"
    add_san "$LUDUS_SSH_HOST"
    add_san "$LUDUS_SERVER_IP"
    add_san "$TLS_HOSTNAME"
    [ -n "$HOST_GW_IP" ] && SAN="$SAN,IP:$HOST_GW_IP"

    CN="${TLS_HOSTNAME:-${LUDUS_SSH_HOST:-ludus-ux}}"

    echo "[entrypoint] Generating self-signed cert (CN=$CN, SAN=$SAN)"
    openssl req -x509 -newkey rsa:2048 -nodes \
        -keyout "$TLS_KEY" \
        -out "$TLS_CERT" \
        -days 3650 \
        -subj "/CN=$CN" \
        -addext "subjectAltName=$SAN" \
        2>/dev/null

    chown nextjs:nodejs "$TLS_CERT" "$TLS_KEY"
    echo "[entrypoint] Certificate written to $TLS_CERT"
else
    echo "[entrypoint] Using existing TLS certificate: $TLS_CERT"
fi

fi # end DISABLE_HTTPS check

# ---------------------------------------------------------------------------
# Ensure the volume-mounted data directory is writable by the nextjs user.
# On a fresh host, Docker creates the mount point owned by root.
# ---------------------------------------------------------------------------
chown -R nextjs:nodejs /app/data 2>/dev/null || true
mkdir -p /app/data/tasks && chown nextjs:nodejs /app/data/tasks

# The Docker socket is typically root:docker mode 660. Put nextjs in that group
# so Settings → About can ask the local daemon to run the host upgrade script.
# Docker Desktop shows the socket as gid 0. Joining root's group is only worth it
# when that group may actually write the socket and nobody else can.
if [ -S /var/run/docker.sock ] \
    && ! su -s /bin/sh nextjs -c 'test -w /var/run/docker.sock'; then
    sock_gid=$(stat -c '%g' /var/run/docker.sock 2>/dev/null || true)
    sock_mode=$(stat -c '%a' /var/run/docker.sock 2>/dev/null || true)
    case "$sock_mode" in
        *[2367]?) ;;
        *) sock_gid="" ;;
    esac
    if [ -z "$sock_gid" ]; then
        echo "[entrypoint] The Docker socket is not group-writable. In-app version switching uses the SSH fallback." >&2
    else
        sock_group=$(awk -F: -v gid="$sock_gid" '$3 == gid { print $1; exit }' /etc/group)
        if [ -z "$sock_group" ]; then
            sock_group=luxdocker
            addgroup -g "$sock_gid" -S "$sock_group"
        fi
        addgroup nextjs "$sock_group" || true
        echo "[entrypoint] nextjs can use the Docker socket (group $sock_group, gid $sock_gid)"
    fi
fi

# SSH keys are a read-only bind mount. Do not chown them: that would make the
# container uid the owner of the host private key. A key the app user cannot
# read (for example one still owned by the uid from before 1.5.0) is copied
# into /run/lux-ssh, a tmpfs from docker-compose.yml, readable only by that
# user. The app tries that copy first. Root cannot read the key under rootless
# Docker, a user namespace remap, or NFS root_squash; then the warning stays.
KEY_COPY_DIR=/run/lux-ssh
if [ -d /app/ssh ]; then
    lux_uid=$(id -u nextjs 2>/dev/null || echo 64532)
    lux_gid=$(id -g nextjs 2>/dev/null || echo 64532)
    for KEY in /app/ssh/*; do
        [ -f "$KEY" ] || continue
        name=$(basename "$KEY")
        case "$name" in
            .*|*.pub|known_hosts*|authorized_keys*|*\'*) continue ;;
        esac
        if su -s /bin/sh nextjs -c "test -r '$KEY'"; then
            continue
        fi
        if [ -r "$KEY" ] \
            && mkdir -p "$KEY_COPY_DIR" \
            && chown nextjs:nodejs "$KEY_COPY_DIR" \
            && chmod 700 "$KEY_COPY_DIR" \
            && (umask 077 && cp "$KEY" "$KEY_COPY_DIR/$name") \
            && chown nextjs:nodejs "$KEY_COPY_DIR/$name"; then
            echo "[entrypoint] $KEY is not readable by uid ${lux_uid}. Using a private copy in $KEY_COPY_DIR; the host file is unchanged."
            continue
        fi
        echo "[entrypoint] $KEY is not readable by the nextjs user, and it could not be copied." >&2
        echo "[entrypoint] Host SSH key auth will fail until the key is readable by that uid." >&2
        echo "[entrypoint] On the host, chown the key to ${lux_uid}:${lux_gid} (LUX_UID and LUX_GID in .env) only when getent passwd does not already list that uid." >&2
    done
fi

# ---------------------------------------------------------------------------
# Drop privileges: run the app as the nextjs user.
# The entrypoint itself runs as root (so it can write /etc/hosts above).
# ---------------------------------------------------------------------------
exec su -s /bin/sh nextjs -c 'exec node ws-server.js'
