// Lanzador del bot: arranca index.js y lo vuelve a encender cuando .update pide reiniciar.
// Se usa con: npm start (Termux, VPS, Railway, Render, Pterodactyl, Docker, etc.)
import { spawn, spawnSync } from "child_process";
import path from "path";
import fs from "fs";
import os from "os";
import { fileURLToPath } from "url";
import { limiteMemoriaMb, esTermux } from "./motores/entorno.js";
import { iniciarAutoPing } from "./motores/autoping.js";

const RAIZ = path.dirname(fileURLToPath(import.meta.url));
// ./bin guarda yt-dlp y ffmpeg del proyecto (los instala scripts/instalar-herramientas.mjs). Va primero en el PATH del bot.
const BIN = path.join(RAIZ, "bin");
const SEP = process.platform === "win32" ? ";" : ":";
const llavePath = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
const ENTORNO = { ...process.env, [llavePath]: BIN + SEP + (process.env[llavePath] || ""), MAXI_SUPERVISADO: "1" };

// Cookies para yt-dlp (YouTube pide "confirma que no eres un robot" a las IP de servidores como Render). Dos formas:
//  - YTDLP_COOKIES     = ruta de un cookies.txt (en Render: Secret File, queda en /etc/secrets/cookies.txt)
//  - YTDLP_COOKIES_TXT = el CONTENIDO del cookies.txt pegado en una variable de entorno
// yt-dlp reescribe ese archivo al terminar y las carpetas de secretos son de solo lectura, así que el bot usa una copia en la carpeta temporal.
try {
  const copia = path.join(os.tmpdir(), `maxi-cookies-${typeof process.getuid === "function" ? process.getuid() : "x"}.txt`);   // un nombre por usuario: no choca con archivos de otro
  let listo = false;
  const ruta = process.env.YTDLP_COOKIES;
  if (ruta && fs.existsSync(ruta)) {
    let escribible = true;
    try { fs.accessSync(ruta, fs.constants.W_OK); } catch { escribible = false; }
    // Escribible = configuración de siempre (Termux, PC, VPS): no se toca. Solo lectura (Secret File): copia temporal.
    if (!escribible) {
      fs.copyFileSync(ruta, copia);
      fs.chmodSync(copia, 0o600);
      listo = true;
    }
  } else if (process.env.YTDLP_COOKIES_TXT && process.env.YTDLP_COOKIES_TXT.trim()) {
    fs.writeFileSync(copia, process.env.YTDLP_COOKIES_TXT.trim() + "\n", { mode: 0o600 });
    listo = true;
  }
  if (listo) {
    ENTORNO.YTDLP_COOKIES = copia;
    console.log("[cookies] yt-dlp usará las cookies configuradas (copia temporal lista).");
  }
} catch (e) {
  console.log("[cookies] No se pudieron preparar las cookies:", e.message);
}
const CODIGO_REINICIO = 42;
// Tope de RAM de Node (MB). Con tope, el recolector de basura limpia antes y el sistema no mata el proceso.
// Si el hosting limita la memoria del contenedor, se usa el 75% de ese límite. Se puede fijar con MAXI_RAM_MB.
const LIMITE_HOST = limiteMemoriaMb();
const RAM_MB = Number(process.env.MAXI_RAM_MB) || (LIMITE_HOST ? Math.max(128, Math.min(512, Math.floor(LIMITE_HOST * 0.75))) : 512);
let hijo = null;
let saliendo = false;

// Si faltan yt-dlp o ffmpeg, se instalan en segundo plano (el bot arranca igual y no espera).
const falta = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore", env: ENTORNO }).status !== 0;
if (!esTermux && process.env.SIN_AUTOINSTALAR !== "1" && (falta("yt-dlp", ["--version"]) || falta("ffmpeg", ["-version"]))) {
  console.log("[setup] Falta yt-dlp o ffmpeg: instalando en segundo plano…");
  try {
    spawn(process.execPath, [path.join(RAIZ, "scripts", "instalar-herramientas.mjs")], { stdio: "inherit", env: ENTORNO }).on("error", () => {});
  } catch (e) { console.log("[setup] No se pudo lanzar la instalación:", e.message); }
}

const lanzar = () => {
  hijo = spawn(process.execPath, [`--max-old-space-size=${RAM_MB}`, "index.js"], {
    cwd: RAIZ,
    stdio: "inherit",
    env: ENTORNO
  });
  hijo.on("exit", (codigo, senal) => {
    if (!saliendo && codigo === CODIGO_REINICIO) {
      console.log("🔁 Reiniciando el bot...");
      setTimeout(lanzar, 2000);
      return;
    }
    console.log(`El bot se detuvo (${senal || `código ${codigo}`}).`);
    process.exit(codigo ?? 1);
  });
};

for (const senal of ["SIGINT", "SIGTERM"]) {
  process.on(senal, () => {
    saliendo = true;
    if (hijo) hijo.kill(senal);
    else process.exit(0);
  });
}

lanzar();
iniciarAutoPing({ puerto: process.env.PORT });   // cada 5 min el bot se pide /health y anota cómo va (AUTOPING=0 lo apaga)
