import express from 'express';
import cors from 'cors';
import pino from 'pino';
import qrcode from 'qrcode';
import fs from 'fs/promises';
import path from 'path';
import AdmZip from 'adm-zip';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  disconnectReason
} from '@whiskeysockets/baileys';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/* ====== ENV ====== */
const PORT = process.env.PORT || 3000;
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'baileys_auth'); // em Render Free use /tmp/baileys_auth
const SEND_TOKEN = process.env.SEND_TOKEN || null;

// Supabase (use SERVICE ROLE no backend!)
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE;
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || 'baileys-auth';
const SUPABASE_PREFIX = process.env.SUPABASE_PREFIX || 'sessions/default'; // personalize p/ seu número/instância

/* ====== Setup ====== */
const log = pino({ level: LOG_LEVEL });
const app = express();
app.use(express.json());
app.use(cors({
  origin: process.env.CORS_ORIGIN?.split(',') || '*'
}));

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE);

/* ====== Helpers ====== */
async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true }).catch(() => {});
}

function toJid(phone) {
  const digits = String(phone).replace(/\D/g, '');
  if (!digits) throw new Error('Número inválido');
  return `${digits}@s.whatsapp.net`;
}

/* Zip local AUTH_DIR -> Buffer */
async function zipAuthDir() {
  const zip = new AdmZip();
  async function addDir(base, rel = '') {
    const abs = path.join(base, rel);
    const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const relPath = path.join(rel, e.name);
      const full = path.join(base, relPath);
      if (e.isDirectory()) {
        zip.addFile(`${relPath}/`, Buffer.alloc(0));
        await addDir(base, relPath);
      } else if (e.isFile()) {
        const buf = await fs.readFile(full);
        zip.addFile(relPath.replace(/\\/g, '/'), buf);
      }
    }
  }
  await addDir(AUTH_DIR, '');
  return zip.toBuffer();
}

/* Baixa session.zip do Supabase e extrai no AUTH_DIR (se existir) */
async function restoreSessionFromSupabase() {
  try {
    const key = `${SUPABASE_PREFIX}/session.zip`;
    const { data, error } = await supabase.storage.from(SUPABASE_BUCKET).download(key);
    if (error) {
      log.warn({ error }, 'Sem sessão no Supabase (primeiro login esperado)');
      return false;
    }
    const buf = Buffer.from(await data.arrayBuffer());
    await ensureDir(AUTH_DIR);
    const zip = new AdmZip(buf);
    zip.extractAllTo(AUTH_DIR, true);
    log.info('Sessão restaurada do Supabase');
    return true;
  } catch (e) {
    log.error(e, 'Falha ao restaurar sessão');
    return false;
  }
}

/* Sobe o session.zip pro Supabase (upsert) */
async function persistSessionToSupabase() {
  try {
    await ensureDir(AUTH_DIR);
    const hasCreds = await fs.stat(path.join(AUTH_DIR, 'creds.json')).catch(() => null);
    if (!hasCreds) return; // nada para salvar ainda
    const buf = await zipAuthDir();
    const key = `${SUPABASE_PREFIX}/session.zip`;
    const { error } = await supabase.storage
      .from(SUPABASE_BUCKET)
      .upload(key, buf, { contentType: 'application/zip', upsert: true });
    if (error) throw error;
    log.info('Sessão salva no Supabase');
  } catch (e) {
    log.error(e, 'Falha ao salvar sessão');
  }
}

/* Opcional: apagar sessão remota quando logout ocorrer */
async function clearRemoteSession() {
  try {
    const key = `${SUPABASE_PREFIX}/session.zip`;
    await supabase.storage.from(SUPABASE_BUCKET).remove([key]);
    log.info('Sessão remota removida (logout)');
  } catch (e) {
    log.error(e, 'Falha ao remover sessão remota');
  }
}

/* ====== Baileys ====== */
let sock;
let ready = false;
let lastQR = null;

async function initBaileys() {
  await ensureDir(AUTH_DIR);
  await restoreSessionFromSupabase();

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: pino({ level: 'silent' })
  });

  sock.ev.on('creds.update', async () => {
    await saveCreds();
    await persistSessionToSupabase();
  });

  sock.ev.on('connection.update', async ({ connection, qr, lastDisconnect }) => {
    if (qr) lastQR = qr;
    if (connection === 'open') {
      ready = true;
      lastQR = null;
      log.info('✅ WhatsApp conectado');
      // snapshot inicial da sessão
      await persistSessionToSupabase();
    }
    if (connection === 'close') {
      ready = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === disconnectReason.loggedOut;
      log.warn({ code }, 'Conexão fechada');
      if (loggedOut) {
        await clearRemoteSession();
      } else {
        setTimeout(initBaileys, 3000); // tenta reconectar
      }
    }
  });
}
await initBaileys();

/* ====== Endpoints ====== */
app.get('/api/health', (req, res) => res.status(200).send('OK'));
app.get('/api/status', (req, res) => res.json({ connected: ready, hasQR: !!lastQR }));
app.get('/api/qrcode.png', async (req, res) => {
  if (!lastQR) return res.status(204).end();
  const png = await qrcode.toBuffer(lastQR, { type: 'png', margin: 1, scale: 6 });
  res.setHeader('Content-Type', 'image/png');
  res.send(png);
});
app.post('/api/send', async (req, res) => {
  try {
    if (SEND_TOKEN && req.headers.authorization !== `Bearer ${SEND_TOKEN}`) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const { to, message } = req.body || {};
    if (!to || !message) return res.status(400).json({ error: 'to e message são obrigatórios' });
    if (!ready) return res.status(503).json({ error: 'WhatsApp não conectado. Escaneie o QR.' });

    const jid = toJid(to);
    const r = await sock.sendMessage(jid, { text: message });
    res.json({ ok: true, id: r.key?.id || null });
  } catch (e) {
    log.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.listen(PORT, () => log.info(`HTTP on ${PORT}`));
