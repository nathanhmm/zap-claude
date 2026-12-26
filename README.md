# zap-claude — WhatsApp do Nathan dentro do Claude

Deixa o Claude (Claude Code no Mac, claude.ai no navegador e no celular) **enviar
mensagens pelo seu WhatsApp** e ver com quem você conversou. Você diz "manda uma
mensagem pra Mayara dizendo X", o Claude acha o contato, confirma e envia.

É o mesmo desenho da ponte do Pátio Oficina, numa instância **separada e isolada**
na VPS (usuário, pasta, portas e segredo próprios), mais uma camada MCP por cima.

```
Claude ──HTTPS + token──> nginx ──> zap-mcp (127.0.0.1:3051) ──segredo──> zap-ponte (127.0.0.1:3050) ──> WhatsApp
                                          ▲                                   │
                                          └──── eventos (mensagens, contatos) ─┘
```

| Peça | Onde | O que faz |
|------|------|-----------|
| `ponte/` | `/opt/zap-claude/ponte`, serviço `zap-ponte` | Cópia fiel da ponte do Pátio (Baileys). Pareia por QR, envia, recebe. |
| `mcp/` | `/opt/zap-claude/mcp`, serviço `zap-mcp` | Servidor MCP. Guarda contatos e mensagens em `/opt/zap-claude/dados`. |
| nginx | `zap.179-236-251-209.sslip.io` | Só deixa passar `/mcp` e `/saude`, em HTTPS. |

## Instalar / atualizar

