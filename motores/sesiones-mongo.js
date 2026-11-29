import fs from "fs";
import path from "path";
import * as baileys from "@fer2809fl/baileys";
import { obtenerBase } from "./db.js";
import { nombreEntorno } from "./entorno.js";

const COLECCION_SUBS = "subbots";
const COLECCION_CLAVES = "subbots_keys";
const CACHE_MAX = Number(process.env.CACHE_CLAVES_MAX) || 600;
const CACHE_TTL_MS = 10 * 60000;
const GUARDADO_DIFERIDO = process.env.GUARDADO_DIFERIDO !== "0";
const VENTANA_VOLCADO_MS = Number(process.env.VENTANA_VOLCADO_MS) || 800;
const vaciadores = new Map();

export function vaciarSesionesSubs() {
  return Promise.allSettled([...vaciadores.values()].map((v) => v()));
}

function serializar(valor) {
  return JSON.parse(JSON.stringify(valor, baileys.BufferJSON.replacer));
}

function restaurar(valor) {
  return JSON.parse(JSON.stringify(valor), baileys.BufferJSON.reviver);
}

function cacheChica() {
  const mapa = new Map();
  return {
    get(clave) {
      const entrada = mapa.get(clave);
      if (!entrada) return undefined;
      if (Date.now() > entrada.vence) {
        mapa.delete(clave);
        return undefined;
      }
      return entrada.valor;
    },
    set(clave, valor) {
      if (mapa.size >= CACHE_MAX && !mapa.has(clave)) mapa.delete(mapa.keys().next().value);
      mapa.set(clave, { valor, vence: Date.now() + CACHE_TTL_MS });
    },
    del(clave) {
      mapa.delete(clave);
    },
    flushAll() {
      mapa.clear();
    }
  };
}

function colecciones() {
  const base = obtenerBase();
  if (!base) throw new Error("MongoDB no está disponible");
  return { subs: base.collection(COLECCION_SUBS), claves: base.collection(COLECCION_CLAVES) };
}

export function sesionesDisponibles() {
  return Boolean(obtenerBase());
}

export async function cargarEstadoSub(numero, logger) {
  const { subs, claves } = colecciones();
  const doc = await subs.findOne({ _id: numero });
  const creds = doc && doc.creds ? restaurar(doc.creds) : baileys.initAuthCreds();
  const prefijo = `${numero}|`;

  // Cada guardado se espera hasta que MongoDB lo confirma (como siempre), pero en fila y en orden: dos guardados
  // seguidos ya no pueden llegar al revés y dejar una clave vieja encima de la nueva. Mientras tanto se lee de memoria.
  const pendientes = new Map();
  let volcando = Promise.resolve();
  let temporizadorVolcado = null;

  const volcar = () => {
    if (!pendientes.size) return volcando;
    const lote = [...pendientes];
    pendientes.clear();
    const operaciones = lote.map(([_id, v]) =>
      v === null ? { deleteOne: { filter: { _id } } } : { updateOne: { filter: { _id }, update: { $set: { v: serializar(v) } }, upsert: true } }
    );
    const mio = volcando.catch(() => {}).then(() => claves.bulkWrite(operaciones, { ordered: false }));
    volcando = mio.catch(() => {});
    return mio.catch((e) => {
      for (const [_id, v] of lote) if (!pendientes.has(_id)) pendientes.set(_id, v);   // se reintenta en el siguiente guardado
      throw e;
    });
  };

  const almacen = {
    get: async (tipo, ids) => {
      const salida = {};
      if (!ids.length) return salida;
      const faltan = [];
      for (const id of ids) {
        const clave = `${prefijo}${tipo}-${id}`;
        if (pendientes.has(clave)) {
          const v = pendientes.get(clave);
          if (v !== null) salida[id] = v;
        } else faltan.push(id);
      }
      if (!faltan.length) return salida;
      const docs = await claves.find({ _id: { $in: faltan.map((id) => `${prefijo}${tipo}-${id}`) } }).toArray();
      const porId = new Map(docs.map((d) => [d._id, d.v]));
      for (const id of faltan) {
        const guardado = porId.get(`${prefijo}${tipo}-${id}`);
        if (guardado === undefined) continue;
        let valor = restaurar(guardado);
        const fromObject = baileys.proto?.Message?.AppStateSyncKeyData?.fromObject;
        if (tipo === "app-state-sync-key" && valor && fromObject) valor = fromObject(valor);
        salida[id] = valor;
      }
      return salida;
    },
    set: async (datos) => {
      for (const tipo of Object.keys(datos)) {
        for (const id of Object.keys(datos[tipo])) pendientes.set(`${prefijo}${tipo}-${id}`, datos[tipo][id] || null);
      }
      if (!GUARDADO_DIFERIDO) return volcar();
      if (!temporizadorVolcado) {
        temporizadorVolcado = setTimeout(() => {
          temporizadorVolcado = null;
          volcar().catch((e) => console.log(`[subbot ${numero}] no se pudieron guardar las claves (se reintenta): ${e.message}`));
        }, VENTANA_VOLCADO_MS);
        temporizadorVolcado.unref?.();
      }
    }
  };

  const cacheable = baileys.makeCacheableSignalKeyStore;
  const keys = cacheable ? cacheable(almacen, logger, cacheChica()) : almacen;

  const guardarCreds = async () => {
    await subs.updateOne(
      { _id: numero },
      { $set: { creds: serializar(creds), actualizado: Date.now() }, $setOnInsert: { creado: Date.now() } },
      { upsert: true }
    );
  };

  const vaciar = async () => {
    if (temporizadorVolcado) { clearTimeout(temporizadorVolcado); temporizadorVolcado = null; }
    await volcar().catch(() => {});
    await volcando;
  };
  vaciadores.set(numero, vaciar);
  return { state: { creds, keys }, guardarCreds, vaciar };
}

