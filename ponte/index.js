/**
 * Ponte do WhatsApp — Gestão Doutor Arla.
 *
 * Mantém uma sessão de WhatsApp por vendedor, pareada por QR Code (o Hub entra
 * como mais um aparelho, igual ao WhatsApp Web) e empurra cada mensagem para o
 * sistema — texto, foto, áudio, vídeo e documento, com o arquivo junto. O
 * vendedor continua usando o celular normalmente: o que ele escreve por lá
 * também chega aqui, e é isso que deixa a gerência acompanhar.
 *
 * Escuta só em 127.0.0.1 e exige o segredo compartilhado nos dois sentidos.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import express from 'express'
import multer from 'multer'
import pino from 'pino'
import QRCode from 'qrcode'
import { Boom } from '@hapi/boom'
// Biblioteca 7.x (pacote renomeado para "baileys"): é a versão que entende o
// identificador @lid, que o WhatsApp passou a usar nas conversas individuais.
// Na 6.x as mensagens desse formato chegavam sem conteúdo (Bad MAC).
import { makeWASocket, makeCacheableSignalKeyStore, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } from 'baileys'
import { usarSessaoSqlite, sessaoExiste } from './sessao-sqlite.js'

const executar = promisify(execFile)

const PORTA = Number(process.env.PONTE_PORTA || 3031)
const SEGREDO = process.env.PONTE_SEGREDO || ''
const SISTEMA = (process.env.PONTE_SISTEMA_URL || 'http://127.0.0.1').replace(/\/$/, '')
const PASTA = process.env.PONTE_PASTA || './sessoes'
// Acima disto só vai a etiqueta (abre no celular). O arquivo viaja em base64
// dentro do JSON — o firewall da hospedagem (ModSecurity) barra upload em
// formulário — e o PHP de lá tem 128 MB de memória para decodificar.
const LIMITE_ARQUIVO = 16 * 1024 * 1024
const HISTORICO_POR_CONVERSA = 200     // quantas mensagens antigas puxar por conversa ao parear

const log = pino({ level: process.env.PONTE_LOG || 'info' })

if (!SEGREDO) {
  log.error('PONTE_SEGREDO não definido — a ponte não sobe sem segredo.')
  process.exit(1)
}

/** @type {Map<string, {sock: any, estado: string, qr: string|null, numero: string|null}>} */
const sessoes = new Map()

/* ------------------------------------------------------------------ */
/* Falar com o sistema                                                 */
/* ------------------------------------------------------------------ */

const cabecalhos = { Accept: 'application/json', 'X-Ponte-Segredo': SEGREDO }

/** Avisa o sistema (JSON). Falha aqui nunca derruba a sessão. */
async function avisar(corpo) {
  try {
    const r = await fetch(`${SISTEMA}/webhooks/whatsapp-ponte`, {
      method: 'POST',
      headers: { ...cabecalhos, 'Content-Type': 'application/json' },
      body: JSON.stringify(corpo),
    })
    if (!r.ok) log.warn({ status: r.status }, 'sistema recusou o evento')
  } catch (e) {
    log.warn({ erro: e.message }, 'não consegui avisar o sistema')
  }
}

/**
 * Mensagem com arquivo: o conteúdo vai em base64 dentro do próprio JSON.
 * Formulário (multipart) com arquivo é barrado pelo firewall da hospedagem.
 */
async function avisarComArquivo(corpo, arquivo, nome, mime) {
  await avisar({ ...corpo, arquivoBase64: arquivo.toString('base64'), arquivoNome: nome || 'arquivo', arquivoMime: mime || 'application/octet-stream' })
}

/* ------------------------------------------------------------------ */
/* Ler o que o WhatsApp manda                                          */
/* ------------------------------------------------------------------ */

/**
 * O WhatsApp embrulha a mensagem em camadas: enviada por outro aparelho seu
 * (deviceSent), temporária (ephemeral), de ver uma vez, editada... O conteúdo
 * de verdade está lá dentro. Sem desembrulhar, tudo chega como "Mensagem".
 */
function desembrulhar(msg) {
  let m = msg || {}

  for (let i = 0; i < 6; i++) {
    const dentro = m.ephemeralMessage?.message
      || m.viewOnceMessage?.message
      || m.viewOnceMessageV2?.message
      || m.viewOnceMessageV2Extension?.message
      || m.documentWithCaptionMessage?.message
      || m.deviceSentMessage?.message
      || m.editedMessage?.message

    if (!dentro) break
    m = dentro
  }

  return m
}

/** Recado de sistema (recibo, reação, chave): não é conversa, não entra. */
function soProtocolo(msg) {
  const chaves = Object.keys(msg || {})
  if (!chaves.length) return true

  return chaves.every((k) => ['protocolMessage', 'senderKeyDistributionMessage', 'reactionMessage',
    'messageContextInfo', 'pollUpdateMessage'].includes(k))
}

