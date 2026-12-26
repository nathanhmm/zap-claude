/**
 * zap-claude — servidor MCP por cima da ponte do WhatsApp.
 *
 * Papel: o Claude (Claude Code, claude.ai, celular) fala com este servidor por
 * HTTPS com um token; este servidor fala com a ponte (Baileys) em 127.0.0.1 com
 * o segredo compartilhado. A ponte empurra para cá tudo que chega no WhatsApp
 * (mensagens, contatos, estado da conexão), e isso fica guardado em arquivos
 * simples na pasta DADOS para dar nome aos contatos e mostrar as conversas.
 *
 * Escuta só em 127.0.0.1: quem expõe para fora é o nginx, e só as rotas /mcp.
 */

import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'

/* ------------------------------------------------------------------ */
/* Configuração                                                        */
/* ------------------------------------------------------------------ */

const PORTA = Number(process.env.MCP_PORTA || 3051)
const TOKEN = process.env.MCP_TOKEN || ''
const PONTE_URL = (process.env.PONTE_URL || 'http://127.0.0.1:3050').replace(/\/$/, '')
const PONTE_SEGREDO = process.env.PONTE_SEGREDO || ''
const SESSAO = process.env.PONTE_SESSAO || 'claude'
const DADOS = process.env.DADOS || './dados'
const ENVIOS_POR_HORA = Number(process.env.ENVIOS_POR_HORA || 30)
const MAX_MENSAGENS = Number(process.env.MAX_MENSAGENS || 20000)
// Arquivos recebidos (foto, áudio, documento) ficam em DADOS/arquivos até este total; depois só a etiqueta.
const ARQUIVOS_MAX_BYTES = Number(process.env.ARQUIVOS_MAX_MB || 2048) * 1024 * 1024
// Endereço público (https://dominio) para montar links de download; vazio = só o caminho.
const URL_PUBLICA = (process.env.MCP_URL_PUBLICA || '').replace(/\/$/, '')

if (!TOKEN || TOKEN.length < 32) {
  console.error('MCP_TOKEN ausente ou curto demais (mínimo 32 caracteres) — não subo sem ele.')
  process.exit(1)
}
if (!PONTE_SEGREDO) {
  console.error('PONTE_SEGREDO ausente — preciso dele para falar com a ponte.')
  process.exit(1)
}

fs.mkdirSync(DADOS, { recursive: true })
const ARQ_CONTATOS = path.join(DADOS, 'contatos.json')
const ARQ_MENSAGENS = path.join(DADOS, 'mensagens.jsonl')
const ARQ_ENVIOS = path.join(DADOS, 'envios.jsonl')
const ARQ_ESTADO = path.join(DADOS, 'estado.json')
const ARQ_LISTAS = path.join(DADOS, 'listas.json')
const ARQ_LOTES = path.join(DADOS, 'lotes.json')
const ARQ_GRUPOS = path.join(DADOS, 'grupos.json')
const PASTA_ARQUIVOS = path.join(DADOS, 'arquivos')
const PASTA_ENVIAVEIS = path.join(DADOS, 'para-enviar')
const ARQ_ENVIAVEIS = path.join(DADOS, 'enviaveis.json')
const ARQ_ENTREGAS = path.join(DADOS, 'entregas.json')
const MAX_ENTREGAS = 3000
const ENVIAVEL_MAX_BYTES = 20 * 1024 * 1024
fs.mkdirSync(PASTA_ARQUIVOS, { recursive: true })
const INTERVALO_LOTE = [Number(process.env.LOTE_MIN_SEG || 5), Number(process.env.LOTE_MAX_SEG || 15)]

const log = (nivel, msg, extra = {}) =>
  console.log(JSON.stringify({ em: new Date().toISOString(), nivel, msg, ...extra }))

/* ------------------------------------------------------------------ */
/* Memória: contatos, mensagens, estado                                */
/* ------------------------------------------------------------------ */

/** @type {Map<string, {numero:string, jid:string, nome:string|null, apelido:string|null, ultimoEm:number}>} */
const contatos = new Map()
/** @type {Array<{id:string, jid:string, contato:string, nome:string|null, minha:boolean, formato:string, texto:string|null, em:number}>} */
let mensagens = []
/** ids das mensagens em memória, para não guardar a mesma duas vezes */
let idsMensagens = new Set()
let estado = { conexao: 'desconhecido', numero: null, desde: null }
/** @type {Record<string, Array<{numero:string, nome:string|null}>>} */
let listas = {}
/** @type {Record<string, {id:string, lista:string, texto:string, iniciado:string, terminado:string|null, itens:Array<{numero:string, nome:string|null, estado:string, erro?:string, em?:string}>}>} */
let lotes = {}
/** @type {{conhecidos: Record<string,{jid:string,nome:string|null,participantes:number|null}>, seguidos: string[]}} */
let grupos = { conhecidos: {}, seguidos: [] }
let bytesArquivos = 0
/** arquivos subidos para enviar: id -> {nome, mime, tamanho, caminho, em} */
let enviaveis = {}
/**
 * Andamento do que foi enviado daqui, por id de mensagem: status do conjunto
 * (pendente → servidor → entregue → lida) e, em grupo, o recibo de cada pessoa.
 * @type {Record<string, {status:string|null, em:number, jid:string|null, recibos:Record<string,{nome:string|null, entregue:number|null, lido:number|null, tocado:number|null}>}>}
 */
let entregas = {}

function carregar() {
  try { grupos = { conhecidos: {}, seguidos: [], ...JSON.parse(fs.readFileSync(ARQ_GRUPOS, 'utf8')) } } catch { /* primeira vez */ }
  bytesArquivos = tamanhoDaPasta(PASTA_ARQUIVOS)
  try { listas = JSON.parse(fs.readFileSync(ARQ_LISTAS, 'utf8')) } catch { /* primeira vez */ }
  try { lotes = JSON.parse(fs.readFileSync(ARQ_LOTES, 'utf8')) } catch { /* primeira vez */ }
  try { enviaveis = JSON.parse(fs.readFileSync(ARQ_ENVIAVEIS, 'utf8')) } catch { /* primeira vez */ }
  try { entregas = JSON.parse(fs.readFileSync(ARQ_ENTREGAS, 'utf8')) } catch { /* primeira vez */ }
  try {
    for (const c of JSON.parse(fs.readFileSync(ARQ_CONTATOS, 'utf8'))) contatos.set(c.numero, c)
  } catch { /* primeira vez */ }
  try {
    // O histórico chega de novo a cada reconexão da ponte; a mesma mensagem (mesmo id) só conta uma vez.
    const linhas = fs.readFileSync(ARQ_MENSAGENS, 'utf8').split('\n').filter(Boolean)
    const unicas = []
    const vistos = new Set()
    for (const l of linhas) {
      let m
      try { m = JSON.parse(l) } catch { continue }
      if (m.id && vistos.has(m.id)) continue
      if (m.id) vistos.add(m.id)
      unicas.push(m)
    }
    if (unicas.length < linhas.length) {
      fs.writeFileSync(ARQ_MENSAGENS, unicas.map((m) => JSON.stringify(m)).join('\n') + '\n')
      log('info', 'mensagens repetidas removidas do arquivo', { antes: linhas.length, depois: unicas.length })
    }
    mensagens = unicas.slice(-MAX_MENSAGENS)
  } catch { /* primeira vez */ }
  idsMensagens = new Set(mensagens.map((m) => m.id).filter(Boolean))
  try {
    estado = { ...estado, ...JSON.parse(fs.readFileSync(ARQ_ESTADO, 'utf8')) }
  } catch { /* primeira vez */ }
  log('info', 'dados carregados', { contatos: contatos.size, mensagens: mensagens.length })
}