Pré-requisitos: uma VPS Ubuntu 22.04/24.04 com acesso root por chave SSH, e o
[Claude Code](https://claude.com/claude-code) instalado no seu computador.

```bash
cp deploy.conf.exemplo deploy.conf   # preencha VPS e KEY (e DOMINIO, se tiver um)
./deploy.sh
```

Isso gera o token do MCP em `~/.config/zap-claude/token` (uma vez), copia o código
para a VPS e roda `instalar-vps.sh` lá como root. Rodar de novo só atualiza.
Sem `DOMINIO`, o MCP sobe em `zap.<IP-com-traços>.sslip.io`, que funciona sem
configurar DNS. Para usar um domínio seu, aponte um registro A para o IP da VPS
e coloque-o em `deploy.conf`.

Nos exemplos abaixo, troque `zap.179-236-251-209.sslip.io` pelo domínio que o
deploy imprimir no final.

## Ligar no Claude Code (este Mac)

```bash
claude mcp add --transport http --scope user zap-whatsapp https://zap.179-236-251-209.sslip.io/mcp --header "Authorization: Bearer $(cat ~/.config/zap-claude/token)"
```

Abra uma sessão nova depois disso: as ferramentas `whatsapp_*` aparecem nela.

## Ligar no claude.ai (navegador e celular)

Configurações > Conectores > Adicionar conector personalizado, com a URL
`https://zap.179-236-251-209.sslip.io/t/<token>/mcp` (o token vai no caminho porque
ali não dá para mandar cabeçalho). O token está em `~/.config/zap-claude/token`.

## Parear o número

Na conversa com o Claude: "conecta o WhatsApp". Ele chama `whatsapp_conectar` e
mostra o QR Code; leia em WhatsApp > Aparelhos conectados > Conectar aparelho.
A sessão fica salva em `/opt/zap-claude/sessoes` e volta sozinha depois de
reinício. Se o celular ficar ~14 dias sem internet, precisa parear de novo.

## Ferramentas que o Claude ganha

- `whatsapp_status` — conectado? qual número?
- `whatsapp_conectar` — QR Code para parear
- `whatsapp_buscar_contato` — acha pessoa por nome ou dígitos do telefone
- `whatsapp_enviar` — envia texto (telefone com DDI+DDD ou jid); em grupo, `mencionar: [telefones]` marca pessoas (escreva `@<telefone>` no texto)
- `whatsapp_conversas_recentes` — últimas conversas, uma linha por contato
- `whatsapp_mensagens` — histórico com um contato
- `whatsapp_desconectar` — sai da sessão (só a pedido)
- `whatsapp_lista_ver` / `whatsapp_lista_editar` — listas de contatos (ex.: "Parceiros MEPPI")
- `whatsapp_enviar_lista` — a mesma mensagem para toda a lista, um por um, com intervalo
  aleatório (`LOTE_MIN_SEG`/`LOTE_MAX_SEG`, padrão 5 a 15 s); `{nome}` vira o primeiro nome
- `whatsapp_lote_status` — quem já recebeu e quem falhou; passou do limite da hora, o lote pausa
  sozinho e retoma quando a hora vira
- `whatsapp_entregas` — confirma se cada envio chegou de fato (pendente → no servidor → entregue → lida;
  em grupo, quem recebeu e quem leu, um por um). "Enviado" na hora do envio só quer dizer que saiu
  do socket; é esta ferramenta que diz se a pessoa recebeu, sem precisar perguntar a ela
- `whatsapp_enviar_arquivo` — imagem, vídeo ou documento com legenda, para pessoa ou grupo seguido;
  o arquivo sobe antes por `POST /t/<token>/enviar/arquivos?nome=x.jpg` (corpo cru, até 20 MB) ou vai
  em base64 na própria chamada. Listas também aceitam grupos seguidos, e `whatsapp_enviar_lista`
  aceita um arquivo junto com o texto
- `whatsapp_grupos` — lista os grupos e marca quais seguir; só grupos seguidos têm mensagens
  e arquivos guardados e aceitam envio
- `whatsapp_grupo_participantes` — telefones de quem está num grupo (seguido ou não), com opção de guardar numa lista
- `whatsapp_arquivos` / `whatsapp_arquivo` — fotos, áudios, vídeos e documentos recebidos depois
  do pareamento ficam em `dados/arquivos/<contato>/` (até `ARQUIVOS_MAX_MB`, padrão 2 GB);
  imagem e áudio voltam na própria resposta, o resto como link `/t/<token>/arquivos/<id>`

## Travas de segurança

- **Limite de 30 envios por hora** (`ENVIOS_POR_HORA` no `.env` do MCP). Serve
  para evitar banimento e para um engano não virar disparo.
- Cada envio fica registrado em `/opt/zap-claude/dados/envios.jsonl`.
- O Claude só envia o que você pediu explicitamente e resolve o contato antes.
- A ponte e o MCP escutam só em 127.0.0.1; a internet só vê `/mcp` via nginx com token.
- Os contatos só ganham nome depois que o WhatsApp sincroniza a agenda (logo
  após parear) ou quando a pessoa te escreve. Antes disso, passe o número.

## Limites conhecidos (herdados da ponte)

- **Grupos só os seguidos**: a ponte ignora todo grupo até você marcá-lo em `whatsapp_grupos`.
  Em grupo, quem falou aparece pelo nome do WhatsApp; o telefone nem sempre vem (formato @lid).
- Mídia: o arquivo fica guardado, mas o conteúdo não é interpretado. Áudio não é transcrito nem
  imagem descrita automaticamente; você pede o arquivo e o Claude vê a imagem ou ouve o áudio
  só quando o cliente suporta isso. Vídeo e documento vêm como link.
- Histórico antigo não vem: começa do dia do pareamento.
- Biblioteca não oficial (Baileys): fora dos termos da Meta. Risco baixo em uso
  normal, alto em disparo em massa. Prefira um número secundário.

## Operação

```bash
ssh -i ~/.ssh/gestao_deploy root@179.236.251.209 'systemctl status zap-ponte zap-mcp; tail -n 30 /opt/zap-claude/logs/zap-mcp.log'
```

Logs em `/opt/zap-claude/logs/`, rodados pelo logrotate a cada 50 MB (5 cópias comprimidas). Segredos em `/opt/zap-claude/{ponte,mcp}/.env`.

A sessão do WhatsApp fica num único banco SQLite, `/opt/zap-claude/sessoes/claude/sessao.sqlite` (SQLite embutido no Node, sem dependência extra): cada chave é uma linha e cada gravação uma transação, então uma queda no meio não deixa chave truncada. Instalações antigas, com a sessão espalhada em milhares de `.json`, são importadas para o banco na primeira subida; os `.json` antigos podem ser apagados depois.

Se mesmo assim a ponte parar de receber mensagens (log cheio de `Bad MAC`, "Aguardando mensagem" no celular de quem recebe), a sessão corrompeu: pare a ponte, tire a pasta `/opt/zap-claude/sessoes/claude` **para fora** de `sessoes/` (a ponte carrega toda pasta que estiver lá como sessão), suba de novo e pareie com `whatsapp_conectar`. Grupos seguidos, listas e mensagens guardadas não se perdem.
