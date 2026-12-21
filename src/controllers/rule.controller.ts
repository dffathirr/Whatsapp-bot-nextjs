import { prisma } from "@/lib/prisma";
import { RulePeriod } from "@prisma/client";
import { RuleViolationItem } from "@/types/baileys";

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

// Compute calendar boundaries in Asia/Jakarta (+07:00) so daily/weekly/monthly limits follow WIB days.
function getPeriodBoundsWib(
  date: Date,
  period: RulePeriod,
): { start: Date; end: Date } {
  const wibDate = new Date(date.getTime() + WIB_OFFSET_MS);
  const year = wibDate.getUTCFullYear();
  const month = wibDate.getUTCMonth();
  const day = wibDate.getUTCDate();

  if (period === "daily") {
    const start = new Date(`${year}-${pad2(month + 1)}-${pad2(day)}T00:00:00.000+07:00`);
    const end = new Date(`${year}-${pad2(month + 1)}-${pad2(day)}T23:59:59.999+07:00`);
    return { start, end };
  }

  if (period === "weekly") {
    const utcDay = wibDate.getUTCDay();
    const diffToMonday = utcDay === 0 ? -6 : 1 - utcDay;
    const monday = new Date(Date.UTC(year, month, day + diffToMonday));
    const sunday = new Date(Date.UTC(year, month, day + diffToMonday + 6));

    const start = new Date(
      `${monday.getUTCFullYear()}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())}T00:00:00.000+07:00`,
    );
    const end = new Date(
      `${sunday.getUTCFullYear()}-${pad2(sunday.getUTCMonth() + 1)}-${pad2(sunday.getUTCDate())}T23:59:59.999+07:00`,
    );
    return { start, end };
  }

  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const start = new Date(`${year}-${pad2(month + 1)}-01T00:00:00.000+07:00`);
  const end = new Date(`${year}-${pad2(month + 1)}-${pad2(lastDay)}T23:59:59.999+07:00`);
  return { start, end };
}

export async function getRules(userId: number) {
  return prisma.rule.findMany({
    where: { userId, isActive: true },
    include: { wallet: true, type: true },
    orderBy: [{ period: "asc" }, { id: "asc" }],
  });
}

export async function upsertRule(params: {
  userId: number;
  kdType: string;
  period: RulePeriod;
  limit: number;
  walletId?: number | null;
  description?: string | null;
}) {
  const walletId = params.walletId ?? null;
  const existing = await prisma.rule.findFirst({
    where: {
      userId: params.userId,
      kdType: params.kdType,
      walletId,
      period: params.period,
    },
  });

  if (existing) {
    return prisma.rule.update({
      where: { id: existing.id },
      data: {
        limit: params.limit,
        description: params.description ?? existing.description,
        isActive: true,
      },
      include: { wallet: true, type: true },
    });
  }

  return prisma.rule.create({
    data: {
      userId: params.userId,
      kdType: params.kdType,
      walletId,
      period: params.period,
      limit: params.limit,
      description: params.description ?? null,
      isActive: true,
    },
    include: { wallet: true, type: true },
  });
}

export async function deactivateRule(userId: number, ruleId: number) {
  const existing = await prisma.rule.findFirst({
    where: { id: ruleId, userId, isActive: true },
  });

  if (!existing) return null;

  return prisma.rule.update({
    where: { id: existing.id },
    data: { isActive: false },
  });
}

export async function checkTransactionRules(
  userId: number,
  walletId: number,
  kdType: string,
  amount: number,
  transactionDate: Date,
): Promise<RuleViolationItem[]> {
  // Match both global rules (walletId = null) and rules bound to the transaction wallet.
  const rules = await prisma.rule.findMany({
    where: {
      userId,
      kdType,
      isActive: true,
      OR: [{ walletId: null }, { walletId }],
    },
    include: { wallet: true },
  });

  const violations: RuleViolationItem[] = [];

  for (const rule of rules) {
    const { start, end } = getPeriodBoundsWib(transactionDate, rule.period);
    const agg = await prisma.transaction.aggregate({
      _sum: { amount: true },
      where: {
        userId,
        kdType,
        softDelete: false,
        transactionDate: { gte: start, lte: end },
        ...(rule.walletId !== null ? { walletId: rule.walletId } : {}),
      },
    });

    const currentSpent = Number(agg._sum.amount ?? 0);
    const limit = Number(rule.limit);
    const projectedTotal = currentSpent + amount;

    if (projectedTotal > limit) {
      violations.push({
        ruleId: rule.id,
        period: rule.period,
        limit,
        currentSpent,
        projectedTotal,
        walletName: rule.wallet?.name ?? null,
        description: rule.description,
      });
    }
  }

  return violations;
}
