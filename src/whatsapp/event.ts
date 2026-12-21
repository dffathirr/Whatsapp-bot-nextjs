import { IncomingMessage } from "@/types/baileys";
import {
  downloadMediaMessage,
  WAMessage,
  WASocket,
} from "@whiskeysockets/baileys";

export default function mainEvent(
  sock: WASocket,
  onMessage: (msg: IncomingMessage) => void,
) {
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    const msg = messages[0];

    if (!msg.message) return;

    if (msg.key.fromMe) return;

    const sumMsg = await mapIncomingMessage(msg, sock);

    onMessage(sumMsg);
  });
}

export async function mapIncomingMessage(
  msg: WAMessage,
  sock?: WASocket,
): Promise<IncomingMessage> {
  const jid = msg.key.remoteJid ?? "";
  const isGroup = jid.endsWith("@g.us");
  const isPrivate = jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");

  const altNumber =
    msg.key.remoteJidAlt?.replace("@s.whatsapp.net", "") ??
    msg.key.participantAlt?.replace("@s.whatsapp.net", "");
  const standardNumber = jid.endsWith("@s.whatsapp.net")
    ? jid.replace("@s.whatsapp.net", "")
    : undefined;

  // Unwrap ephemeral / viewOnce message jika ada
  const innerMessage =
    msg.message?.ephemeralMessage?.message ??
    msg.message?.viewOnceMessage?.message ??
    msg.message?.viewOnceMessageV2?.message ??
    msg.message;

  const imageMsg = innerMessage?.imageMessage;
  let imageData: IncomingMessage["image"] = undefined;

  if (imageMsg) {
    try {
      const buffer = await downloadMediaMessage(
        msg,
        "buffer",
        {},
        sock
          ? {
              logger: sock.logger,
              reuploadRequest: sock.updateMediaMessage,
            }
          : undefined,
      );
      imageData = {
        buffer: Buffer.from(buffer),
        mimeType: imageMsg.mimetype ?? "image/jpeg",
      };
    } catch (err) {
      console.error("Gagal mengunduh media gambar dari WhatsApp:", err);
    }
  }

  const textContent =
    innerMessage?.conversation ??
    innerMessage?.extendedTextMessage?.text ??
    imageMsg?.caption ??
    "";

  return {
    id: msg.key.id ?? "",
    jid,
    fromNumber: altNumber ?? standardNumber,
    fromName: msg.pushName ?? "",
    type: isGroup ? "Group" : isPrivate ? "Personal" : "Unknown",
    text: textContent,
    image: imageData,
  };
}