const numero = (v) => (v === null || v === undefined ? null : Number(v.toString ? v.toString() : v) || null)

/** Texto, tipo e dados do arquivo, seja qual for o formato em que veio. */
function conteudo(m) {
  const msg = desembrulhar(m.message)

  if (soProtocolo(msg)) return { formato: 'ignorar' }

  const base = { formato: 'outro', texto: null, mime: null, nomeArquivo: null, tamanho: null, segundos: null, midia: null }

  if (msg.conversation) return { ...base, formato: 'texto', texto: msg.conversation }
  if (msg.extendedTextMessage?.text) return { ...base, formato: 'texto', texto: msg.extendedTextMessage.text }

  const img = msg.imageMessage
  if (img) return { ...base, formato: 'imagem', texto: img.caption || null, mime: img.mimetype, tamanho: numero(img.fileLength), midia: 'imageMessage' }

  const vid = msg.videoMessage
  if (vid) return { ...base, formato: 'video', texto: vid.caption || null, mime: vid.mimetype, tamanho: numero(vid.fileLength), segundos: numero(vid.seconds), midia: 'videoMessage' }

  const aud = msg.audioMessage
  if (aud) return { ...base, formato: 'audio', mime: aud.mimetype, tamanho: numero(aud.fileLength), segundos: numero(aud.seconds), midia: 'audioMessage' }

  const doc = msg.documentMessage
  if (doc) return { ...base, formato: 'documento', texto: doc.caption || null, mime: doc.mimetype, nomeArquivo: doc.fileName || null, tamanho: numero(doc.fileLength), midia: 'documentMessage' }

  const fig = msg.stickerMessage
  if (fig) return { ...base, formato: 'figurinha', mime: fig.mimetype || 'image/webp', tamanho: numero(fig.fileLength), midia: 'stickerMessage' }

  if (msg.locationMessage) return { ...base, formato: 'local', texto: [msg.locationMessage.name, msg.locationMessage.address].filter(Boolean).join(' — ') || null }
  if (msg.contactMessage) return { ...base, formato: 'contato', texto: msg.contactMessage.displayName || null }
  if (msg.buttonsResponseMessage?.selectedDisplayText) return { ...base, formato: 'texto', texto: msg.buttonsResponseMessage.selectedDisplayText }
  if (msg.listResponseMessage?.title) return { ...base, formato: 'texto', texto: msg.listResponseMessage.title }
  if (msg.templateButtonReplyMessage?.selectedDisplayText) return { ...base, formato: 'texto', texto: msg.templateButtonReplyMessage.selectedDisplayText }

  return base
}

/** A mensagem respondeu a outra? Devolve id e um resumo do que foi citado. */
function citacao(m) {
  const msg = desembrulhar(m.message)
  const ctx = Object.values(msg || {}).find((v) => v && typeof v === 'object' && v.contextInfo)?.contextInfo

  if (!ctx?.stanzaId) return {}

  const citada = desembrulhar(ctx.quotedMessage)
  const texto = citada.conversation || citada.extendedTextMessage?.text || citada.imageMessage?.caption
    || (citada.imageMessage ? 'Foto' : null) || (citada.audioMessage ? 'Áudio' : null)
    || (citada.videoMessage ? 'Vídeo' : null) || (citada.documentMessage ? (citada.documentMessage.fileName || 'Documento') : null)
    || 'Mensagem'

  return { citadaId: ctx.stanzaId, citadaTexto: String(texto).slice(0, 200) }
}

const soNumero = (jid) => (jid || '').split('@')[0].split(':')[0]

/**
 * Conversa individual. O WhatsApp usa dois formatos: o antigo
 * `5585...@s.whatsapp.net` e o novo `...@lid` (identificador que esconde o
 * telefone). Grupos (@g.us) e "status" ficam de fora: a caixa de entrada é
 * conversa com contato.
 */
