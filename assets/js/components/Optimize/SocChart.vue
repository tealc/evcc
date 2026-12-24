<template>
	<div>
		<div ref="chartEl" class="soc-chart mb-3"></div>
		<div class="legend-row d-flex flex-wrap justify-content-between column-gap-4">
			<LegendList :legends="legends" @focus="toggleFocus" />
			<LegendList v-if="hasGoals" :legends="goalLegends" v-tooltip="laterGoalsHint" />
		</div>
	</div>
</template>

<script lang="ts">
import { defineComponent, type PropType } from "vue";
import {
	axisNameStyle,
	FONT_FAMILY,
	forecastXAxes,
	forecastYAxis,
	hoverDot,
	tooltipStyle,
	tooltipTable,
	type TooltipRow,
	lineDefaults,
} from "../Forecast/echarts";
import colors, { dimColor } from "@/colors";
import formatter from "@/mixins/formatter";
import zoomChart, { insideZoom, labelStepHours } from "./zoom";
import { is12hFormat } from "@/units";
import LegendList from "../Sessions/LegendList.vue";
import type { Legend } from "../Sessions/types";
import { dayDividers } from "./chart";

export interface SocChartEntry {
	index: number; // index into evopt.res.batteries
	title: string;
	capacity: number; // kWh
	color: string;
	planGoals?: { time: string; soc: number }[];
}

interface Goal {
	time: number;
	soc: number;
}

interface SocLine {
	entry: SocChartEntry;
	values: number[]; // percent at the first slot's start, then at every slot's end
	goals: Goal[];
}

