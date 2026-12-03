set -euo pipefail

NS_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NS_DATA="${NIGHTSHIFT_DATA:-$NS_ROOT/data}"
NS_DIST="$NS_ROOT/dist"
mkdir -p "$NS_DATA"

ns_env_value() {
  [ -f "$NS_ROOT/.env" ] || return 0
  grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$NS_ROOT/.env" | tail -1 | sed -E "s/^[^=]*=//; s/^[\"']//; s/[\"'][[:space:]]*$//; s/[[:space:]]+$//" || true
}

ns_setting() {
  local name="$1" value
  eval "value=\"\${$name:-}\""
  [ -n "$value" ] || value="$(ns_env_value "$name")"
  printf '%s' "$value"
}

NS_PORT="${NIGHTSHIFT_PORT:-$(ns_env_value PORT)}"
NS_PORT="${NS_PORT:-8790}"
NS_TUNNEL_NAME="$(ns_setting NIGHTSHIFT_TUNNEL_NAME)"
NS_HOSTNAME="$(ns_setting NIGHTSHIFT_HOSTNAME)"
NS_HOSTNAME="${NS_HOSTNAME#https://}"
NS_HOSTNAME="${NS_HOSTNAME%%/*}"
if [ -n "${NIGHTSHIFT_TUNNEL:-}" ]; then
  NS_TUNNEL_MODE="$NIGHTSHIFT_TUNNEL"
elif [ -n "$NS_HOSTNAME" ] && [ -n "$NS_TUNNEL_NAME" ]; then
  NS_TUNNEL_MODE=named
else
  NS_TUNNEL_MODE=quick
fi
NS_METRICS="127.0.0.1:${NIGHTSHIFT_TUNNEL_METRICS_PORT:-20790}"
NS_PRODUCT="$(ns_setting PRODUCT_NAME)"
NS_PRODUCT="${NS_PRODUCT:-Galaxy Agents}"
NS_BUNDLE_ID="${NIGHTSHIFT_BUNDLE_ID:-dev.nightshift.app}"
NS_DERIVED="${NIGHTSHIFT_DERIVED_DATA:-$NS_DATA/DerivedData}"
NS_PROJECT="$NS_ROOT/apple/Nightshift.xcodeproj"
NS_SCHEME="Nightshift"

NS_TUNNEL_PID="$NS_DATA/tunnel.pid"
NS_TUNNEL_LOG="$NS_DATA/tunnel.log"
NS_TUNNEL_URL="$NS_DATA/tunnel-url.txt"
NS_SERVER_PID="$NS_DATA/server.pid"
NS_SERVER_LOG="$NS_DATA/server.log"
NS_SERVER_URL="$NS_DATA/server-url.txt"
NS_PUBLIC_URL="$NS_DATA/public-url.txt"

if [ -t 1 ]; then
  NS_BOLD=$'\033[1m'; NS_DIM=$'\033[2m'; NS_RED=$'\033[31m'; NS_GREEN=$'\033[32m'; NS_YELLOW=$'\033[33m'; NS_OFF=$'\033[0m'
else
  NS_BOLD=""; NS_DIM=""; NS_RED=""; NS_GREEN=""; NS_YELLOW=""; NS_OFF=""
fi

ns_say() { printf '%s\n' "${NS_DIM}[$NS_PRODUCT]${NS_OFF} $*"; }
ns_ok() { printf '%s\n' "${NS_GREEN}ok${NS_OFF} $*"; }
ns_warn() { printf '%s\n' "${NS_YELLOW}warn${NS_OFF} $*" >&2; }
ns_die() { printf '%s\n' "${NS_RED}error${NS_OFF} $*" >&2; exit 1; }

ns_sleep() { perl -e "select(undef,undef,undef,$1)"; }

ns_pid_matches() {
  local pidfile="$1" needle="$2" pid
  [ -f "$pidfile" ] || return 1
  pid="$(cat "$pidfile" 2>/dev/null)"
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  ps -p "$pid" -o command= 2>/dev/null | grep -qF -- "$needle"
}

ns_detach() {
  local log="$1"; shift
  nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV or die "exec failed: $!"' -- "$@" >>"$log" 2>&1 </dev/null &
  echo $!
}

