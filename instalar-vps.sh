#!/usr/bin/env bash
# Instala o zap-claude numa VPS Ubuntu como dois serviços de sistema:
#   zap-ponte  — a ponte do WhatsApp (Baileys), só em 127.0.0.1:3050
#   zap-mcp    — o servidor MCP, só em 127.0.0.1:3051, publicado pelo nginx em HTTPS
#
# Roda como root, uma vez, a partir da pasta onde o deploy.sh copiou os arquivos.
# É idempotente: rodar de novo só atualiza código e reinicia.
#
#   bash instalar-vps.sh zap.179-236-251-209.sslip.io
set -euo pipefail

DOMINIO="${1:?informe o domínio público do MCP}"
USUARIO="zap"
RAIZ="/opt/zap-claude"
PORTA_PONTE=3050
PORTA_MCP=3051
ORIGEM="$(cd "$(dirname "$0")" && pwd)"

echo "==> Pacotes"
export DEBIAN_FRONTEND=noninteractive
apt-get install -y -qq nginx ffmpeg >/dev/null

echo "==> Node"
if ! command -v node >/dev/null || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 20 ]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
fi
node -v

echo "==> Usuário e pastas"
id -u "$USUARIO" >/dev/null 2>&1 || useradd --system --create-home --home-dir "$RAIZ" --shell /usr/sbin/nologin "$USUARIO"
mkdir -p "$RAIZ"/{ponte,mcp,sessoes,dados,logs}

