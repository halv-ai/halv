import { expect, test, type Page } from "@playwright/test";
import { openVisualState } from "./capture";

const DESCRIPTION = {
  en: "Turn file access for the experimental ACP agent on or off. It stays inside the project. On reaches new ACP sessions; off also stops running ones.",
  "pt-BR": "Ativar ou desativar o acesso a arquivos do agente ACP experimental. Ele fica dentro do projeto. Ligar vale para novas sessões ACP; desligar também para as que estão rodando.",
} as const;

async function setLocale(page: Page, locale: string) {
  await page.evaluate(async (locale) => {
    const { setActiveLocale } = await import("/src/i18n/runtime.tsx");
    setActiveLocale(locale as Parameters<typeof setActiveLocale>[0]);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, locale);
}

for (const scheme of ["dark", "light"] as const) {
  for (const locale of ["en", "pt-BR"] as const) {
    test(`labs-acp-files in the palette (${locale}, ${scheme})`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: scheme });
      await openVisualState(page, `workspace-tabs-${scheme}` as "workspace-tabs-dark", "sidebar=projects&ghostty=off&flags=projectTree,workspaceTabs,shellTabs");
      await page.locator('main[data-workspace-tabs="ready"]').waitFor();
      await setLocale(page, locale);
      await page.locator('[role="treeitem"][tabindex="0"]').first().focus();
      await page.keyboard.press("Meta+k");
      const search = page.locator('input[role="combobox"]').first();
      await expect(search).toBeFocused();
      await search.fill("labs-acp-files");
      const option = page.locator("#halv-command-option-labs\\.acp_client_fs");
      await expect(option).toContainText("labs-acp-files");
      await expect(option).toContainText(DESCRIPTION[locale]);
      await page.screenshot({ path: test.info().outputPath(`labs-acp-files-${locale}-${scheme}.png`), animations: "disabled", caret: "hide", scale: "device" });
    });
  }
}
