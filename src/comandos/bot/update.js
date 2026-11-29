import fs from "fs";
import path from "path";
import { execFile, spawn } from "child_process";
import { promisify } from "util";
import { fileURLToPath } from "url";
import { ownerCommand } from "../../../motores/owner.js";
import { guardarCuentasPendientes } from "../../../motores/db.js";
import { guardarKarma } from "../../../motores/karma.js";
import { guardarFiados } from "../../../motores/fiados.js";
import { tarjeta } from "../../economia/formato.js";
import { enviarNativeFlow } from "../../../motores/botones-nativos.js";
import { ajusteBot } from "../../../motores/ajustes-bot.js";
import { nombreEntorno } from "../../../motores/entorno.js";
import { vaciarSesionesSubs } from "../../../motores/sesiones-mongo.js";

const execFileAsync = promisify(execFile);
const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CODIGO_REINICIO = 42;
const LIMITE_SALIDA = 1500;

let enCurso = false;

const esWin = process.platform === "win32";

// Ejecuta un comando en la carpeta del bot. En Windows (CMD) npm es "npm.cmd" y necesita shell; el resto va directo.
async function correr(comando, args, tiempoMs = 120000) {
  const esNpm = comando === "npm";
  const { stdout, stderr } = await execFileAsync(esNpm && esWin ? "npm.cmd" : comando, args, {
    cwd: RAIZ,
    timeout: tiempoMs,
    maxBuffer: 10 * 1024 * 1024,
    shell: esNpm && esWin,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  });
  return `${stdout}${stderr}`.trim();
}

