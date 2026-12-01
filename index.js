import { nombreEntorno, numeroDeVinculacion } from "./motores/entorno.js";
import { obtenerVersionWA } from "./motores/version-wa.js";
import {
  makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion
} from "@fer2809fl/baileys";
import pino from "pino";
import http from "http";
import { manejarApiJuegos } from "./motores/juegos-api.js";
import { manejarPaginas } from "./motores/paginas-web.js";
import { manejarComando } from "./src/nucleo/comandos.js";
import { checkTriviaAnswer, hayTriviaEn } from "./src/economia/trivia.js";
import { iniciarSubbots, usarPagina, fijarSocketPrincipal } from "./src/subbots/gestor.js";
import { reclamarMensaje, reclamarConteo, fijarPrincipal, fijarGruposPrincipal } from "./src/subbots/dedupe.js";
import { sesionPrincipal, limpiarSesionesLocales, vigilarDescifrado, borrarSesionPrincipal, espejoSesionActivo } from "./motores/sesiones-mongo.js";
import { iniciarCobranzaPrestamos } from "./src/economia/prestamos.js";
import { iniciarCobranzaFiados } from "./motores/fiados.js";
import { procesarEspera, hayEsperaEn } from "./src/nucleo/espera.js";
import { config, manejarCambioParticipantes, getAllAccounts, commandRegistry, startTime, CURRENCY } from "./core.js";
import fs from "fs";
import { intentarProcesarTexto, hayPartidaEn } from "./motores/juegos-core.js";

import readline from "readline";
import cfonts from "cfonts";
import chalk from "chalk";
import { iniciarAvisosRacha } from "./src/economia/avisos.js";
import { enlazarSalidaAfk } from "./src/economia/afk-auto.js";
import { idDeRespuestaInteractiva } from "./motores/respuestas-botones.js";
import { manejarParticipantes } from "./src/eventos/participantes.js";
import { antilinkActivo, botApagado, ajustesDe, cargarGruposMongo } from "./src/grupos/estado.js";
import { eliminarEnlace, tieneEnlace } from "./src/grupos/enlaces.js";
import { olvidarMetadatos } from "./src/grupos/nucleo.js";
import { recordarNombre } from "./motores/profile.js";
import { saltarAtrasoViejo } from "./motores/saltar-atraso.js";
import { esMensajeDePersona, contarMensajeGrupo } from "./motores/estadisticas.js";
import { normalizarMensaje, aprenderParticipantes, resolverUsuario, altDeClave } from "./src/nucleo/identidad.js";
import { iniciarChatPagina } from "./src/nucleo/chatpagina.js";
import { pasesParaPagina, pasesReclamados, alReclamarPase } from "./motores/gacha-pases.js";
import "./src/nucleo/sticker-audio-recibir.js";
import { ejecutarStickerAccion } from "./src/nucleo/sticker-acciones.js";
import { estaFunado } from "./motores/funados.js";
import { normalizarNumero } from "./motores/owner.js";
import { vistaUnicaAlLlegar, vistaUnicaDesdeHistorial, segundosDe } from "./src/nucleo/vistaunica.js";

// Calla el spam de libsignal (imprime sesiones completas con console.error/info/warn/log directo;
// el logger de Baileys no lo controla y en Termux frena todo el bot).
const _ruido = ["Session error", "Bad MAC", "Failed to decrypt", "Closing session", "Opening session",
  "Removing old closed session", "Migrating session", "Closing open session", "Decrypted message with closed session"];
for (const metodo of ["error", "warn", "info", "log"]) {
  const original = console[metodo].bind(console);
  console[metodo] = (...args) => {
    const t = typeof args[0] === "string" ? args[0] : "";
    if (_ruido.some((r) => t.includes(r))) return;
    original(...args);
  };
}

function imprimirBanner() {
  if (process.stdout.isTTY) console.clear();
  cfonts.say("MAXI-BOT", {
    font: "block",
    align: "center",
    gradient: ["cyan", "magenta"]
  });
  const firma = "powered by • It's Duva";
  const espacios = " ".repeat(Math.max(0, Math.floor((process.stdout.columns || 60) / 2) - Math.floor(firma.length / 2)));
  console.log(espacios + chalk.gray("powered by ") + chalk.cyanBright("• ") + chalk.magentaBright("It's Duva") + "\n");
  console.log(chalk.gray("Entorno: ") + chalk.white(nombreEntorno()) + chalk.gray(" · Node " + process.version) + "\n");
}