const conversaIndividual = (jid) => typeof jid === 'string' && (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid'))
const ehGrupo = (jid) => typeof jid === 'string' && jid.endsWith('@g.us')
// Grupos entram, mas só os que o sistema pediu para seguir (ver /sessoes/:id/grupos).
const conversaValida = (jid) => conversaIndividual(jid) || ehGrupo(jid)

/* ------------------------------------------------------------------ */
/* Grupos                                                              */
/* ------------------------------------------------------------------ */

const arquivoGrupos = (id) => path.join(PASTA, `${id}-grupos.json`)

/** Grupos que o sistema pediu para acompanhar, por sessão. Persistido ao lado das credenciais. */
function gruposSeguidos(id) {
  try { return new Set(JSON.parse(fs.readFileSync(arquivoGrupos(id), 'utf8'))) } catch { return new Set() }
}
function salvarGruposSeguidos(id, conjunto) {
  fs.mkdirSync(PASTA, { recursive: true })
  fs.writeFileSync(arquivoGrupos(id), JSON.stringify([...conjunto]))
}

const resumoGrupo = (g) => ({ jid: g.id, nome: g.subject || null, participantes: Array.isArray(g.participants) ? g.participants.length : null })

/** Guarda nome/participantes dos grupos na sessão e avisa o sistema. */
async function lembrarGrupos(id, sessao, lista) {
  for (const g of lista || []) {
    if (!g?.id || !ehGrupo(g.id)) continue
    const atual = sessao.grupos.get(g.id) || { jid: g.id, nome: null, participantes: null }
    const novo = resumoGrupo(g)
    sessao.grupos.set(g.id, { jid: g.id, nome: novo.nome ?? atual.nome, participantes: novo.participantes ?? atual.participantes })
  }
  if (sessao.grupos.size) await avisar({ sessao: id, tipo: 'grupos', grupos: [...sessao.grupos.values()] })
}

/** Telefone de quem falou num grupo (quando dá para saber). */
function participanteDe(m) {
  const alt = m.key?.participantPn || m.key?.participantAlt
  if (typeof alt === 'string' && alt.endsWith('@s.whatsapp.net')) return soNumero(alt)
  const p = m.key?.participant || m.participant
  if (typeof p === 'string' && p.endsWith('@s.whatsapp.net')) return soNumero(p)
  return null
}

/**
 * Telefone de verdade por trás da conversa. No formato @lid ele vem num campo
 * ao lado (ou no mapa que o próprio Baileys mantém); quando não dá para
 * descobrir, devolve nulo e a conversa fica identificada só pelo @lid.
 */
async function telefoneDe(sock, m) {
  const jid = m.key?.remoteJid || ''

  if (jid.endsWith('@s.whatsapp.net')) return soNumero(jid)

  const alternativo = m.key?.remoteJidAlt || m.key?.senderPn || m.key?.participantPn
  if (typeof alternativo === 'string' && alternativo.endsWith('@s.whatsapp.net')) return soNumero(alternativo)

  try {
    const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid)
    if (typeof pn === 'string' && pn.includes('@')) return soNumero(pn)
  } catch {
    // mapa de LID não disponível
  }

  return null
}

/** Telefone por trás de um jid solto (@s.whatsapp.net direto; @lid pelo mapa do Baileys). */
async function telefoneDoJid(sock, jid) {
  if (typeof jid !== 'string') return null
  if (jid.endsWith('@s.whatsapp.net')) return soNumero(jid)
  try {
    const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(jid)
    if (typeof pn === 'string' && pn.includes('@')) return soNumero(pn)
  } catch {
    // mapa de LID não disponível
  }
  return null
}

// proto.WebMessageInfo.Status
const NOME_STATUS = { 0: 'erro', 1: 'pendente', 2: 'servidor', 3: 'entregue', 4: 'lida', 5: 'tocada' }

/** Baixa o arquivo da mensagem (foto, áudio...). Nulo se não der ou se for grande demais. */
async function baixarArquivo(sock, m, info) {
  if (!info.midia) return null
  if (info.tamanho && info.tamanho > LIMITE_ARQUIVO) return null

  try {
    const buffer = await downloadMediaMessage(m, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: sock.updateMediaMessage })
    if (!buffer || buffer.length > LIMITE_ARQUIVO) return null
    return buffer
  } catch (e) {
    log.warn({ id: m.key?.id, erro: e.message }, 'não consegui baixar o arquivo')
    return null
  }
}

/** Nome para o arquivo guardado quando o WhatsApp não manda um. */
function nomeParaArquivo(info) {
  if (info.nomeArquivo) return info.nomeArquivo
  const ext = (info.mime || '').split(';')[0].split('/')[1] || 'bin'
  const limpo = ext === 'jpeg' ? 'jpg' : ext === 'mpeg' ? 'mp3' : ext
  return `${info.formato}-${Date.now()}.${limpo}`
}

/** Repassa uma mensagem ao sistema — com o arquivo, quando houver. */
async function repassar(sock, id, m, { historico = false } = {}) {
  const jid = m.key?.remoteJid
  if (!conversaValida(jid)) return false

  const grupo = ehGrupo(jid)
  const sessao = sessoes.get(id)
  if (grupo && !sessao?.seguidos?.has(jid)) return false

  const info = conteudo(m)
  if (info.formato === 'ignorar') return false

  const telefone = grupo ? null : await telefoneDe(sock, m)
  const corpo = {
    sessao: id,
    tipo: 'mensagem',
    id: m.key.id,
    jid,
    contato: telefone || soNumero(jid),
    temTelefone: Boolean(telefone),
    nome: m.pushName || null,
    grupo,
    grupoNome: grupo ? sessao?.grupos?.get(jid)?.nome || null : null,
    participante: grupo ? participanteDe(m) : null,
    participanteJid: grupo ? m.key?.participant || null : null,
    minha: Boolean(m.key.fromMe),
    historico,
    formato: info.formato,
    texto: info.texto,
    mime: info.mime,
    nomeArquivo: info.nomeArquivo,
    tamanho: info.tamanho,
    segundos: info.segundos,
    em: Number(m.messageTimestamp) || Math.floor(Date.now() / 1000),
    ...citacao(m),
  }

  log.info({ id, jid, telefone, minha: corpo.minha, formato: info.formato, historico }, 'mensagem recebida')

  // Histórico antigo vai sem arquivo (seria baixar centenas de fotos de uma vez).
  const arquivo = historico ? null : await baixarArquivo(sock, m, info)
  if (arquivo) {
    await avisarComArquivo(corpo, arquivo, nomeParaArquivo(info), info.mime)
  } else {
    await avisar(corpo)
  }

  return true
}

