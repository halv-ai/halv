import type { Translate } from "./i18n/runtime.tsx";

/**
 * Stable codes the native side sends with a plan window that has no data
 * (`UsageUnavailableCode` in claude.rs). The app translates by code, so a
 * reworded English reason never reaches a translated app.
 */
export const PLAN_UNAVAILABLE_CODES = [
  "credential",
  "request",
  "http",
  "response",
] as const;

export type PlanUnavailableCode = (typeof PLAN_UNAVAILABLE_CODES)[number];

export type PlanUnavailable = {
  unavailableReason: string | null;
  unavailableCode: PlanUnavailableCode | null;
  unavailableStatus: number | null;
};

export function planUnavailableCode(value: unknown): PlanUnavailableCode | null {
  return PLAN_UNAVAILABLE_CODES.find((code) => code === value) ?? null;
}

export function planUnavailableStatus(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
    ? value
    : null;
}

/** Without a known code, the English reason is shown as it came. */
export function translatePlanUnavailableReason(
  { unavailableReason, unavailableCode, unavailableStatus }: PlanUnavailable,
  t: Translate,
): string {
  switch (unavailableCode) {
    case "credential":
      return t("no readable Claude credential");
    case "request":
      return t("usage request failed");
    case "http":
      return unavailableStatus === null
        ? t("usage request failed")
        : t("usage request failed (HTTP {status})", {
            status: String(unavailableStatus),
          });
    case "response":
      return t("usage response was invalid");
    case null:
      return unavailableReason ?? "";
  }
}