let ultimaSalida = Date.now();
const escribirOriginal = process.stdout.write.bind(process.stdout);
process.stdout.write = (...args) => {
  ultimaSalida = Date.now();
  return escribirOriginal(...args);
};

async function esperarSilencio(msSilencio = 5000, maxMs = 60000) {
  const inicio = Date.now();
  while (Date.now() - ultimaSalida < msSilencio && Date.now() - inicio < maxMs) {
    await new Promise((r) => setTimeout(r, 500));
  }
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const question = (text) => new Promise((resolve) => rl.question(text, resolve));

let currentCode = "Todavia no generado, esperando...";
let codeTime = null;
let pairingRequested = false;

const PORT = process.env.PORT || 3000;
http
  .createServer((req, res) => {
    if (manejarApiJuegos(req, res)) return;
    if (manejarPaginas(req, res)) return;
    if (req.url === "/health" || req.url === "/salud") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("ok");
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    const segundos = codeTime ? Math.floor((Date.now() - codeTime) / 1000) : null;
    res.end(`
      <html>
        <head><meta http-equiv="refresh" content="3"></head>
        <body style="font-family:sans-serif;text-align:center;margin-top:50px;">
          <h1>Codigo de vinculacion</h1>
          <h2 style="font-size:48px;letter-spacing:5px;">${currentCode}</h2>
          ${segundos !== null ? `<p>Generado hace ${segundos} segundos</p>` : ""}
        </body>
      </html>
    `);
  })
  .on("error", (e) => {
    if (e.code !== "EADDRINUSE") return console.log("Error del servidor web: " + e.message);
    console.log("❌ Ya hay otra copia del bot encendida (puerto ocupado). Ciérrala con: pkill -f node");
    process.exit(1);
  })
  .listen(PORT, "0.0.0.0", () => console.log("Servidor web escuchando en el puerto " + PORT));

process.on("uncaughtException", (err) => {
  console.log("Error no manejado (el bot sigue corriendo): " + err.message);
});
process.on("unhandledRejection", (err) => {
  console.log("Promesa rechazada sin manejar (el bot sigue corriendo): " + (err?.message || err));
});


// ═══════════════ CONEXIÓN CON LA PÁGINA (Firebase) ═══════════════
// Sube el estado del bot, la lista de comandos y los datos de las cuentas vinculadas.
// Si no hay llave de Firebase o algo falla, el bot sigue funcionando normal.
const PAG = { fs: null, FV: null, sock: null, enLinea: false, grupos: 0, msgsHoy: 0, dia: new Date().toDateString(), vinc: new Map(), ult: {} };
const logPag = (e) => console.log("Página: " + (e?.message || e));

async function iniciarPagina() {
  try {
    const clave = process.env.FIREBASE_KEY
      ? JSON.parse(process.env.FIREBASE_KEY)
      : JSON.parse(fs.readFileSync("./firebase-key.json", "utf8"));
    const admin = (await import("firebase-admin")).default;
    admin.initializeApp({ credential: admin.credential.cert(clave) });
    PAG.fs = admin.firestore();
    PAG.FV = admin.firestore.FieldValue;
    PAG.fs.collection("botlink").onSnapshot((s) => {
      PAG.vinc = new Map(s.docs.map((d) => [d.id, { jid: d.data().jid }]));
      for (const u of Object.keys(PAG.ult)) if (!PAG.vinc.has(u)) delete PAG.ult[u];
      for (const u of PAG.vinc.keys()) sincronizarCuenta(u);
    }, logPag);
    console.log(chalk.greenBright("✔ Conectado a la página (Firebase)"));
    usarPagina(PAG);   // publica en la página el cooldown de .code
    subirEstado();
    setInterval(subirEstado, 2 * 60000);
    setTimeout(subirComandos, 20000);
    setTimeout(subirPases, 20000);
    setInterval(subirPases, 10 * 60000);
    alReclamarPase((jid) => { for (const [u, v] of PAG.vinc) if (v.jid === jid) sincronizarCuenta(u); });   // la página ve el pase reclamado al instante
    setInterval(subirComandos, 10 * 60000);
    setInterval(() => { for (const u of PAG.vinc.keys()) sincronizarCuenta(u); }, 5 * 60000);
    setInterval(contarGrupos, 30 * 60000);
    try {   // chat con el bot desde la sección Chats de la página
      const { Timestamp } = await import("firebase-admin/firestore");
      iniciarChatPagina({ PAG, Timestamp, config, commandRegistry, getAllAccounts, manejarComando, procesarEspera, intentarProcesarTexto, checkTriviaAnswer });
      console.log(chalk.greenBright("✔ Chat de la página activo"));
    } catch (e) { console.log("Chat de la página no iniciado: " + e.message); }
    try {   // pase de temporada: entrega a WhatsApp los premios que se reclaman desde la página
      const { iniciarPaseTemporada } = await import("./src/nucleo/pasetemporada.js");
      iniciarPaseTemporada({ PAG, sincronizar: sincronizarCuenta });
      console.log(chalk.greenBright("✔ Pase de temporada activo"));
    } catch (e) { console.log("Pase de temporada no iniciado: " + e.message); }
  } catch (e) {
    console.log("Página no conectada (el bot sigue normal): " + e.message);
  }
}

function subirEstado() {
  if (!PAG.fs) return;
  if (PAG.dia !== new Date().toDateString()) { PAG.dia = new Date().toDateString(); PAG.msgsHoy = 0; }
  PAG.fs.collection("bot").doc("estado").set({
    nombre: config.botNameShort || "Bot",
    enLinea: PAG.enLinea,
    grupos: PAG.grupos,
    mensajesHoy: PAG.msgsHoy,
    cuentas: getAllAccounts().size,
    inicio: startTime,
    t: PAG.FV.serverTimestamp()
  }, { merge: true }).catch(logPag);
}

let contandoGrupos = false;
async function contarGrupos() {
  if (contandoGrupos) return;
  contandoGrupos = true;
  try {
    if (PAG.sock && PAG.enLinea) {
      const grupos = await PAG.sock.groupFetchAllParticipating();   // una sola consulta sirve para contar y para aprender los LID
      PAG.grupos = Object.keys(grupos).length;
      fijarGruposPrincipal(Object.keys(grupos));
      for (const g of Object.values(grupos)) aprenderParticipantes(g.participants);
      subirEstado();
    }
  } catch (e) { /* no pasa nada, se intenta después */ }
  finally { contandoGrupos = false; }
}

function subirComandos() {
  if (!PAG.fs) return;
  const lista = [...commandRegistry.values()].map((c) => ({
    n: c.names[0],
    a: c.names.slice(1, 4),
    d: String(c.desc || "").slice(0, 160),
    c: c.category || "General",
    u: String(c.usage || c.names[0]).slice(0, 80)
  }));
  if (!lista.length) return;
  lista.push({ n: "vincular", a: [], d: "Vincula tu WhatsApp con tu cuenta de la página", c: "Página", u: ".vincular CÓDIGO" });
  PAG.fs.collection("bot").doc("comandos").set({ lista, t: PAG.FV.serverTimestamp() }).catch(logPag);
}

let ultPases = "";
function subirPases() {
  if (!PAG.fs) return;
  const lista = pasesParaPagina(), firma = JSON.stringify(lista);
  if (firma === ultPases) return;          // solo escribe si algo cambió
  PAG.fs.collection("bot").doc("pases").set({ lista, t: PAG.FV.serverTimestamp() }).then(() => { ultPases = firma; }).catch(logPag);
}

function sincronizarCuenta(uid) {
  const v = PAG.vinc.get(uid);
  if (!PAG.fs || !v) return;
  const acc = getAllAccounts().get(v.jid) || {}, pr = acc.profile || {};
  const datos = {
    wallet: Math.floor(acc.wallet || 0), bank: Math.floor(acc.bank || 0),
    nivel: pr.level || 1, xp: pr.xp || 0, nombre: String(pr.name || "").slice(0, 30), moneda: CURRENCY,
    pases: pasesReclamados(v.jid)
  };
  const firma = JSON.stringify(datos);
  if (PAG.ult[uid] === firma) return;          // solo escribe si algo cambió
  PAG.ult[uid] = firma;
  PAG.fs.collection("botperfil").doc(uid).set({ ...datos, t: PAG.FV.serverTimestamp() }).catch(logPag);
}

// .vincular CÓDIGO  → enlaza este WhatsApp con la cuenta de la página que generó el código
async function vincularPagina(sock, from, sender, resto, msg) {
  const m = resto.match(/^\s*vincular(?:\s+([A-Za-z0-9]+))?\s*$/i);
  if (!m) return false;
  const resp = (t) => sock.sendMessage(from, { text: t }, { quoted: msg }).catch(() => {});
  if (!PAG.fs) { await resp("La conexión con la página no está activa ahora mismo."); return true; }
  const codigo = (m[1] || "").toUpperCase();
  if (!codigo) { await resp("Entra a la página → Mi perfil → Mi WhatsApp, genera tu código y envía:\n.vincular CÓDIGO"); return true; }
  try {
    const ref = PAG.fs.collection("vinculos").doc(codigo), d = await ref.get();
    if (!d.exists || (d.data().exp || 0) < Date.now()) {
      if (d.exists) await ref.delete();
      await resp("Ese código no existe o ya venció. Genera uno nuevo en la página.");
      return true;
    }
    const { uid, nombre } = d.data();
    for (const [otro, v] of PAG.vinc) {          // un WhatsApp solo puede estar en una cuenta
      if (v.jid === sender && otro !== uid) {
        await PAG.fs.collection("botlink").doc(otro).delete();
        await PAG.fs.collection("botperfil").doc(otro).delete().catch(() => {});
      }
    }
    await PAG.fs.collection("botlink").doc(uid).set({ jid: sender, t: PAG.FV.serverTimestamp() });
    await ref.delete();
    PAG.vinc.set(uid, { jid: sender }); delete PAG.ult[uid]; sincronizarCuenta(uid);
    await resp(`✅ Listo, tu WhatsApp quedó vinculado con *${nombre || "tu cuenta"}* de la página.`);
  } catch (e) {
    logPag(e);
    await resp("No pude vincular ahora mismo. Intenta de nuevo en un momento.");
  }
  return true;
}
iniciarPagina();
// ═════════════════════════════════════════════════════════════════

// Saca el contenido real del mensaje (chats con mensajes temporales, ver una vez, documento con texto, etc.)
function desenvolverMensaje(contenido) {
  let c = contenido;
  for (let i = 0; i < 5 && c; i++) {
    const interno =
      c.ephemeralMessage?.message ||
      c.viewOnceMessage?.message ||
      c.viewOnceMessageV2?.message ||
      c.viewOnceMessageV2Extension?.message ||
      c.documentWithCaptionMessage?.message ||
      c.deviceSentMessage?.message;
    if (!interno) break;
    c = interno;
  }
  return c || contenido;
}

const MAX_ANTIGUEDAD_MS = (Number(process.env.MAX_ANTIGUEDAD_MENSAJE_SEG) || 60) * 1000;

function esMensajeViejo(msg) {
  const seg = segundosDe(msg);
  if (!seg) return false;
  return Date.now() - seg * 1000 > MAX_ANTIGUEDAD_MS;
}

// Resume en una sola línea los mensajes viejos descartados (imprimir miles de líneas en Termux es lento).
let ignoradosViejos = 0;
let ignoradosMaxEdad = 0;
let ignoradosTimer = null;
function registrarIgnorado(edadSeg, tipo) {
  ignoradosViejos++;
  if (edadSeg > ignoradosMaxEdad) ignoradosMaxEdad = edadSeg;
  if (ignoradosTimer) return;
  ignoradosTimer = setTimeout(() => {
    // Silencioso por defecto (era spam en Termux). Para verlo: LOG_IGNORADOS=1 en el .env
    if (process.env.LOG_IGNORADOS === "1") console.log(`[ignorados] ${ignoradosViejos} mensajes viejos descartados (más antiguo: ${ignoradosMaxEdad}s, límite ${MAX_ANTIGUEDAD_MS / 1000}s, tipo ${tipo})`);
    ignoradosViejos = 0;
    ignoradosMaxEdad = 0;
    ignoradosTimer = null;
  }, 5000);
}

// Solo se procesa un mensaje si es un comando, si alguien está esperando una respuesta en ese chat (botones, trivia,
// juegos, confirmaciones, listas...), si es un sticker de acción en un grupo, o si trae un enlace de invitación con el
// antilink activo. Todo lo demás se descarta al instante, sin normalizar usuarios ni contar nada.
// Apagado por defecto (se procesa todo, como siempre: estadísticas, nombres, etc.). SOLO_COMANDOS=1 en el .env lo activa.
const SOLO_COMANDOS = process.env.SOLO_COMANDOS === "1";

function mensajeRelevante(msg, from) {
  return !SOLO_COMANDOS || esActivo(msg, from);
}

function esActivo(msg, from) {
  const mm = msg.message;
  if (mm.buttonsResponseMessage || mm.templateButtonReplyMessage || mm.interactiveResponseMessage) return true;
  const cont = desenvolverMensaje(mm);
  const texto = (
    cont.conversation ||
    (cont.extendedTextMessage ? cont.extendedTextMessage.text : "") ||
    (cont.imageMessage ? cont.imageMessage.caption : "") ||
    (cont.videoMessage ? cont.videoMessage.caption : "") ||
    (cont.documentMessage ? cont.documentMessage.caption : "") ||
    ""
  ).trim();
  const prefijos = (config.prefixes && config.prefixes.length) ? config.prefixes : [config.prefix || "."];
  if (prefijos.some((p) => texto.startsWith(p))) return true;
  if (hayEsperaEn(from) || hayTriviaEn(from) || hayPartidaEn(from)) return true;
  const esGrupo = from.endsWith("@g.us");
  if (esGrupo && cont.stickerMessage) return true;
  if (esGrupo && !msg.key.fromMe && tieneEnlace(texto) && antilinkActivo(from)) return true;
  return false;
}

const gruposSilenciadosAvisados = new Set();
function puedeResponderEnGrupo(sock, grupo) {
  const principal = ajustesDe(grupo).principal;
  if (!principal || !sock.user || !sock.user.id) return true;
  // Se compara sin el "1" de los celulares de México (521… = 52…), si no un mismo bot quedaba "silenciado" por error.
  const mio = normalizarNumero(sock.user.id.split(":")[0].split("@")[0]);
  if (mio === normalizarNumero(principal)) return true;
  if (!gruposSilenciadosAvisados.has(`${mio}|${grupo}`)) {
    gruposSilenciadosAvisados.add(`${mio}|${grupo}`);
    console.log(`[silenciado] ${grupo}: el bot principal es ${principal} y este bot es ${mio}. Usa .setprimary reset en el grupo para liberar.`);
  }
  return false;
}

function enlazarEventos(sock, esSub) {
  enlazarSalidaAfk(sock, () => (config.prefixes && config.prefixes.length) ? config.prefixes : [config.prefix || "."], (grupo) => puedeResponderEnGrupo(sock, grupo));

  sock.ev.on("group-participants.update", async (update) => {
    cacheGrupos.delete(update.id);
    if (!puedeResponderEnGrupo(sock, update.id)) return;
    try {
      await manejarCambioParticipantes(sock, update);
    } catch (e) {
      console.log("Error en aviso de admin: " + e.message);
    }
    try {
      if (!botApagado(update.id)) await manejarParticipantes(sock, update);
    } catch (e) {
      console.log("Error en eventos de grupo: " + e.message);
    }
  });

  // Historial pedido por .revelar (paso 4 de la búsqueda). Solo se procesa mientras .revelar está buscando algo.
  sock.ev.on("messaging-history.set", (h) => {
    vistaUnicaDesdeHistorial(sock, h?.messages);
  });

  sock.ev.on("groups.update", (cambios) => {
    for (const cambio of cambios) if (cambio.id) { olvidarMetadatos(cambio.id); cacheGrupos.delete(cambio.id); }
  });

  // Las vistas únicas se guardan al instante en datos/vistaunica cuando LLEGAN (solo ese mensaje, nunca el historial ni el chat).
  // .revelar solo las busca en esa carpeta (ver src/nucleo/vistaunica.js).
  sock.ev.on("messages.upsert", (m) => {
    vistaUnicaAlLlegar(sock, m.messages, m.type);
    if (process.env.DEPURAR_MENSAJES === "1") {
      for (const msg of m.messages || []) {
        const seg = segundosDe(msg);
        const c = msg.message ? desenvolverMensaje(msg.message) : null;
        const txt = c ? (c.conversation || (c.extendedTextMessage && c.extendedTextMessage.text) || "") : "";
        console.log(`[msg${esSub ? "-sub" : ""}] tipo=${m.type} edad=${seg ? Math.round(Date.now() / 1000 - seg) : "?"}s fromMe=${Boolean(msg.key.fromMe)} chat=${String(msg.key.remoteJid).slice(0, 14)} sinContenido=${!msg.message} stub=${msg.messageStubType ?? "-"} texto="${txt.slice(0, 20)}"`);
      }
    }
    // Al reiniciar o limpiar la sesión WhatsApp reenvía los mensajes pendientes. Se descartan los viejos para no
    // responder comandos de hace rato ni atrasar los nuevos (cada mensaje del lote espera 400 ms).
    const lote = (m.messages || []).filter((msg) => {
      if (!esMensajeViejo(msg)) return true;
      registrarIgnorado(Math.round(Date.now() / 1000 - segundosDe(msg)), m.type);
      return false;
    });
    const manejar = (msg) => procesarMensaje(m, msg).catch((e) => console.log("Error procesando mensaje: " + e.message));
    if (lote.length <= 1) {
      for (const msg of lote) manejar(msg);
      return;
    }
    (async () => {
      for (const msg of lote) {
        manejar(msg);
        await new Promise((r) => setTimeout(r, 400));
      }
    })();
  });

  function registrarPasivo(m, msg) {
    if (m.type !== "notify" || msg.key.fromMe) return;
    if (!reclamarConteo(msg)) return;
    PAG.msgsHoy++;
    const persona = esMensajeDePersona(msg, m.type);
    if (!persona && !msg.pushName) return;
    const from = msg.key.remoteJid;
    resolverUsuario(sock, msg.key.participant || from, { grupo: from, alt: altDeClave(msg.key) })
      .then((sender) => {
        if (msg.pushName) recordarNombre(sender, msg.pushName);
        if (persona) contarMensajeGrupo(from, sender);
      })
      .catch(() => {});
  }

  async function procesarMensaje(m, msg) {
    if (!msg.message) return;
    if (msg.key.remoteJid.endsWith("@g.us") && !puedeResponderEnGrupo(sock, msg.key.remoteJid)) {
      const crudo = msg.message.conversation || (msg.message.extendedTextMessage && msg.message.extendedTextMessage.text) || "";
      // Un bot silenciado (principal o subbot) deja pasar solo .setprimary/.botprincipal, así se puede cambiar o quitar el
      // bot principal desde cualquier bot del grupo. reclamarMensaje evita que más de un bot lo procese.
      if (!/^\s*\S{0,3}\s*(setprimary|botprincipal)\b/i.test(crudo)) return;
    }
    if (!mensajeRelevante(msg, msg.key.remoteJid)) {
      if (!esSub && m.type === "notify" && !msg.key.fromMe) PAG.msgsHoy++;
      return;
    }
    if (!esActivo(msg, msg.key.remoteJid)) {
      registrarPasivo(m, msg);
      return;
    }
    if (!(await reclamarMensaje(msg, esSub))) return;
    if (m.type === "notify" && !msg.key.fromMe) PAG.msgsHoy++;

    const from = msg.key.remoteJid;
    const sender = await normalizarMensaje(
      sock,
      msg,
      msg.key.fromMe
        ? sock.user.id.split(":")[0] + "@s.whatsapp.net"
        : (msg.key.participant || msg.key.remoteJid)
    );

    if (!msg.key.fromMe && m.type === "notify" && msg.pushName) recordarNombre(sender, msg.pushName);
    if (esMensajeDePersona(msg, m.type)) contarMensajeGrupo(msg.key.remoteJid, sender);

    const funado = !msg.key.fromMe && estaFunado(sender);   // número funado (.funar): se ignoran sus comandos

    const idBotonPulsado =
      msg.message.buttonsResponseMessage?.selectedButtonId ||
      msg.message.templateButtonReplyMessage?.selectedId ||
      idDeRespuestaInteractiva(msg) ||
      null;

    if (idBotonPulsado) {
      if (funado) return;
      if (from.endsWith("@g.us") && !msg.key.fromMe && botApagado(from)) return;
      await manejarComando(sock, from, sender, idBotonPulsado.trim(), msg);
      return;
    }

    const cont = desenvolverMensaje(msg.message);
    const text = (
      cont.conversation ||
      (cont.extendedTextMessage ? cont.extendedTextMessage.text : "") ||
      (cont.imageMessage ? cont.imageMessage.caption : "") ||
      (cont.videoMessage ? cont.videoMessage.caption : "") ||
      (cont.documentMessage ? cont.documentMessage.caption : "") ||
      ""
    ).trim();

    if (from.endsWith("@g.us") && !msg.key.fromMe && antilinkActivo(from) && (await eliminarEnlace(sock, msg, from, sender, text))) return;

    if (funado) return;

    const apagadoAqui = from.endsWith("@g.us") && !msg.key.fromMe && botApagado(from);

    // Stickers de acción (.s cerrar / .s abrir): si un admin envía un sticker registrado, se ejecuta solo.
    if (!apagadoAqui && m.type === "notify" && cont.stickerMessage && from.endsWith("@g.us")) {
      if (await ejecutarStickerAccion({ sock, from, sender, msg, sticker: cont.stickerMessage })) return;
    }

    const prefijosConfigurados = (config.prefixes && config.prefixes.length)
      ? config.prefixes
      : [config.prefix || "."];
    const prefijoUsado = [...prefijosConfigurados]
      .sort((a, b) => b.length - a.length)
      .find((p) => text.startsWith(p));

    const esMambo = Boolean(prefijoUsado) && /^\s*mambo\s+(on|off)\s*$/i.test(text.slice(prefijoUsado.length));
    if (apagadoAqui && !esMambo) return;

    if (prefijoUsado && !msg.key.fromMe && !apagadoAqui && m.type === "notify" && await vincularPagina(sock, from, sender, text.slice(prefijoUsado.length), msg)) return;

    if (prefijoUsado) {
      // "escribiendo..." solo cuando de verdad es un comando (antes se mandaba con CADA mensaje del chat).
      if (!msg.key.fromMe) {
        sock.sendPresenceUpdate("composing", from)
          .then(() => new Promise(r => setTimeout(r, 1500 + Math.floor(Math.random() * 1000))))
          .then(() => sock.sendPresenceUpdate("paused", from))
          .catch(() => {});
      }
      const resto = text.slice(prefijoUsado.length);
      const match = resto.match(/^\s*(\S+)([\s\S]*)$/);
      const textoTraducido = match
        ? "." + match[1].toLowerCase() + match[2]
        : "." + resto;
      await manejarComando(sock, from, sender, textoTraducido, msg);
    } else if (!apagadoAqui) {
      const clave = `${from}:${sender}`;
      if (await procesarEspera(clave, text, { sock, from, sender, msg })) return;

      const fueJugada = await intentarProcesarTexto(sock, from, sender, text, msg);
      if (!fueJugada) {
        await checkTriviaAnswer(sock, from, sender, text, msg);
      }
    }
  }
}

let subbotsIniciados = false;
let isConnecting = false;

const CACHE_GRUPOS_MS = 5 * 60000;
const cacheGrupos = new Map();
const cacheGruposPendientes = new Map();
let socketPrincipal = null;
const metadatosParaEnvio = async (jid) => {
  const guardado = cacheGrupos.get(jid);
  if (guardado && guardado.vence > Date.now()) return guardado.meta;
  if (cacheGruposPendientes.has(jid)) return cacheGruposPendientes.get(jid);
  if (!socketPrincipal) return undefined;
  const promesa = socketPrincipal.groupMetadata(jid)
    .then((meta) => { cacheGrupos.set(jid, { meta, vence: Date.now() + CACHE_GRUPOS_MS }); return meta; })
    .catch(() => (guardado ? guardado.meta : undefined))
    .finally(() => cacheGruposPendientes.delete(jid));
  cacheGruposPendientes.set(jid, promesa);
  return promesa;
};

let bannerImpreso = false;

async function startBot() {
  if (!bannerImpreso) {
    bannerImpreso = true;
    imprimirBanner();
  }

  if (isConnecting) {
    console.log(chalk.yellow("Ya hay un intento de conexion en curso, se ignora este pedido duplicado."));
    return;
  }
  isConnecting = true;

  cargarGruposMongo();   // en segundo plano: no retrasa el arranque (el archivo local ya cubre los primeros segundos)
  const { state, saveCreds } = await sesionPrincipal("auth_info", pino({ level: "silent" }));
  const version = await obtenerVersionWA();   // versión real de WhatsApp Web (evita el error 405 por versión vieja)

  const sock = makeWASocket({
    auth: state,
    version: version,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["Ubuntu", "Chrome", "20.0.04"],
    keepAliveIntervalMs: 30000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: (h) => !(h && (h.syncType === 2 || h.syncType === "FULL")),
    generateHighQualityLinkPreview: false,
    cachedGroupMetadata: metadatosParaEnvio
  });
  socketPrincipal = sock;
  fijarSocketPrincipal(sock);
  saltarAtrasoViejo(sock, "principal");

  console.log("Intentando conectar con WhatsApp...");

  sock.ev.on("connection.update", async (update) => {
    const connection = update.connection;
    const lastDisconnect = update.lastDisconnect;
    const qr = update.qr;

    if (connection) {
      console.log("Estado de conexion: " + connection);
    }

    if (qr && !sock.authState.creds.registered && !pairingRequested) {
      pairingRequested = true;
      try {
        await esperarSilencio();
        let numero = numeroDeVinculacion();
        if (numero) {
          console.log("\n📱 Vinculando el número " + numero + " (variable NUMERO_BOT)...");
        } else {
          console.log(chalk.gray("\nSi tu hosting no tiene consola para escribir, define la variable de entorno NUMERO_BOT con el número (código de país, sin +) y reinicia."));
          numero = (await question("\n📱 Ingresa el número a vincular (con código de país, sin +, sin espacios): ")).replace(/\D/g, "");
        }
        if (!numero) throw new Error("No se indicó ningún número");
        const CODIGO_PERSONALIZADO = "MAXIBOTS";
        const code = await sock.requestPairingCode(numero, CODIGO_PERSONALIZADO);
        currentCode = code;
        codeTime = Date.now();
        console.log(chalk.bgMagenta.white.bold(" CODIGO DE VINCULACION ") + " " + chalk.bold.cyanBright(code));
      } catch (e) {
        console.log("Error pidiendo el codigo: " + e.message);
        pairingRequested = false;
      }
    }

    if (connection === "close") {
      const statusCode = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode
        : "sin codigo";
      console.log(chalk.red("Conexion cerrada. Codigo: " + statusCode));
      pairingRequested = false;
      isConnecting = false;
      PAG.enLinea = false; subirEstado();
      try { sock.ev.removeAllListeners(); } catch {}
      try { sock.end(undefined); } catch {}
      if (statusCode === DisconnectReason.loggedOut) {
        console.log(chalk.yellow("La sesion fue cerrada desde WhatsApp. Borra la carpeta auth_info y vincula de nuevo."));
        if (espejoSesionActivo()) {
          // Hosting con disco temporal: se limpia la sesión muerta (disco y MongoDB) y se pide vincular de nuevo solo.
          try { await borrarSesionPrincipal("auth_info"); } catch (e) { console.log("No se pudo borrar la sesion: " + e.message); }
          const ahoraCierre = Date.now();
          if (ahoraCierre - (globalThis.__ultimoCierreSesion || 0) > 60000) {   // evita un ciclo si el cierre se repite al instante
            globalThis.__ultimoCierreSesion = ahoraCierre;
            setTimeout(startBot, 3000);
          } else {
            console.log(chalk.yellow("La sesion se cerró otra vez enseguida: reinicia el bot manualmente (Render: Manual Deploy → Restart)."));
          }
        }
      } else {
        let espera = 3000;
        if (statusCode === DisconnectReason.connectionReplaced) {
          espera = 30000;
          console.log(chalk.yellow("Otra copia del bot esta usando esta misma sesion. Cierra la otra (otro Termux, otro telefono u hosting)."));
        }
        setTimeout(startBot, espera);
      }
    } else if (connection === "open") {
      currentCode = "CONECTADO";
      fijarPrincipal(sock.user);
      isConnecting = false;
      console.log(chalk.greenBright.bold("✔ Bot conectado a WhatsApp"));
      iniciarAvisosRacha(sock);
      iniciarCobranzaPrestamos(sock);
      iniciarCobranzaFiados(sock);
      if (!subbotsIniciados) {
        subbotsIniciados = true;
        iniciarSubbots((subSock) => enlazarEventos(subSock, true)).catch((e) => console.log("Subbots: " + e.message));
      }
      PAG.sock = sock; PAG.enLinea = true; subirEstado();
      setTimeout(contarGrupos, 15000);   // con calma: no compite con el arranque
    }
  });

  sock.ev.on("creds.update", saveCreds);

  enlazarEventos(sock, false);

  // Sesión dañada (mensajes que no se pueden descifrar): se limpian solo las sesiones de cifrado y se reconecta, sin re-vincular.
  vigilarDescifrado(sock, "principal", async () => {
    console.log(chalk.yellow("🛠 Muchos mensajes sin descifrar: se limpian las sesiones de cifrado (sin desvincular)."));
    const borrados = await limpiarSesionesLocales("auth_info");
    console.log(chalk.yellow(`   ${borrados} sesiones borradas, reconectando...`));
    sock.end(new Error("Reparación de sesión"));
  });
}

startBot();

                              
