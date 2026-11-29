// Instala las herramientas que NO son de npm (yt-dlp y ffmpeg). Se ejecuta solo con `npm install` y a mano con `npm run setup`.
// Nunca hace fallar la instalación: si algo no se puede, avisa y sigue.
//
// Termux:        pkg (como siempre).
// Render/Linux/Windows (CMD): se guardan DENTRO del proyecto, en la carpeta ./bin (así sobreviven al reinicio del hosting:
//                lo que pip instala en ~/.local se pierde en Render). Ahí van el binario suelto de yt-dlp (no necesita Python)
//                y el ffmpeg del paquete "ffmpeg-static". En Linux se envuelven con `nice` para que una descarga pesada
//                no le quite CPU al bot (así sigue respondiendo mientras descarga).
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import { createRequire } from "module";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(RAIZ, "bin");
const REAL = path.join(BIN, ".real");
const esWin = process.platform === "win32";
const esTermux = /com\.termux/.test(process.env.PREFIX || "") || Boolean(process.env.TERMUX_VERSION);
const SEP = esWin ? ";" : ":";
const BASE_YTDLP = process.env.YTDLP_URL_BASE || "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

// ./bin primero en el PATH: así `existe("yt-dlp")` también ve las herramientas locales.
const llavePath = Object.keys(process.env).find((k) => k.toLowerCase() === "path") || "PATH";
process.env[llavePath] = BIN + SEP + (process.env[llavePath] || "");

const corre = (cmd, args) => spawnSync(cmd, args, { stdio: "inherit" }).status === 0;
const existe = (cmd, args = ["--version"]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;

function nombreYtdlp() {
  if (esWin) return "yt-dlp.exe";
  if (process.platform === "darwin") return "yt-dlp_macos";
  if (process.arch === "arm64") return "yt-dlp_linux_aarch64";
  if (process.arch === "arm") return "yt-dlp_linux_armv7l";
  return "yt-dlp_linux";
}

async function bajar(url, destino) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const datos = Buffer.from(await res.arrayBuffer());
  if (datos.length < 1024) throw new Error("archivo vacío");
  fs.mkdirSync(path.dirname(destino), { recursive: true });
  const temporal = destino + ".tmp";
  fs.writeFileSync(temporal, datos);
  fs.renameSync(temporal, destino);
}

// Deja la herramienta lista en ./bin/<comando>. En Linux/Mac va envuelta con `nice -n 15` (prioridad baja).
function instalarLocal(origen, comando) {
  fs.mkdirSync(REAL, { recursive: true });
  if (esWin) {
    fs.copyFileSync(origen, path.join(BIN, `${comando}.exe`));
    return;
  }
  const real = path.join(REAL, comando);
  fs.copyFileSync(origen, real);
  fs.chmodSync(real, 0o755);
  const envoltura = path.join(BIN, comando);
  const guion =
    `#!/bin/sh\n` +
    `D="$(cd "$(dirname "$0")" && pwd)"\n` +
    `if command -v nice >/dev/null 2>&1; then exec nice -n 15 "$D/.real/${comando}" "$@"; fi\n` +
    `exec "$D/.real/${comando}" "$@"\n`;
  fs.writeFileSync(envoltura, guion);
  fs.chmodSync(envoltura, 0o755);
}

// Borra la copia local de una herramienta (para que el PATH vuelva a la del sistema o a la de pip).
function quitarLocal(comando) {
  try { fs.rmSync(path.join(BIN, comando + (esWin ? ".exe" : "")), { force: true }); } catch {}
  try { fs.rmSync(path.join(REAL, comando + (esWin ? ".exe" : "")), { force: true }); } catch {}
}

async function instalarYtdlpLocal() {
  const nombre = nombreYtdlp();
  const temporal = path.join(os.tmpdir(), `maxi-${nombre}`);
  await bajar(`${BASE_YTDLP}/${nombre}`, temporal);
  instalarLocal(temporal, "yt-dlp");
  fs.rmSync(temporal, { force: true });
}

