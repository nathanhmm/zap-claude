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

const log = (nivel, msg, extra = {}) =>
  console.log(JSON.stringify({ em: new Date().toISOString(), nivel, msg, ...extra }))

/* ------------------------------------------------------------------ */
/* Memória: contatos, mensagens, estado                                */
/* ------------------------------------------------------------------ */

/** @type {Map<string, {numero:string, jid:string, nome:string|null, apelido:string|null, ultimoEm:number}>} */
const contatos = new Map()
/** @type {Array<{id:string, jid:string, contato:string, nome:string|null, minha:boolean, formato:string, texto:string|null, em:number}>} */
let mensagens = []
let estado = { conexao: 'desconhecido', numero: null, desde: null }

function carregar() {
  try {
    for (const c of JSON.parse(fs.readFileSync(ARQ_CONTATOS, 'utf8'))) contatos.set(c.numero, c)
  } catch { /* primeira vez */ }
  try {
    const linhas = fs.readFileSync(ARQ_MENSAGENS, 'utf8').split('\n').filter(Boolean)
    mensagens = linhas.slice(-MAX_MENSAGENS).map((l) => JSON.parse(l))
  } catch { /* primeira vez */ }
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
  mensagens.push(m)
  if (mensagens.length > MAX_MENSAGENS) mensagens = mensagens.slice(-MAX_MENSAGENS)
  fs.appendFileSync(ARQ_MENSAGENS, JSON.stringify(m) + '\n')
}

const nomeDe = (numeroOuJid) => {
  const c = contatos.get(soDigitos(numeroOuJid)) || [...contatos.values()].find((x) => x.jid === numeroOuJid)
  return c?.nome || c?.apelido || null
}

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

/* ------------------------------------------------------------------ */
/* Ferramentas MCP                                                     */
/* ------------------------------------------------------------------ */

const texto = (t) => ({ content: [{ type: 'text', text: t }] })
const erro = (t) => ({ content: [{ type: 'text', text: t }], isError: true })

function resolverDestino(para) {
  const bruto = String(para || '').trim()
  if (bruto.endsWith('@s.whatsapp.net') || bruto.endsWith('@lid')) return { jid: bruto }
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
        'Envia um texto pelo WhatsApp pareado. "para" é o telefone com DDI e DDD (ex.: 5575981775467) ou o jid exato vindo de whatsapp_buscar_contato. Nunca invente número: resolva o contato antes. Só envie o que o usuário pediu explicitamente. Há um limite de envios por hora.',
      inputSchema: {
        para: z.string().describe('Telefone com DDI+DDD (só dígitos) ou jid'),
        texto: z.string().min(1).max(4000).describe('Texto da mensagem'),
      },
    },
    async ({ para, texto: corpo }) => {
      const destino = resolverDestino(para)
      if (!destino) return erro(`Destinatário inválido: "${para}". Use só dígitos com DDI+DDD (ex.: 5575981775467) ou um jid.`)
      if (!podeEnviar()) return erro(`Limite de ${ENVIOS_POR_HORA} envios por hora atingido. Espere um pouco.`)
      try {
        const r = await ponte('POST', `/sessoes/${SESSAO}/enviar`, { ...destino, texto: corpo })
        envios.push(Date.now())
        const registro = { em: Math.floor(Date.now() / 1000), para: destino.para || destino.jid, nome: nomeDe(destino.para || destino.jid), texto: corpo, id: r.id || null }
        fs.appendFileSync(ARQ_ENVIOS, JSON.stringify(registro) + '\n')
        log('info', 'mensagem enviada', { para: registro.para, id: registro.id })
        return texto(`Enviado para ${registro.nome ? `${registro.nome} (${registro.para})` : registro.para}.`)
      } catch (e) {
        return erro(`Falha ao enviar: ${e.message}`)
      }
    }
  )

  server.registerTool(
    'whatsapp_conversas_recentes',
    {
      title: 'Conversas recentes',
      description: 'Lista as conversas mais recentes (uma linha por contato) com a última mensagem de cada uma. Só conversas individuais: a ponte não acompanha grupos.',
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
        (m) => `• ${nomeDe(m.contato) || m.nome || m.contato} (${m.contato}) — ${quando(m.em)} ${m.minha ? '[eu]' : '[ele/ela]'} ${(m.texto || `[${m.formato}]`).slice(0, 80)}`
      )
      return texto(linhas.join('\n'))
    }
  )

  server.registerTool(
    'whatsapp_mensagens',
    {
      title: 'Mensagens de uma conversa',
      description: 'Mostra as últimas mensagens trocadas com um contato (telefone com DDI+DDD ou jid).',
      inputSchema: {
        contato: z.string().describe('Telefone (só dígitos) ou jid'),
        limite: z.number().int().min(1).max(100).default(20),
      },
    },
    async ({ contato, limite }) => {
      const d = soDigitos(contato)
      const lista = mensagens.filter((m) => (d && m.contato === d) || m.jid === contato).sort((a, b) => a.em - b.em).slice(-limite)
      if (!lista.length) return texto(`Nenhuma mensagem guardada com ${contato}.`)
      const nome = nomeDe(contato) || lista[0].nome || contato
      return texto(
        `Conversa com ${nome}:\n` + lista.map((m) => `[${quando(m.em)}] ${m.minha ? 'Eu' : nome}: ${m.texto || `[${m.formato}]`}`).join('\n')
      )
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

app.get('/saude', (req, res) => res.json({ ok: true, conexao: estado.conexao, contatos: contatos.size }))

// Eventos que a ponte empurra (mensagens podem vir com arquivo em base64).
app.post('/webhooks/whatsapp-ponte', express.json({ limit: '30mb' }), (req, res) => {
  if (req.get('X-Ponte-Segredo') !== PONTE_SEGREDO) return res.status(403).json({ ok: false })
  const e = req.body || {}
  try {
    switch (e.tipo) {
      case 'mensagem': {
        guardarMensagem({
          id: e.id, jid: e.jid, contato: soDigitos(e.contato) || e.contato, nome: e.nome || null,
          minha: Boolean(e.minha), formato: e.formato || 'texto', texto: e.texto || null,
          em: Number(e.em) || Math.floor(Date.now() / 1000),
        })
        if (!e.minha && e.temTelefone !== false) lembrarContato({ numero: e.contato, jid: e.jid, apelido: e.nome, em: Number(e.em) })
        else if (e.temTelefone !== false) lembrarContato({ numero: e.contato, jid: e.jid, em: Number(e.em) })
        break
      }
      case 'contatos':
        for (const c of e.contatos || []) lembrarContato({ numero: c.numero, jid: c.jid, nome: c.nome })
        break
      case 'conexao':
        estado = { ...estado, conexao: e.estado, numero: e.numero || estado.numero, desde: new Date().toISOString() }
        salvarEstado()
        log('info', 'conexão', { estado: e.estado })
        break
      default:
        break // status de entrega etc.: não precisamos
    }
  } catch (err) {
    log('warn', 'evento mal formado', { erro: err.message })
  }
  res.json({ ok: true })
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
app.listen(PORTA, '127.0.0.1', () => log('info', `zap-claude MCP ouvindo em 127.0.0.1:${PORTA}`, { sessao: SESSAO, ponte: PONTE_URL }))