export default defineComponent({
	name: "SocChart",
	components: { LegendList },
	mixins: [formatter, zoomChart],
	props: {
		entries: {
			type: Array as PropType<SocChartEntry[]>,
			required: true,
		},
	},
	data() {
		return { focused: null as string | null }; // entry title, indices shift between plans
	},
	computed: {
		lines(): SocLine[] {
			return this.entries.map((entry) => ({
				entry,
				values: this.socValues(entry),
				goals: this.goals(entry),
			}));
		},
		// a focused entry hides the others
		visibleLines(): SocLine[] {
			if (this.focused === null) return this.lines;
			return this.lines.filter((l) => l.entry.title === this.focused);
		},
		// several lines stay without area, overlapping fills would hide each other
		filled(): boolean {
			return this.visibleLines.length === 1;
		},
		legends(): Legend[] {
			return this.lines.map(({ entry, values }) => ({
				label: entry.title,
				color: entry.color,
				value: this.fmtRange(Math.min(...values), Math.max(...values)),
				type: "line",
				focusable: this.entries.length > 1,
				focusKey: entry.title,
				dim: this.focused !== null && this.focused !== entry.title,
			}));
		},
		hasGoals(): boolean {
			return this.visibleLines.some((l) => l.goals.length > 0);
		},
		goalLegends(): Legend[] {
			// one visible line owns the goals, several share a neutral ring
			const color = (this.filled && this.visibleLines[0]?.entry.color) || colors.muted || "";
			return [{ label: "Plan goals", color, value: "", type: "outline" }];
		},
		// only where a later goal waits for the first
		laterGoalsHint(): string {
			if (!this.visibleLines.some((l) => l.goals.length > 1)) return "";
			return "For now, only the first goal is planned. The plan will adapt once it has passed.";
		},
		// time axis like the charging plan, so equal times line up and the zoom is shared
		xAxes(): Record<string, unknown>[] {
			const [hourAxis] = forecastXAxes(
				this.bounds.start,
				this.bounds.end,
				this.hourShort,
				this.weekdayShort,
				labelStepHours(this.view, is12hFormat() ? 6 : 4)
			);
			return [hourAxis as Record<string, unknown>];
		},
		// slot boundaries: the first slot's start, then every slot's end
		boundaries(): number[] {
			return [...this.times, this.bounds.end];
		},
		chartOption(): Record<string, unknown> {
			return {
				animation: false,
				textStyle: { fontFamily: FONT_FAMILY },
				grid: { top: 28, right: 36, bottom: 34, left: 0, borderWidth: 0 },
				// the y axis stays 0-100, lines are clipped at the grid
				dataZoom: [insideZoom(this.view, this.bounds, [0])],
				tooltip: {
					trigger: "axis",
					axisPointer: {
						type: "line",
						lineStyle: { color: colors.muted || "", opacity: 0.4 },
					},
					...tooltipStyle(colors.text || ""),
					formatter: this.tooltipFormatter,
				},
				xAxis: this.xAxes,
				yAxis: forecastYAxis({
					min: 0,
					max: 100,
					position: "right",
					interval: 25,
					name: "%",
					...axisNameStyle(),
					axisLabel: {
						color: colors.muted || "",
						formatter: (v: number) => this.fmtNumber(v, 0),
					},
				}),
				series: [
					dayDividers(this.bounds.start, this.bounds.end),
					...this.visibleLines.flatMap(this.series),
				],
			};
		},
	},
	watch: {
		// a vehicle that disconnects leaves the plan, its focus would blank the chart
		entries(entries: SocChartEntry[]) {
			if (!entries.some((e) => e.title === this.focused)) this.focused = null;
		},
	},
	methods: {
		// a plain merge keeps the series of entries that are no longer shown. An open tooltip
		// would look up a series that is gone
		applyChartOption() {
			// zoomChart: no rebuild while a finger or mouse button is down on the chart
			if (this.gesture) {
				this.pendingApply = true;
				return;
			}
			this.chart?.dispatchAction({ type: "hideTip" });
			this.chart?.setOption(this.chartOption, { replaceMerge: ["series"] });
		},
		toggleFocus(legend: Legend) {
			const title = legend.focusKey as string;
			this.focused = this.focused === title ? null : title;
		},
		fmtRange(lo: number, hi: number): string {
			if (Math.round(lo) === Math.round(hi)) return this.fmtPercentage(hi);
			return `${this.fmtNumber(lo, 0)} – ${this.fmtPercentage(hi)}`;
		},
		// soc is the value at slot end, prefixed with the initial soc at schedule start. A slot
		// split into quarters rises evenly over them
		socValues(entry: SocChartEntry): number[] {
			const wh = [
				this.evopt.req.batteries?.[entry.index]?.s_initial ?? 0,
				...(this.evopt.res.batteries[entry.index]?.state_of_charge || []),
			];
			const capacityWh = entry.capacity * 1000;
			// the margin of a plan may exceed 100%
			const percent = (v: number) =>
				capacityWh > 0 ? Math.min((v / capacityWh) * 100, 100) : 0;
			const count: number[] = [];
			for (const p of this.parents) count[p] = (count[p] ?? 0) + 1;
			let previous = -1;
			let quarter = 0;
			const ends = this.parents.map((p) => {
				quarter = p === previous ? quarter + 1 : 1;
				previous = p;
				const from = wh[p] ?? 0;
				const to = wh[p + 1] ?? from;
				return percent(from + ((to - from) * quarter) / (count[p] ?? 1));
			});
			return [percent(wh[0] ?? 0), ...ends];
		},
		// plan goals within the horizon by time, only the first is fully planned, later ones
		// once they become effective
		goals(entry: SocChartEntry): Goal[] {
			return (entry.planGoals || [])
				.map((g) => ({ time: new Date(g.time).getTime(), soc: g.soc }))
				.sort((a, b) => a.time - b.time)
				.filter((g) => g.time >= this.bounds.start && g.time <= this.bounds.end);
		},
		// the boundary points inside the visible window
		visiblePoints(values: number[]): [number, number][] {
			return values
				.map((v, i): [number, number] => [this.boundaries[i] ?? 0, v])
				.filter(([t]) => t >= this.view.start && t <= this.view.end);
		},
		// a start or end pill next to the goal already shows the same value
		repeatsEnd(values: number[], goal: Goal): boolean {
			const points = this.visiblePoints(values);
			const ends = [points[0], points[points.length - 1]].filter((p) => p !== undefined);
			const span = this.view.end - this.view.start;
			return ends.some(
				([t, soc]) =>
					Math.abs(t - goal.time) < span * 0.2 && Math.round(soc) === Math.round(goal.soc)
			);
		},
		// pills at the start, the end, the peak and the low point of the visible window
		valueMarks(values: number[]): Record<string, unknown>[] {
			const series = this.visiblePoints(values);
			const last = series.length - 1;
			if (last < 1) return [];
			const indexOf = (better: (a: number, b: number) => boolean) =>
				series.reduce((best, p, i) => (better(p[1], series[best]![1]) ? i : best), 0);
			const peak = indexOf((a, b) => a > b);
			const low = indexOf((a, b) => a < b);
			const marks: [number, "right" | "top" | "left" | "bottom"][] = [
				[0, "right"],
				[last, "left"],
			];
			// an extreme close to the start or end pill would sit on top of it, the peak pill is
			// above the curve and the low pill below it, so they do not compete
			const span = this.view.end - this.view.start;
			const free = (i: number) =>
				[0, last].every((j) => Math.abs(series[i]![0] - series[j]![0]) >= span * 0.2);
			// an extreme within 2 points of the start or end value would only repeat it
			const startValue = series[0]![1];
			const endValue = series[last]![1];
			const peakValue = series[peak]![1];
			if (
				peak > 0 &&
				peak < last &&
				peakValue > Math.max(startValue, endValue) + 2 &&
				free(peak)
			) {
				marks.push([peak, "top"]);
			}
			const lowValue = series[low]![1];
			if (
				low > 0 &&
				low < last &&
				lowValue < Math.min(startValue, endValue) - 2 &&
				free(low)
			) {
				// a pill below a low point would run into the axis labels
				marks.push([low, lowValue < 30 ? "top" : "bottom"]);
			}
			return marks.map(([i, position]) => ({
				coord: series[i],
				symbolSize: 0,
				value: series[i]![1],
				label: { position },
			}));
		},
		series({ entry, values, goals }: SocLine): Record<string, unknown>[] {
			return [
				// points sit on the slot boundaries
				{
					type: "line",
					z: 3,
					data: values.map((v, i) => [this.boundaries[i] ?? 0, v]),
					symbol: "none",
					silent: true,
					lineStyle: { color: entry.color, ...lineDefaults },
					areaStyle: this.filled ? { color: dimColor(entry.color) } : undefined,
					// deadline line from the axis up to the goal SoC
					markLine: {
						data: goals.map((g) => [
							{ coord: [g.time, 0] },
							{ coord: [g.time, g.soc] },
						]),
						symbol: "none",
						lineStyle: { type: "solid", width: 1, color: entry.color },
						label: { show: false },
						silent: true,
					},
					// ring at the goal, value pill at the bottom of the plot. A single line also gets
					// pills at the start, end and extremes of the visible window
					markPoint: {
						data: [
							...(this.filled ? this.valueMarks(values) : []),
							...goals.flatMap((g) => [
								{
									coord: [g.time, g.soc],
									symbol: "circle",
									symbolSize: 8,
									itemStyle: {
										color: colors.background || "",
										borderColor: entry.color,
										borderWidth: 2,
									},
									label: { show: false },
								},
								...(this.filled && this.repeatsEnd(values, g)
									? []
									: [{ coord: [g.time, 0], symbolSize: 0, value: g.soc }]),
							]),
						],
						label: {
							show: true,
							position: "top",
							distance: 0,
							fontSize: 10,
							fontWeight: "bold",
							color: colors.background || "",
							backgroundColor: entry.color,
							borderRadius: 7,
							padding: [2, 5],
							formatter: (p: { value: number }) => this.fmtPercentage(p.value),
						},
						silent: true,
					},
				},
				// invisible line on the slot centers, carries tooltip and hover dot
				{
					type: "line",
					z: 4,
					data: values
						.slice(1)
						.map((end, i) => [
							(this.times[i] ?? 0) + (this.dt[i] || 0) * 500,
							((values[i] ?? end) + end) / 2,
						]),
					...hoverDot(entry.color, { opacity: 0 }),
					showSymbol: false,
					lineStyle: { opacity: 0 },
				},
			];
		},
		// soc at the end of the hovered slot, with the goals falling into it
		tooltipFormatter(params: { dataIndex: number }[]): string {
			const slot = params[0]?.dataIndex;
			if (slot === undefined) return "";
			const start = this.times[slot] ?? 0;
			const end = start + (this.dt[slot] || 0) * 1000;
			const rows: TooltipRow[] = this.visibleLines.flatMap((line) => [
				{
					name: line.entry.title,
					values: [this.fmtPercentage(line.values[slot + 1] ?? 0)],
				},
				...line.goals
					.filter((g) => g.time > start && g.time <= end)
					.map((g) => ({ name: "Goal", values: [this.fmtPercentage(g.soc)] })),
			]);
			return tooltipTable(this.fmtSlotTitle(new Date(start), new Date(end)), rows);
		},
	},
});
</script>

<style scoped>
/* ends with the plot, grid.right leaves room for the y-axis labels */
.legend-row {
	padding-right: 36px;
}
.soc-chart {
	height: 180px;
	width: 100%;
}
</style>