function instalarFfmpegLocal() {
  const req = createRequire(import.meta.url);
  let ruta = null;
  try { ruta = req("ffmpeg-static"); } catch {}
  if (ruta && !fs.existsSync(ruta)) {
    // Los npm nuevos NO ejecutan los scripts de instalación de los paquetes (el aviso "allowScripts"), así que el
    // binario de ffmpeg-static no se descarga. Se ejecuta su install.js a mano.
    let carpeta = path.join(RAIZ, "node_modules", "ffmpeg-static");
    try { carpeta = path.dirname(req.resolve("ffmpeg-static/package.json")); } catch {}
    try {
      console.log("[setup] Descargando el binario de ffmpeg-static…");
      spawnSync(process.execPath, [path.join(carpeta, "install.js")], { cwd: carpeta, stdio: "inherit" });
    } catch {}
  }
  if (!ruta || !fs.existsSync(ruta)) return false;
  instalarLocal(ruta, "ffmpeg");
  return true;
}

async function asegurar() {
  let tieneFfmpeg = existe("ffmpeg", ["-version"]);
  let tieneYtdlp = existe("yt-dlp");
  if (tieneFfmpeg && tieneYtdlp) { console.log("[setup] yt-dlp y ffmpeg ya están instalados."); return; }

  if (esTermux) {
    // Termux: igual que siempre, con pkg y pip.
    if (!existe("python3") && !existe("python")) corre("pkg", ["install", "-y", "python"]);
    if (!tieneFfmpeg) {
      if (!corre("pkg", ["install", "-y", "ffmpeg"])) {
        console.log("[setup] ffmpeg falló; actualizando paquetes y reintentando…");
        corre("pkg", ["upgrade", "-y"]);
        corre("pkg", ["install", "-y", "ffmpeg"]);
      }
    }
  } else {
    // Render, VPS, PC (CMD): primero ./bin con el binario suelto de yt-dlp y ffmpeg-static.
    if (!tieneYtdlp) {
      try {
        await instalarYtdlpLocal();
        if (existe("yt-dlp")) console.log("[setup] yt-dlp instalado en ./bin");
        else { quitarLocal("yt-dlp"); console.log("[setup] El binario de yt-dlp no corre en este sistema; se prueba con pip…"); }
      } catch (e) {
        console.log(`[setup] No se pudo bajar el binario de yt-dlp (${e.message}); se prueba con pip…`);
      }
    }
    if (!tieneFfmpeg) {
      try {
        if (instalarFfmpegLocal()) {
          if (existe("ffmpeg", ["-version"])) console.log("[setup] ffmpeg instalado en ./bin");
          else { quitarLocal("ffmpeg"); console.log("[setup] El ffmpeg descargado no corre en este sistema; se descarta."); }
        } else console.log("[setup] ffmpeg-static no está instalado (npm install lo trae). Si no, instala ffmpeg del sistema o define FFMPEG_PATH.");
      } catch (e) { console.log(`[setup] No se pudo preparar ffmpeg: ${e.message}`); }
    }
  }

  // Respaldo con pip (Termux, o si el binario no se pudo bajar).
  tieneYtdlp = existe("yt-dlp");
  if (!tieneYtdlp) {
    const py = existe("python3", ["--version"]) ? "python3" : existe("python", ["--version"]) ? "python" : null;
    if (py) {
      const variantes = [["--break-system-packages"], ["--user", "--break-system-packages"], ["--user"], []];
      const paquetes = ["yt-dlp[default,curl-cffi]", "yt-dlp[default]", "yt-dlp"];
      let listo = false;
      for (const extra of variantes) {
        for (const paquete of paquetes) {
          if (corre(py, ["-m", "pip", "install", "-U", ...extra, paquete])) { listo = true; break; }
        }
        if (listo) break;
      }
    } else if (!esWin) {
      console.log("[setup] Falta Python para el respaldo con pip.");
    }
  }
  console.log(`[setup] yt-dlp: ${existe("yt-dlp") ? "OK" : "FALTA"} · ffmpeg: ${existe("ffmpeg", ["-version"]) ? "OK" : "FALTA"}`);
}

try { await asegurar(); } catch (e) { console.log("[setup] No se pudo completar:", e.message); }
process.exit(0);
