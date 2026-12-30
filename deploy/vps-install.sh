#!/usr/bin/env bash
set -euo pipefail

# 即庫系統（VisionPOS Edge）方案 C 一鍵部署腳本
# Cloud VPS + Caddy 自動 HTTPS + Hardened systemd
# 支援 Ubuntu / Debian (apt-get) 與 Fedora / RHEL (dnf)

DOMAIN=""
ADMIN_PIN=""
REPO_URL="https://github.com/Sinoro-Code/-.git"
APP_DIR="/opt/jiku-system"
DATA_DIR="/var/lib/jiku-system"
ENV_DIR="/etc/jiku-system"
ENV_FILE="${ENV_DIR}/jiku-system.env"
SERVICE_USER="jiku"
PIN_GENERATED="false"

usage() {
  cat <<'EOF'
用法：
  sudo bash deploy/vps-install.sh --domain jiku.yourdomain.com [--pin 123456]

選項：
  --domain <domain>    綁定之網域名稱（必填，需已設定 A/AAAA DNS 指向本機 VPS IP）
  --pin <pin>          管理員 PIN 碼（選填；未指定時將自動產生 6 位隨機數字 PIN）
  --repo <git-url>     儲存庫位址（預設：https://github.com/Sinoro-Code/-.git）
  --app-dir <path>     程式部署目錄（預設：/opt/jiku-system）
  --data-dir <path>    資料儲存目錄（預設：/var/lib/jiku-system）
  -h, --help           顯示說明
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain)
      DOMAIN="${2:-}"
      shift 2
      ;;
    --pin)
      ADMIN_PIN="${2:-}"
      shift 2
      ;;
    --repo)
      REPO_URL="${2:-}"
      shift 2
      ;;
    --app-dir)
      APP_DIR="${2:-}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "錯誤：未知參數 $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ "${EUID}" -ne 0 ]]; then
  echo "錯誤：請使用 root 或 sudo 執行此腳本。" >&2
  exit 1
fi

DOMAIN="$(echo "${DOMAIN}" | sed -E 's#^https?://##; s#/.*$##; s#[[:space:]]+##g')"
if [[ -z "${DOMAIN}" ]]; then
  echo "錯誤：必須透過 --domain 指定網域名稱。" >&2
  usage >&2
  exit 1
fi

if [[ ! "${DOMAIN}" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]]; then
  echo "錯誤：網域名稱格式不正確：${DOMAIN}" >&2
  exit 1
fi

if [[ -n "${ADMIN_PIN}" ]]; then
  PIN_PROVIDED="true"
else
  PIN_PROVIDED="false"
fi

echo "==> [1/7] 偵測作業系統並安裝基礎套件、Node.js 22 與 Caddy..."
need_node_install() {
  if ! command -v node >/dev/null 2>&1; then
    return 0
  fi
  local major
  major="$(node -p 'parseInt(process.versions.node.split(".")[0], 10)' 2>/dev/null || echo 0)"
  [[ "${major}" -lt 20 ]]
}

if command -v apt-get >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y git curl ca-certificates gnupg debian-keyring debian-archive-keyring apt-transport-https

  if need_node_install; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y nodejs
  fi

  if ! command -v caddy >/dev/null 2>&1; then
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y
    apt-get install -y caddy
  fi
elif command -v dnf >/dev/null 2>&1; then
  dnf install -y git curl ca-certificates
  if need_node_install; then
    if ! dnf install -y nodejs22 2>/dev/null; then
      curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
      dnf install -y nodejs
    fi
  fi
  if ! command -v caddy >/dev/null 2>&1; then
    dnf install -y caddy
  fi
else
  echo "錯誤：僅支援 Ubuntu/Debian (apt-get) 與 Fedora/RHEL (dnf)。" >&2
  exit 1
fi

NODE_BIN="$(command -v node)"
echo "    Node.js: $(${NODE_BIN} -v) (${NODE_BIN})"
echo "    Caddy:   $(caddy version)"

echo "==> [2/7] 建立系統專用帳號與目錄..."
if ! id "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --home-dir "${DATA_DIR}" --shell /usr/sbin/nologin "${SERVICE_USER}"
fi
mkdir -p "${APP_DIR}" "${DATA_DIR}" "${ENV_DIR}"
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}"
chmod 750 "${DATA_DIR}"

echo "==> [3/7] 下載或更新即庫系統原始碼至 ${APP_DIR}..."
if [[ -d "${APP_DIR}/.git" ]]; then
  git -C "${APP_DIR}" fetch origin main
  git -C "${APP_DIR}" checkout main
  git -C "${APP_DIR}" pull --ff-only origin main
else
  if [[ -n "$(ls -A "${APP_DIR}" 2>/dev/null || true)" ]]; then
    echo "錯誤：${APP_DIR} 已存在非 git 內容，請先確認或指定其他 --app-dir。" >&2
    exit 1
  fi
  git clone --branch main "${REPO_URL}" "${APP_DIR}"
fi
chown -R "root:${SERVICE_USER}" "${APP_DIR}"
chmod -R u=rwX,g=rX,o= "${APP_DIR}"

upsert_env_key() {
  local file="$1"
  local key="$2"
  local value="$3"
  local tmp_file
  tmp_file="$(mktemp)"
  local updated="false"
  while IFS= read -r line || [[ -n "${line}" ]]; do
    if [[ "${line}" == "${key}="* ]]; then
      printf '%s=%s\n' "${key}" "${value}" >> "${tmp_file}"
      updated="true"
    else
      printf '%s\n' "${line}" >> "${tmp_file}"
    fi
  done < "${file}"
  if [[ "${updated}" != "true" ]]; then
    printf '%s=%s\n' "${key}" "${value}" >> "${tmp_file}"
  fi
  mv "${tmp_file}" "${file}"
}

