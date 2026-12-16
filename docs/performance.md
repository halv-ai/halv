# Performance budget

The Playwright suite runs Halv in headless Chromium with mock IPC and a production build of the UX audit harness (`vite.perf.config.ts`).
It runs the same scenario five times, each in a fresh browser context.

| Metric | Measurement |
| --- | --- |
| `startupMs` | Milliseconds from navigation start to the first frame with a visible app header and an enabled, visible conversation search field. |
| `inputP95Ms` | 95th percentile in milliseconds across 30 composer keypresses, measured with the Event Timing API like the INP web vital: from the keypress to the next paint after its handlers ran. Chromium reports only events of 16 ms or more, so the suite counts an unreported keypress as 16 ms. |
| `frameP95Ms` | 95th percentile in milliseconds across 80 frame intervals while scrolling a 30-turn Markdown transcript and switching between two chat tabs. |
| `framesOver50Ms` | Number of those frame intervals longer than 50 milliseconds. The budget for this metric is a count. |

A second scenario opens a chat with 520 messages and streams a long reply into it.

| Metric | Measurement |
| --- | --- |
| `longOpenMs` | Milliseconds from the click on the tab of the long chat to the second frame after its transcript shows. |
| `longStreamScriptMsPerDelta` | Milliseconds of JavaScript on the main thread for each of 40 parts of a reply of about 11,000 characters. |
| `longScrollFrameP95Ms` | 95th percentile in milliseconds across 80 frame intervals while scrolling up the long chat. |

When Chromium supports long-task observation, the JSON also lists the duration of each observed long task in milliseconds.
The long-task data helps diagnose a failure.

## Run the suite

Install dependencies with the frozen lockfile.
Install Chromium, then run the suite on a free port.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
HALV_PERF_PORT=1494 pnpm test:perf
```

Set `HALV_PERF_RUNS` to change the number of runs while you debug. The log shows the median across five runs, the budget, and each result.
The suite fails if a median exceeds its threshold in [budget.json](../tests/perf/budget.json) or [long-chat-budget.json](../tests/perf/long-chat-budget.json).
Find `results.json` under `test-results/perf/` for the five runs and their comparisons.
The **Perf budget** job writes the table to the GitHub Actions summary and uploads the JSON, including on budget failures.

## Calibration

The budget is calibrated on the GitHub `ubuntu-22.04` runner, where the **Perf budget** job runs.
Per-run numbers of the first runner measurements: startup 280 to 520 ms, input p95 40 to 80 ms, frame time p95 33 to 67 ms, and 0 to 6 frames over 50 ms out of 80.
The slow frames are the tab switches.
The limits are about three times the startup and frame numbers: 1,500 ms for startup, 150 ms for frame time, and 15 frames over 50 ms.
The input limit is 120 ms, 1.5 times the slowest input median seen (80 ms).

Headless Chromium on a busy macOS machine can throttle animation frames to a few per second.
Local numbers there are only useful to compare two runs on the same machine, not against the budget.

As a negative control, a 100 ms synchronous delay in the composer input handler raised the input p95 to 128 to 136 ms on the runner, over the 120 ms limit, and the job failed.

For the long chat on the runner, five runs gave 528 to 586 ms to open, 13.8 to 14.1 ms of script per delta, and a 17 ms scroll frame p95.
As a negative control, a parse of the whole reply for each delta took 41 to 42 ms per delta, over the 25 ms limit.

A budget failure is a regression bug.
Fix the regression or, if the slowdown is intended, raise the budget in the same pull request.
Explain the reason for the increase in the pull request description.