let salvarContatosAgendado = null
function salvarContatos() {
  clearTimeout(salvarContatosAgendado)
  salvarContatosAgendado = setTimeout(() => {
    fs.writeFileSync(ARQ_CONTATOS, JSON.stringify([...contatos.values()]))
  }, 1500)
}
const salvarEstado = () => fs.writeFileSync(ARQ_ESTADO, JSON.stringify(estado))
let salvarEntregasAgendado = null
function salvarEntregas() {
  clearTimeout(salvarEntregasAgendado)
  salvarEntregasAgendado = setTimeout(() => {
    const ids = Object.keys(entregas)
    if (ids.length > MAX_ENTREGAS) {
      for (const id of ids.sort((a, b) => entregas[a].em - entregas[b].em).slice(0, ids.length - MAX_ENTREGAS)) delete entregas[id]
    }
    fs.writeFileSync(ARQ_ENTREGAS, JSON.stringify(entregas))
  }, 1500)
}

const ORDEM_STATUS = { erro: -1, pendente: 0, servidor: 1, entregue: 2, lida: 3, tocada: 4 }
const entregaDe = (id, jid) => (entregas[id] ||= { status: null, em: Math.floor(Date.now() / 1000), jid: jid || null, recibos: {} })

/** Linha curta com o andamento de um envio: "✓✓ lida", "entregue a 3 de 4"... */
function descreverEntrega(id, grupo = false) {
  const e = id ? entregas[id] : null
  if (!e) return 'sem confirmação ainda'
  const r = Object.values(e.recibos)
  if (grupo) {
    const total = r.length
    const lidos = r.filter((x) => x.lido || x.tocado).length
    const entregues = r.filter((x) => x.entregue || x.lido || x.tocado).length
    if (!total) return e.status === 'erro' ? '✗ erro no envio' : (ORDEM_STATUS[e.status] ?? -2) >= ORDEM_STATUS.servidor ? 'no servidor, ninguém confirmou ainda' : e.status === 'pendente' ? '🕓 pendente (não saiu)' : 'sem confirmação ainda'
    return `entregue a ${entregues}, lida por ${lidos} (${total} com recibo)`
  }
  const st = e.status
  if (st === 'erro') return '✗ erro no envio'
  if (st === 'lida' || st === 'tocada') return '✓✓ lida'
  if (st === 'entregue') return '✓✓ entregue'
  if (st === 'servidor') return '✓ no servidor, não entregue ainda'
  if (st === 'pendente') return '🕓 pendente (não saiu)'
  return 'sem confirmação ainda'
}
const salvarListas = () => fs.writeFileSync(ARQ_LISTAS, JSON.stringify(listas, null, 1))
const salvarEnviaveis = () => fs.writeFileSync(ARQ_ENVIAVEIS, JSON.stringify(enviaveis, null, 1))
const salvarLotes = () => fs.writeFileSync(ARQ_LOTES, JSON.stringify(lotes))
const salvarGrupos = () => fs.writeFileSync(ARQ_GRUPOS, JSON.stringify(grupos, null, 1))

function tamanhoDaPasta(pasta) {
  let total = 0
  const andar = (p) => {
    for (const d of fs.readdirSync(p, { withFileTypes: true })) {
      const caminho = path.join(p, d.name)
      if (d.isDirectory()) andar(caminho)
      else total += fs.statSync(caminho).size
    }
  }
  try { andar(pasta) } catch { /* vazia */ }
  return total
}

const ehGrupo = (jid) => typeof jid === 'string' && jid.endsWith('@g.us')
const grupoSeguido = (jid) => grupos.seguidos.includes(jid)
const nomeGrupo = (jid) => grupos.conhecidos[jid]?.nome || null

/** Acha um grupo pelo jid, pelo número do jid ou por parte do nome (sem acento). */
function acharGrupo(ref) {
  const r = String(ref || '').trim()
  if (!r) return null
  if (grupos.conhecidos[r]) return grupos.conhecidos[r]
  const porNumero = Object.values(grupos.conhecidos).find((g) => soDigitos(g.jid) === soDigitos(r) && soDigitos(r))
  if (porNumero) return porNumero
  const alvo = semAcento(r)
  const candidatos = Object.values(grupos.conhecidos).filter((g) => semAcento(g.nome).includes(alvo))
  return candidatos.length === 1 ? candidatos[0] : candidatos.length > 1 ? { ambiguos: candidatos } : null
}

/** Manda para a ponte a lista completa de grupos a seguir. */
async function sincronizarGrupos() {
  try {
    await ponte('PUT', `/sessoes/${SESSAO}/grupos`, { jids: grupos.seguidos })
    log('info', 'grupos seguidos sincronizados com a ponte', { quantos: grupos.seguidos.length })
  } catch (e) {
    log('warn', 'não consegui sincronizar grupos com a ponte', { erro: e.message })
  }
}

const nomeSeguro = (s) => String(s || 'arquivo').replace(/[^\w.\-]+/g, '_').slice(0, 80)

/** Grava o arquivo que veio em base64; devolve a ficha dele ou null se não coube. */
function guardarArquivo(e) {
  if (!e.arquivoBase64) return null
  const buffer = Buffer.from(e.arquivoBase64, 'base64')
  if (bytesArquivos + buffer.length > ARQUIVOS_MAX_BYTES) {
    log('warn', 'arquivo descartado: pasta cheia', { id: e.id, tamanho: buffer.length })
    return null
  }
  const pastaContato = nomeSeguro(soDigitos(e.contato) || e.contato)
  const dir = path.join(PASTA_ARQUIVOS, pastaContato)
  fs.mkdirSync(dir, { recursive: true })
  const nome = `${Number(e.em) || Math.floor(Date.now() / 1000)}-${nomeSeguro(e.id)}-${nomeSeguro(e.arquivoNome)}`
  fs.writeFileSync(path.join(dir, nome), buffer)
  bytesArquivos += buffer.length
  return { caminho: `${pastaContato}/${nome}`, nome: e.arquivoNome || nome, mime: e.arquivoMime || e.mime || 'application/octet-stream', tamanho: buffer.length }
}

/** Guarda um arquivo que o usuário quer mandar (upload ou base64) e devolve o registro com id. */
function guardarEnviavel(buffer, nome, mime) {
  if (!buffer?.length) throw new Error('arquivo vazio')
  if (buffer.length > ENVIAVEL_MAX_BYTES) throw new Error(`arquivo acima de ${legivel(ENVIAVEL_MAX_BYTES)}`)
  fs.mkdirSync(PASTA_ENVIAVEIS, { recursive: true })
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const arquivo = `${id}-${nomeSeguro(nome)}`
  fs.writeFileSync(path.join(PASTA_ENVIAVEIS, arquivo), buffer)
  enviaveis[id] = { id, nome: nome || arquivo, mime: mime || 'application/octet-stream', tamanho: buffer.length, caminho: arquivo, em: Math.floor(Date.now() / 1000) }
  salvarEnviaveis()
  return enviaveis[id]
}

/** Acha algo para enviar: id de upload ou id de mensagem recebida com arquivo. */
function acharEnviavel(id) {
  const e = enviaveis[id]
  if (e) return { ...e, absoluto: path.join(PASTA_ENVIAVEIS, e.caminho) }
  const m = mensagens.find((x) => x.id === id && x.arquivo)
  if (m) return { id, nome: m.arquivo.nome, mime: m.arquivo.mime, tamanho: m.arquivo.tamanho, absoluto: path.join(PASTA_ARQUIVOS, m.arquivo.caminho) }
  return null
}

const tipoDeMime = (mime) => (mime || '').startsWith('image/') && mime !== 'image/webp' ? 'imagem' : (mime || '').startsWith('video/') ? 'video' : (mime || '').startsWith('audio/') ? 'audio' : 'documento'

