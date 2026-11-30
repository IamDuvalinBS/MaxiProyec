import crypto from "crypto";
import { ajusteBot, botActual } from "../../motores/ajustes-bot.js";

// Botones del menú (canal, comunidad, grupo, página) compartidos por .menu y .tagsubs.
// Se leen con los ajustes del bot que envía: un subbot usa sus propios enlaces o hereda los del principal.
export const LINK_COMUNIDAD = "https://chat.whatsapp.com/DnWYpCBy9Eh1jTNiCSZ3LG";
export const BOTONES_FUERA_DEL_DESPLEGABLE = 1;
export const NODO_BIZ = {
  tag: "biz",
  attrs: {},
  content: [{ tag: "interactive", attrs: { type: "native_flow", v: "1" }, content: [{ tag: "native_flow", attrs: { v: "9", name: "mixed" } }] }]
};

const normalizarUrl = (url) => {
  const limpio = String(url || "").trim();
  if (!limpio) return "";
  return /^https?:\/\//i.test(limpio) ? limpio : `https://${limpio.replace(/^\/+/, "")}`;
};

const urlBtn = (texto, url) => ({ name: "cta_url", buttonParamsJson: JSON.stringify({ display_text: texto, url, merchant_url: url }) });

export function botonesDelMenu(botId = botActual()) {
  const enlaces = [
    ["📢 CANAL OFICIAL", ajusteBot("channelLink", botId)],
    ["🧸 Comunidad", LINK_COMUNIDAD],
    ["🌺 Grupo oficial", ajusteBot("groupLink", botId)],
    ["⚙️ Nuestra página", ajusteBot("webLink", botId)]
  ]
    .map(([texto, url]) => [texto, normalizarUrl(url)])
    .filter(([, url]) => url);
  return enlaces.map(([texto, url]) => urlBtn(texto, url));
}

export function parametrosDelDesplegable(botones) {
  if (botones.length <= BOTONES_FUERA_DEL_DESPLEGABLE + 1) return "";
  return JSON.stringify({
    bottom_sheet: {
      in_thread_buttons_limit: BOTONES_FUERA_DEL_DESPLEGABLE + 1,
      divider_indices: [...botones.keys()].slice(BOTONES_FUERA_DEL_DESPLEGABLE).concat(999),
      list_title: "Redes oficiales",
      button_title: "🔗 Nuestras redes"
    }
  });
}

// Texto con los mismos botones del menú (sin imagen ni "reenviado"). Devuelve false si no se pudo, para mandar texto simple.
export async function enviarTextoConBotonesDelMenu({ sock, from, texto, mentions = [], botId = botActual() }) {
  try {
    const modulo = await import("@fer2809fl/baileys");
    const lib = modulo.default && typeof modulo.default === "object" ? { ...modulo, ...modulo.default } : modulo;
    const botones = botonesDelMenu(botId);
    if (!lib.proto || !botones.length) return false;

    const interactiveMessage = {
      body: { text: texto },
      footer: { text: ajusteBot("botNameShort", botId) || "" },
      header: { title: "", subtitle: "", hasMediaAttachment: false },
      nativeFlowMessage: { buttons: botones, messageParamsJson: parametrosDelDesplegable(botones) },
      contextInfo: { mentionedJid: mentions }
    };

    const armado = await lib.generateWAMessageFromContent(from, {
      viewOnceMessage: {
        message: {
          messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2, messageSecret: crypto.randomBytes(32) },
          interactiveMessage
        }
      }
    }, { userJid: sock.user?.id });
    await sock.relayMessage(from, armado.message, { messageId: armado.key.id, additionalNodes: [NODO_BIZ] });
    return true;
  } catch (e) {
    console.log(`[tagsubs] No se pudo enviar con botones: ${e.message}`);
    return false;
  }
}
