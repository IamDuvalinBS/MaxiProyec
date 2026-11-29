import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import { fileURLToPath } from "url";

export const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

try {
  if (process.cwd() !== RAIZ) process.chdir(RAIZ);
} catch {}

try {
  process.loadEnvFile(path.join(RAIZ, ".env"));
} catch {}

export const esTermux = /com\.termux/.test(process.env.PREFIX || "") || Boolean(process.env.TERMUX_VERSION);

// ./bin guarda yt-dlp y ffmpeg del proyecto (los instala scripts/instalar-herramientas.mjs). Antes solo lanzador.js lo ponía en el PATH,
// así que si el hosting arrancaba con "node index.js" (o el bot se reiniciaba por otro camino) yt-dlp existía pero no se encontraba.
// Aquí se agrega siempre, y solo si la carpeta existe: donde no hay ./bin (Termux con pkg, VPS con pip) no cambia nada.
const BIN_PROYECTO = path.join(RAIZ, "bin");
try {
  if (fs.existsSync(BIN_PROYECTO)) {
    const llavePath = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
    const actual = String(process.env[llavePath] || "");
    if (!actual.split(path.delimiter).includes(BIN_PROYECTO)) process.env[llavePath] = BIN_PROYECTO + path.delimiter + actual;
  }
} catch {}

// Instala yt-dlp y ffmpeg en segundo plano (mismo script que usa el lanzador al arrancar). Solo se llama cuando yt-dlp falta de verdad.
// No corre en Termux (ahí se instalan con pkg), se puede apagar con SIN_AUTOINSTALAR=1 y no se repite antes de 30 minutos.
// Lo que el script imprime sigue saliendo en la consola igual que antes; además se guarda un resumen corto para poder mostrarlo en el chat.
let ultimoIntentoInstalacion = 0;
let instalandoAhora = false;
let resumenInstalacion = "";
export const estadoInstalacionHerramientas = () => ({ instalando: instalandoAhora, resultado: resumenInstalacion });

export function instalarHerramientasEnSegundoPlano() {
  if (esTermux || process.env.SIN_AUTOINSTALAR === "1") return false;
  if (instalandoAhora || Date.now() - ultimoIntentoInstalacion < 30 * 60 * 1000) return false;
  const script = path.join(RAIZ, "scripts", "instalar-herramientas.mjs");
  if (!fs.existsSync(script)) return false;
  ultimoIntentoInstalacion = Date.now();
  instalandoAhora = true;
  resumenInstalacion = "";
  try {
    console.log("[setup] Falta yt-dlp: instalando en segundo plano…");
    const lineas = [];
    const hijo = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const recoger = (flujo, salida) => flujo.on("data", (d) => {
      salida.write(d);
      for (const l of String(d).split("\n")) if (l.includes("[setup]")) lineas.push(l.replace(/^.*\[setup\]\s*/, "").trim());
    });
    recoger(hijo.stdout, process.stdout);
    recoger(hijo.stderr, process.stderr);
    const terminar = (extra) => {
      instalandoAhora = false;
      resumenInstalacion = [...lineas.slice(-3), extra].filter(Boolean).join(" | ").slice(0, 240);
    };
    hijo.on("error", (e) => terminar(`no se pudo lanzar el instalador (${e.message})`));
    hijo.on("exit", (codigo) => terminar(codigo ? `el instalador terminó con código ${codigo}` : ""));
    return true;
  } catch (e) {
    instalandoAhora = false;
    return false;
  }
}

export function nombreEntorno() {
  const e = process.env;
  if (esTermux) return "Termux";
  if (e.RAILWAY_PUBLIC_DOMAIN || e.RAILWAY_ENVIRONMENT) return "Railway";
  if (e.RENDER || e.RENDER_EXTERNAL_URL) return "Render";
  if (e.KOYEB_PUBLIC_DOMAIN) return "Koyeb";
  if (e.FLY_APP_NAME) return "Fly.io";
  if (e.DYNO || e.HEROKU_APP_NAME) return "Heroku";
  if (e.REPL_ID || e.REPLIT_DEV_DOMAIN) return "Replit";
  if (e.SPACE_HOST) return "Hugging Face";
  if (e.CODESPACES) return "Codespaces";
  if (e.P_SERVER_UUID || e.PTERODACTYL) return "Pterodactyl";
  if (fs.existsSync("/.dockerenv")) return "Docker";
  return "Servidor";
}

export function limiteMemoriaMb() {
  const rutas = ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"];
  for (const ruta of rutas) {
    try {
      const bytes = Number(fs.readFileSync(ruta, "utf8").trim());
      if (Number.isFinite(bytes) && bytes > 0 && bytes < 1024 ** 4) return Math.floor(bytes / 1048576);
    } catch {}
  }
  return null;
}

export const numeroDeVinculacion = () =>
  String(process.env.NUMERO_BOT || process.env.BOT_NUMBER || process.env.WA_NUMBER || "").replace(/\D/g, "");