ns_stop_pid() {
  local pidfile="$1" needle="$2" label="$3" pid i
  if ! ns_pid_matches "$pidfile" "$needle"; then
    rm -f "$pidfile"
    ns_say "$label is not running"
    return 0
  fi
  pid="$(cat "$pidfile")"
  kill -TERM "$pid" 2>/dev/null || true
  for i in $(seq 1 50); do
    kill -0 "$pid" 2>/dev/null || break
    ns_sleep 0.1
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -KILL "$pid" 2>/dev/null || true
    ns_sleep 0.3
  fi
  rm -f "$pidfile"
  ns_ok "stopped $label (pid $pid)"
}

ns_port_owner() {
  { lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true; } | head -1
}

ns_tunnel_needle() { printf '%s' "--metrics $NS_METRICS"; }

ns_tunnel_alive() { ns_pid_matches "$NS_TUNNEL_PID" "$(ns_tunnel_needle)"; }

ns_tunnel_ready_connections() {
  curl -s -m 2 "http://$NS_METRICS/ready" 2>/dev/null | jq -r '.readyConnections // 0' 2>/dev/null || echo 0
}

ns_quick_hostname() {
  local host
  host="$(curl -s -m 2 "http://$NS_METRICS/quicktunnel" 2>/dev/null | jq -r '.hostname // empty' 2>/dev/null || true)"
  if [ -z "$host" ]; then
    host="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$NS_TUNNEL_LOG" 2>/dev/null | tail -1 | sed 's#https://##' || true)"
  fi
  printf '%s' "$host"
}

ns_doh_resolves() {
  curl -s -m 4 -H 'accept: application/dns-json' "https://cloudflare-dns.com/dns-query?name=$1&type=A" 2>/dev/null | jq -e '(.Status == 0) and ((.Answer // []) | length > 0)' >/dev/null 2>&1
}

ns_start_tunnel() {
  local mode="$1" pid i ready host
  local origin="http://127.0.0.1:$NS_PORT"
  if [ "$mode" = "named" ]; then
    pid="$(ns_detach "$NS_TUNNEL_LOG" cloudflared tunnel --no-autoupdate --metrics "$NS_METRICS" run --url "$origin" "$NS_TUNNEL_NAME")"
  else
    pid="$(ns_detach "$NS_TUNNEL_LOG" cloudflared tunnel --no-autoupdate --metrics "$NS_METRICS" --url "$origin")"
  fi
  echo "$pid" >"$NS_TUNNEL_PID"
  echo "$mode" >"$NS_DATA/tunnel-mode.txt"
  for i in $(seq 1 60); do
    kill -0 "$pid" 2>/dev/null || return 1
    ready="$(ns_tunnel_ready_connections)"
    if [ "${ready:-0}" -gt 0 ]; then
      if [ "$mode" = "named" ]; then
        echo "https://$NS_HOSTNAME" >"$NS_TUNNEL_URL"
        return 0
      fi
      host="$(ns_quick_hostname)"
      if [ -n "$host" ]; then
        echo "https://$host" >"$NS_TUNNEL_URL"
        return 0
      fi
    fi
    ns_sleep 0.5
  done
  return 1
}

ns_wait_quick_dns() {
  local host="$1" i
  ns_say "waiting for public DNS of $host (do not open it before this finishes: resolvers cache a miss)"
  for i in $(seq 1 60); do
    if ns_doh_resolves "$host"; then
      ns_sleep 2
      return 0
    fi
    ns_sleep 1
  done
  ns_warn "DNS for $host is still not visible after 60 s"
}

