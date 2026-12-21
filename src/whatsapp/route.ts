import { IncomingMessage } from "@/types/baileys";
import { WASocket } from "@whiskeysockets/baileys";
import { parseCommand } from "./parser";
import LoginCommand from "./commands/login.command";
import WalletCommand from "./commands/wallet.command";
import RulesCommand from "./commands/rules.command";
import {
  ResponseMessage,
  sendCommandHelp,
  sendFailedMessage,
  sendGreeting,
  sendHelp,
  sendInsufficientBalanceError,
  sendMissingWalletError,
  sendOcrLowConfidencePrompt,
  sendRuleLimitWarning,
  sendTransaction,
} from "./response";
import { ParseAi } from "@/configs/ai";
import { extractTextFromImage } from "@/lib/ocr";
import { addTransactionBot } from "@/controllers/transaction.controller";
import { getUser } from "@/controllers/auth.controller";
import { CATEGORY_REF, getRefCode, TYPE_REF, WALLET_REF } from "@/types/ai";
import {
  clearPendingOcr,
  clearPendingRule,
  getPendingOcr,
  getPendingRule,
  setPendingOcr,
  setPendingRule,
} from "./state";

const NLP_COMMAND_HINTS: Record<string, string> = {
  add: "[Pemasukan / Income]",
  buy: "[Pengeluaran / Expense]",
  // tf: "[Transfer Antar-Dompet]",
  // adjust: "[Penyesuaian Saldo Dompet]",
};

const OCR_REJECT_CONFIDENCE = 0.45;
const OCR_MIN_CONFIDENCE = 0.65;