echo "==> Código"
# Todo .js e package*.json de cada pasta (a ponte tem mais de um módulo).
install -m 644 "$ORIGEM"/ponte/*.js "$ORIGEM"/ponte/package*.json "$RAIZ/ponte/"
install -m 644 "$ORIGEM"/mcp/*.js "$ORIGEM"/mcp/package*.json "$RAIZ/mcp/"

echo "==> Segredos"
if [ ! -f "$RAIZ/ponte/.env" ]; then
    SEGREDO="$(openssl rand -hex 32)"
    cat > "$RAIZ/ponte/.env" <<ENV
PONTE_PORTA=${PORTA_PONTE}
PONTE_SEGREDO=${SEGREDO}
PONTE_SISTEMA_URL=http://127.0.0.1:${PORTA_MCP}
PONTE_PASTA=${RAIZ}/sessoes
PONTE_LOG=info
ENV
    echo "    segredo da ponte gerado"
fi
SEGREDO="$(grep '^PONTE_SEGREDO=' "$RAIZ/ponte/.env" | cut -d= -f2-)"

if [ ! -f "$RAIZ/mcp/.env" ]; then
    if [ -s "$ORIGEM/token.txt" ]; then
        TOKEN="$(tr -d '[:space:]' < "$ORIGEM/token.txt")"
        echo "    token do MCP vindo do deploy"
    else
        TOKEN="$(openssl rand -hex 32)"
        echo "    token do MCP gerado aqui — está em ${RAIZ}/mcp/.env"
    fi
    cat > "$RAIZ/mcp/.env" <<ENV
MCP_PORTA=${PORTA_MCP}
MCP_TOKEN=${TOKEN}
PONTE_URL=http://127.0.0.1:${PORTA_PONTE}
PONTE_SEGREDO=${SEGREDO}
PONTE_SESSAO=claude
DADOS=${RAIZ}/dados
ENVIOS_POR_HORA=30
MCP_URL_PUBLICA=https://${DOMINIO}
ARQUIVOS_MAX_MB=2048
ENV
fi
# Chaves que instalações antigas não têm
grep -q '^MCP_URL_PUBLICA=' "$RAIZ/mcp/.env" || echo "MCP_URL_PUBLICA=https://${DOMINIO}" >> "$RAIZ/mcp/.env"
grep -q '^ARQUIVOS_MAX_MB=' "$RAIZ/mcp/.env" || echo "ARQUIVOS_MAX_MB=2048" >> "$RAIZ/mcp/.env"
rm -f "$ORIGEM/token.txt"
chmod 600 "$RAIZ"/ponte/.env "$RAIZ"/mcp/.env
chown -R "$USUARIO:$USUARIO" "$RAIZ"

echo "==> Dependências"
sudo -u "$USUARIO" bash -c "cd '$RAIZ/ponte' && npm install --omit=dev --no-audit --no-fund >/dev/null"
sudo -u "$USUARIO" bash -c "cd '$RAIZ/mcp'   && npm install --omit=dev --no-audit --no-fund >/dev/null"

echo "==> Serviços"
servico() {
    local nome="$1" pasta="$2" descricao="$3"
    cat > "/etc/systemd/system/${nome}.service" <<UNIT
[Unit]
Description=${descricao}
After=network.target

[Service]
Type=simple
User=${USUARIO}
WorkingDirectory=${RAIZ}/${pasta}
EnvironmentFile=${RAIZ}/${pasta}/.env
ExecStart=/usr/bin/node index.js
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=${RAIZ}
StandardOutput=append:${RAIZ}/logs/${nome}.log
StandardError=append:${RAIZ}/logs/${nome}.log

[Install]
WantedBy=multi-user.target
UNIT
}
servico zap-ponte ponte "zap-claude - ponte do WhatsApp (Baileys)"
servico zap-mcp   mcp   "zap-claude - servidor MCP"
systemctl daemon-reload
systemctl enable zap-ponte zap-mcp >/dev/null
systemctl restart zap-ponte
sleep 2
systemctl restart zap-mcp

echo "==> Rotação dos logs (logrotate)"
command -v logrotate >/dev/null || apt-get install -y -qq logrotate >/dev/null
cat > /etc/logrotate.d/zap-claude <<ROT
${RAIZ}/logs/*.log {
    size 50M
    rotate 5
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
    su ${USUARIO} ${USUARIO}
}
ROT

echo "==> nginx — só /mcp sai para a internet"
CERT="/etc/letsencrypt/live/${DOMINIO}"
ROTAS=$(cat <<ROTAS
    location = /saude {
        proxy_pass http://127.0.0.1:${PORTA_MCP};
    }

    location ~ ^/(mcp|t/[^/]+/(mcp|arquivos/[^/]+|enviar/arquivos))\$ {
        proxy_pass http://127.0.0.1:${PORTA_MCP};
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 300s;
        client_max_body_size 21m;
    }

    location / { return 404; }
ROTAS
)
if [ -d "$CERT" ]; then
    # Certificado já existe (segunda rodada em diante): escrevemos o HTTPS nós mesmos,
    # senão o certbot não roda e o bloco 443 que ele tinha criado some.
    cat > /etc/nginx/sites-available/zap-claude <<NGINX
server {
    listen 80;
    server_name ${DOMINIO};
    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl http2;
    server_name ${DOMINIO};

    ssl_certificate ${CERT}/fullchain.pem;
    ssl_certificate_key ${CERT}/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

${ROTAS}
}
NGINX
else
    cat > /etc/nginx/sites-available/zap-claude <<NGINX
server {
    listen 80;
    server_name ${DOMINIO};

${ROTAS}
}
NGINX
fi
ln -sf /etc/nginx/sites-available/zap-claude /etc/nginx/sites-enabled/zap-claude
nginx -t 2>&1 | grep -v "protocol options redefined" || true
nginx -t >/dev/null 2>&1 || { echo "ERRO: o nginx recusou a configuração — nada foi recarregado."; exit 1; }
systemctl reload nginx

echo "==> Certificado HTTPS"
command -v certbot >/dev/null || apt-get install -y -qq certbot python3-certbot-nginx >/dev/null
if [ ! -d "$CERT" ]; then
    certbot --nginx -d "$DOMINIO" --non-interactive --agree-tos --register-unsafely-without-email --redirect \
        || echo "    (certbot falhou — confira se ${DOMINIO} aponta para esta VPS; o MCP segue em HTTP até resolver)"
fi

echo
echo "==> Estado"
systemctl --no-pager --lines=0 status zap-ponte zap-mcp | grep -E "zap-|Active"
sleep 1
curl -s "http://127.0.0.1:${PORTA_MCP}/saude"; echo
echo
echo "Pronto. URL do MCP: https://${DOMINIO}/mcp  (cabeçalho Authorization: Bearer <token>)"
echo "Logs: ${RAIZ}/logs/zap-ponte.log e ${RAIZ}/logs/zap-mcp.log"
