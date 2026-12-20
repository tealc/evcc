# tealc/evcc: private fork of evcc-io/evcc

Read @AGENTS.md for the project itself. This file only covers the fork.

The owner does not write Vue or Go. Explain changes in plain German, keep the fork small, and verify everything yourself (lint, type check, tests, build) before pushing.

## Two repos: evcc and optimizer

The agent develops both evcc (this repo) and the self-hosted optimizer (`tealc/optimizer`, branch `custom`). For every change, decide which side it belongs to and say so with the reason before editing. Logic, error messages and API behaviour of the optimizer belong in the optimizer. evcc only gets what it must send, show or relay. Do not work around optimizer behaviour in evcc.

## Branches

- `master` mirrors `evcc-io/evcc` master. Never commit to it.
- `custom` = upstream master + the fork commits below. This is what gets built and deployed.

## Fork commits on `custom`

1. `Optimizer: synced zoom for charging plan and SoC charts`
   - ECharts `dataZoom` on the three charts of the Charging Plan card (plan, prices, SoC), one shared range in `assets/js/views/Optimize.vue` stored as `{start, end}` epoch ms, clamped to each new plan's horizon.
   - Upstream (#37160) puts all three charts in one card on a category slot axis with a shared hover position (`slotChart.ts`). The fork keeps a time x axis in all three instead, so the zoom works; `zoom.ts` builds on `slotChart` for the shared hover. `range`/`horizon` are optional props, without them a chart shows the whole plan (upstream stories).
   - Ctrl + wheel or trackpad pinch zooms, drag or Shift + wheel pans, slider under the Charging Plan, double-click or the header button resets.
   - The Charging Plan uses the same time x axis as the SoC charts, so equal times line up in all charts.
   - Touch: `attachTouchTooltipGate` in `assets/js/utils/swipe.ts` swallows touch events before ECharts sees them, except for gestures that start on the slider (`isTouchPassThrough`, `isOnSlider` in `zoom.ts`). So the slider works by touch, pinch and drag inside the plot do not.
   - The slider is 44 px high with round handles and a data shadow, sized for a thumb.
   - The window is at least 2 h wide (`minValueSpan`), so the slider handles stop at each other instead of crossing or closing up.
   - `zoomChart` (`zoom.ts`) holds back option updates while a pointer is down on the chart. Writing the dragged range back as an option rebuilds the slider mid-gesture, a mouse survives that, a touch drag then stops after a few millimeters.
   - SoC value pills (start, end, extremes) only show while a single line is visible.
   - Main files: `assets/js/components/Optimize/{zoom.ts,ChargeChart.vue,PriceChart.vue,SocChart.vue,chart.ts}`, `assets/js/mixins/formatter.ts` (`fmtSlotTitle`, `fmtPointTitle`).
2. `Vehicle absences: per-vehicle absence windows for the optimizer`
   - Absence windows per vehicle (`api/absence.go`), stored with the vehicle settings, API `POST /api/vehicles/{name}/absences`.
   - `core/site_optimizer_request.go` `applyAbsences` turns them into per-slot `c_avail` (0/1) and `e_away` (Wh) for the vehicle's battery entry.
   - The upstream Go optimizer client has no such fields. `core/site_optimizer_body.go` `optimizerRequestBody` marshals the request and injects them into `batteries[i]`. Without absences the body is byte-identical to upstream.
   - Requires the self-hosted optimizer fork (`tealc/optimizer`, branch `custom`) via `OPTIMIZER_URI`. The hosted optimizer does not know the fields.
3. `Vehicle absences: UI for per-vehicle absence windows`: `assets/js/components/ChargingPlans/*Absence*`, `absences.ts`, the absence section in the charging plan modal, vehicle selector when no vehicle is connected.
4. `Vehicle absences: show away slots on the optimizer page`: hatched away bands (`markArea`) in the Charging Plan, tooltip row, legend entry and away rows in the timeline table, read from `details.batteryDetails[].cAvail/eAway`.
5. `Fork: image build and agent notes`: `.github/workflows/fork-image.yml` and this file.
6. `Optimizer: explain button with a self-hosted optimizer`
   - `PlanExplanation.vue` shows the explain button for a self-hosted optimizer too (`hosted` prop, from `evopt.hosted`), no sponsorship needed. The request already goes to `OPTIMIZER_URI` without the sponsor token, keep it that way.
   - Feedback (thumbs, `/optimize/explain/feedback`), privacy link and the evcc-io issue link are hidden when self-hosted. Errors from the optimizer (e.g. no API key) show as `optimize.explainFailed` in the card.
   - Frontend only.
7. `Optimizer: value labels in charging plan and SoC charts`
   - Pills at the solar peak and the grid import and export peaks in the Charging Plan, at the start, end and peak of each SoC chart. Always computed from the visible zoom window, so they follow the zoom.
   - `markPointLabel` in `Forecast/echarts.ts` takes an optional label position (`top`, `bottom`).
8. `Optimizer: range chips for the charging plan`
   - `RangeChips.vue` in the Charging Plan card header: 12 h and 24 h from the plan start (only those that fit), then "All" for the whole horizon, which is also the reset. 44 px high, the active chip follows the zoom. The SoC card keeps its `Reset zoom` link.
   - `presetRanges` in `zoom.ts`.
9. `Optimizer: grid import and export colors in the charging plan`
   - The Grid Power line is red while importing and blue while exporting, switching at zero. Done with an ECharts `visualMap` (piecewise, `seriesId`) on the grid series, colors from `--evcc-grid-import` / `--evcc-grid-export` (`colors.gridImport`, `colors.gridExport`).
   - The pieces need finite bounds (open ones crash echarts' line gradient) and the series must not set `lineStyle.color`. `VisualMapComponent` is registered in `Forecast/echarts.ts`.
   - Peak pills and hover dot follow the side, the legend lists Grid Import and Grid Export. Consumption stays gray.

Keep fork commits few and focused, so rebasing stays cheap. New fork work gets its own commit. Fixes to an existing fork feature are folded into that commit: `git commit --fixup=<sha>`, then `GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash upstream/master`.

## Syncing with upstream

```
git remote add upstream https://github.com/evcc-io/evcc   # once
git fetch upstream master
git push origin upstream/master:master                     # update the mirror
git checkout custom && git merge upstream/master
make lint-ui && make test-ui && make ui                     # frontend
go build ./... && go test ./core/... ./api/... ./server/...  # backend, needs the Go version from go.mod
git push origin custom
```

- Claude sessions may not force-push, so upstream is merged into `custom` instead of rebasing. The fork commits above stay as they are, later fixes come as merge resolutions or new commits.

- Sync the optimizer fork first, its fields must stay compatible with what `optimizerRequestBody` sends.
- Conflicts usually come from upstream changes to the optimizer charts. Keep upstream's intent and re-apply the fork feature on top, then check the charts in Storybook (`Optimize/ZoomedCharts`).
- If this sandbox has no matching Go toolchain, push and let the fork workflow run the Go checks. Watch the run until it is green: a red run builds no image.

## Build and deploy

- A push to `custom` runs `.github/workflows/fork-image.yml`: Go vet and tests, UI lint and tests, then it publishes `ghcr.io/tealc/evcc:custom` (linux/amd64). No image is published when a check fails.
- NAS stacks: `evcc-custom` is production (same data as the former official `evcc` stack, which is down but kept), `evcc-dev` is a demo-mode test instance on dev-evcc.guhgel.com. Update either by redeploying it with pull.
- The NAS runs it together with `ghcr.io/tealc/optimizer:custom`, `OPTIMIZER_URI` points evcc to that optimizer.