export async function guardarMetaSub(numero, meta) {
  const { subs } = colecciones();
  await subs.updateOne({ _id: numero }, { $set: meta, $setOnInsert: { creado: Date.now() } }, { upsert: true });
}

export function vinculacionCompleta(creds) {
  if (!creds || !creds.me) return false;
  return Boolean(creds.account || creds.registered || creds.me.name !== "~");
}

const PROYECCION_VINCULO = { "creds.me": 1, "creds.account": 1, "creds.registered": 1 };

export async function listarSubsGuardados() {
  const { subs } = colecciones();
  const docs = await subs.find({}, { projection: { ...PROYECCION_VINCULO, dueno: 1, creado: 1 } }).toArray();
  return docs.map((d) => ({ numero: d._id, vinculado: vinculacionCompleta(d.creds), dueno: d.dueno || null, creado: d.creado || null }));
}

export async function existeSub(numero) {
  const { subs } = colecciones();
  const doc = await subs.findOne({ _id: numero }, { projection: PROYECCION_VINCULO });
  return doc ? { vinculado: vinculacionCompleta(doc.creds) } : null;
}

export async function eliminarSub(numero) {
  const { subs, claves } = colecciones();
  const digitos = String(numero).replace(/\D/g, "");
  await claves.deleteMany({ _id: { $regex: `^${digitos}\\|` } });
  await subs.deleteOne({ _id: numero });
}

// Borra solo las sesiones de cifrado (conversaciones). Conserva credenciales, pre-claves y claves de sincronización.
export async function limpiarSesionesSignal(numero) {
  const { claves } = colecciones();
  const digitos = String(numero).replace(/\D/g, "");
  await claves.deleteMany({ _id: { $regex: `^${digitos}\\|(session|sender-key|sender-key-memory)-` } });
}

// ───────────── Sesión del bot principal (carpeta auth_info) ─────────────
// Mismo formato que useMultiFileAuthState (no hay que volver a vincular), pero cada archivo se escribe de forma
// atómica (archivo temporal + fsync + renombrar) y en fila, así que si Termux se cierra a mitad de un guardado
// nunca queda un archivo a medias. creds.json además tiene copia de seguridad.
const colasArchivo = new Map();

function enFila(archivo, tarea) {
  const previa = colasArchivo.get(archivo) || Promise.resolve();
  const siguiente = previa.catch(() => {}).then(tarea);
  colasArchivo.set(archivo, siguiente);
  siguiente.catch(() => {}).finally(() => { if (colasArchivo.get(archivo) === siguiente) colasArchivo.delete(archivo); });
  return siguiente;
}

// sincronizar=false para las claves de cifrado: siguen siendo atómicas (temporal + renombrar) pero sin fsync, que en el
// almacenamiento de Termux tarda mucho y atrasaba el descifrado de cada mensaje del atraso al reconectar.
async function escribirAtomico(archivo, texto, sincronizar = true) {
  const temporal = `${archivo}.${process.pid}.tmp`;
  const fd = await fs.promises.open(temporal, "w");
  try {
    await fd.writeFile(texto);
    if (sincronizar) await fd.sync();
  } finally {
    await fd.close();
  }
  await fs.promises.rename(temporal, archivo);
}