// Rama a actualizar. Render y otros hostings dejan git "sin rama" (HEAD separado) y `git pull` falla con
// "You are not currently on a branch"; por eso se busca la rama aparte y se usa fetch + merge.
async function ramaDeGithub() {
  try {
    const actual = (await correr("git", ["symbolic-ref", "--short", "-q", "HEAD"], 15000)).trim();
    if (actual) return actual;
  } catch {}
  for (const v of [process.env.GIT_BRANCH, process.env.RENDER_GIT_BRANCH]) if (v) return v;
  try {
    const r = await correr("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], 15000);
    const nombre = r.trim().replace(/^origin\//, "");
    if (nombre) return nombre;
  } catch {}
  try {
    const r = await correr("git", ["ls-remote", "--symref", "origin", "HEAD"], 30000);
    const m = r.match(/ref:\s+refs\/heads\/(\S+)\s+HEAD/);
    if (m) return m[1];
  } catch {}
  return "main";
}

// Trae lo nuevo de GitHub sin depender de estar en una rama. --autostash guarda y devuelve los cambios locales
// (por ejemplo un package.json modificado en Termux) en vez de rechazar la actualización.
async function traerCambios() {
  const rama = await ramaDeGithub();
  await correr("git", ["fetch", "origin", rama], 120000);
  try {
    return await correr("git", ["merge", "--ff-only", "--autostash", "FETCH_HEAD"], 120000);
  } catch (e) {
    // Git viejo sin --autostash: se reintenta sin esa opción.
    if (/unknown option|unrecognized|usage: git merge/i.test(String(e.stderr || e.message))) {
      return await correr("git", ["merge", "--ff-only", "FETCH_HEAD"], 120000);
    }
    // Render clona el repo de forma superficial y el historial puede no coincidir: ahí no hay cambios locales que
    // cuidar (todo lo propio vive en MongoDB), así que se iguala el código a GitHub. En Termux/PC no se toca nada.
    if (nombreEntorno() === "Render" && /fast-forward|diverg|unrelated histories|not possible/i.test(String(e.stderr || e.message))) {
      return await correr("git", ["reset", "--hard", "FETCH_HEAD"], 120000);
    }
    throw e;
  }
}

function pistaGit(texto) {
  const t = String(texto);
  if (/fast-forward|diverg|unrelated histories/i.test(t)) return "El bot tiene cambios propios que chocan con GitHub (se editó algo directamente en el servidor).";
  if (/would be overwritten|local changes|conflict/i.test(t)) return "Hay archivos modificados en el bot que chocan con los de GitHub.";
  if (/could not resolve host|unable to access|timed out|timeout|network|ssl/i.test(t)) return "No se pudo conectar con GitHub. Revisa la conexión a internet del servidor.";
  if (/authentication|could not read username|repository not found|denied/i.test(t)) return "GitHub no dejó entrar: si el repositorio es privado hace falta un token en la URL del remoto.";
  if (/not a git repository/i.test(t)) return "Esta carpeta no es un repositorio de git (se subió como zip, sin clonar).";
  return "Git no pudo traer los cambios. Puede haber archivos modificados en el bot o un problema de conexión.";
}

// Render: pide un redespliegue con el Deploy Hook (Settings → Deploy Hook). Es la forma permanente de actualizar allí.
async function redesplegarRender() {
  const hook = process.env.RENDER_DEPLOY_HOOK || process.env.DEPLOY_HOOK_URL;
  if (!hook) return { ok: false, motivo: "falta" };
  const res = await fetch(hook, { method: "POST" });
  return res.ok ? { ok: true } : { ok: false, motivo: `Render respondió ${res.status}` };
}

const MAX_LISTA = 12;

const lista = (items) => {
  if (!items.length) return ["• Ninguno"];
  const visibles = items.slice(0, MAX_LISTA).map((i) => `> 📄 [${i}]`);
  if (items.length > MAX_LISTA) visibles.push(`> … y ${items.length - MAX_LISTA} más`);
  return visibles;
};

// Saca el nombre del comando (".algo") de un archivo de src/comandos; si no lo encuentra usa el nombre del archivo.
function nombreComando(archivo) {
  try {
    const codigo = fs.readFileSync(path.join(RAIZ, archivo), "utf8");
    const m = codigo.match(/names:\s*\[\s*["'`]([^"'`]+)["'`]/);
    if (m) return m[1];
  } catch {}
  return path.basename(archivo, path.extname(archivo));
}

const esComando = (f) => /^src\/comandos\/.+\.js$/.test(f) && !path.basename(f).startsWith("_") && !f.includes("/_lib/");

const recortar = (texto) => (texto.length > LIMITE_SALIDA ? `…${texto.slice(-LIMITE_SALIDA)}` : texto);

const supervisado = () => process.env.MAXI_SUPERVISADO === "1";

// Guarda todo lo pendiente (cuentas, karma, fiados y la sesión de WhatsApp en MongoDB) antes de reiniciar o redesplegar.
// Tiene tope de tiempo para que un MongoDB lento no deje el comando colgado.
async function guardarTodoAntesDeApagar() {
  const tope = new Promise((r) => setTimeout(r, 8000));
  await Promise.race([
    Promise.allSettled([guardarCuentasPendientes(), guardarKarma(), guardarFiados(), vaciarSesionesSubs()]),
    tope
  ]);
}

async function reiniciar() {
  try {
    await guardarTodoAntesDeApagar();
  } catch (e) {
    console.log(`❌ No se pudo guardar antes de reiniciar: ${e.message}`);
  }
  try {
    await guardarCuentasPendientes();
  } catch (e) {
    console.log(`❌ No se pudieron guardar las cuentas antes de reiniciar: ${e.message}`);
  }
  try {
    await guardarKarma();
    await guardarFiados();
  } catch (e) {
    console.log(`❌ No se pudo guardar el karma antes de reiniciar: ${e.message}`);
  }

  if (!supervisado()) {
    // El bot no se inició con npm start: se lanza una copia nueva (espera 3 s a que esta se cierre y libere el puerto).
    // Se hace con el propio Node para que funcione igual en Termux, CMD (Windows) y Linux.
    try {
      const espera = "setTimeout(()=>{require('child_process').spawn(process.execPath,['index.js'],{cwd:process.cwd(),stdio:'inherit'})},3000)";
      const hijo = spawn(process.execPath, ["-e", espera], {
        cwd: RAIZ,
        detached: true,
        stdio: "inherit",
        env: process.env
      });
      hijo.unref();
    } catch (e) {
      console.log(`❌ No se pudo lanzar la copia nueva del bot: ${e.message}`);
    }
    setTimeout(() => process.exit(0), 1000);
    return;
  }

  setTimeout(() => process.exit(CODIGO_REINICIO), 1000);
}

export default {
  names: [".update", ".actualizar", ".reiniciar"],
  usage: ".update | .update reiniciar | .update deploy (Render)",
  desc: "Actualizar el bot desde GitHub y reiniciarlo; funciona en Termux, CMD, Render y otros hostings (solo owner)",
  category: "Utilidad",
  handler: ownerCommand(async ({ sock, from, msg, cleanText, reply }) => {
    if (enCurso) return reply({ text: "⏳ Ya hay una actualización en curso." });
    enCurso = true;

    try {
      const [comando, opcion = ""] = cleanText.trim().toLowerCase().split(/\s+/);
      const soloReiniciar = comando === ".reiniciar" || opcion === "reiniciar";
      let cambios = [];

      if (opcion === "deploy") {
        await guardarTodoAntesDeApagar();   // la sesión de WhatsApp queda en MongoDB antes de que Render cambie de contenedor
        const r = await redesplegarRender();
        if (r.ok) {
          return reply({
            text: tarjeta({
              emoji: "🚀",
              titulo: "REDESPLIEGUE PEDIDO",
              relato: "Render va a bajar la última versión de GitHub y reiniciar el bot. Tarda entre 1 y 3 minutos.",
              tip: "La sesión de WhatsApp se guarda en MongoDB antes del redespliegue, así que no debería pedir vincular de nuevo."
            })
          });
        }
        return reply({
          text: tarjeta({
            emoji: "⚙️",
            titulo: "REDESPLIEGUE NO DISPONIBLE",
            relato: r.motivo === "falta"
              ? "Falta la variable RENDER_DEPLOY_HOOK. En Render: Settings → Deploy Hook, copia la URL y agrégala en Environment con ese nombre."
              : `No se pudo pedir el redespliegue (${r.motivo}).`
          })
        });
      }

      if (!soloReiniciar) {
        await reply({ text: "🔄 Buscando actualizaciones en GitHub…" });

        const antes = (await correr("git", ["rev-parse", "HEAD"])).trim();
        try {
          await traerCambios();
        } catch (e) {
          const detalle = String(e.stderr || e.message);
          if (/not a git repository/i.test(detalle) && (process.env.RENDER_DEPLOY_HOOK || process.env.DEPLOY_HOOK_URL)) {
            await guardarTodoAntesDeApagar();
            const r = await redesplegarRender();
            if (r.ok) return reply({ text: tarjeta({ emoji: "🚀", titulo: "REDESPLIEGUE PEDIDO", relato: "Aquí no hay git, así que pedí a Render que baje la última versión de GitHub y reinicie. Tarda entre 1 y 3 minutos." }) });
          }
          return reply({
            text: tarjeta({
              emoji: "❌",
              titulo: "NO SE PUDO ACTUALIZAR",
              relato: pistaGit(detalle),
              lineas: [`\`\`\`${recortar(detalle)}\`\`\``],
              tip: "El bot sigue encendido con la versión actual."
            })
          });
        }
        const despues = (await correr("git", ["rev-parse", "HEAD"])).trim();

        if (antes === despues) {
          return reply({
            text: tarjeta({
              emoji: "✅",
              titulo: "TODO AL DÍA",
              relato: "El bot ya tiene la última versión, no hay nada que actualizar.",
              tip: "Usa *.update reiniciar* si solo quieres reiniciarlo."
            })
          });
        }

        const filas = (await correr("git", ["diff", "--name-status", "--no-renames", antes, despues])).split("\n").filter(Boolean);
        const eliminados = [];
        for (const fila of filas) {
          const [estado, ...resto] = fila.split("\t");
          const archivo = resto.join("\t");
          if (estado === "D") eliminados.push(archivo);
          else cambios.push(archivo);
        }

        for (const archivo of cambios.filter((f) => f.endsWith(".js") && fs.existsSync(path.join(RAIZ, f)))) {
          try {
            await correr(process.execPath, ["--check", archivo], 30000);
          } catch (e) {
            return reply({
              text: tarjeta({
                emoji: "⛔",
                titulo: "ACTUALIZACIÓN CON ERRORES",
                relato: `El archivo *${archivo}* trae errores de sintaxis, por eso no se reinició el bot.`,
                lineas: [`\`\`\`${recortar(String(e.stderr || e.message))}\`\`\``],
                tip: "El bot sigue encendido con la versión anterior cargada en memoria."
              })
            });
          }
        }

        if (cambios.some((f) => f === "package.json" || f === "package-lock.json")) {
          await reply({ text: "📦 Cambiaron las dependencias, instalando…" });
          try {
            await correr("npm", ["install", "--no-audit", "--no-fund"], 5 * 60 * 1000);
          } catch (e) {
            return reply({ text: `❌ Falló *npm install*:\n\`\`\`${recortar(String(e.stderr || e.message))}\`\`\`` });
          }
        }

        const comandos =[...new Set(cambios.filter(esComando).map(nombreComando))];
        const texto = tarjeta({
          emoji: "✅",
          titulo: "UPDATE COMPLETADO",
          lineas: [
            `🛠️ *${cambios.length}* ${cambios.length === 1 ? "archivo nuevo/actualizado" : "archivos nuevos/actualizados"}`,
            `🗑️ *${eliminados.length}* ${eliminados.length === 1 ? "archivo eliminado" : "archivos eliminados"}`,
            "",
            "📄 *DOCUMENTOS EDITADOS:*",
            ...lista(cambios),
            "",
            "🗑️ *DOCUMENTOS ELIMINADOS:*",
            ...lista(eliminados),
            "",
            "🧩 *COMANDOS EDITADOS:*",
            ...(comandos.length ? comandos.map((c) => `• ${c}`) : ["• Ninguno"])
          ]
        });

        const aviso = nombreEntorno() === "Render"
          ? `${texto}\n\n> En Render este cambio dura hasta que el servicio se reinicie. Para dejarlo fijo usa *.update deploy* o *Manual Deploy*.`
          : texto;
        const enviado = await enviarNativeFlow({
          sock,
          from,
          msg,
          texto: aviso,
          footer: ajusteBot("botNameShort"),
          botones: [{ name: "quick_reply", params: { display_text: "🔄 Reiniciar", id: ".update reiniciar" } }]
        });
        if (!enviado) await reply({ text: `${texto}\n\n> Usa *.update reiniciar* para aplicar los cambios.` });
        return;
      }

      await reply({
        text: tarjeta({
          emoji: "🔁",
          titulo: "REINICIANDO BOT",
          relato: "Reiniciando el bot, vuelvo en unos segundos."
        })
      });
      await reiniciar();
    } catch (e) {
      console.log(`❌ Error en .update: ${e.message}`);
      await reply({ text: `❌ Error actualizando: ${e.message}` });
    } finally {
      enCurso = false;
    }
  })
};

const esLanzador = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (esLanzador) {
  const lanzar = () => {
    const hijo = spawn(process.execPath, ["index.js"], {
      cwd: RAIZ,
      stdio: "inherit",
      env: { ...process.env, MAXI_SUPERVISADO: "1" }
    });
    hijo.on("exit", (codigo, senal) => {
      if (codigo === CODIGO_REINICIO) {
        console.log("Reiniciando el bot...");
        setTimeout(lanzar, 2000);
        return;
      }
      console.log(`El bot se detuvo (${senal || `código ${codigo}`}).`);
      process.exit(codigo ?? 1);
    });
  };
  lanzar();
      }
