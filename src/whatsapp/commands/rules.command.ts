import { IncomingMessage, ParsedCommand } from "@/types/baileys";
import { WASocket } from "@whiskeysockets/baileys";
import { getUser } from "@/controllers/auth.controller";
import { checkWallet } from "@/controllers/wallet.controller";
import {
  deactivateRule,
  getRules,
  upsertRule,
} from "@/controllers/rule.controller";
import { ParseAi } from "@/configs/ai";
import { getErrorMessage } from "@/helpers/site";
import { getRefCode, TYPE_REF, WALLET_REF } from "@/types/ai";
import {
  ResponseMessage,
  sendCommandHelp,
  sendFailedMessage,
  sendRuleSaved,
  sendRulesList,
} from "../response";

export default async function RulesCommand(
  sock: WASocket,
  msg: IncomingMessage,
  parsed: ParsedCommand,
) {
  const jid = msg.jid!;

  if (parsed.args.includes("--help") || parsed.args.includes("-h")) {
    await sendCommandHelp(sock, jid, "rules");
    return;
  }

  if (!msg.fromNumber) {
    await sendFailedMessage(sock, jid);
    return;
  }

  try {
    const user = await getUser(msg.fromNumber);
    if (!user) {
      await ResponseMessage(sock, jid, [
        `⚠️ Nomor WhatsApp Anda (*${msg.fromNumber}*) belum terdaftar.`,
        "",
        "Silakan ketik */login* terlebih dahulu untuk mengaktifkan akun Anda.",
      ]);
      return;
    }

    const isListFlag =
      parsed.args.includes("--list") || parsed.args.includes("--info");
    const isOffFlag = parsed.args.includes("--off");
    const isAddFlag = parsed.args.includes("--add");

    if (parsed.args.length === 0 || isListFlag) {
      const rules = await getRules(user.id);
      await sendRulesList(
        sock,
        jid,
        rules.map((r) => ({
          id: r.id,
          typeName: r.type.name,
          walletName: r.wallet?.name ?? null,
          period: r.period,
          limit: Number(r.limit),
          description: r.description,
        })),
      );
      return;
    }

    if (isOffFlag) {
      const idArg = parsed.args.find((arg) => arg !== "--off");
      const ruleId = idArg ? Number(idArg) : NaN;
      if (!Number.isInteger(ruleId) || ruleId <= 0) {
        await ResponseMessage(sock, jid, [
          "⚠️ ID rule tidak valid.",
          "Contoh: `/rules --off 1` (cek ID di `/rules`).",
        ]);
        return;
      }

      const deactivated = await deactivateRule(user.id, ruleId);
      if (!deactivated) {
        await ResponseMessage(
          sock,
          jid,
          `❌ Rule dengan ID *#${ruleId}* tidak ditemukan atau sudah nonaktif.`,
        );
        return;
      }

      await ResponseMessage(
        sock,
        jid,
        `✅ Rule *#${ruleId}* berhasil dinonaktifkan.`,
      );
      return;
    }

    if (isAddFlag) {
      const naturalText = parsed.raw
        .replace(/^\/\S+\s+--add\s*/i, "")
        .trim();

      if (!naturalText) {
        await ResponseMessage(sock, jid, [
          "⚠️ Tuliskan aturan yang ingin ditambahkan.",
          "",
          "*Contoh:*",
          "• `/rules --add maksimal makan 20k perhari`",
          "• `/rules --add limit pengeluaran bca bulanan 2jt`",
        ]);
        return;
      }

      const resAi = await ParseAi(`[MANAGE_RULE] ${naturalText}`);
      if (resAi.intent !== "MANAGE_RULE" || !resAi.rule) {
        await ResponseMessage(sock, jid, [
          "⚠️ Format aturan belum terbaca dengan jelas.",
          "",
          "*Contoh:*",
          "• `/rules --add maksimal makan 20k perhari`",
          "• `/rules --add limit pengeluaran bca bulanan 2jt`",
        ]);
        return;
      }

      const kdType = getRefCode(TYPE_REF, resAi.rule.type) ?? TYPE_REF.EXPENSE.code;
      let walletId: number | null = null;
      let walletName: string | null = null;

      if (resAi.rule.wallet) {
        const walletCode = getRefCode(WALLET_REF, resAi.rule.wallet);
        if (!walletCode) {
          await ResponseMessage(
            sock,
            jid,
            `❌ Dompet *${resAi.rule.wallet}* tidak dikenali dalam daftar referensi.`,
          );
          return;
        }

        const wallet = await checkWallet(user.id, walletCode);
        if (!wallet) {
          const shortAlias = resAi.rule.wallet
            .replace(/^Bank\s+/i, "")
            .toLowerCase();
          await ResponseMessage(sock, jid, [
            `⚠️ Dompet *${resAi.rule.wallet}* belum terdaftar di akun Anda.`,
            `Daftarkan dulu melalui \`/wallet --add ${shortAlias} [saldo_awal]\`, lalu ulangi perintah \`/rules --add\`.`,
          ]);
          return;
        }

        walletId = wallet.id;
        walletName = wallet.name;
      }

      const saved = await upsertRule({
        userId: user.id,
        kdType,
        period: resAi.rule.period,
        limit: resAi.rule.limit,
        walletId,
        description: resAi.rule.description ?? naturalText,
      });

      await sendRuleSaved(sock, jid, {
        id: saved.id,
        typeName: saved.type.name,
        walletName,
        period: saved.period,
        limit: Number(saved.limit),
        description: saved.description,
      });
      return;
    }

    await sendCommandHelp(sock, jid, "rules");
  } catch (error: unknown) {
    console.error("Error pada RulesCommand:", error);
    await ResponseMessage(
      sock,
      jid,
      `❌ Terjadi kesalahan saat mengelola rules: ${getErrorMessage(error)}`,
    );
  }
}
