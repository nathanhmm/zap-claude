#!/usr/bin/env bash
# Sobe o zap-claude para a VPS e roda o instalador lá.
#
#   ./deploy.sh                       # usa os padrões abaixo
#   DOMINIO=zap.seudominio.com.br ./deploy.sh
#
# O token do MCP nasce aqui, em ~/.config/zap-claude/token (só leitura sua), e
# vai para a VPS uma única vez. Ele nunca é impresso no terminal.
set -euo pipefail

VPS="${VPS:-root@179.236.251.209}"
KEY="${KEY:-$HOME/.ssh/gestao_deploy}"
DOMINIO="${DOMINIO:-zap.179-236-251-209.sslip.io}"
DESTINO="/root/zap-claude-src"
AQUI="$(cd "$(dirname "$0")" && pwd)"
TOKEN_ARQ="$HOME/.config/zap-claude/token"

SSH=(ssh -i "$KEY" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new)

if [ ! -s "$TOKEN_ARQ" ]; then
    mkdir -p "$(dirname "$TOKEN_ARQ")"
    umask 077
    openssl rand -hex 32 > "$TOKEN_ARQ"
    echo "token do MCP criado em $TOKEN_ARQ"
fi

echo "==> Enviando arquivos para $VPS:$DESTINO"
"${SSH[@]}" "$VPS" "mkdir -p $DESTINO"
rsync -az -e "${SSH[*]}" --delete \
    --exclude node_modules --exclude '.env' --exclude 'sessoes' --exclude 'dados' \
    "$AQUI/ponte" "$AQUI/mcp" "$AQUI/instalar-vps.sh" "$VPS:$DESTINO/"
rsync -az -e "${SSH[*]}" "$TOKEN_ARQ" "$VPS:$DESTINO/token.txt"

echo "==> Instalando na VPS ($DOMINIO)"
"${SSH[@]}" "$VPS" "bash $DESTINO/instalar-vps.sh $DOMINIO"

echo
echo "==> Saúde pela internet (HTTPS)"
if curl -sS --max-time 10 "https://$DOMINIO/saude"; then
    echo
    echo "OK: https://$DOMINIO/mcp está no ar."
else
    echo
    echo "ATENÇÃO: o HTTPS não respondeu. O MCP NÃO está acessível de fora."
    exit 1
fi
