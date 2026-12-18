#!/usr/bin/env bash
# Sobe o zap-claude para a VPS e roda o instalador lá.
#
#   cp deploy.conf.exemplo deploy.conf   # uma vez: VPS, chave SSH e (opcional) domínio
#   ./deploy.sh
#
# O token do MCP nasce aqui, em ~/.config/zap-claude/token (só leitura sua), e
# vai para a VPS uma única vez. Ele nunca é impresso no terminal.
set -euo pipefail

AQUI="$(cd "$(dirname "$0")" && pwd)"
# Configuração local (não vai para o git): copie deploy.conf.exemplo para deploy.conf e edite.
[ -f "$AQUI/deploy.conf" ] && source "$AQUI/deploy.conf"

VPS="${VPS:?defina VPS em deploy.conf (ex.: root@1.2.3.4)}"
KEY="${KEY:-$HOME/.ssh/id_ed25519}"
IP_VPS="${VPS#*@}"
DOMINIO="${DOMINIO:-zap.${IP_VPS//./-}.sslip.io}"
DESTINO="/root/zap-claude-src"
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
