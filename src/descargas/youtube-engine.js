import axios from "axios";
import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { execLimitado } from "../nucleo/limitador.js";
import http from "http";
import https from "https";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { instalarHerramientasEnSegundoPlano, estadoInstalacionHerramientas } from "../../motores/entorno.js";
import { descargarBuffer, asegurarVideoCompatibleWhatsApp, asegurarAudioCompatibleWhatsApp, combinarVideoAudioWhatsApp, unirVideoAudioSinReconvertir, descargarATemporal as descargarATemporalSimple, reintentar, errorAmigable, AGENTES, LIMITE_VIDEO_WHATSAPP_MB } from "./core.js";

// Hasta MIN_NORMAL minutos el video se maneja como siempre (video normal, o documento si pesa mucho).
// Más largo: se baja directo a disco, sin cargarlo en RAM ni recomprimirlo, y siempre va como documento.
const MIN_NORMAL = 35;

const advertirOriginal = console.warn;
const errorOriginal = console.error;
function esRuidoDeYoutubei(args) {
  return typeof args[0] === "string" && args[0].includes("[YOUTUBEJS]");
}
console.warn = (...args) => {
  if (esRuidoDeYoutubei(args)) return;
  advertirOriginal(...args);
};
console.error = (...args) => {
  if (esRuidoDeYoutubei(args)) return;
  if (args[0] === "Converting error:") {
    console.log(`[youtube] savetube (Vreden) no devolvió el enlace de descarga: ${args[1]?.message || args[1]}`);
    return;
  }
  errorOriginal(...args);
};

let clientePromise = null;
export function obtenerCliente() {
  if (!clientePromise) {
    clientePromise = (async () => {
      const { Innertube, Platform } = await import("youtubei.js");
      Platform.shim.eval = async (data, env) => {
        const propiedades = [];
        if (env.n) propiedades.push(`n: exportedVars.nFunction("${env.n}")`);
        if (env.sig) propiedades.push(`sig: exportedVars.sigFunction("${env.sig}")`);
        const codigo = `${data.output}\nreturn { ${propiedades.join(", ")} }`;
        return new Function(codigo)();
      };
      return Innertube.create();
    })().catch((e) => {
      clientePromise = null; // si falló, la próxima petición lo intenta de nuevo
      throw e;
    });
  }
  return clientePromise;
}

// Caché pequeño en memoria (10 min, máx. 50 entradas): repetir una búsqueda o un video no vuelve a consultar YouTube.
const CACHE_VIGENCIA_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRADAS = 50;
function crearCache() {
  const mapa = new Map();
  return {
    get(clave) {
      const e = mapa.get(clave);
      if (!e) return undefined;
      if (Date.now() - e.t > CACHE_VIGENCIA_MS) { mapa.delete(clave); return undefined; }
      return e.v;
    },
    set(clave, valor) {
      if (mapa.size >= CACHE_MAX_ENTRADAS) mapa.delete(mapa.keys().next().value);
      mapa.set(clave, { v: valor, t: Date.now() });
    }
  };
}
const cacheBusquedas = crearCache();
const cacheInfo = crearCache();

function textoDe(valor) {
  if (valor === null || valor === undefined) return null;
  if (typeof valor === "string") return valor;
  return valor.text ?? String(valor);
}

export function esLinkYoutube(texto) {
  return /(?:youtube\.com\/(?:watch\?v=|shorts\/)|youtu\.be\/)/i.test(texto);
}

function extraerIdDeLink(link) {
  const m = link.match(/(?:v=|youtu\.be\/|shorts\/)([a-zA-Z0-9_-]{11})/);
  return m ? m[1] : link;
}

export async function resolverLinkYoutube(consulta) {
  if (esLinkYoutube(consulta)) return consulta;

  const clave = consulta.trim().toLowerCase();
  const guardado = cacheBusquedas.get(clave);
  if (guardado) return guardado;

  const yt = await obtenerCliente();
  const resultados = await yt.search(consulta, { type: "video" });
  const videos = resultados.videos ?? (resultados.results || []).filter((r) => r.type === "Video");
  const video = videos[0];
  if (!video) throw new Error("No encontre ningun video con esa busqueda.");
  guardarDatosDeBusqueda(video);
  const link = `https://www.youtube.com/watch?v=${video.id}`;
  cacheBusquedas.set(clave, link);
  return link;
}

