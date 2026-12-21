import { NextRequest } from "next/server";
import { z } from "zod";
import {
  deactivateRule,
  getRules,
  upsertRule,
} from "@/controllers/rule.controller";
import { ApiError } from "@/helpers/api";
import {
  ApiResponse,
  getBearerToken,
  getErrorMessage,
  verifyToken,
} from "@/helpers/site";
import { RULE_PERIODS } from "@/types/ai";

const upsertRuleBodySchema = z.object({
  kd_type: z.string().min(1),
  wallet_id: z.coerce.number().int().positive().nullable().optional(),
  limit: z.coerce.number().positive(),
  period: z.enum(RULE_PERIODS),
  description: z.string().nullable().optional(),
});

export async function GET(request: NextRequest) {
  try {
    const token = getBearerToken(request);
    const { userId } = verifyToken(token);
    const rules = await getRules(userId);
    return ApiResponse(200, "Success", rules);
  } catch (error) {
    if (error instanceof ApiError) {
      return ApiResponse(error.status, error.message, null);
    }
    return ApiResponse(500, getErrorMessage(error), null);
  }
}

export async function POST(request: NextRequest) {
  try {
    const token = getBearerToken(request);
    const { userId } = verifyToken(token);

    const rawBody = request.headers
      .get("content-type")
      ?.includes("application/json")
      ? await request.json()
      : Object.fromEntries(await request.formData());

    const parsed = upsertRuleBodySchema.safeParse({
      kd_type: rawBody.kd_type,
      wallet_id: rawBody.wallet_id || null,
      limit: rawBody.limit,
      period: rawBody.period,
      description: rawBody.description || null,
    });

    if (!parsed.success) {
      return ApiResponse(
        400,
        parsed.error.issues[0]?.message ?? "Payload rule tidak valid",
        null,
      );
    }

    const rule = await upsertRule({
      userId,
      kdType: parsed.data.kd_type,
      walletId: parsed.data.wallet_id ?? null,
      limit: parsed.data.limit,
      period: parsed.data.period,
      description: parsed.data.description ?? null,
    });

    return ApiResponse(201, "Success", rule);
  } catch (error) {
    if (error instanceof ApiError) {
      return ApiResponse(error.status, error.message, null);
    }
    return ApiResponse(500, getErrorMessage(error), null);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const token = getBearerToken(request);
    const { userId } = verifyToken(token);
    const idParam = request.nextUrl.searchParams.get("id");
    const ruleId = idParam ? Number(idParam) : NaN;

    if (!Number.isInteger(ruleId) || ruleId <= 0) {
      return ApiResponse(400, "Parameter id wajib berupa angka positif", null);
    }

    const deactivated = await deactivateRule(userId, ruleId);
    if (!deactivated) {
      return ApiResponse(404, "Rule tidak ditemukan", null);
    }

    return ApiResponse(200, "Success", deactivated);
  } catch (error) {
    if (error instanceof ApiError) {
      return ApiResponse(error.status, error.message, null);
    }
    return ApiResponse(500, getErrorMessage(error), null);
  }
}
