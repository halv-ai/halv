import type { Translate } from "./i18n/runtime.tsx";

/**
 * The native side sends the reason a plan window has no data in English
 * (`UsageUnavailable::user_reason` in claude.rs). The known reasons are
 * shown in the app locale; an unknown one is shown as it came.
 */
export function translatePlanUnavailableReason(
  reason: string,
  t: Translate,
): string {
  switch (reason) {
    case "no readable Claude credential":
      return t("no readable Claude credential");
    case "usage request failed":
      return t("usage request failed");
    case "usage response was invalid":
      return t("usage response was invalid");
  }
  const http = /^usage request failed \(HTTP (\d{3})\)$/.exec(reason);
  if (http) {
    return t("usage request failed (HTTP {status})", { status: http[1] });
  }
  return reason;
}