function formatearDuracion(segundos) {
  if (!segundos || isNaN(segundos)) return "??:??";
  const m = Math.floor(segundos / 60);
  const s = Math.floor(segundos % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

// Datos del video que YouTube ya entregó en la búsqueda: sirven de respaldo cuando la ficha completa del video no se puede leer.
const datosDeBusqueda = crearCache();

function guardarDatosDeBusqueda(v) {
  if (!v?.id) return;
  const segundos = Number(v.duration?.seconds) || 0;
  datosDeBusqueda.set(v.id, {
    titulo: textoDe(v.title),
    canal: v.author?.name || "Desconocido",
    duracionSeg: segundos,
    duracionTexto: formatearDuracion(segundos),
    vistas: textoDe(v.view_count) || textoDe(v.short_view_count) || "No disponible",
    miniatura: v.thumbnails?.[0]?.url || null,
    fecha: textoDe(v.published) || null,
    etiquetas: [],
    enlace: `https://www.youtube.com/watch?v=${v.id}`
  });
}

// Último recurso para videos que YouTube no deja leer: título, canal y miniatura por oEmbed (no necesita sesión).
async function infoPorOembed(idVideo) {
  const { data } = await axios.get("https://www.youtube.com/oembed", {
    params: { url: `https://www.youtube.com/watch?v=${idVideo}`, format: "json" },
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" },
    timeout: 15000
  });
  if (!data?.title) throw new Error("oEmbed sin título");
  return {
    titulo: data.title,
    canal: data.author_name || "Desconocido",
    duracionSeg: 0,
    duracionTexto: formatearDuracion(0),
    vistas: "No disponible",
    miniatura: data.thumbnail_url || null,
    fecha: null,
    etiquetas: [],
    enlace: `https://www.youtube.com/watch?v=${idVideo}`
  };
}

// El cliente WEB de youtubei.js suele responder "This video is unavailable" aunque el video exista (YouTube le exige un PO token).
// Por eso se prueban varios clientes, empezando por el que ya funcionó en la última descarga.
const CLIENTES_PARA_INFO = ["TV", "WEB_EMBEDDED", "MWEB", "WEB"];

async function leerFichaConClientes(yt, idVideo) {
  let primerError = null;
  const orden = clienteBueno ? [clienteBueno, ...CLIENTES_PARA_INFO.filter((c) => c !== clienteBueno)] : CLIENTES_PARA_INFO;
  for (const cliente of orden) {
    try {
      const info = await conTiempoLimite(yt.getBasicInfo(idVideo, { client: cliente }), 12000);
      if (info?.basic_info?.title) {
        clienteBueno = cliente;
        return info.basic_info;
      }
    } catch (e) {
      if (/invalid client/i.test(e.message)) continue; // esa versión de youtubei.js no conoce ese cliente
      primerError = primerError || e;
      console.log(`[youtube] Ficha con cliente ${cliente} falló: ${String(e.message).split("\n")[0]}`);
    }
  }
  if (primerError) throw primerError;
  throw new Error("This video is unavailable");
}

export async function obtenerInfoYoutube(link) {
  const idVideo = extraerIdDeLink(link);
  const guardada = cacheInfo.get(idVideo);
  if (guardada) return guardada;

  const yt = await obtenerCliente();
  let basico = null;
  let errorFicha = null;
  try {
    basico = await leerFichaConClientes(yt, idVideo);
  } catch (e) {
    errorFicha = e;
  }

  if (!basico) {
    const deBusqueda = datosDeBusqueda.get(idVideo);
    if (deBusqueda) {
      console.log(`[youtube] Ficha de ${idVideo} no disponible (${String(errorFicha?.message).split("\n")[0]}); se usan los datos de la búsqueda`);
      cacheInfo.set(idVideo, deBusqueda);
      return deBusqueda;
    }
    try {
      const porOembed = await infoPorOembed(idVideo);
      console.log(`[youtube] Ficha de ${idVideo} no disponible (${String(errorFicha?.message).split("\n")[0]}); se usa oEmbed`);
      cacheInfo.set(idVideo, porOembed);
      return porOembed;
    } catch (e) {
      throw errorFicha || e; // el video de verdad no existe o es privado
    }
  }

  const segundos = basico.duration || 0;
  const fechaCruda = basico.publish_date || basico.upload_date || null;

  const resultado = {
    titulo: textoDe(basico.title),
    canal: basico.channel?.name || basico.author || "Desconocido",
    duracionSeg: segundos,
    duracionTexto: formatearDuracion(segundos),
    vistas: Number(basico.view_count || 0).toLocaleString("es"),
    miniatura: basico.thumbnail?.[0]?.url || null,
    fecha: fechaCruda,
    etiquetas: Array.isArray(basico.tags) ? basico.tags : Array.isArray(basico.keywords) ? basico.keywords : [],
    enlace: `https://www.youtube.com/watch?v=${idVideo}`
  };
  cacheInfo.set(idVideo, resultado);
  return resultado;
}

export async function buscarVideosYoutube(consulta, limite = 10, opciones = {}) {
  const yt = await obtenerCliente();
  const resultados = await yt.search(consulta, { type: "video", ...opciones });
  const videos = resultados.videos ?? (resultados.results || []).filter((r) => r.type === "Video");

  return videos.slice(0, limite).map((v) => {
    guardarDatosDeBusqueda(v);
    return v;
  }).map((v) => ({
    titulo: textoDe(v.title),
    url: `https://www.youtube.com/watch?v=${v.id}`,
    duracion: textoDe(v.duration) || "??:??",
    fecha: textoDe(v.published) || "fecha desconocida",
    miniatura: v.thumbnails?.[0]?.url || null,
    canal: v.author?.name || "Desconocido"
  }));
}

// ---------- Álbumes (YouTube Music) ----------
const cacheAlbumes = crearCache();

function artistaDeAlbum(item) {
  const directo = item.author?.name || item.artists?.[0]?.name;
  if (directo) return directo;
  // Respaldo: el subtítulo suele ser "Álbum • Artista • 2024".
  const partes = String(textoDe(item.subtitle) || "").split("•").map((s) => s.trim()).filter(Boolean);
  const util = partes.find((p) => !/^(álbum|album|sencillo|single|ep)$/i.test(p) && !/^\d{4}$/.test(p));
  return util || "Artista desconocido";
}

function pistasDeAlbum(album) {
  return (album.contents || [])
    .filter((p) => p?.id)
    .map((p, i) => ({ id: p.id, titulo: textoDe(p.title) || `Canción ${i + 1}`, duracionSeg: p.duration?.seconds || 0 }));
}

// Devuelve hasta `limite` álbumes: { id, nombre, artista, anio, miniatura, pistas: [{ id, titulo, duracionSeg }] }
export async function buscarAlbumesYoutube(consulta, limite = 3) {
  const clave = `${limite}:${consulta.trim().toLowerCase()}`;
  const guardado = cacheAlbumes.get(clave);
  if (guardado) return guardado;

  const yt = await obtenerCliente();
  const resultados = await yt.music.search(consulta, { type: "album" });

  // Los álbumes de YouTube Music tienen id MPRE...; se buscan en el atajo .albums y, si no, en todos los bloques.
  const vistos = new Set();
  const candidatos = [];
  const fuentes = [resultados.albums?.contents, ...(resultados.contents || []).map((b) => b?.contents)];
  for (const lista of fuentes) {
    for (const it of Array.isArray(lista) ? lista : []) {
      if (!it?.id || !/^MPRE/.test(it.id) || vistos.has(it.id)) continue;
      vistos.add(it.id);
      candidatos.push(it);
    }
  }
  if (!candidatos.length) console.log(`[youtube] Búsqueda de álbumes sin resultados útiles (campos: ${Object.keys(resultados).join(", ")})`);

  const cargados = await Promise.all(candidatos.slice(0, limite + 2).map(async (item) => {
    try {
      const album = await yt.music.getAlbum(item.id);
      const pistas = pistasDeAlbum(album);
      if (!pistas.length) return null;
      const portadas = item.thumbnail?.contents || item.thumbnails || album.header?.thumbnails || [];
      return {
        id: item.id,
        nombre: textoDe(item.title) || textoDe(album.header?.title) || "Álbum sin nombre",
        artista: artistaDeAlbum(item),
        anio: item.year || null,
        miniatura: portadas[portadas.length - 1]?.url || null,
        pistas
      };
    } catch (e) {
      console.log(`[youtube] No pude leer el álbum ${item.id}: ${String(e.message).split("\n")[0]}`);
      return null;
    }
  }));

  const albumes = cargados.filter(Boolean).slice(0, limite);
  if (albumes.length) cacheAlbumes.set(clave, albumes);
  return albumes;
}

// ANDROID/IOS dan 400 (piden PO token) y "TV" a veces no es válido: se prueban primero los que sí suelen servir
// y se recuerda el que funcionó para no repetir intentos fallidos.
const CLIENTES_A_PROBAR = ["TV", "WEB_EMBEDDED", "MWEB", "WEB"];
const tieneUrl = (f) => !!(f.url || f.signature_cipher || f.cipher);
let clienteBueno = null;

async function obtenerInfoParaDescarga(link) {
  const yt = await obtenerCliente();
  const id = extraerIdDeLink(link);
  let ultimoError = new Error("No pude obtener info descargable para ese video.");

  const orden = clienteBueno
    ? [clienteBueno, ...CLIENTES_A_PROBAR.filter((c) => c !== clienteBueno)]
    : CLIENTES_A_PROBAR;

  for (const cliente of orden) {
    try {
      let info;
      try {
        info = await yt.getInfo(id, { client: cliente });
      } catch (e) {
        // Versiones viejas de youtubei.js reciben el cliente como texto.
        if (/invalid client/i.test(e.message)) continue;
        throw e;
      }
      const todos = [...(info.streaming_data?.formats || []), ...(info.streaming_data?.adaptive_formats || [])];
      if (todos.some(tieneUrl)) {
        clienteBueno = cliente;
        console.log(`[youtube] Cliente ${cliente} OK`);
        return { yt, info };
      }
    } catch (e) {
      ultimoError = e;
    }
  }
  throw ultimoError;
}

function formatosProgresivos(info) {
  return [...(info.streaming_data?.formats || [])]
    .filter((f) => f.has_video && f.has_audio)
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
}
function formatosDeTipo(info, tipo) {
  const lista = info.streaming_data?.adaptive_formats || [];
  const filtrados = tipo === "video" ? lista.filter((f) => f.has_video && !f.has_audio) : lista.filter((f) => f.has_audio && !f.has_video);
  return filtrados.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
}

async function primeraUrlQueFuncione(formatos, yt) {
  let ultimoError = new Error("No hay formatos para probar.");
  for (const formato of formatos) {
    try {
      const url = formato.url ?? (await formato.decipher(yt.session.player));
      console.log(`[youtub] Descifrado OK para itag ${formato.itag}`);
      return url;
    } catch (e) {
      console.log(`[youtub] Fallo descifrando itag ${formato.itag}: ${e.message}`);
      ultimoError = e;
    }
  }
  throw ultimoError;
}

export async function descargarVideoYoutube(link) {
  const { yt, info } = await obtenerInfoParaDescarga(link);

  let bufferListo = null;
  const progresivos = formatosProgresivos(info);

  if (progresivos.length > 0) {
    try {
      const url = await primeraUrlQueFuncione(progresivos, yt);
      const buffer = await descargarBuffer(url);
      bufferListo = await asegurarVideoCompatibleWhatsApp(buffer);
    } catch (e) {
      console.log(`[youtub] Fallo el plan A (formato progresivo) despues del decipher: ${e.message}`);
    }
  }

  if (!bufferListo) {
    const videos = formatosDeTipo(info, "video");
    const audios = formatosDeTipo(info, "audio");
    if (videos.length === 0 || audios.length === 0) {
      throw new Error("No encontré ningún formato descargable para ese video.");
    }
    const [urlVideo, urlAudio] = await Promise.all([primeraUrlQueFuncione(videos, yt), primeraUrlQueFuncione(audios, yt)]);
    const [bufferVideo, bufferAudio] = await Promise.all([descargarBuffer(urlVideo), descargarBuffer(urlAudio)]);
    bufferListo = await combinarVideoAudioWhatsApp(bufferVideo, bufferAudio);
  }

  const pesoMB = bufferListo.length / (1024 * 1024);
  if (pesoMB > LIMITE_VIDEO_WHATSAPP_MB) {
    const ruta = path.join(os.tmpdir(), `yt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`);
    fs.writeFileSync(ruta, bufferListo);
    return { ruta, nombre: `youtube-${extraerIdDeLink(link)}.mp4`, pesoMB };
  }

  return bufferListo;
}

const esH264 = (f) => /avc1/i.test(f.mime_type || "");
const esAac = (f) => /mp4a/i.test(f.mime_type || "");

// Pide a YouTube el video en H264 (hasta 720p) y el audio en AAC por separado y los une copiando las pistas.
// Vreden entrega AV1, que WhatsApp no reproduce bien y tarda minutos en convertirse en el celular; esto evita la conversión.
export async function descargarVideoH264Directo(link, comoArchivo = false) {
  const { yt, info } = await conTiempoLimite(obtenerInfoParaDescarga(link), 30000);

  const lista = info.streaming_data?.adaptive_formats || [];
  const videos = lista
    .filter((f) => f.has_video && !f.has_audio && esH264(f) && (f.height || 0) <= 720)
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));
  const audios = lista
    .filter((f) => f.has_audio && !f.has_video && esAac(f))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  if (!videos.length || !audios.length) throw new Error("YouTube no ofrece video H264 y audio AAC separados para este enlace.");

  const formatoVideo = videos[0];
  const formatoAudio = audios[0];
  console.log(`[youtube] H264 directo: video ${formatoVideo.height}p (itag ${formatoVideo.itag}), audio itag ${formatoAudio.itag}`);

  const urlDe = async (f) => f.url ?? (await f.decipher(yt.session.player));
  const [urlVideo, urlAudio] = await Promise.all([urlDe(formatoVideo), urlDe(formatoAudio)]);

  const t0 = Date.now();
  let rutaVideo = null;
  let rutaAudio = null;
  try {
    [rutaVideo, rutaAudio] = await Promise.all([descargarATemporal(urlVideo, "mp4"), descargarATemporal(urlAudio, "m4a")]);
  } catch (e) {
    for (const ruta of [rutaVideo, rutaAudio]) { try { if (ruta) fs.unlinkSync(ruta); } catch (err) {} }
    throw e;
  }
  console.log(`[youtube] H264 directo: descarga ${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // Ambas opciones borran los archivos temporales al terminar.
  // comoArchivo: devuelve la ruta del mp4 final (no pasa por RAM); si no, un Buffer como siempre.
  return comoArchivo ? unirAArchivo(rutaVideo, rutaAudio) : unirVideoAudioSinReconvertir(rutaVideo, rutaAudio);
}

// Une video + audio copiando las pistas (sin recomprimir: misma calidad) y deja el resultado en disco.
async function unirAArchivo(rutaVideo, rutaAudio) {
  const salida = path.join(os.tmpdir(), `yt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`);
  try {
    await execLimitado("ligero", "ffmpeg", [
      "-y", "-loglevel", "error",
      "-i", rutaVideo, "-i", rutaAudio,
      "-map", "0:v:0", "-map", "1:a:0", "-c", "copy",
      salida
    ], { timeout: 30 * 60 * 1000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });
    return salida;
  } catch (e) {
    try { fs.unlinkSync(salida); } catch (err) {}
    throw e;
  } finally {
    for (const r of [rutaVideo, rutaAudio]) { try { fs.unlinkSync(r); } catch (err) {} }
  }
}

export async function descargarAudioYoutube(link) {
  const { yt, info } = await obtenerInfoParaDescarga(link);
  const audios = formatosDeTipo(info, "audio");
  if (audios.length > 0) {
    try {
      const url = await primeraUrlQueFuncione(audios, yt);
      return await descargarBuffer(url);
    } catch (e) {
      // YouTube suele dar 403 en los formatos de solo audio; el formato con video+audio (itag 18) sí se deja bajar.
      console.log(`[youtube] Audio suelto no disponible (${String(e.message).split("\n")[0]}); se saca del formato con video`);
    }
  }
  const progresivos = formatosProgresivos(info);
  if (progresivos.length === 0) throw new Error("No encontré ningún formato de audio para ese video.");
  const url = await primeraUrlQueFuncione(progresivos, yt);
  return descargarBuffer(url); // core.js se encarga de quedarse solo con el audio y pasarlo a mp3
}

// ---------- Descarga rápida a disco ----------
// Si el servidor admite "Range" y el archivo es grande, se baja en varios pedazos a la vez (cada conexión
// aporta su propia velocidad) escribiendo directo en su lugar del archivo: no usa RAM extra.
// Si algo no cuadra (sin Range, un pedazo falla, etc.) se baja normal con una sola conexión, como siempre.
// Mismo User-Agent que usa core.js al bajar el itag 18 (que sí funciona); sin él YouTube puede responder 403.
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const RED = {
  httpAgent: new http.Agent({ keepAlive: true, maxSockets: 16 }),
  httpsAgent: new https.Agent({ keepAlive: true, maxSockets: 16 }),
  headers: { "User-Agent": USER_AGENT }
};
const CONEXIONES_PARALELAS = 4;
const TAMANO_MINIMO_SEGMENTO = 1024 * 1024;
const REINTENTOS_SEGMENTO = 2;

async function descargarSegmento(url, ruta, inicio, fin, signal) {
  let ultimoError;
  for (let intento = 0; intento <= REINTENTOS_SEGMENTO; intento++) {
    if (signal.aborted) throw new Error("descarga cancelada");
    try {
      const res = await axios.get(url, {
        ...RED,
        signal,
        responseType: "stream",
        headers: { ...RED.headers, Range: `bytes=${inicio}-${fin}` },
        timeout: 120000,
        validateStatus: (estado) => estado === 206
      });
      let escritos = 0;
      const contador = new Transform({
        transform(trozo, _enc, cb) { escritos += trozo.length; cb(null, trozo); }
      });
      await pipeline(res.data, contador, fs.createWriteStream(ruta, { flags: "r+", start: inicio }), { signal });
      if (escritos !== fin - inicio + 1) throw new Error(`pedazo incompleto (${escritos} de ${fin - inicio + 1} bytes)`);
      return;
    } catch (e) {
      ultimoError = e;
      if (signal.aborted) break;
    }
  }
  throw ultimoError;
}

async function descargarSegmentado(url, ruta, total) {
  const conexiones = Math.min(CONEXIONES_PARALELAS, Math.max(1, Math.floor(total / TAMANO_MINIMO_SEGMENTO)));
  const manejador = await fs.promises.open(ruta, "w");
  await manejador.truncate(total);
  await manejador.close();

  const control = new AbortController();
  const tamano = Math.ceil(total / conexiones);
  const tareas = [];
  for (let i = 0; i < conexiones; i++) {
    const inicio = i * tamano;
    const fin = Math.min(total - 1, inicio + tamano - 1);
    if (inicio > fin) break;
    tareas.push(descargarSegmento(url, ruta, inicio, fin, control.signal));
  }
  try {
    await Promise.all(tareas);
  } catch (e) {
    control.abort();
    await Promise.allSettled(tareas); // que ningún pedazo siga escribiendo antes de limpiar
    throw e;
  }
}

async function descargarATemporalUnaVez(url, ext) {
  const tmpPath = path.join(os.tmpdir(), `yt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
  try {
    // Un primer pedido de 1 byte dice si el servidor admite pedazos y cuánto pesa el archivo.
    let sondeo = null;
    try {
      sondeo = await axios.get(url, { ...RED, responseType: "stream", headers: { ...RED.headers, Range: "bytes=0-0" }, timeout: 120000 });
    } catch (e) {
      sondeo = null;
    }

    if (sondeo && sondeo.status === 206) {
      sondeo.data.resume();
      const total = Number(/\/(\d+)\s*$/.exec(sondeo.headers["content-range"] || "")?.[1] || 0);
      if (total >= CONEXIONES_PARALELAS * TAMANO_MINIMO_SEGMENTO) {
        try {
          await descargarSegmentado(url, tmpPath, total);
          return tmpPath;
        } catch (e) {
          console.log(`[youtube] Descarga en pedazos falló (${e.message}); se baja con una sola conexión`);
        }
      }
      sondeo = null;
    }

    // Una sola conexión. Si el servidor ignoró "Range" y respondió el archivo completo, se aprovecha esa misma respuesta.
    const stream = sondeo && sondeo.status === 200
      ? sondeo.data
      : (await axios.get(url, { ...RED, responseType: "stream", timeout: 120000 })).data;
    await pipeline(stream, fs.createWriteStream(tmpPath));
    return tmpPath;
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (err) {}
    throw e;
  }
}

// Con reintentos: si el servidor responde 408/429/5xx o corta la conexión, se espera un poco y se vuelve a pedir.
async function descargarATemporal(url, ext) {
  try {
    return await reintentar(() => descargarATemporalUnaVez(url, ext), { intentos: 3, etiqueta: "descarga de YouTube" });
  } catch (e) {
    throw errorAmigable(e);
  }
}

const PROVEEDORES_AUDIO = [
  { nombre: "Vreden", obtenerUrl: async (link) => { const d = await (await import("@vreden/youtube_scraper")).ytmp3(link); return d?.status && d?.download?.url ? d.download.url : null; } }
];

// Vreden usa 360p si no se le indica calidad. Se prueba de mayor a menor y se baja de escalón si falla.
const CALIDADES_VIDEO = [720, 480, 360];

const PROVEEDORES_VIDEO = [
  ...CALIDADES_VIDEO.map((calidad) => ({
    nombre: `Vreden ${calidad}p`,
    // Las calidades altas tardan más en prepararse del lado del servicio: se les da más tiempo para no bajar de calidad sin necesidad.
    tiempoMs: calidad >= 720 ? 45000 : calidad >= 480 ? 30000 : 20000,
    obtenerUrl: async (link) => { const d = await (await import("@vreden/youtube_scraper")).ytmp4(link, calidad); return d?.status && d?.download?.url ? d.download.url : null; }
  }))
];

// ---------- APIs de terceros (último recurso) ----------
// Se usan solo cuando yt-dlp, el motor local y Vreden fallaron. Cada plantilla lleva {url}. Se pueden cambiar o ampliar sin tocar
// el código con las variables YT_API_AUDIO y YT_API_VIDEO (plantillas separadas por coma).
// OJO: estas direcciones no se pudieron comprobar al escribir esto; si una no existe o cambia, simplemente falla y se salta.
// En los logs de Render delirius.store ya no existe (ENOTFOUND) y api-faa responde 403; se dejan por si en otro hosting sí sirven y se
// añadió yt2mp3converter.net (GET sin clave, devuelve {"download": "..."}). Para cambiar la lista sin tocar código: YT_API_AUDIO / YT_API_VIDEO.
const APIS_AUDIO = (process.env.YT_API_AUDIO || "https://api.delirius.store/download/ytmp3?url={url},https://api-faa.my.id/faa/ytmp3?url={url},https://www.yt2mp3converter.net/apis/fetch.php?url={url}&format=mp3").split(",").map((x) => x.trim()).filter(Boolean);
const APIS_VIDEO = (process.env.YT_API_VIDEO || "https://api.delirius.store/download/ytmp4?url={url},https://api-faa.my.id/faa/ytmp4?url={url},https://www.yt2mp3converter.net/apis/fetch.php?url={url}&format=videos").split(",").map((x) => x.trim()).filter(Boolean);
const PRIORIDAD_CLAVES = ["download", "downloadUrl", "download_url", "dl", "url", "link", "mp3", "mp4", "audio", "video", "media"];

function enlacesDeRespuesta(nodo, salida = [], profundidad = 0) {
  if (nodo == null || profundidad > 6) return salida;
  if (typeof nodo === "string") { if (/^https?:\/\//i.test(nodo) && !/\.(jpe?g|png|webp|gif)(\?|$)/i.test(nodo)) salida.push(nodo); return salida; }
  if (Array.isArray(nodo)) { nodo.forEach((x) => enlacesDeRespuesta(x, salida, profundidad + 1)); return salida; }
  if (typeof nodo === "object") {
    const orden = (k) => { const i = PRIORIDAD_CLAVES.indexOf(k); return i === -1 ? PRIORIDAD_CLAVES.length : i; };
    for (const k of Object.keys(nodo).sort((a, b) => orden(a) - orden(b))) {
      if (/thumb|cover|image|poster|avatar/i.test(k)) continue;
      enlacesDeRespuesta(nodo[k], salida, profundidad + 1);
    }
  }
  return salida;
}

async function descargarPorApisExternas(link, tipo) {
  const plantillas = tipo === "audio" ? APIS_AUDIO : APIS_VIDEO;
  for (const plantilla of plantillas) {
    const nombre = plantilla.replace(/^https?:\/\//, "").split("/")[0];
    try {
      const { data } = await axios.get(plantilla.replace("{url}", encodeURIComponent(link)), { ...AGENTES, headers: RED.headers, timeout: 45000 });
      if (data?.status === false || data?.success === false) throw new Error(data?.message || data?.msg || "la API respondió con error");
      const enlaces = [...new Set(enlacesDeRespuesta(data))].slice(0, 3);
      if (!enlaces.length) throw new Error("la API no devolvió enlace de descarga");
      const ruta = await descargarATemporalSimple(enlaces, tipo === "audio" ? "mp3" : "mp4");
      console.log(`[youtube] ${tipo === "audio" ? "Audio" : "Video"} descargado con la API ${nombre}`);
      return ruta;
    } catch (e) {
      console.log(`[youtube] API ${nombre} falló: ${String(e.response?.status ? `HTTP ${e.response.status}` : e.message).split("\n")[0]}`);
    }
  }
  return null;
}

// El motor local de respaldo suele fallar con errores técnicos ("No valid URL to decipher") que no le sirven a nadie;
// si todo falló se muestra un motivo claro. Los motivos útiles (video muy largo) se dejan tal cual.
const MENSAJE_SIN_SERVICIO = "Los servicios de descarga no respondieron en este momento. Intenta de nuevo en unos minutos.";

// Si todo falló, se añade una pista corta con la causa más probable según lo que dijo yt-dlp (el primer motor). Mismo mensaje de siempre
// si no hay pista; el prefijo no cambia (core.js lo reconoce para no mostrarlo como un falso 408).
function mensajeSinServicio(motivoYtdlp = "") {
  const t = String(motivoYtdlp);
  let pista = "";
  if (/sign in to confirm|not a bot|cookies/i.test(t)) {
    pista = process.env.YTDLP_COOKIES
      ? " YouTube rechazó las cookies configuradas (vencieron o las bloqueó): exporta unas nuevas de una cuenta secundaria."
      : " YouTube pidió verificación anti-bot a este servidor: configura cookies de yt-dlp (YTDLP_COOKIES_TXT).";
  }
  else if (/yt-dlp no arranca/i.test(t)) pista = ` yt-dlp está instalado pero no arranca: ${t.replace(/^[\s\S]*yt-dlp no arranca:\s*/i, "").slice(0, 160)}.`;
  else if (/no instalado|ENOENT/i.test(t)) {
    const { instalando, resultado } = estadoInstalacionHerramientas();
    if (instalando) pista = " yt-dlp se está instalando ahora mismo: intenta de nuevo en un minuto.";
    else if (/yt-dlp:\s*OK/i.test(resultado)) pista = " yt-dlp ya quedó instalado: intenta de nuevo.";
    else pista = " yt-dlp no está instalado en este servidor." + (resultado ? ` Último intento de instalación: ${resultado}` : "");
  }
  else if (/requested format is not available/i.test(t)) pista = " YouTube no entregó formatos para ese video (actualiza yt-dlp).";
  return new Error(MENSAJE_SIN_SERVICIO + pista);
}

// Si un proveedor se cuelga, se pasa al siguiente en vez de quedarse esperando.
const TIEMPO_MAX_PROVEEDOR_MS = 20000;
function conTiempoLimite(promesa, ms) {
  let temporizador;
  const limite = new Promise((_, rechazar) => {
    temporizador = setTimeout(() => rechazar(new Error(`no respondió en ${ms / 1000}s`)), ms);
  });
  return Promise.race([promesa, limite]).finally(() => clearTimeout(temporizador));
}

// ---------- Motor yt-dlp (opcional) ----------
// Si yt-dlp está instalado (pip install -U "yt-dlp[default]") es el primer motor; si no, todo sigue como antes.
// Cuidado con la RAM del teléfono: solo corre YTDLP_SIMULTANEAS descargas a la vez (las demás esperan turno)
// y todo se escribe a disco, nunca se guarda en memoria hasta el final.
const execFileAsync = promisify(execFile);
const YTDLP_SIMULTANEAS = 1;
let ytdlpActivos = 0;
const ytdlpEspera = [];

function esperarTurnoYtdlp() {
  return new Promise((resolver) => {
    if (ytdlpActivos < YTDLP_SIMULTANEAS) { ytdlpActivos++; resolver(); }
    else ytdlpEspera.push(resolver);
  });
}
function liberarTurnoYtdlp() {
  const siguiente = ytdlpEspera.shift();
  if (siguiente) siguiente(); // el turno pasa directo al siguiente en la fila
  else ytdlpActivos--;
}

let ytdlpDisponible = null;
let ytdlpRevisadoEn = 0;
let ytdlpUltimoFallo = ""; // por qué falló la última comprobación cuando yt-dlp EXISTE pero no arranca (no es lo mismo que "no instalado")
const REVISAR_YTDLP_CADA_MS = 60000;
let ytdlpYaAvisado = false;
async function hayYtdlp() {
  // Si ya se encontró, se recuerda. Si NO estaba, se vuelve a revisar cada minuto: el lanzador lo instala en segundo plano al arrancar
  // (Render, VPS, CMD), y antes el "no instalado" se quedaba guardado hasta reiniciar aunque yt-dlp ya estuviera listo.
  if (ytdlpDisponible === true) return true;
  if (ytdlpDisponible === false && Date.now() - ytdlpRevisadoEn < REVISAR_YTDLP_CADA_MS) return false;
  try {
    // 45 s: en servidores con poca CPU el binario suelto de yt-dlp tarda en descomprimirse la primera vez.
    await execFileAsync("yt-dlp", ["--version"], { timeout: 45000, killSignal: "SIGKILL" });
    ytdlpDisponible = true;
    ytdlpUltimoFallo = "";
    console.log("[youtube] yt-dlp detectado.");
  } catch (e) {
    ytdlpDisponible = false;
    ytdlpRevisadoEn = Date.now();
    if (e.code === "ENOENT") {
      if (!ytdlpUltimoFallo && !ytdlpYaAvisado) console.log('[youtube] yt-dlp no está instalado; se usa el motor interno (para instalarlo: pip install -U "yt-dlp[default]")');
      ytdlpYaAvisado = true;
      ytdlpUltimoFallo = "";
      instalarHerramientasEnSegundoPlano(); // no hace nada en Termux, ni si ya se intentó hace poco
    } else {
      // El archivo existe pero no corre (sin permisos, falta una librería, se agotó el tiempo…): antes se decía "no instalado", que confundía.
      ytdlpUltimoFallo = e.killed
        ? "tardó más de 45 s en arrancar (el servidor tiene poca CPU)"
        : (String(e.stderr || e.message).trim().split("\n").filter(Boolean).pop() || "error desconocido").slice(0, 160);
      console.log(`[youtube] yt-dlp existe pero no arranca: ${ytdlpUltimoFallo}`);
    }
    return false;
  }
  return ytdlpDisponible;
}
// Al arrancar se revisa una vez (con 20 s de calma para no competir con el inicio del bot): si falta, empieza la instalación sin esperar al primer pedido.
setTimeout(() => { hayYtdlp().catch(() => {}); }, 20000).unref();

function limpiarArchivosYtdlp(base) {
  try {
    for (const n of fs.readdirSync(os.tmpdir())) {
      if (n.startsWith(base)) { try { fs.unlinkSync(path.join(os.tmpdir(), n)); } catch (err) {} }
    }
  } catch (err) {}
}

// Devuelve la ruta del archivo descargado (quien la reciba debe borrarla).
async function ejecutarYtdlp(link, formato, extra, tiempoMs = 180000) {
  if (!(await hayYtdlp())) throw new Error(ytdlpUltimoFallo ? `yt-dlp no arranca: ${ytdlpUltimoFallo}` : "yt-dlp no instalado");
  const base = `ytdlp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await esperarTurnoYtdlp();
  try {
    const t0 = Date.now();
    await execFileAsync("yt-dlp", [
      "--quiet", "--no-warnings", "--no-playlist",
      "--js-runtimes", "node",
      "--socket-timeout", "30",
      "--retries", "5",
      "--fragment-retries", "5",
      "--http-chunk-size", "10M", // pedir el archivo en trozos evita los cortes y el estrangulamiento de YouTube
      "--throttled-rate", "100K", // si YouTube estrangula la velocidad, vuelve a pedir el enlace
      "--concurrent-fragments", "4", // formatos por fragmentos (HLS/DASH): baja 4 a la vez; el archivo final es idéntico
      // Si YouTube pide "confirma que no eres un robot", exporta las cookies a un cookies.txt y define YTDLP_COOKIES con su ruta.
      ...(process.env.YTDLP_COOKIES && fs.existsSync(process.env.YTDLP_COOKIES) ? ["--cookies", process.env.YTDLP_COOKIES] : []),
      "-f", formato,
      ...extra,
      "-o", path.join(os.tmpdir(), `${base}.%(ext)s`),
      link
    ], { timeout: tiempoMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 });

    const archivos = fs.readdirSync(os.tmpdir())
      .filter((n) => n.startsWith(base))
      .map((n) => ({ ruta: path.join(os.tmpdir(), n), peso: fs.statSync(path.join(os.tmpdir(), n)).size }))
      .sort((a, b) => b.peso - a.peso);
    if (!archivos.length) throw new Error("yt-dlp no generó ningún archivo");
    for (const sobrante of archivos.slice(1)) { try { fs.unlinkSync(sobrante.ruta); } catch (err) {} }
    console.log(`[youtube] yt-dlp descargó en ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return archivos[0].ruta;
  } catch (e) {
    limpiarArchivosYtdlp(base);
    const detalle = String(e.stderr || e.message).trim().split("\n").filter(Boolean).pop() || "error desconocido";
    throw new Error(`yt-dlp falló: ${detalle}`);
  } finally {
    liberarTurnoYtdlp();
  }
}

async function videoConYtdlp(link, largo = false, duracionSeg = 0) {
  // El tiempo de espera crece con la duración (mínimo 3 min).
  const tiempoMs = Math.max(180000, duracionSeg * 1000);
  // H264 hasta 720p + AAC (compatible con WhatsApp, sin reconvertir). Si YouTube no los ofrece, se baja lo mejor disponible
  // (hasta 720p) y el formato se arregla al enviar.
  const ruta = await ejecutarYtdlp(
    link,
    "bv*[vcodec^=avc1][height<=720]+ba[acodec^=mp4a]/b[vcodec^=avc1][height<=720]/bv*[height<=720]+ba/b[height<=720]/b",
    ["--merge-output-format", "mp4"],
    tiempoMs
  );
  const pesoMB = fs.statSync(ruta).size / (1024 * 1024);
  return { ruta, nombre: `youtube-${extraerIdDeLink(link)}.mp4`, pesoMB };
}

async function audioConYtdlp(link, meta) {
  const ruta = await ejecutarYtdlp(link, "ba[ext=m4a]/ba", []);
  return asegurarAudioCompatibleWhatsApp(ruta, meta);
}

// meta (opcional): { titulo, artista } para las etiquetas del mp3.
export async function descargarAudioConProveedores(link, meta = {}) {
  let motivoYtdlp = "";
  try {
    return await audioConYtdlp(link, meta);
  } catch (e) {
    motivoYtdlp = String(e.message);
    if (!/no instalado/.test(e.message)) console.log(`[youtube] ${String(e.message).split("\n")[0]}`);
  }

  // El motor local va después: es lo que hoy responde rápido. Los proveedores quedan de respaldo.
  try {
    return await asegurarAudioCompatibleWhatsApp(await descargarAudioYoutube(link), meta);
  } catch (e) {
    console.log(`[youtube] Audio local no disponible, se usan los proveedores: ${String(e.message).split("\n")[0]}`);
  }

  for (const p of PROVEEDORES_AUDIO) {
    let rutaTmp = null;
    try {
      const t0 = Date.now();
      const url = await conTiempoLimite(p.obtenerUrl(link), p.tiempoMs || TIEMPO_MAX_PROVEEDOR_MS);
      if (!url) {
        console.log(`[youtube] Proveedor ${p.nombre} no devolvió enlace`);
        continue;
      }
      const t1 = Date.now();
      rutaTmp = await descargarATemporal(url, "mp3");
      console.log(`[youtube] Tiempos: enlace ${((t1 - t0) / 1000).toFixed(1)}s, descarga ${((Date.now() - t1) / 1000).toFixed(1)}s`);
      if (fs.statSync(rutaTmp).size < 10 * 1024) throw new Error("el archivo descargado está vacío o es inválido");
      console.log(`[youtube] Audio descargado con ${p.nombre}`);
      // Se pasa la ruta (no un Buffer): core.js trabaja sobre el archivo y lo borra al terminar.
      return await asegurarAudioCompatibleWhatsApp(rutaTmp, meta);
    } catch (e) {
      console.log(`[youtube] Proveedor ${p.nombre} falló: ${String(e.message).split("\n")[0]}`);
      if (rutaTmp && fs.existsSync(rutaTmp)) {
        try { fs.unlinkSync(rutaTmp); } catch (err) {}
      }
    }
  }

  const viaApi = await descargarPorApisExternas(link, "audio");
  if (viaApi) return asegurarAudioCompatibleWhatsApp(viaApi, meta);

  throw mensajeSinServicio(motivoYtdlp);
}

// Devuelve { ruta, nombre, pesoMB } con el video en disco (quien lo reciba debe borrar `ruta`) o, solo en el motor local de 360p
// (videos de hasta ~35 min), un Buffer ya convertido. No decide cómo se manda: youtube.js revisa el formato, lo arregla si hace falta
// y lo envía como video si cabe o como archivo si pasa el límite de WhatsApp.
export async function descargarVideoConProveedores(link) {
  const idVideo = extraerIdDeLink(link);

  const info = await obtenerInfoYoutube(link).catch(() => null);
  const duracionSeg = info?.duracionSeg || 0;
  const largo = duracionSeg > MIN_NORMAL * 60;

  let motivoYtdlp = "";
  try {
    return await videoConYtdlp(link, largo, duracionSeg);
  } catch (e) {
    if (/dura mas de/i.test(e.message)) throw e;
    motivoYtdlp = String(e.message);
    if (!/no instalado/.test(e.message)) console.log(`[youtube] ${String(e.message).split("\n")[0]}`);
  }

  // El motor local (itag 18, 360p con audio) es lo que responde en ~1 s cuando yt-dlp no está.
  // Se salta en videos largos: carga todo en RAM y es solo 360p.
  if (!largo) {
    try {
      return await descargarVideoYoutube(link);
    } catch (e) {
      console.log(`[youtube] Motor local no disponible, se prueban las otras opciones: ${String(e.message).split("\n")[0]}`);
      if (/dura mas de/i.test(e.message)) throw e;
    }
  }

  try {
    const ruta = await descargarVideoH264Directo(link, true); // true = el resultado queda en disco, no en RAM
    return { ruta, nombre: `youtube-${idVideo}.mp4`, pesoMB: fs.statSync(ruta).size / (1024 * 1024) };
  } catch (e) {
    console.log(`[youtube] H264 directo no disponible, se usan los proveedores: ${String(e.message).split("\n")[0]}`);
  }

  for (const p of PROVEEDORES_VIDEO) {
    let rutaTmp = null;
    try {
      const t0 = Date.now();
      const url = await conTiempoLimite(p.obtenerUrl(link), p.tiempoMs || TIEMPO_MAX_PROVEEDOR_MS);
      if (!url) {
        console.log(`[youtube] Proveedor ${p.nombre} no devolvió enlace`);
        continue;
      }
      const t1 = Date.now();
      rutaTmp = await descargarATemporal(url, "mp4");
      console.log(`[youtube] Tiempos: enlace ${((t1 - t0) / 1000).toFixed(1)}s, descarga ${((Date.now() - t1) / 1000).toFixed(1)}s`);
      const pesoMB = fs.statSync(rutaTmp).size / (1024 * 1024);
      if (pesoMB < 0.01) throw new Error("el archivo descargado está vacío o es inválido");
      console.log(`[youtube] Video descargado con ${p.nombre} (${pesoMB.toFixed(1)}MB)`);
      // Se devuelve la ruta: youtube.js revisa el formato (a veces estos servicios entregan AV1/WebM con extensión .mp4) y lo arregla.
      return { ruta: rutaTmp, nombre: `youtube-${idVideo}.mp4`, pesoMB };
    } catch (e) {
      console.log(`[youtube] Proveedor ${p.nombre} falló: ${String(e.message).split("\n")[0]}`);
      if (rutaTmp && fs.existsSync(rutaTmp)) {
        try { fs.unlinkSync(rutaTmp); } catch (err) {}
      }
      // Servicio caído: no tiene caso probar las demás calidades.
      if (/no respondió en/.test(e.message)) break;
    }
  }

  // Último recurso: APIs de terceros.
  const viaApi = await descargarPorApisExternas(link, "video");
  if (viaApi) return { ruta: viaApi, nombre: `youtube-${idVideo}.mp4`, pesoMB: fs.statSync(viaApi).size / (1024 * 1024) };

  throw mensajeSinServicio(motivoYtdlp);
}

