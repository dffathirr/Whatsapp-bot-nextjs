import OpenAI from "openai";
import { serverEnv } from "./server.env";
import z from "zod";
import {
  StandarizationOutput,
  StandarizationOutputSchema,
} from "@/lib/ai.schema";
import { TYPE_REF, CATEGORY_REF, WALLET_REF } from "@/types/ai";

const describeRef = (ref: Record<string, { hint: string }>) =>
  Object.entries(ref)
    .map(([key, { hint }]) => `- ${key}: ${hint}`)
    .join("\n");

export const AI_SYSTEM_BRIEFING = `
Anda adalah parser transaksi keuangan pribadi ".bot BROBOT".
Tugas: ekstrak transaksi dari chat pengguna atau teks hasil OCR struk belanja menjadi JSON sesuai schema.
Keluarkan JSON valid saja, tanpa markdown atau penjelasan.

TIPE TRANSAKSI:
${describeRef(TYPE_REF)}

KATEGORI (pilih tepat satu dari daftar ini):
${describeRef(CATEGORY_REF)}

DOMPET (pilih tepat satu dari daftar ini):
${describeRef(WALLET_REF)}

ATURAN UMUM:
- Dompet tidak disebut (misal "beli ayam 35rb" atau struk tanpa info dompet): sourceWallet null, jelaskan singkat di notes.
- Nominal: "k"/"rb" = ribuan (25k -> 25000), "jt" = jutaan (1.5jt -> 1500000).
- TRANSFER: isi sourceWallet dan destinationWallet.
- Pesan chat biasa (bukan hasil OCR struk): receiptMeta null.

ATURAN KHUSUS PENGATURAN LIMIT ([MANAGE_RULE]):
- Set intent = "MANAGE_RULE", transaction = null, dan isi objek rule.
- type default "EXPENSE" kecuali pengguna menyebut pemasukan/transfer/penyesuaian.
- wallet: isi nama dompet jika disebut (misal "Bank BCA"), atau null jika berlaku global.
- period: "daily" (harian/perhari), "weekly" (mingguan/perminggu), atau "monthly" (bulanan/perbulan).
- limit: angka murni positif (20k -> 20000, 2jt -> 2000000).
- description: ringkasan singkat tujuan aturan (misal "Maksimal makan").

ATURAN KHUSUS TEKS HASIL OCR GAMBAR ([OCR_RECEIPT]):
1. OCR HANYA UNTUK TRANSAKSI PENGELUARAN (EXPENSE):
   - Teks OCR wajib berupa struk/nota/invoice pengeluaran (belanja, makanan, minuman, tagihan, dll).
   - WAJIB terdeteksi minimal 1 item/objek pengeluaran (barang, makanan, layanan) beserta harga/totalnya di dalam receiptMeta.items.
   - Jika teks OCR bukan struk pengeluaran (misal: bukti gaji/pemasukan, foto selfie/meme, teks acak, atau tidak ada item/objek barang pengeluaran sama sekali), TOLAK dengan mengembalikan intent = "UNKNOWN" dan transaction = null.
2. Jika valid struk pengeluaran:
   - Set intent = "TRANSACTION" dan transaction.type = "EXPENSE".
   - Ambil GRAND TOTAL / TOTAL BAYAR sebagai transaction.amount (angka murni).
   - Isi receiptMeta.merchantName dengan nama toko/merchant (jika terbaca).
   - Isi receiptMeta.items dengan array daftar item pengeluaran [{ name, qty, price }] (wajib minimal 1 item).
   - Jika terdapat typo OCR pada subtotal item (misal "2 3500 71,000"), koreksi silang menggunakan qty x harga satuan dan cocokkan dengan GRAND TOTAL.
   - Jika pengguna menyertakan caption tambahan (misal "pake bca"), gunakan caption untuk mengisi sourceWallet atau memperjelas description.
`.trim();

const client = new OpenAI({
  baseURL: serverEnv.AI_BASE_URL,
  apiKey: serverEnv.AI_API_KEY,
});

const schemaPrompt = JSON.stringify(z.toJSONSchema(StandarizationOutputSchema));

export async function ParseAi(text: string): Promise<StandarizationOutput> {
  const now = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Jakarta" });

  try {
    const completion = await client.chat.completions.create({
      model: serverEnv.AI_MODEL,
      messages: [
        {
          role: "system",
          content: [
            AI_SYSTEM_BRIEFING,
            `Waktu sekarang (WIB): ${now}. Pakai ini untuk kata seperti "kemarin" atau "tadi pagi"; jika tanggal tidak disebut, pakai waktu sekarang.`,
            `Output harus sesuai JSON Schema ini: ${schemaPrompt}`,
          ].join("\n\n"),
        },
        { role: "user", content: text },
      ],
      temperature: 0,
      max_tokens: 800,
      response_format: { type: "json_object" },
    });

    const choice = completion.choices[0];
    if (choice.finish_reason === "length") {
      throw new Error("Output terpotong, naikkan max_tokens");
    }

    const raw = (choice.message.content ?? "")
      .replace(/^```(?:json)?\s*|\s*```$/g, "")
      .trim();

    return StandarizationOutputSchema.parse(JSON.parse(raw));
  } catch (error) {
    console.error("ParseAi gagal:", error);
    return {
      intent: "UNKNOWN",
      transaction: null,
      confidence: 0,
      notes: "Gagal memproses pesan",
    };
  }
}
