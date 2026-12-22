# QA evidence for PR #421 (Halv 1.12.1)

- `run-50984256987/`: run on `c241c6f32c5e12a76e73de9e5518e5fa5bf8a239`. It has the queue, tab name, notice and focus cases. `control-old` is 1.11.0.
- `run-50987585632/`: run on `7c122c1a817df0ce8474c81cc178137d72d4080a`. It has the upgrade, the basic flow and the tab name reuse. `reuse-old` is 1.11.0.
- `scripts/`: the QA scripts, the simulated CLIs and the workflow of the second run.

In `run-50984256987/upgrade-head`, the script stopped at the system folder dialog. The second run replaces those two cases.

In `run-50987585632/upgrade-head/driver.log`, two checks say FAIL. The script searched for `QA421-RETRY` as a separate word, but the draft was `QA421-FIRSTQA421-RETRY`. `upgrade/claude-fixture.log` shows what the app sent.