// ───────────── Espejo de la sesión principal en MongoDB ─────────────
// En hostings con disco temporal (Render, etc.) auth_info se pierde en cada redespliegue y el bot pedía vincular de nuevo.
// Cada archivo de auth_info se copia también a MongoDB (colección auth_principal) y, si al arrancar no hay sesión en disco,
// se restaura desde ahí. Si MongoDB no está disponible, todo sigue funcionando solo con el disco como antes.
const COLECCION_PRINCIPAL = "auth_principal";
// Solo se activa solo en hostings con disco temporal. En Termux, PC y servidores con disco propio todo funciona como
// siempre (borrar auth_info vuelve a pedir vincular). ESPEJO_SESION_MONGO=1 lo fuerza y =0 lo apaga en cualquier sitio.
const HOSTINGS_DISCO_TEMPORAL = new Set(["Render", "Railway", "Koyeb", "Fly.io", "Heroku", "Hugging Face", "Replit"]);
const ESPEJO_ACTIVO = process.env.ESPEJO_SESION_MONGO === "1"
  || (process.env.ESPEJO_SESION_MONGO !== "0" && HOSTINGS_DISCO_TEMPORAL.has(nombreEntorno()));

export const espejoSesionActivo = () => ESPEJO_ACTIVO;

async function esperarBase(maxMs) {
  const limite = Date.now() + maxMs;
  while (Date.now() < limite) {
    const base = obtenerBase();
    if (base) return base;
    await new Promise((r) => setTimeout(r, 500));
  }
  return obtenerBase();
}

async function restaurarDesdeMongo(dir) {
  const base = await esperarBase(30000);
  if (!base) { console.log("⚠️ MongoDB no respondió a tiempo: no se pudo restaurar la sesión guardada."); return 0; }
  const docs = await base.collection(COLECCION_PRINCIPAL).find({}).toArray();
  let n = 0;
  for (const d of docs) {
    if (!d._id || typeof d.v !== "string") continue;
    await fs.promises.writeFile(path.join(dir, d._id), d.v);
    n++;
  }
  return n;
}

function crearEspejo(dir) {
  const pendientes = new Map();
  let temporizador = null;
  let volcando = Promise.resolve();

  const volcar = () => {
    if (!pendientes.size) return volcando;
    const base = obtenerBase();
    if (!base) return volcando;   // se reintenta en el siguiente guardado
    const lote = [...pendientes];
    pendientes.clear();
    const col = base.collection(COLECCION_PRINCIPAL);
    const ops = lote.map(([_id, v]) =>
      v === null ? { deleteOne: { filter: { _id } } } : { updateOne: { filter: { _id }, update: { $set: { v, actualizado: Date.now() } }, upsert: true } }
    );
    const mio = volcando.catch(() => {}).then(async () => {
      for (let i = 0; i < ops.length; i += 500) await col.bulkWrite(ops.slice(i, i + 500), { ordered: false });
    });
    volcando = mio.catch((e) => {
      for (const [_id, v] of lote) if (!pendientes.has(_id)) pendientes.set(_id, v);
      console.log(`[sesion] no se pudo copiar la sesión a MongoDB (se reintenta): ${e.message}`);
    });
    return volcando;
  };

  const encolar = (nombre, texto) => {
    if (!ESPEJO_ACTIVO) return;
    pendientes.set(nombre, texto);
    if (!temporizador) {
      temporizador = setTimeout(() => { temporizador = null; volcar(); }, 1500);
      temporizador.unref?.();
    }
  };

  const vaciar = async () => {
    if (temporizador) { clearTimeout(temporizador); temporizador = null; }
    await volcar();
    await volcando;
  };

  // Primera vez con sesión en disco pero nada en MongoDB: se sube todo una vez (en segundo plano).
  const sembrar = async () => {
    if (!ESPEJO_ACTIVO) return;
    const base = await esperarBase(60000);
    if (!base) return;
    const col = base.collection(COLECCION_PRINCIPAL);
    if (await col.findOne({ _id: "creds.json" }, { projection: { _id: 1 } })) return;
    for (const nombre of await fs.promises.readdir(dir).catch(() => [])) {
      if (nombre.endsWith(".tmp")) continue;
      try { pendientes.set(nombre, await fs.promises.readFile(path.join(dir, nombre), "utf8")); } catch {}
    }
    await volcar();
    console.log("☁️ Sesión principal copiada a MongoDB: ya no hará falta vincular de nuevo tras un redespliegue.");
  };

  const descartar = () => {
    if (temporizador) { clearTimeout(temporizador); temporizador = null; }
    pendientes.clear();
  };

  return { encolar, vaciar, sembrar, descartar };
}

