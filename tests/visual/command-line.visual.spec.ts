import { expect, test } from "@playwright/test";

for (const enabled of [false, true]) {
  test(`System command line settings with halvCli ${enabled ? "on" : "off"}`, async ({ page }) => {
    await page.goto(`/ux-audit.html?state=marketing-app-dark&flags=projectTree,workspaceTabs,shellTabs${enabled ? ",halvCli" : ""}`);
    await page.getByLabel("Workspace and application menu", { exact: true }).click();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
    await dialog.getByRole("button", { name: /^System/ }).click();
    await expect(dialog.getByRole("heading", { name: "Terminal supervisor" })).toBeVisible();
    const heading = dialog.getByRole("heading", { name: "Command line", exact: true });
    if (!enabled) {
      await expect(heading).toHaveCount(0);
      return;
    }
    await expect(heading).toBeVisible();
    await expect(dialog.getByText("/home/halv/.local/bin/halv")).toBeVisible();
    await expect(dialog.getByText("Add ~/.local/bin to your PATH to run halv.")).toBeVisible();
    await dialog.getByRole("button", { name: "Install halv command", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Reinstall halv command" })).toBeVisible();
  });
}