/** Manda um arquivo (com legenda opcional) pela ponte. */
async function enviarArquivo(destino, env, legenda, lote = null) {
  if (!fs.existsSync(env.absoluto)) throw new Error('o arquivo não está mais no disco')
  const fd = new FormData()
  fd.append('arquivo', new Blob([fs.readFileSync(env.absoluto)], { type: env.mime }), env.nome)
  fd.append('tipo', tipoDeMime(env.mime))
  fd.append('mime', env.mime)
  fd.append('nome', env.nome)
  if (legenda) fd.append('legenda', legenda)
  if (destino.jid) fd.append('jid', destino.jid)
  if (destino.para) fd.append('para', destino.para)
  const r = await fetch(`${PONTE_URL}/sessoes/${SESSAO}/enviar-midia`, { method: 'POST', headers: { 'X-Ponte-Segredo': PONTE_SEGREDO }, body: fd })
  const json = await r.json().catch(() => ({}))
  if (!r.ok || json.ok === false) throw new Error(json.erro || `ponte respondeu ${r.status}`)
  envios.push(Date.now())
  const para = destino.para || destino.jid
  const registro = { em: Math.floor(Date.now() / 1000), para, nome: nomeDe(para), texto: legenda || null, arquivo: env.nome, id: json.id || null, lote }
  fs.appendFileSync(ARQ_ENVIOS, JSON.stringify(registro) + '\n')
  log('info', 'arquivo enviado', { para, arquivo: env.nome, id: registro.id, lote })
  return registro
}