/* ------------------------------------------------------------------ */
/* Sessões                                                             */
/* ------------------------------------------------------------------ */

async function abrirSessao(id, rotulo) {
  if (sessoes.has(id)) {
    const atual = sessoes.get(id)
    if (atual.estado === 'conectado' || atual.estado === 'aguardando_qr') return atual
  }

  // Sessão num banco SQLite único (ver sessao-sqlite.js): cada chave numa
  // linha, cada gravação numa transação — nada de arquivo truncado.
  const { state, saveCreds } = await usarSessaoSqlite(`${PASTA}/${id}`, log)
  const { version } = await fetchLatestBaileysVersion()

  // Quando um pacote não abre (chaves fora de sincronia logo depois de parear),
  // o WhatsApp permite pedir o reenvio ao remetente. Sem este contador, o
  // pedido não é feito e a mensagem se perde calada.
  const tentativas = new Map()
  const contadorDeTentativas = {
    get: (k) => tentativas.get(k),
    set: (k, v) => tentativas.set(k, v),
    del: (k) => tentativas.delete(k),
    flushAll: () => tentativas.clear(),
  }

  const sock = makeWASocket({
    version,
    // As chaves mais usadas ficam em memória; o banco é a fonte da verdade.
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })) },
    logger: pino({ level: 'silent' }),
    msgRetryCounterCache: contadorDeTentativas,
    retryRequestDelayMs: 2000,
    maxMsgRetryCount: 5,
    getMessage: async () => undefined,
    // Nome que aparece na lista de aparelhos conectados do celular do vendedor.
    browser: [rotulo || 'Gestão Doutor Arla', 'Chrome', '1.0.0'],
    // Ao parear, o WhatsApp manda as conversas recentes: é o que faz o
    // histórico aparecer de novo depois de uma desconexão.
    syncFullHistory: false,
    markOnlineOnConnect: false, // não rouba as notificações do celular dele
    generateHighQualityLinkPreview: false,
  })

  const sessao = { sock, estado: 'conectando', qr: null, numero: null, grupos: new Map(), seguidos: gruposSeguidos(id) }
  sessoes.set(id, sessao)

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u

    if (qr) {
      sessao.qr = await QRCode.toDataURL(qr, { margin: 1, width: 512 })
      sessao.estado = 'aguardando_qr'
      await avisar({ sessao: id, tipo: 'conexao', estado: 'aguardando_qr' })
    }

    if (connection === 'open') {
      sessao.estado = 'conectado'
      sessao.qr = null
      sessao.numero = soNumero(sock.user?.id)
      log.info({ id, numero: sessao.numero }, 'sessão conectada')
      await avisar({ sessao: id, tipo: 'conexao', estado: 'conectado', numero: sessao.numero })
      try {
        const todos = await sock.groupFetchAllParticipating()
        await lembrarGrupos(id, sessao, Object.values(todos || {}))
        log.info({ id, grupos: sessao.grupos.size, seguidos: sessao.seguidos.size }, 'grupos carregados')
      } catch (e) {
        log.warn({ id, erro: e.message }, 'não consegui listar os grupos')
      }
    }

    if (connection === 'close') {
      const motivo = new Boom(lastDisconnect?.error)?.output?.statusCode
      const deslogado = motivo === DisconnectReason.loggedOut
      sessao.estado = 'desconectado'
      sessoes.delete(id)
      await avisar({ sessao: id, tipo: 'conexao', estado: 'desconectado' })

      // Queda de rede: volta sozinho. Logout no celular: só com QR novo.
      if (!deslogado) {
        log.warn({ id, motivo }, 'sessão caiu — reconectando')
        setTimeout(() => abrirSessao(id, rotulo).catch((e) => log.error(e)), 4000)
      } else {
        log.warn({ id }, 'aparelho desconectado pelo celular — precisa parear de novo')
      }
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    log.info({ tipo: type, quantas: messages.length, de: messages.map((m) => m.key?.remoteJid) }, 'pacote de mensagens')
    if (type !== 'notify' && type !== 'append') return

    for (const m of messages) {
      await repassar(sock, id, m)
    }
  })

  // Conversas recentes que o WhatsApp manda ao parear: entram como histórico,
  // em lotes, sem contar como "não lida".
  sock.ev.on('messaging-history.set', async ({ messages }) => {
    const porConversa = new Map()
    for (const m of messages || []) {
      const jid = m.key?.remoteJid
      if (!conversaValida(jid)) continue
      const lista = porConversa.get(jid) || []
      lista.push(m)
      porConversa.set(jid, lista)
    }

    let total = 0
    for (const [, lista] of porConversa) {
      lista.sort((a, b) => Number(a.messageTimestamp) - Number(b.messageTimestamp))
      for (const m of lista.slice(-HISTORICO_POR_CONVERSA)) {
        if (await repassar(sock, id, m, { historico: true })) total++
      }
    }
    if (total) log.info({ id, total, conversas: porConversa.size }, 'histórico recebido')
  })

  // Andamento do que foi enviado daqui: aceito pelo servidor, entregue, lida.
  // "Enviado" na hora do envio só quer dizer que saiu do socket; é este evento
  // que diz se chegou de fato.
  sock.ev.on('messages.update', async (atualizacoes) => {
    for (const a of atualizacoes) {
      const status = a.update?.status
      if (status === undefined || status === null || !a.key?.id) continue
      await avisar({
        sessao: id, tipo: 'status', id: a.key.id, jid: a.key.remoteJid || null, minha: Boolean(a.key.fromMe),
        status: NOME_STATUS[status] || String(status), em: Math.floor(Date.now() / 1000),
      })
    }
  })

  // Em grupo o status acima é o do conjunto; quem recebeu/leu, um por um, vem aqui.
  sock.ev.on('message-receipt.update', async (recibos) => {
    for (const r of recibos) {
      if (!r.key?.id || !r.receipt?.userJid) continue
      const de = r.receipt.userJid
      await avisar({
        sessao: id, tipo: 'recibo', id: r.key.id, jid: r.key.remoteJid || null, minha: Boolean(r.key.fromMe),
        de, telefone: await telefoneDoJid(sock, de),
        entregueEm: Number(r.receipt.receiptTimestamp) || null,
        lidoEm: Number(r.receipt.readTimestamp) || null,
        tocadoEm: Number(r.receipt.playedTimestamp) || null,
      })
    }
  })

  sock.ev.on('groups.upsert', (grupos) => lembrarGrupos(id, sessao, grupos).catch((e) => log.warn({ erro: e.message }, 'grupos.upsert')))
  sock.ev.on('groups.update', (grupos) => lembrarGrupos(id, sessao, grupos).catch((e) => log.warn({ erro: e.message }, 'grupos.update')))

  // Agenda do vendedor: serve só para dar nome às conversas.
  sock.ev.on('contacts.upsert', async (contatos) => {
    const lista = contatos
      .filter((c) => conversaIndividual(c.id) && (c.name || c.notify))
      .map((c) => ({ numero: soNumero(c.id), jid: c.id, nome: c.name || c.notify }))

    if (lista.length) await avisar({ sessao: id, tipo: 'contatos', contatos: lista })
  })

  return sessao
}

