/**
 * Sessão do WhatsApp guardada num único banco SQLite por sessão.
 *
 * O armazenamento padrão do Baileys (useMultiFileAuthState) espalha a sessão em
 * milhares de arquivos JSON (um por chave) gravados sem atomicidade: uma queda
 * no meio da gravação ou duas gravações cruzadas deixam uma chave truncada, e a
 * partir daí as mensagens daquele aparelho não abrem mais ("Bad MAC",
 * "Aguardando mensagem" no celular de quem recebe). Aqui cada chave é uma
 * linha, cada gravação é uma transação e o banco nunca fica pela metade.
 *
 * Usa o SQLite embutido no Node (node:sqlite, 22.13+): nenhuma dependência nova.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { initAuthCreds, BufferJSON, proto } from 'baileys'

const ARQUIVO = 'sessao.sqlite'
// Tipos de chave do Baileys (SignalDataTypeMap), do nome mais longo para o mais curto.
const TIPOS_DE_CHAVE = ['app-state-sync-version', 'app-state-sync-key', 'sender-key-memory', 'sender-key', 'lid-mapping', 'device-list', 'pre-key', 'session', 'tctoken']

/** Abre o node:sqlite sem o aviso de "experimental" poluir o log. */
function abrirSqlite() {
  const require = createRequire(import.meta.url)
  const emitir = process.emitWarning
  process.emitWarning = (aviso, ...resto) => {
    const nome = typeof aviso === 'object' ? aviso?.name : resto[0]?.type || resto[0]
    if (nome === 'ExperimentalWarning' && String(aviso?.message || aviso).includes('SQLite')) return
    return emitir.call(process, aviso, ...resto)
  }
  try {
    return require('node:sqlite')
  } finally {
    process.emitWarning = emitir
  }
}

/** Um banco aberto por pasta: reconectar a sessão não pode abrir o mesmo arquivo duas vezes. */
const bancos = new Map()

function abrirBanco(pasta) {
  const caminho = path.join(pasta, ARQUIVO)
  if (bancos.has(caminho)) return bancos.get(caminho)
  const { DatabaseSync } = abrirSqlite()
  const db = new DatabaseSync(caminho)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS chaves (
      tipo  TEXT NOT NULL,
      id    TEXT NOT NULL,
      valor TEXT NOT NULL,
      PRIMARY KEY (tipo, id)
    ) WITHOUT ROWID;
  `)
  const banco = {
    db,
    ler: db.prepare('SELECT valor FROM chaves WHERE tipo = ? AND id = ?'),
    gravar: db.prepare('INSERT INTO chaves (tipo, id, valor) VALUES (?, ?, ?) ON CONFLICT (tipo, id) DO UPDATE SET valor = excluded.valor'),
    apagar: db.prepare('DELETE FROM chaves WHERE tipo = ? AND id = ?'),
    contar: db.prepare('SELECT COUNT(*) AS n FROM chaves'),
  }
  bancos.set(caminho, banco)
  return banco
}

const serializar = (v) => JSON.stringify(v, BufferJSON.replacer)
const desserializar = (s) => JSON.parse(s, BufferJSON.reviver)

/** A sessão já existe nesta pasta (em SQLite ou no formato antigo em arquivos)? */
export function sessaoExiste(pasta) {
  return fs.existsSync(path.join(pasta, ARQUIVO)) || fs.existsSync(path.join(pasta, 'creds.json'))
}

/**
 * Importa uma sessão do formato antigo (creds.json + <tipo>-<id>.json) para o
 * banco, uma única vez. Os arquivos antigos ficam onde estão, mas deixam de ser
 * lidos; podem ser apagados depois.
 */
function importarFormatoAntigo(pasta, banco) {
  const arquivoCreds = path.join(pasta, 'creds.json')
  if (!fs.existsSync(arquivoCreds)) return 0
  let quantas = 0
  banco.db.exec('BEGIN')
  try {
    for (const nome of fs.readdirSync(pasta)) {
      if (!nome.endsWith('.json')) continue
      let bruto
      try { bruto = fs.readFileSync(path.join(pasta, nome), 'utf8'); JSON.parse(bruto) } catch { continue } // truncado: fora
      if (nome === 'creds.json') { banco.gravar.run('creds', 'creds', bruto); quantas++; continue }
      // O nome do arquivo é "<tipo>-<id>.json", com "/" trocado por "__" e ":" por
      // "-" no id. Tipos conhecidos primeiro (vários têm hífen); o id de volta é o
      // melhor esforço — uma chave que não bater é só refeita pelo WhatsApp.
      const base = nome.slice(0, -'.json'.length)
      const tipo = TIPOS_DE_CHAVE.find((t) => base.startsWith(`${t}-`)) || base.slice(0, Math.max(0, base.indexOf('-')))
      if (!tipo) continue
      let id = base.slice(tipo.length + 1).replaceAll('__', '/')
      if (tipo.startsWith('sender-key')) id = id.replaceAll('--', '::')
      banco.gravar.run(tipo, id, bruto)
      quantas++
    }
    banco.db.exec('COMMIT')
  } catch (e) {
    banco.db.exec('ROLLBACK')
    throw e
  }
  return quantas
}

/**
 * Mesmo contrato do useMultiFileAuthState: { state, saveCreds }.
 * `state.keys` grava cada lote de chaves numa transação só.
 */
export async function usarSessaoSqlite(pasta, log) {
  fs.mkdirSync(pasta, { recursive: true })
  const novo = !fs.existsSync(path.join(pasta, ARQUIVO))
  const banco = abrirBanco(pasta)

  if (novo) {
    const importadas = importarFormatoAntigo(pasta, banco)
    if (importadas) log?.info?.({ pasta, chaves: importadas }, 'sessão importada do formato antigo em arquivos')
  }

  const linhaCreds = banco.ler.get('creds', 'creds')
  const creds = linhaCreds ? desserializar(linhaCreds.valor) : initAuthCreds()

  const state = {
    creds,
    keys: {
      get: async (tipo, ids) => {
        const dados = {}
        for (const id of ids) {
          const linha = banco.ler.get(tipo, String(id))
          if (!linha) continue
          let valor = desserializar(linha.valor)
          if (tipo === 'app-state-sync-key' && valor) valor = proto.Message.AppStateSyncKeyData.fromObject(valor)
          dados[id] = valor
        }
        return dados
      },
      set: async (dados) => {
        banco.db.exec('BEGIN IMMEDIATE')
        try {
          for (const tipo in dados) {
            for (const id in dados[tipo]) {
              const valor = dados[tipo][id]
              if (valor) banco.gravar.run(tipo, String(id), serializar(valor))
              else banco.apagar.run(tipo, String(id))
            }
          }
          banco.db.exec('COMMIT')
        } catch (e) {
          banco.db.exec('ROLLBACK')
          throw e
        }
      },
    },
  }

  const saveCreds = async () => {
    banco.gravar.run('creds', 'creds', serializar(creds))
  }

  const total = () => banco.contar.get().n

  return { state, saveCreds, total, pareada: Boolean(linhaCreds) }
}