let espejoActual = null;

// Sesión cerrada desde WhatsApp (401): borra la sesión del disco y su copia en MongoDB para que el bot pida vincular
// de nuevo en vez de restaurar una sesión muerta una y otra vez.
export async function borrarSesionPrincipal(carpeta) {
  if (!ESPEJO_ACTIVO) return;   // sin espejo, se deja todo como estaba (comportamiento de siempre)
  try { espejoActual?.descartar(); } catch {}
  vaciadores.delete("principal");
  const dir = path.resolve(carpeta);
  for (const nombre of await fs.promises.readdir(dir).catch(() => [])) {
    await fs.promises.unlink(path.join(dir, nombre)).catch(() => {});
  }
  try {
    const base = obtenerBase();
    if (base) await base.collection(COLECCION_PRINCIPAL).deleteMany({});
  } catch (e) {
    console.log(`[sesion] no se pudo borrar la copia en MongoDB: ${e.message}`);
  }
}

export async function sesionPrincipal(carpeta, logger) {
  const dir = path.resolve(carpeta);
  await fs.promises.mkdir(dir, { recursive: true });
  const ruta = (nombre) => path.join(dir, nombre.replace(/\//g, "__").replace(/:/g, "-"));

  const leer = async (archivo, borrarSiEstaDanado) => {
    let texto;
    try {
      texto = await fs.promises.readFile(archivo, "utf8");
    } catch {
      return undefined;
    }
    try {
      return JSON.parse(texto, baileys.BufferJSON.reviver);
    } catch {
      if (borrarSiEstaDanado) fs.promises.unlink(archivo).catch(() => {});
      return undefined;
    }
  };

  const archivoCreds = ruta("creds.json");
  const archivoCopia = ruta("creds.json.bak");
  const espejo = crearEspejo(dir);
  espejoActual = espejo;
  vaciadores.set("principal", espejo.vaciar);   // se vacía al apagar/reiniciar (ver vaciarSesionesSubs)

  if (ESPEJO_ACTIVO && !fs.existsSync(archivoCreds) && !fs.existsSync(archivoCopia)) {
    try {
      const n = await restaurarDesdeMongo(dir);
      if (n) console.log(`☁️ Sesión principal restaurada desde MongoDB (${n} archivos): no hace falta vincular de nuevo.`);
    } catch (e) {
      console.log(`⚠️ No se pudo restaurar la sesión desde MongoDB: ${e.message}`);
    }
  }
  espejo.sembrar().catch((e) => console.log(`[sesion] no se pudo sembrar el espejo: ${e.message}`));

  let creds = await leer(archivoCreds, false);
  if (!creds) {
    creds = await leer(archivoCopia, false);
    if (creds) console.log("⚠️ creds.json estaba dañado: se restauró la copia de seguridad (no hace falta vincular de nuevo).");
  }
  if (!creds) creds = baileys.initAuthCreds();

  let ultimaCopia = 0;
  const saveCreds = () =>
    enFila(archivoCreds, async () => {
      if (Date.now() - ultimaCopia > 10 * 60000) {   // la copia solo se actualiza si el creds.json actual está sano
        ultimaCopia = Date.now();
        try {
          const actual = await fs.promises.readFile(archivoCreds, "utf8");
          JSON.parse(actual);
          await escribirAtomico(archivoCopia, actual);
        } catch {}
      }
      const texto = JSON.stringify(creds, baileys.BufferJSON.replacer);
      await escribirAtomico(archivoCreds, texto);
      espejo.encolar(path.basename(archivoCreds), texto);
    });

  const almacen = {
    get: async (tipo, ids) => {
      const salida = {};
      await Promise.all(
        ids.map(async (id) => {
          let valor = await leer(ruta(`${tipo}-${id}.json`), true);
          if (valor === undefined) return;
          const fromObject = baileys.proto?.Message?.AppStateSyncKeyData?.fromObject;
          if (tipo === "app-state-sync-key" && fromObject) valor = fromObject(valor);
          salida[id] = valor;
        })
      );
      return salida;
    },
    set: async (datos) => {
      const tareas = [];
      for (const tipo of Object.keys(datos)) {
        for (const id of Object.keys(datos[tipo])) {
          const archivo = ruta(`${tipo}-${id}.json`);
          const valor = datos[tipo][id];
          tareas.push(
            enFila(archivo, async () => {
              if (valor) {
                const texto = JSON.stringify(valor, baileys.BufferJSON.replacer);
                await escribirAtomico(archivo, texto, false);
                espejo.encolar(path.basename(archivo), texto);
              } else {
                await fs.promises.unlink(archivo).catch(() => {});
                espejo.encolar(path.basename(archivo), null);
              }
            })
          );
        }
      }
      await Promise.all(tareas);
    }
  };

  const cacheable = baileys.makeCacheableSignalKeyStore;
  return { state: { creds, keys: cacheable ? cacheable(almacen, logger, cacheChica()) : almacen }, saveCreds };
}

// Borra solo las sesiones de cifrado del principal (conserva creds.json, pre-claves y claves de sincronización).
export async function limpiarSesionesLocales(carpeta) {
  const dir = path.resolve(carpeta);
  let borrados = 0;
  for (const nombre of await fs.promises.readdir(dir).catch(() => [])) {
    if (/^(session|sender-key|sender-key-memory)-.*\.json$/.test(nombre)) {
      await fs.promises.unlink(path.join(dir, nombre)).then(() => borrados++).catch(() => {});
    }
  }
  // También en el espejo de MongoDB, para que una restauración no traiga de vuelta las sesiones dañadas.
  try {
    const base = obtenerBase();
    if (base) await base.collection(COLECCION_PRINCIPAL).deleteMany({ _id: { $regex: "^(session|sender-key|sender-key-memory)-.*\\.json$" } });
  } catch {}
  return borrados;
}

// Si llegan muchos mensajes que no se pueden descifrar y ninguno se lee bien, la sesión de cifrado está dañada:
// avisa para repararla (una vez cada 6 horas como máximo por socket).
const FALLAS_PARA_REPARAR = Number(process.env.FALLAS_PARA_REPARAR) || 3;
const VENTANA_FALLAS_MS = 10 * 60000;
const ESPERA_ENTRE_REPARACIONES_MS = 20 * 60000;
const ultimaReparacion = new Map();

export function vigilarDescifrado(sock, etiqueta, reparar) {
  const CIFRADO = baileys.proto?.WebMessageInfo?.StubType?.CIPHERTEXT ?? 2;
  // Se cuenta POR CHAT: antes un solo mensaje bien descifrado en cualquier chat borraba la cuenta, y un bot con
  // solo algunos grupos dañados (lo normal) nunca se reparaba. También cuentan los mensajes propios (fromMe),
  // que son justo los comandos del dueño. Un chat se considera dañado con varias fallas seguidas sin ningún acierto.
  const fallas = new Map();   // chat -> instantes de las fallas
  sock.ev.on("messages.upsert", (m) => {
    // Solo cuentan los mensajes en vivo ("notify"). Los que WhatsApp reenvía al reconectar ("append", atrasados)
    // fallan al descifrar y disparaban la limpieza en cada reinicio, lo que rompía los comandos nuevos.
    if (m.type !== "notify") return;
    const ahora = Date.now();
    let danado = false;
    for (const msg of m.messages || []) {
      const chat = msg.key?.remoteJid;
      if (!chat) continue;
      if (msg.messageStubType === CIFRADO && !msg.message) {
        const lista = (fallas.get(chat) || []).filter((t) => ahora - t < VENTANA_FALLAS_MS);
        lista.push(ahora);
        fallas.set(chat, lista);
        if (lista.length >= FALLAS_PARA_REPARAR) danado = true;
      } else if (msg.message) {
        fallas.delete(chat);
      }
    }
    if (!danado) return;
    if (ahora - (ultimaReparacion.get(etiqueta) || 0) < ESPERA_ENTRE_REPARACIONES_MS) return;
    ultimaReparacion.set(etiqueta, ahora);
    fallas.clear();
    Promise.resolve(reparar()).catch((e) => console.log(`[${etiqueta}] no se pudo reparar la sesión: ${e.message}`));
  });
}