ns_ensure_tunnel() {
  command -v cloudflared >/dev/null || ns_die "cloudflared is not installed (brew install cloudflared)"
  if ns_tunnel_alive && [ -s "$NS_TUNNEL_URL" ]; then
    if [ "$(cat "$NS_DATA/tunnel-mode.txt" 2>/dev/null)" = "named" ] && [ -n "$NS_HOSTNAME" ] && [ "$(cat "$NS_TUNNEL_URL")" != "https://$NS_HOSTNAME" ]; then
      ns_say "the named tunnel also answers on https://$NS_HOSTNAME (DNS route on the same tunnel); using it instead of $(cat "$NS_TUNNEL_URL")"
      echo "https://$NS_HOSTNAME" >"$NS_TUNNEL_URL"
    fi
    ns_ok "tunnel already running (pid $(cat "$NS_TUNNEL_PID"), $(cat "$NS_DATA/tunnel-mode.txt" 2>/dev/null || echo '?'), $(ns_tunnel_ready_connections) edge connections)"
    return 0
  fi
  if ns_tunnel_alive; then
    ns_stop_pid "$NS_TUNNEL_PID" "$(ns_tunnel_needle)" "tunnel without a known URL"
  fi
  local stray
  stray="$(pgrep -f -- "cloudflared tunnel --no-autoupdate $(ns_tunnel_needle)" | head -1 || true)"
  if [ -n "$stray" ]; then
    ns_warn "found an untracked $NS_PRODUCT tunnel (pid $stray); adopting it"
    echo "$stray" >"$NS_TUNNEL_PID"
    if ps -p "$stray" -o command= | grep -q " run " && [ -n "$NS_HOSTNAME" ]; then
      echo named >"$NS_DATA/tunnel-mode.txt"; echo "https://$NS_HOSTNAME" >"$NS_TUNNEL_URL"
    else
      echo quick >"$NS_DATA/tunnel-mode.txt"; echo "https://$(ns_quick_hostname)" >"$NS_TUNNEL_URL"
    fi
    return 0
  fi
  : >"$NS_TUNNEL_LOG"
  if [ "$NS_TUNNEL_MODE" = "named" ] && { [ -z "$NS_HOSTNAME" ] || [ -z "$NS_TUNNEL_NAME" ]; }; then
    ns_warn "named tunnel needs NIGHTSHIFT_HOSTNAME and NIGHTSHIFT_TUNNEL_NAME in .env; using a quick tunnel"
    NS_TUNNEL_MODE=quick
  fi
  if [ "$NS_TUNNEL_MODE" = "named" ]; then
    ns_say "starting named tunnel $NS_TUNNEL_NAME -> https://$NS_HOSTNAME -> localhost:$NS_PORT"
    if ns_start_tunnel named; then
      ns_ok "tunnel up: $(cat "$NS_TUNNEL_URL") ($(ns_tunnel_ready_connections) edge connections)"
      return 0
    fi
    ns_warn "named tunnel failed to connect; last log lines:"
    tail -5 "$NS_TUNNEL_LOG" >&2 || true
    ns_stop_pid "$NS_TUNNEL_PID" "$(ns_tunnel_needle)" "failed named tunnel" >/dev/null
    ns_warn "falling back to a quick tunnel (random trycloudflare.com URL)"
  fi
  local attempt
  for attempt in 1 2 3 4; do
    ns_say "starting quick tunnel -> localhost:$NS_PORT (attempt $attempt)"
    if ns_start_tunnel quick; then break; fi
    grep -E 'failed|ERR' "$NS_TUNNEL_LOG" | tail -2 >&2 || true
    ns_stop_pid "$NS_TUNNEL_PID" "$(ns_tunnel_needle)" "failed quick tunnel" >/dev/null
    [ "$attempt" = 4 ] && ns_die "quick tunnel failed to start (Cloudflare may be rate limiting quick tunnels)"
    ns_sleep $((attempt * 5))
  done
  ns_wait_quick_dns "$(sed 's#https://##' "$NS_TUNNEL_URL")"
  ns_ok "tunnel up: $(cat "$NS_TUNNEL_URL")"
}

ns_current_url() {
  if [ -n "${NIGHTSHIFT_URL:-}" ]; then printf '%s' "${NIGHTSHIFT_URL%/}"; return 0; fi
  if [ -s "$NS_PUBLIC_URL" ]; then cat "$NS_PUBLIC_URL"; return 0; fi
  if [ -s "$NS_TUNNEL_URL" ]; then cat "$NS_TUNNEL_URL"; return 0; fi
  if [ "$NS_TUNNEL_MODE" = "named" ] && [ -n "$NS_HOSTNAME" ]; then printf 'https://%s' "$NS_HOSTNAME"; return 0; fi
  return 1
}

ns_server_needle() { printf '%s' "$NS_ROOT/server/index.ts"; }

ns_server_alive() { ns_pid_matches "$NS_SERVER_PID" "$(ns_server_needle)"; }

ns_server_healthy() {
  [ "$(curl -s -m 3 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$NS_PORT/api/state" 2>/dev/null)" = "200" ]
}