const legivel = (bytes) => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`

const soDigitos = (s) => String(s || '').replace(/\D/g, '')
const semAcento = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

function lembrarContato({ numero, jid, nome, apelido, em }) {
  const chave = soDigitos(numero) || jid
  if (!chave) return
  const atual = contatos.get(chave) || { numero: chave, jid: jid || null, nome: null, apelido: null, ultimoEm: 0 }
  if (jid) atual.jid = jid
  if (nome) atual.nome = nome
  if (apelido && !atual.nome) atual.apelido = apelido
  if (em && em > atual.ultimoEm) atual.ultimoEm = em
  contatos.set(chave, atual)
  salvarContatos()
}

function guardarMensagem(m) {
  if (m.id && idsMensagens.has(m.id)) return false
  mensagens.push(m)
  if (m.id) idsMensagens.add(m.id)
  if (mensagens.length > MAX_MENSAGENS) {
    mensagens = mensagens.slice(-MAX_MENSAGENS)
    idsMensagens = new Set(mensagens.map((x) => x.id).filter(Boolean))
  }
  fs.appendFileSync(ARQ_MENSAGENS, JSON.stringify(m) + '\n')
  return true
}

const nomeDe = (numeroOuJid) => {
  if (ehGrupo(numeroOuJid)) return nomeGrupo(numeroOuJid)
  const c = contatos.get(soDigitos(numeroOuJid)) || [...contatos.values()].find((x) => x.jid === numeroOuJid)
  return c?.nome || c?.apelido || null
}

/** Como mostrar quem mandou uma mensagem guardada. */
const autorDe = (m) => {
  if (m.minha) return 'Eu'
  if (m.grupo) return m.participanteNome || nomeDe(m.participante) || m.participante || 'alguém'
  return nomeDe(m.contato) || m.nome || m.contato
}
const rotuloMensagem = (m) => (m.texto || `[${m.formato}]`) + (m.arquivo ? ` 📎${m.arquivo.nome} (${legivel(m.arquivo.tamanho)}, id ${m.id})` : '')

const quando = (em) => new Date(em * 1000).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })

/* ------------------------------------------------------------------ */
/* Falar com a ponte                                                   */
/* ------------------------------------------------------------------ */

async function ponte(metodo, caminho, corpo) {
  const r = await fetch(`${PONTE_URL}${caminho}`, {
    method: metodo,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Ponte-Segredo': PONTE_SEGREDO },
    body: corpo ? JSON.stringify(corpo) : undefined,
  })
  const json = await r.json().catch(() => ({}))
  if (!r.ok || json.ok === false) throw new Error(json.erro || `ponte respondeu ${r.status}`)
  return json
}

/* ------------------------------------------------------------------ */
/* Limite de envio (proteção contra banimento e contra engano)         */
/* ------------------------------------------------------------------ */

const envios = []
function podeEnviar() {
  const agora = Date.now()
  while (envios.length && agora - envios[0] > 3600_000) envios.shift()
  return envios.length < ENVIOS_POR_HORA
}

/** Envia um texto e registra. Lança erro se a ponte recusar. */
async function enviarUm(destino, corpo, lote = null, mencionar = []) {
  const r = await ponte('POST', `/sessoes/${SESSAO}/enviar`, { ...destino, texto: corpo, mencionar })
  envios.push(Date.now())
  const para = destino.para || destino.jid
  const registro = { em: Math.floor(Date.now() / 1000), para, nome: nomeDe(para), texto: corpo, id: r.id || null, lote }
  if (Array.isArray(r.naoEncontrados) && r.naoEncontrados.length) registro.mencoesNaoEncontradas = r.naoEncontrados
  fs.appendFileSync(ARQ_ENVIOS, JSON.stringify(registro) + '\n')
  log('info', 'mensagem enviada', { para, id: registro.id, lote })
  return registro
}

const primeiroNome = (nome) => String(nome || '').trim().split(/[\s-]+/)[0] || ''
const espera = (ms) => new Promise((r) => setTimeout(r, ms))

/** Dispara um lote em segundo plano, um por um, com intervalo aleatório. */
async function rodarLote(lote) {
  const env = lote.arquivo ? acharEnviavel(lote.arquivo) : null
  for (const item of lote.itens) {
    if (item.estado !== 'aguardando') continue
    // Passou do limite da hora: espera o envio mais antigo completar uma hora e segue.
    while (!podeEnviar()) {
      const ate = envios[0] + 3600_000 + 2000
      lote.pausadoAte = new Date(ate).toISOString()
      salvarLotes()
      await espera(Math.max(1000, ate - Date.now()))
    }
    lote.pausadoAte = null
    try {
      const destino = item.grupo ? { jid: item.numero } : { para: item.numero }
      const texto = (lote.texto || '').replaceAll('{nome}', item.grupo ? (item.nome || '') : primeiroNome(item.nome || nomeDe(item.numero)))
      const registro = env ? await enviarArquivo(destino, env, texto, lote.id) : await enviarUm(destino, texto, lote.id)
      item.id = registro.id || null
      item.estado = 'enviado'
      item.em = new Date().toISOString()
    } catch (e) {
      item.estado = 'falhou'
      item.erro = e.message
    }
    salvarLotes()
    const [min, max] = INTERVALO_LOTE
    await espera((min + Math.random() * (max - min)) * 1000)
  }
  lote.terminado = new Date().toISOString()
  salvarLotes()
  log('info', 'lote terminado', { id: lote.id, enviados: lote.itens.filter((i) => i.estado === 'enviado').length })
}

function resumoLote(l) {
  const n = (e) => l.itens.filter((i) => i.estado === e).length
  const linhas = l.itens.map((i) => `  ${i.estado === 'enviado' ? '✓' : i.estado === 'aguardando' ? '…' : '✗'} ${i.grupo ? '[grupo] ' : ''}${i.nome || i.numero} (${i.numero})${i.erro ? ` — ${i.erro}` : ''}${i.estado === 'enviado' ? ` — ${descreverEntrega(i.id, i.grupo)}` : ''}`)
  const pausa = !l.terminado && l.pausadoAte ? ` — pausado pelo limite da hora até ${quando(Math.floor(new Date(l.pausadoAte).getTime() / 1000))}` : ''
  const anexo = l.arquivo ? `\n📎 ${enviaveis[l.arquivo]?.nome || l.arquivo}` : ''
  return `Lote ${l.id} — lista "${l.lista}" — ${l.terminado ? 'terminado' : 'em andamento'}${pausa}${anexo}\nEnviados ${n('enviado')}, aguardando ${n('aguardando')}, falhou ${n('falhou')}, limite ${n('limite')}\n${linhas.join('\n')}`
}

/* ------------------------------------------------------------------ */
/* Ferramentas MCP                                                     */
/* ------------------------------------------------------------------ */

const texto = (t) => ({ content: [{ type: 'text', text: t }] })
const erro = (t) => ({ content: [{ type: 'text', text: t }], isError: true })

function resolverDestino(para) {
  const bruto = String(para || '').trim()
  if (bruto.endsWith('@s.whatsapp.net') || bruto.endsWith('@lid') || ehGrupo(bruto)) return { jid: bruto }
  if (bruto.includes('@')) return null
  const digitos = soDigitos(bruto)
  if (digitos.length >= 10 && digitos.length <= 15) return { para: digitos }
  return null
}

function buscarContatos(consulta, limite = 10) {
  const q = semAcento(consulta).trim()
  const qDigitos = soDigitos(consulta)
  const lista = [...contatos.values()]
    .map((c) => {
      const nome = semAcento(c.nome || c.apelido || '')
      let pontos = 0
      if (q && nome === q) pontos = 100
      else if (q && nome.startsWith(q)) pontos = 80
      else if (q && nome.split(/\s+/).some((p) => p.startsWith(q))) pontos = 60
      else if (q && nome.includes(q)) pontos = 40
      if (qDigitos.length >= 4 && c.numero.endsWith(qDigitos)) pontos = Math.max(pontos, 90)
      return { c, pontos }
    })
    .filter((x) => x.pontos > 0)
    .sort((a, b) => b.pontos - a.pontos || b.c.ultimoEm - a.c.ultimoEm)
    .slice(0, limite)
    .map(({ c }) => c)
  return lista
}

function criarServidor() {
  const server = new McpServer({ name: 'zap-claude', version: '1.0.0' })

  server.registerTool(
    'whatsapp_status',
    {
      title: 'Estado do WhatsApp',
      description: 'Diz se o WhatsApp está conectado na ponte, qual número está pareado e quantos contatos/mensagens já conheço.',
      inputSchema: {},
    },
    async () => {
      try {
        const s = await ponte('GET', `/sessoes/${SESSAO}`)
        return texto(
          `Conexão: ${s.estado}\nNúmero pareado: ${s.numero || '(nenhum)'}\nContatos conhecidos: ${contatos.size}\nMensagens guardadas: ${mensagens.length}\nEnvios na última hora: ${envios.length}/${ENVIOS_POR_HORA}`
        )
      } catch (e) {
        return erro(`Não consegui falar com a ponte: ${e.message}`)
      }
    }
  )

  server.registerTool(
    'whatsapp_conectar',
    {
      title: 'Parear o WhatsApp (QR Code)',
      description:
        'Abre (ou retoma) a sessão na ponte e devolve o QR Code para parear o celular em WhatsApp > Aparelhos conectados > Conectar aparelho. Se já estiver conectado, só confirma. Chame de novo se o QR expirar (dura cerca de 1 minuto).',
      inputSchema: {},
    },
    async () => {
      try {
        const s = await ponte('POST', `/sessoes/${SESSAO}/conectar`, { rotulo: 'Claude' })
        if (s.estado === 'conectado') return texto(`Já conectado como ${s.numero}.`)
        if (!s.qr) return texto(`Estado: ${s.estado}. O QR ainda não nasceu; tente de novo em alguns segundos.`)
        const base64 = String(s.qr).replace(/^data:image\/png;base64,/, '')
        return {
          content: [
            { type: 'text', text: 'Escaneie este QR Code no celular (WhatsApp > Aparelhos conectados > Conectar aparelho). Ele vale por ~1 minuto.' },
            { type: 'image', data: base64, mimeType: 'image/png' },
          ],
        }
      } catch (e) {
        return erro(`Falha ao abrir a sessão: ${e.message}`)
      }
    }
  )

  server.registerTool(
    'whatsapp_buscar_contato',
    {
      title: 'Buscar contato',
      description:
        'Procura um contato pelo nome (ou parte dele) ou pelos últimos dígitos do telefone. Use SEMPRE antes de enviar quando o usuário citar uma pessoa pelo nome; se vier mais de um resultado plausível, pergunte ao usuário qual é antes de enviar.',
      inputSchema: { consulta: z.string().min(2).describe('Nome, parte do nome ou dígitos do telefone') },
    },
    async ({ consulta }) => {
      const achados = buscarContatos(consulta)
      if (!achados.length) return texto(`Nenhum contato parecido com "${consulta}". Peça o número ao usuário (com DDI 55 e DDD).`)
      const linhas = achados.map((c) => {
        const ultima = [...mensagens].reverse().find((m) => m.contato === c.numero || m.jid === c.jid)
        const resumo = ultima ? ` — última: ${quando(ultima.em)} ${ultima.minha ? '(eu)' : ''} "${(ultima.texto || ultima.formato).slice(0, 60)}"` : ''
        return `• ${c.nome || c.apelido || '(sem nome)'} — ${c.numero}${c.jid && !c.jid.endsWith('@s.whatsapp.net') ? ` (jid ${c.jid})` : ''}${resumo}`
      })
      return texto(linhas.join('\n'))
    }
  )

  server.registerTool(
    'whatsapp_enviar',
    {
      title: 'Enviar mensagem de texto',
      description:
        'Envia um texto pelo WhatsApp pareado. "para" é o telefone com DDI e DDD (ex.: 5575981775467) ou o jid exato vindo de whatsapp_buscar_contato. Nunca invente número: resolva o contato antes. Só envie o que o usuário pediu explicitamente. Há um limite de envios por hora. Para marcar pessoas num grupo, escreva "@<telefone>" no texto (ex.: "@5585999990000, segue...") e passe os mesmos telefones em "mencionar"; a ponte troca pelo marcador que o grupo usa.',
      inputSchema: {
        para: z.string().describe('Telefone com DDI+DDD (só dígitos) ou jid'),
        texto: z.string().min(1).max(4000).describe('Texto da mensagem'),
        mencionar: z.array(z.string()).max(50).optional().describe('Telefones (só dígitos) das pessoas a marcar; cada um deve aparecer no texto como "@<telefone>"'),
      },
    },
    async ({ para, texto: corpo, mencionar = [] }) => {
      const destino = resolverDestino(para)
      if (!destino) return erro(`Destinatário inválido: "${para}". Use só dígitos com DDI+DDD (ex.: 5575981775467) ou um jid.`)
      if (destino.jid && ehGrupo(destino.jid) && !grupoSeguido(destino.jid)) return erro('Só envio para grupos que estão sendo seguidos (whatsapp_grupos).')
      if (!podeEnviar()) return erro(`Limite de ${ENVIOS_POR_HORA} envios por hora atingido. Espere um pouco.`)
      try {
        const registro = await enviarUm(destino, corpo, null, mencionar)
        const aviso = registro.mencoesNaoEncontradas?.length ? ` Atenção: não achei no grupo para marcar: ${registro.mencoesNaoEncontradas.join(', ')}.` : ''
        return texto(`Enviado para ${registro.nome ? `${registro.nome} (${registro.para})` : registro.para} (id ${registro.id || '?'}).${aviso} Confirme a entrega com whatsapp_entregas.`)
      } catch (e) {
        return erro(`Falha ao enviar: ${e.message}`)
      }
    }
  )

  server.registerTool(
    'whatsapp_enviar_arquivo',
    {
      title: 'Enviar imagem, vídeo ou documento',
      description:
        'Envia um arquivo (com legenda opcional) para uma pessoa ou grupo seguido. O arquivo vem por "arquivo" (id devolvido pelo upload em POST /t/<token>/enviar/arquivos, ou id de mensagem recebida com arquivo) ou por "base64" + "nome" + "mime". Só envie o que o usuário pediu explicitamente. Conta no limite de envios por hora.',
      inputSchema: {
        para: z.string().describe('Telefone com DDI+DDD (só dígitos), jid, ou nome de grupo seguido'),
        legenda: z.string().max(4000).default('').describe('Texto que acompanha o arquivo'),
        arquivo: z.string().optional().describe('Id de arquivo já guardado'),
        base64: z.string().optional().describe('Conteúdo do arquivo em base64 (até alguns MB)'),
        nome: z.string().optional().describe('Nome do arquivo, ex.: convite.jpg'),
        mime: z.string().optional().describe('Tipo, ex.: image/jpeg'),
      },
    },
    async ({ para, legenda, arquivo, base64, nome, mime }) => {
      let destino = resolverDestino(para)
      if (!destino) {
        const g = acharGrupo(para)
        if (g?.ambiguos) return erro(`Vários grupos combinam: ${g.ambiguos.map((x) => x.nome).join(', ')}.`)
        if (g) destino = { jid: g.jid }
      }
      if (!destino) return erro(`Destinatário inválido: "${para}".`)
      if (destino.jid && ehGrupo(destino.jid) && !grupoSeguido(destino.jid)) return erro('Só envio para grupos que estão sendo seguidos (whatsapp_grupos).')
      let env = null
      try {
        if (arquivo) env = acharEnviavel(arquivo)
        else if (base64) env = acharEnviavel(guardarEnviavel(Buffer.from(base64, 'base64'), nome || 'arquivo', mime).id)
      } catch (e) { return erro(e.message) }
      if (!env) return erro(arquivo ? `Não achei o arquivo "${arquivo}".` : 'Informe "arquivo" (id) ou "base64" com "nome" e "mime".')
      if (!podeEnviar()) return erro(`Limite de ${ENVIOS_POR_HORA} envios por hora atingido. Espere um pouco.`)
      try {
        const r = await enviarArquivo(destino, env, legenda)
        return texto(`Enviado "${env.nome}" (${tipoDeMime(env.mime)}, ${legivel(env.tamanho)}) para ${r.nome ? `${r.nome} (${r.para})` : r.para} (id ${r.id || '?'}). Confirme a entrega com whatsapp_entregas.`)
      } catch (e) {
        return erro(`Falha ao enviar: ${e.message}`)
      }
    }
  )

  server.registerTool(
    'whatsapp_lista_ver',
    {
      title: 'Ver listas de contatos',
      description: 'Mostra as listas de envio (ex.: "Parceiros MAP") e quem está em cada uma. Sem nome, lista todas.',
      inputSchema: { lista: z.string().optional().describe('Nome da lista; vazio = todas') },
    },
    async ({ lista }) => {
      const nomes = Object.keys(listas)
      if (!nomes.length) return texto('Nenhuma lista ainda. Crie uma com whatsapp_lista_editar.')
      const mostrar = lista ? nomes.filter((n) => semAcento(n) === semAcento(lista)) : nomes
      if (!mostrar.length) return erro(`Lista "${lista}" não existe. Existem: ${nomes.join(', ')}.`)
      return texto(
        mostrar
          .map((n) => `${n} (${listas[n].length}):\n` + (listas[n].map((m) => `  • ${m.grupo ? '[grupo] ' : ''}${m.nome || nomeDe(m.numero) || '(sem nome)'} — ${m.numero}`).join('\n') || '  (vazia)'))
          .join('\n\n')
      )
    }
  )

  server.registerTool(
    'whatsapp_lista_editar',
    {
      title: 'Criar ou editar uma lista',
      description:
        'Cria a lista se não existir e adiciona/remove telefones (só dígitos, com DDI+DDD) ou grupos seguidos (nome ou jid). Resolva cada pessoa com whatsapp_buscar_contato antes e confirme com o usuário quem entra. "apagar: true" remove a lista inteira.',
      inputSchema: {
        lista: z.string().min(2).describe('Nome da lista, ex.: Parceiros MEPPI'),
        adicionar: z.array(z.string()).default([]).describe('Telefones ou grupos (nome/jid) a incluir'),
        remover: z.array(z.string()).default([]).describe('Telefones ou grupos a tirar'),
        apagar: z.boolean().default(false).describe('Apagar a lista inteira'),
      },
    },
    async ({ lista, adicionar, remover, apagar }) => {
      const chave = Object.keys(listas).find((n) => semAcento(n) === semAcento(lista)) || lista.trim()
      if (apagar) {
        delete listas[chave]
        salvarListas()
        return texto(`Lista "${chave}" apagada.`)
      }
      listas[chave] ||= []
      const invalidos = []
      const ehTelefone = (t) => !t.includes('@') && soDigitos(t).length >= 10 && soDigitos(t).length <= 15
      for (const t of adicionar) {
        if (ehTelefone(t)) {
          const d = soDigitos(t)
          if (!listas[chave].some((m) => m.numero === d)) listas[chave].push({ numero: d, nome: nomeDe(d) })
          continue
        }
        const g = acharGrupo(t)
        if (!g) { invalidos.push(`${t} (não é telefone nem grupo conhecido)`); continue }
        if (g.ambiguos) { invalidos.push(`${t} (vários grupos: ${g.ambiguos.map((x) => x.nome).join(' / ')})`); continue }
        if (!grupoSeguido(g.jid)) { invalidos.push(`${g.nome} (grupo não seguido)`); continue }
        if (!listas[chave].some((m) => m.numero === g.jid)) listas[chave].push({ numero: g.jid, nome: g.nome, grupo: true })
      }
      for (const t of remover) {
        const g = ehTelefone(t) ? null : acharGrupo(t)
        const alvo = g && !g.ambiguos ? g.jid : soDigitos(t)
        listas[chave] = listas[chave].filter((m) => m.numero !== alvo && m.numero !== t)
      }
      salvarListas()
      const aviso = invalidos.length ? `\nIgnorados: ${invalidos.join('; ')}` : ''
      return texto(`Lista "${chave}" agora tem ${listas[chave].length}:\n` + listas[chave].map((m) => `  • ${m.grupo ? '[grupo] ' : ''}${m.nome || '(sem nome)'} — ${m.numero}`).join('\n') + aviso)
    }
  )

  server.registerTool(
    'whatsapp_enviar_lista',
    {
      title: 'Enviar a mesma mensagem para uma lista',
      description:
        `Dispara um texto (ou um arquivo com legenda) para todos de uma lista, pessoas e grupos, um por um, com intervalo aleatório de ${INTERVALO_LOTE[0]} a ${INTERVALO_LOTE[1]} s, em segundo plano. "{nome}" no texto vira o primeiro nome de cada pessoa (ou o nome do grupo). Responde na hora com o id do lote; acompanhe com whatsapp_lote_status. SÓ chame depois de mostrar ao usuário a lista completa e o texto final e receber um "sim" explícito. Respeita o limite de ${ENVIOS_POR_HORA} envios/hora: passou, o lote pausa sozinho e continua quando a hora vira.`,
      inputSchema: {
        lista: z.string().min(2).describe('Nome da lista'),
        texto: z.string().max(4000).default('').describe('Mensagem (ou legenda do arquivo); pode usar {nome}'),
        arquivo: z.string().optional().describe('Id de arquivo subido (POST /t/<token>/enviar/arquivos ou whatsapp_enviar_arquivo) ou de mensagem recebida com arquivo'),
      },
    },
    async ({ lista, texto: corpo, arquivo }) => {
      const chave = Object.keys(listas).find((n) => semAcento(n) === semAcento(lista))
      if (!chave) return erro(`Lista "${lista}" não existe.`)
      if (!listas[chave].length) return erro(`Lista "${chave}" está vazia.`)
      if (!corpo && !arquivo) return erro('Informe o texto, o arquivo, ou os dois.')
      if (arquivo && !acharEnviavel(arquivo)) return erro(`Não achei o arquivo "${arquivo}".`)
      const emAndamento = Object.values(lotes).find((l) => !l.terminado)
      if (emAndamento) return erro(`Já existe um lote em andamento (${emAndamento.id}). Espere terminar.`)
      try {
        const s = await ponte('GET', `/sessoes/${SESSAO}`)
        if (s.estado !== 'conectado') return erro('WhatsApp não está conectado.')
      } catch (e) {
        return erro(`Não consegui falar com a ponte: ${e.message}`)
      }
      const id = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
      const lote = {
        id, lista: chave, texto: corpo, arquivo: arquivo || null, iniciado: new Date().toISOString(), terminado: null,
        itens: listas[chave].map((m) => ({ numero: m.numero, nome: m.nome || nomeDe(m.numero), grupo: Boolean(m.grupo), estado: 'aguardando' })),
      }
      lotes[id] = lote
      salvarLotes()
      rodarLote(lote).catch((e) => log('error', 'lote quebrou', { id, erro: e.message }))
      const restante = Math.max(0, ENVIOS_POR_HORA - envios.length)
      const previsao = Math.round((lote.itens.length * (INTERVALO_LOTE[0] + INTERVALO_LOTE[1])) / 2 / 60)
      return texto(
        `Lote ${id} iniciado para ${lote.itens.length} destino(s) da lista "${chave}"${arquivo ? ' com arquivo' : ''}. Previsão: ~${Math.max(1, previsao)} min.` +
          (lote.itens.length > restante ? `\nAtenção: só cabem mais ${restante} envios nesta hora; o lote pausa sozinho e retoma quando a hora virar.` : '') +
          `\nAcompanhe com whatsapp_lote_status (id ${id}).`
      )
    }
  )

  server.registerTool(
    'whatsapp_lote_status',
    {
      title: 'Andamento de um envio em lote',
      description: 'Mostra quem já recebeu, quem falhou e quem ficou de fora num lote. Sem id, mostra o último.',
      inputSchema: { id: z.string().optional().describe('Id do lote; vazio = o mais recente') },
    },
    async ({ id }) => {
      const ids = Object.keys(lotes).sort()
      if (!ids.length) return texto('Nenhum lote enviado ainda.')
      const l = lotes[id || ids[ids.length - 1]]
      if (!l) return erro(`Lote "${id}" não existe. Últimos: ${ids.slice(-5).join(', ')}.`)
      return texto(resumoLote(l))
    }
  )

  server.registerTool(
    'whatsapp_conversas_recentes',
    {
      title: 'Conversas recentes',
      description: 'Lista as conversas mais recentes (uma linha por contato ou grupo seguido) com a última mensagem de cada uma.',
      inputSchema: { limite: z.number().int().min(1).max(50).default(15).describe('Quantas conversas') },
    },
    async ({ limite }) => {
      // O histórico chega fora de ordem no pareamento: a última de cada conversa é a de maior data.
      const porConversa = new Map()
      for (const m of mensagens) {
        const atual = porConversa.get(m.jid)
        if (!atual || m.em > atual.em) porConversa.set(m.jid, m)
      }
      if (!porConversa.size) return texto('Ainda não recebi nenhuma mensagem pela ponte.')
      const linhas = [...porConversa.values()].sort((a, b) => b.em - a.em).slice(0, limite).map(
        (m) => m.grupo
          ? `• [grupo] ${nomeGrupo(m.jid) || m.jid} — ${quando(m.em)} ${autorDe(m)}: ${rotuloMensagem(m).slice(0, 80)}`
          : `• ${nomeDe(m.contato) || m.nome || m.contato} (${m.contato}) — ${quando(m.em)} ${m.minha ? '[eu]' : '[ele/ela]'} ${rotuloMensagem(m).slice(0, 80)}`
      )
      return texto(linhas.join('\n'))
    }
  )

  server.registerTool(
    'whatsapp_mensagens',
    {
      title: 'Mensagens de uma conversa',
      description: 'Mostra as últimas mensagens de uma conversa: contato (telefone com DDI+DDD ou jid) ou grupo seguido (nome ou jid). Arquivos aparecem com 📎 e o id para whatsapp_arquivo.',
      inputSchema: {
        contato: z.string().describe('Telefone (só dígitos), jid, ou nome/jid de um grupo seguido'),
        limite: z.number().int().min(1).max(100).default(20),
      },
    },
    async ({ contato, limite }) => {
      const g = ehGrupo(contato) || !soDigitos(contato) ? acharGrupo(contato) : null
      if (g?.ambiguos) return erro(`Vários grupos combinam: ${g.ambiguos.map((x) => x.nome).join(', ')}. Seja mais específico.`)
      const d = soDigitos(contato)
      const lista = mensagens
        .filter((m) => (g && m.jid === g.jid) || (!g && ((d && m.contato === d) || m.jid === contato)))
        .sort((a, b) => a.em - b.em).slice(-limite)
      if (!lista.length) return texto(`Nenhuma mensagem guardada com ${g?.nome || contato}.`)
      const nome = g ? `o grupo ${g.nome}` : nomeDe(contato) || lista[0].nome || contato
      return texto(
        `Conversa com ${nome}:\n` + lista.map((m) => `[${quando(m.em)}] ${autorDe(m)}: ${rotuloMensagem(m)}${m.minha && entregas[m.id] ? ` (${descreverEntrega(m.id, m.grupo)})` : ''}`).join('\n')
      )
    }
  )

  server.registerTool(
    'whatsapp_grupos',
    {
      title: 'Grupos: ver, seguir, parar de seguir',
      description:
        'Lista os grupos do WhatsApp e quais estão sendo seguidos (só os seguidos têm mensagens e arquivos guardados e podem receber envio). "seguir"/"parar" aceitam nome (parte, sem acento) ou jid. Confirme com o usuário antes de seguir.',
      inputSchema: {
        seguir: z.array(z.string()).default([]).describe('Grupos a passar a seguir'),
        parar: z.array(z.string()).default([]).describe('Grupos a deixar de seguir'),
      },
    },
    async ({ seguir, parar }) => {
      const avisos = []
      for (const ref of seguir) {
        const g = acharGrupo(ref)
        if (!g) { avisos.push(`"${ref}": não achei esse grupo.`); continue }
        if (g.ambiguos) { avisos.push(`"${ref}": vários combinam (${g.ambiguos.map((x) => x.nome).join(', ')}).`); continue }
        if (!grupos.seguidos.includes(g.jid)) grupos.seguidos.push(g.jid)
      }
      for (const ref of parar) {
        const g = acharGrupo(ref)
        if (!g || g.ambiguos) { avisos.push(`"${ref}": não achei (ou é ambíguo).`); continue }
        grupos.seguidos = grupos.seguidos.filter((j) => j !== g.jid)
      }
      if (seguir.length || parar.length) { salvarGrupos(); await sincronizarGrupos() }
      const todos = Object.values(grupos.conhecidos).sort((a, b) => Number(grupoSeguido(b.jid)) - Number(grupoSeguido(a.jid)) || semAcento(a.nome).localeCompare(semAcento(b.nome)))
      if (!todos.length) return texto('Ainda não conheço nenhum grupo. A ponte manda a lista quando conecta; se já está conectada, reinicie o serviço zap-ponte ou espere uma mensagem chegar.' + (avisos.length ? '\n' + avisos.join('\n') : ''))
      const linhas = todos.map((g) => `${grupoSeguido(g.jid) ? '★' : '·'} ${g.nome || '(sem nome)'}${g.participantes ? ` (${g.participantes})` : ''} — ${g.jid}`)
      return texto(`${grupos.seguidos.length} seguido(s) de ${todos.length} grupo(s) (★ = seguido):\n${linhas.join('\n')}` + (avisos.length ? '\n\n' + avisos.join('\n') : ''))
    }
  )

  server.registerTool(
    'whatsapp_grupo_participantes',
    {
      title: 'Participantes de um grupo',
      description:
        'Lista quem está num grupo (telefone quando o WhatsApp deixa ver, nome conhecido, admin). Funciona para qualquer grupo em que o número pareado está, seguido ou não. Opcionalmente guarda os telefones numa lista de envio ("lista").',
      inputSchema: {
        grupo: z.string().min(2).describe('Nome (parte, sem acento) ou jid do grupo'),
        lista: z.string().optional().describe('Nome de uma lista para guardar os telefones (cria se não existir)'),
      },
    },
    async ({ grupo, lista }) => {
      const g = acharGrupo(grupo)
      if (!g) return erro(`Não achei o grupo "${grupo}". Veja os nomes em whatsapp_grupos.`)
      if (g.ambiguos) return erro(`Vários grupos combinam: ${g.ambiguos.map((x) => `${x.nome} (${x.jid})`).join(', ')}. Use o jid.`)
      let r
      try { r = await ponte('GET', `/sessoes/${SESSAO}/grupos/${encodeURIComponent(g.jid)}/participantes`) } catch (e) { return erro(e.message) }
      const todos = r.participantes || []
      const comTelefone = todos.filter((p) => p.telefone)
      const semTelefone = todos.length - comTelefone.length
      const itens = comTelefone
        .map((p) => ({ numero: p.telefone, nome: nomeDe(p.telefone), admin: Boolean(p.admin) }))
        .sort((a, b) => Number(b.admin) - Number(a.admin) || semAcento(a.nome || '~').localeCompare(semAcento(b.nome || '~')) || a.numero.localeCompare(b.numero))
      let rodape = ''
      if (lista) {
        const chave = Object.keys(listas).find((n) => semAcento(n) === semAcento(lista)) || lista.trim()
        listas[chave] ||= []
        let novos = 0
        for (const i of itens) if (!listas[chave].some((m) => m.numero === i.numero)) { listas[chave].push({ numero: i.numero, nome: i.nome }); novos++ }
        salvarListas()
        rodape = `\n\nLista "${chave}": ${novos} número(s) novo(s), ${listas[chave].length} no total.`
      }
      const nome = r.nome || g.nome || g.jid
      return texto(
        `${nome} — ${todos.length} participante(s), ${comTelefone.length} com telefone visível${semTelefone ? `, ${semTelefone} só com id interno (o WhatsApp esconde o número)` : ''}:\n` +
          itens.map((i) => `${i.admin ? '👑' : '•'} ${i.numero}${i.nome ? ` — ${i.nome}` : ''}`).join('\n') + rodape
      )
    }
  )

  server.registerTool(
    'whatsapp_arquivos',
    {
      title: 'Arquivos recebidos',
      description: 'Lista fotos, áudios, vídeos e documentos guardados, os mais recentes primeiro; opcionalmente só de um contato ou grupo. Use o id com whatsapp_arquivo para pegar o conteúdo.',
      inputSchema: {
        contato: z.string().optional().describe('Telefone, jid ou nome de grupo; vazio = todos'),
        limite: z.number().int().min(1).max(50).default(15),
      },
    },
    async ({ contato, limite }) => {
      let filtro = () => true
      if (contato) {
        const g = ehGrupo(contato) || !soDigitos(contato) ? acharGrupo(contato) : null
        if (g?.ambiguos) return erro(`Vários grupos combinam: ${g.ambiguos.map((x) => x.nome).join(', ')}.`)
        const d = soDigitos(contato)
        filtro = (m) => (g && m.jid === g.jid) || (!g && ((d && m.contato === d) || m.jid === contato))
      }
      const lista = mensagens.filter((m) => m.arquivo && filtro(m)).sort((a, b) => b.em - a.em).slice(0, limite)
      if (!lista.length) return texto('Nenhum arquivo guardado' + (contato ? ` de ${contato}` : '') + '. (Só guardo o que chega depois do pareamento; histórico antigo vem sem arquivo.)')
      return texto(
        `Pasta de arquivos: ${legivel(bytesArquivos)} de ${legivel(ARQUIVOS_MAX_BYTES)}.\n` +
          lista.map((m) => `• ${quando(m.em)} — ${m.grupo ? `[${nomeGrupo(m.jid) || 'grupo'}] ` : ''}${autorDe(m)} — ${m.formato} "${m.arquivo.nome}" (${legivel(m.arquivo.tamanho)}) — id ${m.id}`).join('\n')
      )
    }
  )

  server.registerTool(
    'whatsapp_arquivo',
    {
      title: 'Pegar um arquivo recebido',
      description: 'Devolve um arquivo guardado pelo id da mensagem: imagem vem na resposta para você ver; áudio vem como áudio; os demais (vídeo, documento) vêm como link de download. Imagens e áudios acima de 5 MB também vêm como link.',
      inputSchema: { id: z.string().describe('Id da mensagem (ver whatsapp_arquivos ou whatsapp_mensagens)') },
    },
    async ({ id }) => {
      const m = mensagens.find((x) => x.id === id && x.arquivo)
      if (!m) return erro(`Não há arquivo guardado com id ${id}.`)
      const caminho = path.join(PASTA_ARQUIVOS, m.arquivo.caminho)
      if (!fs.existsSync(caminho)) return erro('O arquivo foi apagado do disco.')
      const link = `${URL_PUBLICA}/t/${TOKEN}/arquivos/${encodeURIComponent(m.id)}`
      const ficha = `${m.formato} "${m.arquivo.nome}" (${legivel(m.arquivo.tamanho)}) de ${autorDe(m)}${m.grupo ? ` no grupo ${nomeGrupo(m.jid)}` : ''} em ${quando(m.em)}${m.texto ? `\nLegenda: ${m.texto}` : ''}`
      const pequeno = m.arquivo.tamanho <= 5 * 1024 * 1024
      const mime = (m.arquivo.mime || '').split(';')[0]
      if (pequeno && mime.startsWith('image/') && mime !== 'image/webp') {
        return { content: [{ type: 'text', text: ficha }, { type: 'image', data: fs.readFileSync(caminho).toString('base64'), mimeType: mime }] }
      }
      if (pequeno && mime.startsWith('audio/')) {
        return { content: [{ type: 'text', text: ficha }, { type: 'audio', data: fs.readFileSync(caminho).toString('base64'), mimeType: mime }] }
      }
      return texto(`${ficha}\nDownload (link com seu token, não compartilhe): ${link}`)
    }
  )

  server.registerTool(
    'whatsapp_entregas',
    {
      title: 'Confirmar entrega do que foi enviado',
      description:
        'Mostra se cada envio feito daqui chegou de fato: pendente, no servidor, entregue ou lida; em grupo, quem recebeu e quem leu, um por um. Use isto para verificar envios em vez de perguntar às pessoas. Por lote, por ids de mensagem, ou os últimos envios.',
      inputSchema: {
        lote: z.string().optional().describe('Id de um lote (whatsapp_lote_status)'),
        ids: z.array(z.string()).default([]).describe('Ids de mensagens enviadas'),
        ultimos: z.number().int().min(1).max(100).default(10).describe('Sem lote nem ids: quantos envios recentes olhar'),
      },
    },
    async ({ lote, ids, ultimos }) => {
      let registros = []
      if (lote) {
        const l = lotes[lote]
        if (!l) return erro(`Lote "${lote}" não existe.`)
        registros = l.itens.filter((i) => i.estado === 'enviado').map((i) => ({ id: i.id, para: i.numero, nome: i.nome, grupo: i.grupo, em: i.em ? Math.floor(new Date(i.em).getTime() / 1000) : null }))
      } else {
        let linhas = []
        try { linhas = fs.readFileSync(ARQ_ENVIOS, 'utf8').split('\n').filter(Boolean).map((x) => { try { return JSON.parse(x) } catch { return null } }).filter(Boolean) } catch { /* sem envios */ }
        registros = ids.length ? linhas.filter((r) => ids.includes(r.id)) : linhas.slice(-ultimos)
        registros = registros.map((r) => ({ ...r, grupo: ehGrupo(r.para), nome: r.nome || nomeDe(r.para) }))
        for (const id of ids) if (!registros.some((r) => r.id === id)) registros.push({ id, para: entregas[id]?.jid || '?', nome: null, grupo: ehGrupo(entregas[id]?.jid), em: entregas[id]?.em || null })
      }
      if (!registros.length) return texto('Nenhum envio para conferir.')
      const saida = registros.map((r) => {
        const cabeca = `• ${r.em ? quando(r.em) + ' — ' : ''}${r.grupo ? '[grupo] ' : ''}${r.nome || r.para}${r.nome ? ` (${r.para})` : ''}${r.texto ? ` — "${String(r.texto).replace(/\s+/g, ' ').slice(0, 40)}"` : ''}: ${descreverEntrega(r.id, r.grupo)}`
        const e = r.id ? entregas[r.id] : null
        if (!r.grupo || !e || !Object.keys(e.recibos).length) return cabeca
        const pessoas = Object.entries(e.recibos).map(([chave, x]) => `    ${x.lido || x.tocado ? '✓✓ leu' : x.entregue ? '✓✓ recebeu' : '…'} ${x.nome || nomeDe(chave) || chave}${x.nome || nomeDe(chave) ? ` (${chave})` : ''}`)
        return cabeca + '\n' + pessoas.join('\n')
      })
      return texto(saida.join('\n') + '\n\nObs.: "no servidor" sem recibo por vários minutos, com a pessoa online, costuma ser aparelho que não conseguiu abrir a mensagem ("Aguardando mensagem").')
    }
  )

  server.registerTool(
    'whatsapp_desconectar',
    {
      title: 'Desconectar o WhatsApp',
      description: 'Encerra a sessão pareada (como "sair" em Aparelhos conectados). Depois disso só volta com um QR novo. Só use se o usuário pedir expressamente.',
      inputSchema: {},
    },
    async () => {
      try {
        await ponte('DELETE', `/sessoes/${SESSAO}`)
        estado = { ...estado, conexao: 'desconectado' }
        salvarEstado()
        return texto('Sessão encerrada.')
      } catch (e) {
        return erro(`Falha ao desconectar: ${e.message}`)
      }
    }
  )

  return server
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

const app = express()
app.disable('x-powered-by')

app.get('/saude', (req, res) => res.json({ ok: true, conexao: estado.conexao, contatos: contatos.size, gruposSeguidos: grupos.seguidos.length, arquivosMB: Math.round(bytesArquivos / 1024 / 1024) }))

// Eventos que a ponte empurra (mensagens podem vir com arquivo em base64).
app.post('/webhooks/whatsapp-ponte', express.json({ limit: '30mb' }), (req, res) => {
  if (req.get('X-Ponte-Segredo') !== PONTE_SEGREDO) return res.status(403).json({ ok: false })
  const e = req.body || {}
  try {
    switch (e.tipo) {
      case 'mensagem': {
        const grupo = Boolean(e.grupo) || ehGrupo(e.jid)
        if (grupo && !grupoSeguido(e.jid)) break
        if (grupo && e.grupoNome && !grupos.conhecidos[e.jid]) { grupos.conhecidos[e.jid] = { jid: e.jid, nome: e.grupoNome, participantes: null }; salvarGrupos() }
        if (e.id && idsMensagens.has(e.id)) break // histórico re-sincronizado: já tenho esta
        guardarMensagem({
          id: e.id, jid: e.jid, contato: soDigitos(e.contato) || e.contato, nome: e.nome || null,
          minha: Boolean(e.minha), formato: e.formato || 'texto', texto: e.texto || null,
          em: Number(e.em) || Math.floor(Date.now() / 1000),
          grupo, participante: grupo ? soDigitos(e.participante) || null : null, participanteNome: grupo ? e.nome || null : null,
          arquivo: guardarArquivo(e),
        })
        if (grupo) break
        if (!e.minha && e.temTelefone !== false) lembrarContato({ numero: e.contato, jid: e.jid, apelido: e.nome, em: Number(e.em) })
        else if (e.temTelefone !== false) lembrarContato({ numero: e.contato, jid: e.jid, em: Number(e.em) })
        break
      }
      case 'grupos':
        for (const g of e.grupos || []) {
          if (!ehGrupo(g.jid)) continue
          grupos.conhecidos[g.jid] = { jid: g.jid, nome: g.nome || grupos.conhecidos[g.jid]?.nome || null, participantes: g.participantes ?? grupos.conhecidos[g.jid]?.participantes ?? null }
        }
        salvarGrupos()
        break
      case 'contatos':
        for (const c of e.contatos || []) lembrarContato({ numero: c.numero, jid: c.jid, nome: c.nome })
        break
      case 'conexao':
        estado = { ...estado, conexao: e.estado, numero: e.numero || estado.numero, desde: new Date().toISOString() }
        salvarEstado()
        log('info', 'conexão', { estado: e.estado })
        if (e.estado === 'conectado' && grupos.seguidos.length) sincronizarGrupos()
        break
      case 'status': {
        if (!e.id || !e.minha) break
        const d = entregaDe(e.id, e.jid)
        const novo = String(e.status || '')
        if ((ORDEM_STATUS[novo] ?? -2) >= (ORDEM_STATUS[d.status] ?? -2) || novo === 'erro') d.status = novo
        salvarEntregas()
        break
      }
      case 'recibo': {
        if (!e.id || !e.minha) break
        const d = entregaDe(e.id, e.jid)
        const chave = soDigitos(e.telefone) || e.de
        const r = d.recibos[chave] || { nome: null, entregue: null, lido: null, tocado: null }
        r.nome = nomeDe(chave) || r.nome
        if (e.entregueEm) r.entregue = e.entregueEm
        if (e.lidoEm) r.lido = e.lidoEm
        if (e.tocadoEm) r.tocado = e.tocadoEm
        d.recibos[chave] = r
        salvarEntregas()
        break
      }
      default:
        break
    }
  } catch (err) {
    log('warn', 'evento mal formado', { erro: err.message })
  }
  res.json({ ok: true })
})

/** Download de um arquivo guardado, protegido pelo token na URL. */
app.get('/t/:token/arquivos/:id', (req, res) => {
  if (req.params.token !== TOKEN) return res.status(401).end()
  const m = mensagens.find((x) => x.id === req.params.id && x.arquivo)
  if (!m) return res.status(404).end()
  const caminho = path.join(PASTA_ARQUIVOS, m.arquivo.caminho)
  if (!fs.existsSync(caminho)) return res.status(410).end()
  res.setHeader('Content-Type', m.arquivo.mime || 'application/octet-stream')
  res.setHeader('Content-Disposition', `inline; filename="${nomeSeguro(m.arquivo.nome)}"`)
  res.sendFile(caminho)
})

/** Upload de um arquivo para enviar depois (corpo cru; Content-Type = tipo do arquivo; ?nome=foto.jpg). */
app.post('/t/:token/enviar/arquivos', express.raw({ type: () => true, limit: `${ENVIAVEL_MAX_BYTES}b` }), (req, res) => {
  if (req.params.token !== TOKEN) return res.status(401).json({ ok: false, erro: 'token inválido' })
  try {
    const nome = String(req.query.nome || 'arquivo').slice(0, 120)
    const e = guardarEnviavel(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), nome, req.get('content-type') || 'application/octet-stream')
    res.json({ ok: true, id: e.id, nome: e.nome, mime: e.mime, tamanho: e.tamanho, tipo: tipoDeMime(e.mime) })
  } catch (err) {
    res.status(422).json({ ok: false, erro: err.message })
  }
})

function autenticar(req, res, next) {
  const cabecalho = req.get('authorization') || ''
  const bearer = cabecalho.startsWith('Bearer ') ? cabecalho.slice(7).trim() : ''
  const ok = (bearer && bearer === TOKEN) || (req.params.token && req.params.token === TOKEN)
  if (!ok) return res.status(401).json({ jsonrpc: '2.0', error: { code: -32001, message: 'token inválido' }, id: null })
  next()
}

async function atenderMcp(req, res) {
  const server = criarServidor()
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
  res.on('close', () => { transport.close(); server.close() })
  try {
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
  } catch (e) {
    log('error', 'falha no MCP', { erro: e.message })
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'erro interno' }, id: null })
  }
}

const semSessao = (req, res) =>
  res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'servidor sem estado: use POST' }, id: null })

for (const rota of ['/mcp', '/t/:token/mcp']) {
  app.post(rota, autenticar, express.json({ limit: '2mb' }), atenderMcp)
  app.get(rota, autenticar, semSessao)
  app.delete(rota, autenticar, semSessao)
}

carregar()
if (grupos.seguidos.length) sincronizarGrupos()
app.listen(PORTA, '127.0.0.1', () => log('info', `zap-claude MCP ouvindo em 127.0.0.1:${PORTA}`, { sessao: SESSAO, ponte: PONTE_URL }))
