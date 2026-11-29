// Lanzador del bot: arranca index.js y lo vuelve a encender cuando .update pide reiniciar.
// Se usa con: npm start (Termux, VPS, Railway, Render, Pterodactyl, Docker, etc.)
import { spawn, spawnSync } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import { limiteMemoriaMb } from "./motores/entorno.js";
import { iniciarAutoPing } from "./motores/autoping.js";

const RAIZ = path.dirname(fileURLToPath(import.meta.url));
// ./bin guarda yt-dlp y ffmpeg del proyecto (los instala scripts/instalar-herramientas.mjs). Va primero en el PATH del bot.
const BIN = path.join(RAIZ, "bin");
const SEP = process.platform === "win32" ? ";" : ":";
const llavePath = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
const ENTORNO = { ...process.env, [llavePath]: BIN + SEP + (process.env[llavePath] || ""), MAXI_SUPERVISADO: "1" };
const CODIGO_REINICIO = 42;
// Tope de RAM de Node (MB). Con tope, el recolector de basura limpia antes y el sistema no mata el proceso.
// Si el hosting limita la memoria del contenedor, se usa el 75% de ese límite. Se puede fijar con MAXI_RAM_MB.
const LIMITE_HOST = limiteMemoriaMb();
const RAM_MB = Number(process.env.MAXI_RAM_MB) || (LIMITE_HOST ? Math.max(128, Math.min(512, Math.floor(LIMITE_HOST * 0.75))) : 512);
let hijo = null;
let saliendo = false;

// Si faltan yt-dlp o ffmpeg, se instalan en segundo plano (el bot arranca igual y no espera).
const falta = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore", env: ENTORNO }).status !== 0;
if (process.env.SIN_AUTOINSTALAR !== "1" && (falta("yt-dlp", ["--version"]) || falta("ffmpeg", ["-version"]))) {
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