ns_start_server() {
  local url="$1" owner pid i
  [ -f "$NS_ROOT/server/index.ts" ] || ns_die "server/index.ts does not exist yet"
  owner="$(ns_port_owner "$NS_PORT")"
  if [ -n "$owner" ]; then
    ns_die "port $NS_PORT is already taken by pid $owner: $(ps -p "$owner" -o command= | cut -c1-120) (cwd $(lsof -a -p "$owner" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')). Stop that process yourself, then rerun."
  fi
  ns_ensure_translator
  if [ -f "$NS_ROOT/server/package.json" ] && [ ! -d "$NS_ROOT/server/node_modules" ]; then
    (cd "$NS_ROOT/server" && bun install) || ns_warn "bun install in server/ failed"
  fi
  local envfile="$NS_ROOT/.env"
  [ -f "$envfile" ] || envfile=/dev/null
  printf '\n===== %s start port=%s PUBLIC_URL=%s =====\n' "$(date '+%F %T')" "$NS_PORT" "$url" >>"$NS_SERVER_LOG"
  pid="$(cd "$NS_ROOT" && ns_detach "$NS_SERVER_LOG" env PORT="$NS_PORT" PUBLIC_URL="$url" bun --env-file="$envfile" "$(ns_server_needle)")"
  echo "$pid" >"$NS_SERVER_PID"
  echo "$url" >"$NS_SERVER_URL"
  for i in $(seq 1 60); do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$NS_SERVER_PID"
      tail -30 "$NS_SERVER_LOG" >&2
      ns_die "server exited during startup (log above, full log in data/server.log)"
    fi
    if ns_server_healthy; then
      ns_ok "server up on :$NS_PORT (pid $pid), PUBLIC_URL=$url"
      return 0
    fi
    ns_sleep 0.5
  done
  tail -30 "$NS_SERVER_LOG" >&2
  ns_die "server did not answer /api/state within 30 s (pid $pid still running; see data/server.log)"
}

ns_ensure_translator() {
  local crate="$NS_ROOT/server/gpu/translator" bin="$NS_ROOT/server/gpu/bin/nightshift-wgsl" cargo_cmd
  if [ -x "$bin" ] && [ "$bin" -nt "$crate/src/main.rs" ] && [ "$bin" -nt "$crate/Cargo.lock" ]; then return 0; fi
  command -v cargo >/dev/null || { ns_warn "cargo is not installed (https://rustup.rs); gpu jobs will be rejected until $bin exists"; return 0; }
  cargo_cmd=(cargo)
  if command -v rustup >/dev/null && ! rustup default >/dev/null 2>&1; then cargo_cmd=(rustup run stable cargo); fi
  ns_say "building the WGSL to Metal translator (server/gpu/translator)"
  if "${cargo_cmd[@]}" build --release --locked --manifest-path "$crate/Cargo.toml" >"$NS_DATA/translator-build.log" 2>&1; then
    mkdir -p "$(dirname "$bin")"
    cp "$crate/target/release/nightshift-wgsl" "$bin"
    ns_ok "translator built: $bin"
  else
    tail -15 "$NS_DATA/translator-build.log" >&2
    ns_warn "translator build failed (log data/translator-build.log); gpu jobs will be rejected"
  fi
}

ns_stop_server() { ns_stop_pid "$NS_SERVER_PID" "$(ns_server_needle)" "server"; }

ns_build_web() {
  if [ -f "$NS_ROOT/web/package.json" ] && jq -e '.scripts.build' "$NS_ROOT/web/package.json" >/dev/null 2>&1; then
    ns_say "building web/ -> web/dist"
    if (cd "$NS_ROOT/web" && bun run build >"$NS_DATA/web-build.log" 2>&1); then
      ns_ok "web built: $(tail -1 "$NS_DATA/web-build.log")"
    else
      tail -20 "$NS_DATA/web-build.log" >&2
      ns_warn "web build FAILED (full log data/web-build.log); serving the previous web/dist if any"
    fi
  else
    ns_warn "web/ has no build script yet; skipping web build"
  fi
}

ns_qr() {
  local text="$1"
  if command -v qrencode >/dev/null; then
    qrencode -t ANSIUTF8 -m 2 "$text"
  else
    bun x --bun qrcode-terminal "$text" 2>/dev/null || ns_warn "no QR tool (brew install qrencode)"
  fi
}