/* ------------------------------------------------------------------ */
/* Enviar                                                              */
/* ------------------------------------------------------------------ */

/** Mensagem citada, do jeito mínimo que o WhatsApp aceita. */
function citada(req, destino) {
  const id = String(req.body?.citadaId || '').trim()
  if (!id) return undefined
  const texto = String(req.body?.citadaTexto || 'Mensagem')
  const minha = String(req.body?.citadaMinha || '') === '1'
  return { key: { remoteJid: destino, id, fromMe: minha }, message: { conversation: texto } }
}

/**
 * Áudio gravado no navegador (webm/opus) ou recebido em qualquer formato vira
 * AAC em m4a. Testado em 06/10/2026 com a biblioteca 7.0.0-rc14: ogg/opus —
 * o formato "oficial" de voz — chegava como "áudio não disponível" no celular
 * (mesmo com hashes conferidos byte a byte); MP3 e AAC tocavam, e só o AAC
 * aparece como mensagem de voz. Ver ponte-whatsapp/README.md.
 */
async function converterAudio(buffer) {
  const base = path.join(os.tmpdir(), `ponte-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const entrada = `${base}.in`
  const saida = `${base}.m4a`

  try {
    fs.writeFileSync(entrada, buffer)
    await executar('ffmpeg', ['-y', '-v', 'error', '-i', entrada, '-vn', '-c:a', 'aac', '-b:a', '64k', '-ar', '44100', '-ac', '1', '-movflags', '+faststart', '-f', 'ipod', saida], { timeout: 60000 })
    const m4a = fs.readFileSync(saida)
    const segundos = await duracaoEmSegundos(saida)
    return { m4a, segundos }
  } finally {
    for (const f of [entrada, saida]) {
      try { fs.unlinkSync(f) } catch { /* já não existe */ }
    }
  }
}

/** Duração do áudio, que o WhatsApp mostra no balão de voz. */
async function duracaoEmSegundos(arquivo) {
  try {
    const { stdout } = await executar('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', arquivo], { timeout: 20000 })
    const n = Math.round(parseFloat(String(stdout).trim()))
    return Number.isFinite(n) && n > 0 ? n : undefined
  } catch {
    return undefined
  }
}

const app = express()
app.use(express.json({ limit: '2mb' }))
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: LIMITE_ARQUIVO } })

app.use((req, res, next) => {
  if (req.get('X-Ponte-Segredo') !== SEGREDO) return res.status(403).json({ ok: false, erro: 'segredo inválido' })
  next()
})

app.get('/saude', (req, res) => res.json({ ok: true, sessoes: sessoes.size }))

app.post('/sessoes/:id/conectar', async (req, res) => {
  try {
    const sessao = await abrirSessao(req.params.id, req.body?.rotulo)

    // O QR pode levar um instante para nascer: espera até 10s por ele.
    for (let i = 0; i < 20 && !sessao.qr && sessao.estado !== 'conectado'; i++) {
      await new Promise((r) => setTimeout(r, 500))
    }

    res.json({ ok: true, estado: sessao.estado, qr: sessao.qr, numero: sessao.numero })
  } catch (e) {
    log.error({ erro: e.message }, 'falha ao abrir sessão')
    res.status(500).json({ ok: false, erro: e.message })
  }
})

app.get('/sessoes/:id', (req, res) => {
  const s = sessoes.get(req.params.id)
  res.json({ ok: true, estado: s?.estado || 'desconectado', qr: s?.qr || null, numero: s?.numero || null })
})

/** Para onde mandar: o endereço exato da conversa (pode ser @lid) ou o telefone. */
function destinoDe(req) {
  const jid = String(req.body?.jid || '').trim()
  const para = String(req.body?.para || '').replace(/\D/g, '')
  return conversaValida(jid) ? jid : (para ? `${para}@s.whatsapp.net` : null)
}

function sessaoPronta(req, res) {
  const s = sessoes.get(req.params.id)
  if (!s || s.estado !== 'conectado') {
    res.status(409).json({ ok: false, erro: 'WhatsApp não está conectado' })
    return null
  }
  return s
}

/**
 * Menções em grupo: recebe telefones (só dígitos) e devolve { texto, mentions }.
 * Em grupo com endereçamento por LID o WhatsApp espera "@<lid>" no texto e o
 * jid @lid em mentionedJid (é assim que os próprios aparelhos mandam); em grupo
 * por telefone, "@<telefone>" e <telefone>@s.whatsapp.net. O chamador escreve
 * sempre "@<telefone>" no texto e aqui trocamos pelo que o grupo precisa.
 * Telefone que não está no grupo fica como texto puro e vai em `naoEncontrados`.
 */
async function prepararMencoes(s, destino, texto, telefones) {
  const pedidos = [...new Set((telefones || []).map((t) => String(t).replace(/\D/g, '')).filter(Boolean))]
  if (!pedidos.length) return { texto, mentions: [], naoEncontrados: [] }
  if (!ehGrupo(destino)) {
    return { texto, mentions: pedidos.map((t) => `${t}@s.whatsapp.net`), naoEncontrados: [] }
  }
  const meta = await s.sock.groupMetadata(destino)
  const porTelefone = new Map()
  for (const p of meta.participants || []) {
    const id = p.id || ''
    let telefone = null
    if (id.endsWith('@s.whatsapp.net')) telefone = soNumero(id)
    else if (typeof p.phoneNumber === 'string' && p.phoneNumber.includes('@')) telefone = soNumero(p.phoneNumber)
    else {
      try {
        const pn = await s.sock.signalRepository?.lidMapping?.getPNForLID?.(id)
        if (typeof pn === 'string' && pn.includes('@')) telefone = soNumero(pn)
      } catch { /* sem mapa */ }
    }
    if (telefone) porTelefone.set(telefone, id)
  }
  const mentions = []
  const naoEncontrados = []
  let saida = texto
  for (const t of pedidos) {
    const jid = porTelefone.get(t)
    if (!jid) { naoEncontrados.push(t); continue }
    mentions.push(jid)
    const marcador = `@${soNumero(jid)}`
    saida = saida.split(`@${t}`).join(marcador)
  }
  return { texto: saida, mentions, naoEncontrados }
}

app.post('/sessoes/:id/enviar', async (req, res) => {
  const s = sessaoPronta(req, res)
  if (!s) return

  const destino = destinoDe(req)
  const texto = String(req.body?.texto || '')
  if (!destino || !texto) return res.status(422).json({ ok: false, erro: 'faltou o destinatário ou o texto' })

  try {
    const m = await prepararMencoes(s, destino, texto, req.body?.mencionar)
    const conteudo = m.mentions.length ? { text: m.texto, mentions: m.mentions } : { text: texto }
    const r = await s.sock.sendMessage(destino, conteudo, { quoted: citada(req, destino) })
    res.json({ ok: true, id: r?.key?.id, mencionados: m.mentions.length, naoEncontrados: m.naoEncontrados })
  } catch (e) {
    log.error({ erro: e.message }, 'falha ao enviar')
    res.status(500).json({ ok: false, erro: e.message })
  }
})

app.post('/sessoes/:id/enviar-midia', upload.single('arquivo'), async (req, res) => {
  const s = sessaoPronta(req, res)
  if (!s) return

  const destino = destinoDe(req)
  if (!destino || !req.file) return res.status(422).json({ ok: false, erro: 'faltou o destinatário ou o arquivo' })

  const tipo = String(req.body?.tipo || 'documento')
  const mime = String(req.body?.mime || req.file.mimetype || 'application/octet-stream')
  const nome = String(req.body?.nome || req.file.originalname || 'arquivo')
  const legenda = String(req.body?.legenda || '') || undefined
  const voz = String(req.body?.voz || '') === '1'

  try {
    let mensagem
    if (tipo === 'audio') {
      const { m4a, segundos } = await converterAudio(req.file.buffer)
      mensagem = { audio: m4a, ptt: voz, mimetype: 'audio/mp4', seconds: segundos }
      log.info({ id: req.params.id, voz, bytesEntrada: req.file.buffer.length, bytesSaida: m4a.length, segundos }, 'áudio convertido')
    } else if (tipo === 'imagem') {
      mensagem = { image: req.file.buffer, caption: legenda }
    } else if (tipo === 'video') {
      mensagem = { video: req.file.buffer, caption: legenda }
    } else {
      mensagem = { document: req.file.buffer, mimetype: mime, fileName: nome, caption: legenda }
    }

    const r = await s.sock.sendMessage(destino, mensagem, { quoted: citada(req, destino) })
    // O que o WhatsApp registrou sobre o arquivo: sem url/directPath o upload
    // não aconteceu e o destinatário vê "mídia não disponível".
    const midia = Object.values(r?.message || {}).find((v) => v && typeof v === 'object' && ('url' in v || 'directPath' in v)) || {}
    log.info({ id: req.params.id, tipo, destino, waId: r?.key?.id, url: midia.url ? midia.url.slice(0, 60) : null,
      directPath: midia.directPath ? midia.directPath.slice(0, 60) : null, bytes: midia.fileLength ? String(midia.fileLength) : null,
      mimetype: midia.mimetype, temChave: Boolean(midia.mediaKey), temSha: Boolean(midia.fileEncSha256) }, 'arquivo enviado')

    // Diagnóstico: a própria ponte consegue baixar e decifrar o que mandou?
    if (String(req.body?.conferir || '') === '1' && r) {
      try {
        const volta = await downloadMediaMessage(r, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: s.sock.updateMediaMessage })
        // Hashes que o celular confere: do conteúdo (fileSha256) e do pacote cifrado (fileEncSha256).
        const { createHash } = await import('node:crypto')
        const shaConteudo = createHash('sha256').update(volta).digest('base64')
        const cifrado = Buffer.from(await (await fetch(midia.url)).arrayBuffer())
        const shaCifrado = createHash('sha256').update(cifrado).digest('base64')
        log.info({ waId: r?.key?.id, bytesBaixados: volta?.length || 0,
          shaConteudoBate: shaConteudo === Buffer.from(midia.fileSha256 || []).toString('base64'),
          shaCifradoBate: shaCifrado === Buffer.from(midia.fileEncSha256 || []).toString('base64'),
          bytesCifrado: cifrado.length, fileLength: String(midia.fileLength || '') }, 'conferência: baixei o que mandei')
      } catch (e) {
        log.warn({ waId: r?.key?.id, erro: e.message }, 'conferência: NÃO consegui baixar o que mandei')
      }
    }
    res.json({ ok: true, id: r?.key?.id })
  } catch (e) {
    log.error({ erro: e.message, tipo }, 'falha ao enviar arquivo')
    res.status(500).json({ ok: false, erro: e.message })
  }
})

/** Foto do perfil do contato, já baixada (o WhatsApp dá uma URL que expira). */
app.post('/sessoes/:id/foto', async (req, res) => {
  const s = sessaoPronta(req, res)
  if (!s) return

  const jid = String(req.body?.jid || '')
  if (!conversaValida(jid)) return res.status(422).json({ ok: false, erro: 'conversa inválida' })

  try {
    const url = await s.sock.profilePictureUrl(jid, 'image').catch(() => null)
    if (!url) return res.json({ ok: true, base64: null }) // sem foto ou escondida

    const r = await fetch(url)
    if (!r.ok) return res.json({ ok: true, base64: null })
    const bytes = Buffer.from(await r.arrayBuffer())
    if (bytes.length > 2 * 1024 * 1024) return res.json({ ok: true, base64: null })

    res.json({ ok: true, base64: bytes.toString('base64'), mime: r.headers.get('content-type') || 'image/jpeg' })
  } catch (e) {
    log.warn({ erro: e.message }, 'falha ao buscar foto do perfil')
    res.json({ ok: true, base64: null })
  }
})

/** O vendedor abriu a conversa no Hub: o cliente vê o ✓✓ azul. */
app.post('/sessoes/:id/ler', async (req, res) => {
  const s = sessaoPronta(req, res)
  if (!s) return

  const jid = String(req.body?.jid || '')
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.filter(Boolean) : []
  if (!conversaValida(jid) || !ids.length) return res.status(422).json({ ok: false, erro: 'faltou a conversa ou as mensagens' })

  try {
    await s.sock.readMessages(ids.map((id) => ({ remoteJid: jid, id, fromMe: false })))
    res.json({ ok: true, lidas: ids.length })
  } catch (e) {
    log.warn({ erro: e.message }, 'falha ao marcar como lida')
    res.status(500).json({ ok: false, erro: e.message })
  }
})

/** Grupos conhecidos da sessão e quais estão sendo seguidos. */
app.get('/sessoes/:id/grupos', (req, res) => {
  const s = sessoes.get(req.params.id)
  if (!s) return res.status(404).json({ ok: false, erro: 'sessão não existe' })
  res.json({ ok: true, grupos: [...s.grupos.values()].map((g) => ({ ...g, seguido: s.seguidos.has(g.jid) })) })
})

/** Define a lista completa de grupos a seguir: { jids: ["...@g.us"] }. */
/** Quem está num grupo: telefone (quando o WhatsApp deixa ver), jid e se é admin. */
app.get('/sessoes/:id/grupos/:jid/participantes', async (req, res) => {
  const s = sessaoPronta(req, res)
  if (!s) return
  const jid = String(req.params.jid || '')
  if (!ehGrupo(jid)) return res.status(422).json({ ok: false, erro: 'não é um grupo' })
  try {
    const meta = await s.sock.groupMetadata(jid)
    const participantes = []
    for (const p of meta.participants || []) {
      const id = p.id || ''
      let telefone = null
      if (id.endsWith('@s.whatsapp.net')) telefone = soNumero(id)
      else if (typeof p.phoneNumber === 'string' && p.phoneNumber.includes('@')) telefone = soNumero(p.phoneNumber)
      else {
        try {
          const pn = await s.sock.signalRepository?.lidMapping?.getPNForLID?.(id)
          if (typeof pn === 'string' && pn.includes('@')) telefone = soNumero(pn)
        } catch { /* sem mapa para esse LID */ }
      }
      participantes.push({ jid: id, telefone: telefone || null, admin: p.admin || null })
    }
    await lembrarGrupos(req.params.id, s, [meta])
    res.json({ ok: true, jid, nome: meta.subject || null, participantes })
  } catch (e) {
    log.warn({ erro: e.message, jid }, 'falha ao buscar participantes do grupo')
    res.status(502).json({ ok: false, erro: `não consegui ler o grupo: ${e.message}` })
  }
})

app.put('/sessoes/:id/grupos', (req, res) => {
  const s = sessoes.get(req.params.id)
  if (!s) return res.status(404).json({ ok: false, erro: 'sessão não existe' })
  const jids = Array.isArray(req.body?.jids) ? req.body.jids.filter(ehGrupo) : null
  if (!jids) return res.status(422).json({ ok: false, erro: 'faltou a lista jids' })
  s.seguidos = new Set(jids)
  salvarGruposSeguidos(req.params.id, s.seguidos)
  log.info({ id: req.params.id, seguidos: jids.length }, 'grupos seguidos atualizados')
  res.json({ ok: true, seguidos: [...s.seguidos] })
})

app.delete('/sessoes/:id', async (req, res) => {
  const s = sessoes.get(req.params.id)
  try {
    await s?.sock?.logout()
  } catch (e) {
    log.warn({ erro: e.message }, 'logout falhou (sessão já estava fora)')
  }
  sessoes.delete(req.params.id)
  res.json({ ok: true })
})

/**
 * Ao subir, reabre sozinha toda sessão que já foi pareada — reinício do serviço
 * ou da máquina não pode exigir que alguém volte a ler o QR Code.
 */
async function restaurarSessoes() {
  let pastas = []
  try {
    pastas = fs.readdirSync(PASTA, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return // ainda não há nenhuma sessão
  }

  for (const id of pastas) {
    if (!sessaoExiste(`${PASTA}/${id}`)) continue

    try {
      log.info({ id }, 'restaurando sessão')
      await abrirSessao(id)
    } catch (e) {
      log.error({ id, erro: e.message }, 'falha ao restaurar sessão')
    }
  }
}

// Só no servidor: nada de expor a ponte para a internet.
app.listen(PORTA, '127.0.0.1', async () => {
  log.info(`ponte ouvindo em 127.0.0.1:${PORTA}`)
  await restaurarSessoes()
})
