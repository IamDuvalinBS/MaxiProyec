// Versión de WhatsApp Web con la que se conecta el bot.
// Baileys la saca de un archivo de GitHub que a veces queda viejo, y WhatsApp rechaza las versiones viejas con el
// error 405 ("Conexion cerrada. Codigo: 405"). Aquí se pide primero la versión REAL de WhatsApp Web y, si no se
// puede, se usa la de siempre. Se guarda 30 minutos para no pedirla en cada reconexión.
let guardada = null;
let guardadaHasta = 0;

export async function obtenerVersionWA() {
  if (guardada && Date.now() < guardadaHasta) return guardada;
  const baileys = await import("@fer2809fl/baileys");

  let real = null;
  try {
    const r = await baileys.fetchLatestWaWebVersion();
    if (r && Array.isArray(r.version) && r.isLatest !== false && !r.error) real = r.version;
  } catch {}

  let version = real;
  if (!version) {
    // WhatsApp Web no respondió: se usa el método de siempre (si también falla, el error lo maneja quien llama).
    version = (await baileys.fetchLatestBaileysVersion()).version;
  }
  guardada = version;
  guardadaHasta = Date.now() + 30 * 60 * 1000;
  return version;
}