export default async function Route(sock: WASocket, msg: IncomingMessage) {
  const text = msg.text?.trim() ?? "";
  const hasImage = Boolean(msg.image?.buffer);

  if ((!text && !hasImage) || !msg.jid) return;

  // Jika pesan berada di grup dan bukan command serta bukan gambar ber-command, abaikan agar tidak spam
  if (msg.type === "Group" && !text.startsWith("/")) return;

  let aiInputText = text;
  let forcedTransactionType:
    | "INCOME"
    | "EXPENSE"
    | "TRANSFER"
    | "ADJUSTMENT"
    | null = null;

  // 1. Cek jika pesan diawali '/' (Slash Command)
  if (text.startsWith("/")) {
    const parsed = parseCommand(text);
    if (!parsed) return;

    const isHelpFlag =
      parsed.args.includes("--help") || parsed.args.includes("-h");

    switch (parsed.command) {
      case "help":
        await sendHelp(sock, msg.jid);
        return;

      // /login wajib menggunakan slash (tidak diproses lewat free text NLP)
      case "login":
      case "register":
        await LoginCommand(sock, msg, parsed);
        return;

      // /wallet wajib menggunakan slash untuk cek saldo, tambah dompet, atau set saldo
      case "wallet":
      case "saldo":
        await WalletCommand(sock, msg, parsed);
        return;

      case "rules":
      case "rule":
        await RulesCommand(sock, msg, parsed);
        return;

      // /add, /buy mendukung --help dan kalimat NLP setelahnya
      // (command /tf dan /adjust di-nonaktifkan sementara hingga Sprint 4)
      case "add":
      case "buy": {
        // case "tf":
        // case "adjust": {
        const cmd = parsed.command as "add" | "buy";
        if ((parsed.args.length === 0 && !hasImage) || isHelpFlag) {
          await sendCommandHelp(sock, msg.jid, cmd);
          return;
        }

        // OCR khusus untuk gambar pengeluaran (/buy), tolak jika user mengirim gambar dengan command /add
        if (hasImage && cmd === "add") {
          await ResponseMessage(sock, msg.jid, [
            "❌ *Scan Gambar Hanya untuk Pengeluaran*",
            "────────────────────",
            "Fitur scan struk (OCR) hanya mendukung pencatatan *Pengeluaran* (struk belanja, makanan, nota kasir).",
            "",
            "Untuk mencatat pemasukan, silakan gunakan teks biasa (contoh: `/add gajian 5jt di bca`).",
          ]);
          return;
        }

        if (cmd === "add") forcedTransactionType = "INCOME";
        else if (cmd === "buy") forcedTransactionType = "EXPENSE";
        // else if (cmd === "tf") forcedTransactionType = "TRANSFER";
        // else if (cmd === "adjust") forcedTransactionType = "ADJUSTMENT";

        const argText = text.replace(/^\/\S+\s*/, "").trim();
        aiInputText = argText
          ? `${NLP_COMMAND_HINTS[cmd]} ${argText}`
          : NLP_COMMAND_HINTS[cmd];
        break;
      }

      default:
        await ResponseMessage(
          sock,
          msg.jid,
          `❓ Perintah */${parsed.command}* tidak dikenali.\n\nKetik */help* untuk melihat daftar perintah yang tersedia.`,
        );
        return;
    }
  }

  // 2. Validasi Nomor Pengirim & Status Registrasi User sebelum memanggil OCR / AI NLP
  if (!msg.fromNumber) {
    await sendFailedMessage(sock, msg.jid);
    return;
  }

  const user = await getUser(msg.fromNumber);
  if (!user) {
    await ResponseMessage(sock, msg.jid, [
      `👋 Halo *${msg.fromName || "Pengguna"}*! Nomor Anda (*${msg.fromNumber}*) belum terdaftar di .bot BROBOT.`,
      "",
      "Ketik */login* untuk mendaftarkan akun secara otomatis, atau */help* untuk melihat panduan perintah.",
    ]);
    return;
  }

  // Pending reply handling for OCR low-confidence and rule limit override confirmations.
  if (!hasImage) {
    const cleanReply = text.toLowerCase();
    const isConfirm = ["ya", "y", "yes", "ok", "oke", "lanjut", "benar", "betul"].includes(
      cleanReply,
    );
    const isCancel = ["batal", "tidak", "no", "n", "cancel", "gajadi", "salah"].includes(
      cleanReply,
    );

    const pendingRule = getPendingRule(msg.fromNumber);
    if (pendingRule) {
      if (isCancel) {
        clearPendingRule(msg.fromNumber);
        await ResponseMessage(
          sock,
          msg.jid,
          "❌ Transaksi dibatalkan karena melampaui batas rules.",
        );
        return;
      }

      if (isConfirm) {
        clearPendingRule(msg.fromNumber);
        const result = await addTransactionBot(
          pendingRule.sourceWallCode,
          pendingRule.userId,
          pendingRule.typeCode,
          pendingRule.categoryCode,
          pendingRule.amount,
          pendingRule.date,
          pendingRule.dbDescription,
          pendingRule.destWallCode,
          { bypassRuleCheck: true },
        );

        if (result.status === "MISSING_WALLET") {
          await sendMissingWalletError(sock, msg.jid, result.missingWalletName);
          return;
        }

        if (result.status === "INSUFFICIENT_BALANCE") {
          await sendInsufficientBalanceError(
            sock,
            msg.jid,
            result.walletName,
            result.currentBalance,
            result.requiredAmount,
          );
          return;
        }

        if (result.status === "SUCCESS") {
          await sendTransaction(sock, msg.jid, {
            type: pendingRule.type,
            amount: pendingRule.amount,
            category: pendingRule.categoryName,
            walletName: result.walletName,
            currentBalance: result.currentBalance,
            destinationWalletName: result.destinationWalletName,
            destinationBalance: result.destinationBalance,
            description: pendingRule.description,
            date: pendingRule.date,
            merchantName: pendingRule.merchantName,
            receiptItems: pendingRule.receiptItems,
          });
        }
        return;
      }

      clearPendingRule(msg.fromNumber);
    }

    const pendingOcr = getPendingOcr(msg.fromNumber);
    if (pendingOcr) {
      if (isCancel) {
        clearPendingOcr(msg.fromNumber);
        await ResponseMessage(
          sock,
          msg.jid,
          "❌ Pencatatan struk dibatalkan. Silakan kirim ulang foto struk yang lebih jelas atau catat manual melalui chat.",
        );
        return;
      }

      if (isConfirm) {
        clearPendingOcr(msg.fromNumber);
        const result = await addTransactionBot(
          pendingOcr.sourceWallCode,
          pendingOcr.userId,
          pendingOcr.typeCode,
          pendingOcr.categoryCode,
          pendingOcr.amount,
          pendingOcr.date,
          pendingOcr.dbDescription,
        );

        if (result.status === "MISSING_WALLET") {
          await sendMissingWalletError(sock, msg.jid, result.missingWalletName);
          return;
        }

        if (result.status === "INSUFFICIENT_BALANCE") {
          await sendInsufficientBalanceError(
            sock,
            msg.jid,
            result.walletName,
            result.currentBalance,
            result.requiredAmount,
          );
          return;
        }

        if (result.status === "RULE_LIMIT_EXCEEDED") {
          setPendingRule(msg.fromNumber, {
            userId: pendingOcr.userId,
            type: "EXPENSE",
            sourceWallCode: pendingOcr.sourceWallCode,
            walletDisplayName: result.walletName,
            typeCode: pendingOcr.typeCode,
            categoryCode: pendingOcr.categoryCode,
            categoryName: pendingOcr.categoryName,
            amount: pendingOcr.amount,
            date: pendingOcr.date,
            description: pendingOcr.description,
            dbDescription: pendingOcr.dbDescription,
            merchantName: pendingOcr.merchantName,
            receiptItems: pendingOcr.receiptItems,
          });

          await sendRuleLimitWarning(
            sock,
            msg.jid,
            result.violations,
            pendingOcr.amount,
            result.walletName,
          );
          return;
        }

        await sendTransaction(sock, msg.jid, {
          type: "EXPENSE",
          amount: pendingOcr.amount,
          category: pendingOcr.categoryName,
          walletName: result.walletName,
          currentBalance: result.currentBalance,
          description: pendingOcr.description,
          date: pendingOcr.date,
          merchantName: pendingOcr.merchantName,
          receiptItems: pendingOcr.receiptItems,
        });
        return;
      }

      clearPendingOcr(msg.fromNumber);
    }
  }

  // 4. Jika pesan berisi gambar -> Ekstrak teks & confidence dengan Tesseract.js (OCR)
  let ocrConfidenceScore: number | null = null;

  if (hasImage && msg.image) {
    const { text: ocrText, confidence: ocrConfidence } =
      await extractTextFromImage(msg.image.buffer);
    ocrConfidenceScore = ocrConfidence;

    if (!ocrText || ocrText.length < 5 || ocrConfidence < OCR_REJECT_CONFIDENCE) {
      await ResponseMessage(sock, msg.jid, [
        "⚠️ *Teks Struk Tidak Terbaca (OCR)*",
        "────────────────────",
        ocrText && ocrConfidence < OCR_REJECT_CONFIDENCE
          ? `Kualitas bacaan gambar terlalu rendah (Akurasi OCR: ${Math.round(ocrConfidence * 100)}%).`
          : "Maaf, .bot BROBOT tidak dapat membaca teks pada gambar tersebut.",
        "",
        "Pastikan foto struk belanja/nota kasir:",
        "• Posisi *tegak/lurus* (tidak miring)",
        "• Pencahayaan terang & tulisan tidak pudar/buram",
        "• Tidak terpotong atau tertutup jari",
      ]);
      return;
    }

    // Gabungkan hasil OCR dengan caption (jika ada) untuk dikirim ke ParseAi yang sama dengan teks NLP
    aiInputText = [
      `[OCR_RECEIPT | OCR_CONFIDENCE: ${ocrConfidence}]`,
      "Berikut adalah teks hasil ekstraksi OCR dari foto yang dikirim pengguna:",
      "--- AWAL TEKS OCR ---",
      ocrText,
      "--- AKHIR TEKS OCR ---",
      text ? `Caption / Keterangan Tambahan Pengguna: "${text}"` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  // 5. Klasifikasi & Ekstraksi via AI (ParseAi menghasilkan JSON StandarizationOutputSchema yang seragam)
  const resAi = await ParseAi(aiInputText);

  // Khusus case foto (OCR): timpa resAi.confidence dengan nilai confidence murni dari Tesseract OCR (0.00 - 1.00)
  if (hasImage && ocrConfidenceScore !== null) {
    resAi.confidence = ocrConfidenceScore;
  }

  // 6. Guard Khusus Gambar OCR:
  // Wajib bertipe EXPENSE (pengeluaran) dan wajib memiliki item/objek pengeluaran di receiptMeta.items
  if (hasImage) {
    const isExpenseImage =
      resAi.intent === "TRANSACTION" &&
      resAi.transaction !== null &&
      resAi.transaction.type === "EXPENSE";

    const hasReceiptItems = Boolean(
      resAi.transaction?.receiptMeta?.items &&
        resAi.transaction.receiptMeta.items.length > 0,
    );

    if (!isExpenseImage || !hasReceiptItems) {
      await ResponseMessage(sock, msg.jid, [
        "❌ *Gambar Ditolak (Bukan Struk Pengeluaran)*",
        "────────────────────",
        "Fitur scan gambar (OCR) hanya menerima *struk/nota pengeluaran* yang memiliki rincian item belanjaan (seperti struk makanan, minimarket, atau nota kasir).",
        "",
        "Pastikan nama barang/makanan dan harga tertera jelas pada struk.",
      ]);
      return;
    }
  }

  // 7. Flow Transaksi
  switch (resAi.intent) {
    case "TRANSACTION": {
      if (!resAi.transaction) return;

      const finalType = hasImage
        ? "EXPENSE"
        : (forcedTransactionType ?? resAi.transaction.type);
      const typeCode = getRefCode(TYPE_REF, finalType) ?? TYPE_REF.EXPENSE.code;
      const categoryCode =
        getRefCode(CATEGORY_REF, resAi.transaction.category) ??
        CATEGORY_REF.Lainnya.code;
      const sourceWallCode =
        getRefCode(WALLET_REF, resAi.transaction.sourceWallet) ??
        WALLET_REF.Tunai.code;
      const destWallCode = getRefCode(
        WALLET_REF,
        resAi.transaction.destinationWallet,
      );

      const merchantName =
        resAi.transaction.receiptMeta?.merchantName ?? undefined;
      const receiptItems =
        resAi.transaction.receiptMeta?.items ?? undefined;

      // Jika transaksi berasal dari struk dan ada nama merchant, tambahkan ke deskripsi DB bila belum tercantum
      const dbDescription =
        merchantName &&
        !resAi.transaction.description
          .toLowerCase()
          .includes(merchantName.toLowerCase())
          ? `[${merchantName}] ${resAi.transaction.description}`
          : resAi.transaction.description;

      // Jika gambar OCR memiliki confidence < OCR_MIN_CONFIDENCE (0.65), tahan transaksi dan minta konfirmasi ke user terlebih dahulu
      if (hasImage && resAi.confidence < OCR_MIN_CONFIDENCE) {
        const walletDisplayName = resAi.transaction.sourceWallet ?? "Tunai";
        setPendingOcr(msg.fromNumber, {
          userId: user.id,
          sourceWallCode,
          walletDisplayName,
          typeCode,
          categoryCode,
          categoryName: resAi.transaction.category,
          amount: resAi.transaction.amount,
          date: resAi.transaction.date,
          description: resAi.transaction.description,
          dbDescription,
          merchantName,
          receiptItems: receiptItems ?? [],
          confidence: resAi.confidence,
        });

        await sendOcrLowConfidencePrompt(sock, msg.jid, {
          confidence: resAi.confidence,
          merchantName,
          walletName: walletDisplayName,
          category: resAi.transaction.category,
          totalAmount: resAi.transaction.amount,
          items: receiptItems ?? [],
        });
        return;
      }

      const result = await addTransactionBot(
        sourceWallCode,
        user.id,
        typeCode,
        categoryCode,
        resAi.transaction.amount,
        resAi.transaction.date,
        dbDescription,
        destWallCode ?? undefined,
      );

      if (result.status === "MISSING_WALLET") {
        await sendMissingWalletError(sock, msg.jid, result.missingWalletName);
        return;
      }

      if (result.status === "INSUFFICIENT_BALANCE") {
        await sendInsufficientBalanceError(
          sock,
          msg.jid,
          result.walletName,
          result.currentBalance,
          result.requiredAmount,
        );
        return;
      }

      if (result.status === "RULE_LIMIT_EXCEEDED") {
        setPendingRule(msg.fromNumber, {
          userId: user.id,
          type: finalType,
          sourceWallCode,
          destWallCode: destWallCode ?? undefined,
          walletDisplayName: result.walletName,
          typeCode,
          categoryCode,
          categoryName: resAi.transaction.category,
          amount: resAi.transaction.amount,
          date: resAi.transaction.date,
          description: resAi.transaction.description,
          dbDescription,
          merchantName,
          receiptItems,
        });

        await sendRuleLimitWarning(
          sock,
          msg.jid,
          result.violations,
          resAi.transaction.amount,
          result.walletName,
        );
        return;
      }

      await sendTransaction(sock, msg.jid, {
        type: finalType,
        amount: resAi.transaction.amount,
        category: resAi.transaction.category,
        walletName: result.walletName,
        currentBalance: result.currentBalance,
        destinationWalletName: result.destinationWalletName,
        destinationBalance: result.destinationBalance,
        description: resAi.transaction.description,
        date: resAi.transaction.date,
        merchantName,
        receiptItems,
      });
      break;
    }

    case "QUERY_BALANCE": {
      // Karena /wallet wajib menggunakan slash, arahkan user untuk mengetik /wallet
      await ResponseMessage(sock, msg.jid, [
        "💡 Untuk melihat daftar dompet dan mengecek saldo, silakan gunakan perintah:",
        "• */wallet* — Cek seluruh saldo dompet",
        "• */wallet --help* — Panduan tambah/kelola dompet",
      ]);
      break;
    }

    case "CHITCHAT":
      await sendGreeting(sock, msg.jid, user.name);
      break;

    case "UNKNOWN":
    default:
      await sendHelp(sock, msg.jid);
      break;
  }
}