echo "==> [4/7] 產生或更新環境設定檔 ${ENV_FILE} (chmod 600)..."
PIN_DISPLAY=""
if [[ -f "${ENV_FILE}" ]]; then
  upsert_env_key "${ENV_FILE}" "VISIONPOS_CORS_ORIGIN" "https://${DOMAIN}"
  if [[ "${PIN_PROVIDED}" == "true" ]]; then
    upsert_env_key "${ENV_FILE}" "VISIONPOS_ADMIN_PIN" "${ADMIN_PIN}"
    PIN_DISPLAY="${ADMIN_PIN}（已更新）"
  else
    PIN_DISPLAY="（沿用既有設定檔）"
  fi
else
  if [[ "${PIN_PROVIDED}" != "true" ]]; then
    if command -v openssl >/dev/null 2>&1; then
      RAND_NUM="$(openssl rand -hex 4)"
      ADMIN_PIN="$(printf '%06d' "$((16#${RAND_NUM} % 1000000))")"
    else
      ADMIN_PIN="$(printf '%06d' "$((RANDOM * 32768 % 1000000))")"
    fi
    PIN_GENERATED="true"
  fi
  cat > "${ENV_FILE}" <<EOF
HOST=127.0.0.1
PORT=3000
VISIONPOS_DATA_DIR=${DATA_DIR}
VISIONPOS_ADMIN_PIN=${ADMIN_PIN}
VISIONPOS_CORS_ORIGIN=https://${DOMAIN}
VISIONPOS_ALLOW_APK_ORIGIN=true
VISIONPOS_MAX_SSE_CLIENTS=64
VISIONPOS_MAX_BODY_BYTES=8388608
EOF
  if [[ "${PIN_GENERATED}" == "true" ]]; then
    PIN_DISPLAY="${ADMIN_PIN}（自動產生，請妥善保存）"
  else
    PIN_DISPLAY="${ADMIN_PIN}"
  fi
fi
chown root:root "${ENV_FILE}"
chmod 600 "${ENV_FILE}"

echo "==> [5/7] 安裝並啟動 hardened systemd 服務 (jiku-server)..."
sed \
  -e "s|WorkingDirectory=/opt/jiku-system|WorkingDirectory=${APP_DIR}|g" \
  -e "s|ExecStart=/usr/bin/node /opt/jiku-system/server.js|ExecStart=${NODE_BIN} ${APP_DIR}/server.js|g" \
  -e "s|EnvironmentFile=/etc/jiku-system/jiku-system.env|EnvironmentFile=${ENV_FILE}|g" \
  -e "s|ReadWritePaths=/var/lib/jiku-system|ReadWritePaths=${DATA_DIR}|g" \
  "${APP_DIR}/deploy/jiku-server.service" > /etc/systemd/system/jiku-server.service

systemctl daemon-reload
systemctl enable jiku-server
systemctl restart jiku-server

echo "==> [6/7] 配置 Caddy 自動 HTTPS 反向代理與防火牆..."
sed "s|{\\$JIKU_DOMAIN:jiku.example.com}|${DOMAIN}|g" "${APP_DIR}/deploy/Caddyfile" > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile
systemctl enable caddy
systemctl restart caddy

if command -v ufw >/dev/null 2>&1 && ufw status | grep -qi "Status: active"; then
  ufw allow 80/tcp >/dev/null || true
  ufw allow 443/tcp >/dev/null || true
  ufw allow 443/udp >/dev/null || true
  ufw delete allow 3000/tcp >/dev/null 2>&1 || true
  ufw deny 3000/tcp >/dev/null || true
  echo "    已設定 UFW：開放 80/443，關閉 3000 對外存取。"
elif command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-service=http >/dev/null || true
  firewall-cmd --permanent --add-service=https >/dev/null || true
  firewall-cmd --permanent --remove-port=3000/tcp >/dev/null 2>&1 || true
  firewall-cmd --reload >/dev/null || true
  echo "    已設定 firewalld：開放 HTTP/HTTPS，移除 3000/tcp 對外連接埠。"
fi

echo "==> [7/7] 健康檢查 http://127.0.0.1:3000/api/health ..."
HEALTH_OK="false"
for _ in $(seq 1 15); do
  if curl -fsS http://127.0.0.1:3000/api/health >/dev/null 2>&1; then
    HEALTH_OK="true"
    break
  fi
  sleep 1
done

if [[ "${HEALTH_OK}" != "true" ]]; then
  echo "警告：jiku-server 尚未通過健康檢查，請執行 journalctl -u jiku-server -n 50 檢查日誌。" >&2
  exit 1
fi

cat <<EOF

====================================================================
 即庫系統（VisionPOS Edge）方案 C VPS 部署完成！
====================================================================
 後台管理網址：       https://${DOMAIN}/admin
 前台網頁網址：       https://${DOMAIN}/
 Android APK 連線：   https://${DOMAIN}
 資料儲存目錄：       ${DATA_DIR}
 環境設定檔案：       ${ENV_FILE} (chmod 600)
 管理員 PIN 碼：      ${PIN_DISPLAY}

 常用維運指令：
   systemctl status jiku-server caddy
   journalctl -u jiku-server -f
   journalctl -u caddy -f
   sudo bash ${APP_DIR}/deploy/vps-install.sh --domain ${DOMAIN}   # 更新程式並保留既有設定
====================================================================
EOF
