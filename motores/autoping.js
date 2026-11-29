// Auto-ping: cada 5 minutos el bot se pide a sí mismo /health y anota en la consola cómo va (latencia y tiempo encendido).
// - Si el hosting da una URL pública (Render, Railway, Koyeb, Fly, Heroku...), el ping va por esa URL: además de revisar
//   que el bot responde, cuenta como visita y evita que el plan gratis se duerma por inactividad.
// - En Termux, CMD o PC no hay URL pública: se revisa el servidor local (127.0.0.1) y solo sirve de chequeo.
// Variables opcionales: AUTOPING=0 (apagarlo), AUTOPING_MIN=5 (cada cuántos minutos), AUTOPING_URL=https://... (forzar la URL).
import http from "http";
import https from "https";

const MINUTOS = Math.max(1, Number(process.env.AUTOPING_MIN) || 5);

function destino(puerto) {
  const e = process.env;
  let base = e.AUTOPING_URL || e.PUBLIC_URL || e.RENDER_EXTERNAL_URL || "";
  if (!base && e.RAILWAY_PUBLIC_DOMAIN) base = e.RAILWAY_PUBLIC_DOMAIN;
  if (!base && e.KOYEB_PUBLIC_DOMAIN) base = e.KOYEB_PUBLIC_DOMAIN;
  if (!base && e.FLY_APP_NAME) base = `${e.FLY_APP_NAME}.fly.dev`;
  if (!base && e.HEROKU_APP_NAME) base = `${e.HEROKU_APP_NAME}.herokuapp.com`;
  if (!base && e.SPACE_HOST) base = e.SPACE_HOST;
  base = String(base).trim().replace(/\/+$/, "");
  if (base && !/^https?:\/\//i.test(base)) base = `https://${base}`;
  return base ? { url: `${base}/health`, publica: true } : { url: `http://127.0.0.1:${puerto}/health`, publica: false };
}

function pedir(url, limiteMs) {
  return new Promise((resolver, rechazar) => {
    const inicio = Date.now();
    const cliente = url.startsWith("https:") ? https : http;
    const req = cliente.get(url, { timeout: limiteMs, headers: { "User-Agent": "maxi-autoping" } }, (res) => {
      res.resume();
      res.on("end", () => resolver({ codigo: res.statusCode, ms: Date.now() - inicio }));
    });
    req.on("timeout", () => req.destroy(new Error("sin respuesta a tiempo")));
    req.on("error", rechazar);
  });
}

const tiempo = (seg) => {
  const h = Math.floor(seg / 3600);
  const m = Math.floor((seg % 3600) / 60);
  return h ? `${h} h ${m} min` : `${m} min`;
};

export function iniciarAutoPing({ puerto, log = console.log } = {}) {
  if (process.env.AUTOPING === "0") return null;
  const { url, publica } = destino(Number(puerto || process.env.PORT) || 3000);
  const inicio = Date.now();
  let fallas = 0;

  const ciclo = async () => {
    const encendido = tiempo((Date.now() - inicio) / 1000);
    try {
      const r = await pedir(url, 20000);
      if (r.codigo === 200) {
        fallas = 0;
        log(`[ping] ✅ ${publica ? "URL pública" : "local"} · ${r.ms} ms · encendido ${encendido}`);
      } else {
        fallas++;
        log(`[ping] ⚠️ respondió ${r.codigo} en ${r.ms} ms · encendido ${encendido}`);
      }
    } catch (e) {
      fallas++;
      log(`[ping] ❌ ${e.message} (${fallas} ${fallas === 1 ? "falla seguida" : "fallas seguidas"})${fallas >= 3 ? " · el bot no está respondiendo" : ""}`);
    }
  };

  setTimeout(ciclo, 60 * 1000).unref();   // el primero, al minuto (el bot está arrancando)
  const temporizador = setInterval(ciclo, MINUTOS * 60 * 1000);
  temporizador.unref();
  return temporizador;
}