ns_dev_team() {
  local teams project_team configured
  configured="$(ns_setting NIGHTSHIFT_TEAM)"
  if [ -n "$configured" ]; then printf '%s' "$configured"; return 0; fi
  teams="$(security find-identity -v -p codesigning 2>/dev/null | sed -nE 's/.*"(Apple Development: [^"]+)".*/\1/p' | while read -r name; do security find-certificate -c "$name" -p 2>/dev/null | openssl x509 -noout -subject 2>/dev/null | sed -nE 's/.*OU=([A-Z0-9]{10}).*/\1/p'; done | awk '!seen[$0]++')"
  project_team="$(sed -nE 's/^[[:space:]]*DEVELOPMENT_TEAM:[[:space:]]*"?([A-Z0-9]{10})"?.*/\1/p' "$NS_ROOT/apple/project.yml" 2>/dev/null | head -1 || true)"
  if [ -n "$project_team" ] && printf '%s\n' "$teams" | grep -qx "$project_team"; then
    printf '%s' "$project_team"; return 0
  fi
  printf '%s\n' "$teams" | head -1
}

ns_check_project() {
  [ -d "$NS_PROJECT" ] || ns_die "apple/Nightshift.xcodeproj does not exist yet (run: cd apple && xcodegen generate)"
  if [ "$NS_ROOT/apple/project.yml" -nt "$NS_PROJECT/project.pbxproj" ]; then
    if [ "${NIGHTSHIFT_REGEN:-0}" = "1" ]; then
      ns_say "regenerating apple/Nightshift.xcodeproj from project.yml"
      (cd "$NS_ROOT/apple" && xcodegen generate --quiet) || ns_die "xcodegen failed"
    else
      ns_warn "apple/project.yml is newer than Nightshift.xcodeproj; rerun with NIGHTSHIFT_REGEN=1 to run xcodegen first"
    fi
  fi
}

ns_xcodebuild() {
  local log="$1"; shift
  set +e
  xcodebuild -project "$NS_PROJECT" -scheme "$NS_SCHEME" -derivedDataPath "$NS_DERIVED" "$@" >"$log" 2>&1
  local code=$?
  set -e
  if [ $code -ne 0 ]; then
    grep -E 'error:|BUILD FAILED|fatal|requires a provisioning|No Accounts|No profiles|signing' "$log" | awk '!seen[$0]++' | head -25 >&2
    ns_warn "full xcodebuild log: $log"
    return $code
  fi
  return 0
}

ns_public_probe() {
  local url="$1" path="${2:-/api/state}" host probe code edge_ip pinned
  host="${url#https://}"; host="${host#http://}"; host="${host%%/*}"
  probe="$(curl -s -m 8 -o /dev/null -w '%{http_code} %{time_total}' "$url$path" 2>/dev/null || true)"
  code="${probe%% *}"
  if [ "$code" = "200" ]; then
    printf '%s\n' "${NS_GREEN}200${NS_OFF} in $(awk -v t="${probe##* }" 'BEGIN { printf "%d", t * 1000 }') ms"
    return 0
  fi
  edge_ip="$(curl -s -m 4 -H 'accept: application/dns-json' "https://cloudflare-dns.com/dns-query?name=$host&type=A" 2>/dev/null | jq -r '[.Answer[]? | select(.type == 1) | .data][0] // empty' 2>/dev/null || true)"
  if [ -z "$edge_ip" ]; then
    printf '%s\n' "${NS_RED}${code:-000}${NS_OFF}, and $host is not in public DNS"
    return 1
  fi
  pinned="$(curl -s -m 8 --resolve "$host:443:$edge_ip" -o /dev/null -w '%{http_code}' "$url$path" 2>/dev/null || true)"
  if [ "$code" = "000" ] && [ "$pinned" = "200" ]; then
    printf '%s\n' "${NS_YELLOW}200 via Cloudflare ($edge_ip)${NS_OFF}, but this Mac's DNS resolver does not resolve $host yet (cached miss; other networks are fine)"
    return 0
  fi
  printf '%s\n' "${NS_RED}${code:-000}${NS_OFF} (via Cloudflare $edge_ip: $pinned)"
  return 1
}

ns_ios_bundle_id() {
  local project_id team configured
  configured="$(ns_setting NIGHTSHIFT_IOS_BUNDLE_ID)"
  if [ -n "$configured" ]; then printf '%s' "$configured"; return 0; fi
  project_id="$(sed -nE 's/^[[:space:]]*PRODUCT_BUNDLE_IDENTIFIER:[[:space:]]*"?([A-Za-z0-9.-]+)"?.*/\1/p' "$NS_ROOT/apple/project.yml" 2>/dev/null | head -1 || true)"
  project_id="${project_id:-$NS_BUNDLE_ID}"
  if [ "$project_id" = "dev.nightshift.app" ]; then
    team="$(ns_dev_team | tr 'A-Z' 'a-z')"
    printf '%s' "dev.nightshift.app.$team"
  else
    printf '%s' "$project_id"
  fi
}
