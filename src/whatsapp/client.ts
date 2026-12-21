import makeWASocket, {
  AuthenticationState,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import { usePrismaAuthState } from "./auth";

export type WhatsappClient = {
  sock: ReturnType<typeof makeWASocket>;
  saveCreds: () => Promise<void>;
};

export async function createWhatsappClient(
  sessionName: string,
): Promise<WhatsappClient> {
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const { state, saveCreds } = await usePrismaAuthState(sessionName);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log(`Using WA Web v${version.join(".")}, isLatest: ${isLatest}`);

  const sock = makeWASocket({
    version,
    auth: state as AuthenticationState,
  });

  return { sock, saveCreds };
}
