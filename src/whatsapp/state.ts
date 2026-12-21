import { ReceiptItem } from "@/types/baileys";

export interface PendingOcrConfirmation {
  userId: number;
  sourceWallCode: string;
  walletDisplayName: string;
  typeCode: string;
  categoryCode: string;
  categoryName: string;
  amount: number;
  date: string;
  description: string;
  dbDescription: string;
  merchantName?: string;
  receiptItems: ReceiptItem[];
  confidence: number;
  expiresAt: number;
}

const STATE_TTL_MS = 5 * 60 * 1000; // 5 menit
const pendingOcrStore = new Map<string, PendingOcrConfirmation>();

export function setPendingOcr(
  phone: string,
  data: Omit<PendingOcrConfirmation, "expiresAt">,
) {
  pendingOcrStore.set(phone, {
    ...data,
    expiresAt: Date.now() + STATE_TTL_MS,
  });
}

export function getPendingOcr(phone: string): PendingOcrConfirmation | null {
  const entry = pendingOcrStore.get(phone);
  if (!entry) return null;

  if (Date.now() > entry.expiresAt) {
    pendingOcrStore.delete(phone);
    return null;
  }

  return entry;
}

export function clearPendingOcr(phone: string) {
  pendingOcrStore.delete(phone);
}
