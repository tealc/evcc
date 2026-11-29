<template>
	<div>
		<div class="legend-row d-flex flex-wrap justify-content-between column-gap-4">
			<LegendList :legends="legends" />
			<LegendList
				v-if="goals.length > 1"
				:legends="laterGoalsLegends"
				v-tooltip="laterGoalsHint"
			/>
		</div>
		<div ref="chartEl" class="soc-chart" :class="{ 'soc-chart--labels': showXAxis }"></div>
	</div>
</template>

<script lang="ts">
import { defineComponent, type PropType } from "vue";
import {
	FONT_FAMILY,
	forecastXAxes,
	forecastYAxis,
	tooltipStyle,
	tooltipTable,
	lineDefaults,
} from "../Forecast/echarts";
import colors, { dimColor } from "@/colors";
import formatter from "@/mixins/formatter";
import { is12hFormat } from "@/units";
import type { EvoptData } from "./TimeSeriesDataTable.vue";
import LegendList from "../Sessions/LegendList.vue";
import type { Legend } from "../Sessions/types";
import { dayDividers, slotTimes, transientHoverDot } from "./chart";
import zoomChart, { insideZoom, labelStepHours } from "./zoom";

export interface SocChartEntry {
	index: number; // index into evopt.res.batteries
	title: string;
	capacity: number; // kWh
	color: string;
	planGoals?: { time: string; soc: number }[];
}

export default defineComponent({
	name: "SocChart",
	components: { LegendList },
	mixins: [formatter, zoomChart],
	props: {
		evopt: {
			type: Object as PropType<EvoptData>,
			required: true,
		},
		entry: {
			type: Object as PropType<SocChartEntry>,
			required: true,
		},
		timestamp: {
			type: String,
			default: "",
		},
		showXAxis: { type: Boolean, default: false },
	},
	computed: {
		times(): number[] {
			return slotTimes(this.timestamp, this.evopt.req.time_series.dt);
		},
		endTime(): number {
			const dt = this.evopt.req.time_series.dt;
			const last = this.times[this.times.length - 1];
			return last === undefined ? 0 : last + (dt[dt.length - 1] || 0) * 1000;
		},
		// soc is the value at slot end, prefixed with the initial soc at schedule start
		socSeries(): [number, number][] {
			const soc = [
				this.evopt.req.batteries?.[this.entry.index]?.s_initial ?? 0,
				...(this.evopt.res.batteries[this.entry.index]?.state_of_charge || []),
			];
			const capacityWh = this.entry.capacity * 1000;
			return [...this.times, this.endTime].map((t, i) => [
				t,
				capacityWh > 0 ? ((soc[i] ?? 0) / capacityWh) * 100 : 0,
			]);
		},
		// plan goals by time, only the first is fully planned, later ones once they become effective
		goals(): [number, number][] {
			return (this.entry.planGoals || [])
				.map((g): [number, number] => [new Date(g.time).getTime(), g.soc])
				.sort((a, b) => a[0] - b[0]);
		},
		// ring at the goal, value pill at the bottom of the plot
		goalMarks(): Record<string, unknown>[] {
			const visible = this.socSeries.filter(
				([t]) => t >= this.range.start && t <= this.range.end
			);
			const ends = [visible[0], visible[visible.length - 1]].filter((p) => p !== undefined);
			const span = this.range.end - this.range.start;
			// a start or end pill next to the goal already shows the same value
			const repeatsEnd = (t: number, soc: number) =>
				ends.some(
					([et, esoc]) =>
						Math.abs(et - t) < span * 0.2 && Math.round(esoc) === Math.round(soc)
				);
			return this.goals.flatMap(([t, soc], i) => {
				const color = i === 0 ? this.entry.color : colors.muted || "";
				const ring = {
					coord: [t, soc],
					symbol: "circle",
					symbolSize: 8,
					itemStyle: {
						color: colors.background || "",
						borderColor: color,
						borderWidth: 2,
					},
					label: { show: false },
				};
				if (repeatsEnd(t, soc)) return [ring];
				return [
					ring,
					{
						coord: [t, 0],
						symbolSize: 0,
						value: soc,
						// outlined, so goals do not look like the filled value pills
						label: {
							color,
							backgroundColor: colors.background || "",
							borderColor: color,
							borderWidth: 1.5,
						},
					},
				];
			});
		},
		// pills at the start, the end, the peak and the low point of the visible window
		valueMarks(): Record<string, unknown>[] {
			const series = this.socSeries.filter(
				([t]) => t >= this.range.start && t <= this.range.end
			);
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
			// an extreme close to the start or end pill would sit on top of it, the peak pill is above
			// the curve and the low pill below it, so they do not compete
			const span = this.range.end - this.range.start;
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
		legends(): Legend[] {
			return [{ label: this.entry.title, color: this.entry.color, value: "", type: "area" }];
		},
		laterGoalsLegends(): Legend[] {
			return [
				{
					label: "Plan goals",
					color: this.entry.color,
					value: "",
					type: "line",
				},
			];
		},
		laterGoalsHint(): string {
			return "For now, only the first goal is planned. The plan will adapt once it has passed.";
		},
		xAxes(): Record<string, unknown>[] {
			const stepHours = labelStepHours(this.range, is12hFormat() ? 6 : 4);
			const [hourAxis] = forecastXAxes(
				this.times[0] ?? 0,
				this.endTime,
				this.hourShort,
				this.weekdayShort,
				stepHours
			);
			if (!this.showXAxis) {
				(hourAxis as Record<string, unknown>)["axisLabel"] = { show: false };
			}
			return [hourAxis];
		},
		chartOption(): Record<string, unknown> {
			return {
				animation: false,
				textStyle: { fontFamily: FONT_FAMILY },
				grid: {
					top: 20,
					right: 36,
					bottom: this.showXAxis ? 34 : 8,
					left: 0,
					borderWidth: 0,
				},
				// the y axis stays 0-100, lines are clipped at the grid
				dataZoom: [insideZoom(this.range, this.horizon, [0])],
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
					axisLabel: {
						color: colors.muted || "",
						formatter: (v: number) => this.fmtNumber(v, 0),
					},
				}),
				series: [
					dayDividers(this.horizon.start, this.horizon.end),
					{
						type: "line",
						z: 3,
						data: this.socSeries,
						...transientHoverDot(this.entry.color),
						lineStyle: { color: this.entry.color, ...lineDefaults },
						areaStyle: { color: dimColor(this.entry.color) },
						// deadline line from the axis up to the goal SoC, later goals muted
						markLine: {
							data: this.goals.map((coord, i) => [
								{
									coord: [coord[0], 0],
									lineStyle: {
										color: i === 0 ? this.entry.color : colors.muted || "",
									},
								},
								{ coord },
							]),
							symbol: "none",
							lineStyle: { type: "solid", width: 1 },
							label: { show: false },
							silent: true,
						},
						markPoint: {
							data: [...this.valueMarks, ...this.goalMarks],
							label: {
								show: true,
								position: "top",
								distance: 0,
								fontSize: 10,
								fontWeight: "bold",
								color: colors.background || "",
								backgroundColor: this.entry.color,
								borderRadius: 7,
								padding: [2, 5],
								formatter: (p: { value: number }) => this.fmtPercentage(p.value),
							},
							silent: true,
						},
					},
				],
			};
		},
	},
	methods: {
		tooltipFormatter(
			params: { axisValue: number; dataIndex: number; value?: [number, number] }[]
		): string {
			const arr = Array.isArray(params) ? params : [params];
			const p = arr[0];
			const v = p?.value?.[1];
			if (!p || v == null || Number.isNaN(v)) return "";
			// goal falls into the slot ending at the hovered point
			const prev = this.socSeries[p.dataIndex - 1]?.[0] ?? -Infinity;
			const goal = this.goals.find(([gt]) => gt > prev && gt <= p.axisValue);
			const t = new Date(goal ? goal[0] : p.axisValue);
			const head = this.fmtPointTitle(t);
			if (!goal) {
				return tooltipTable(head, [{ values: [this.fmtPercentage(v)] }]);
			}
			return tooltipTable(head, [
				{ name: "Charge", values: [this.fmtPercentage(v)] },
				{ name: "Goal", values: [this.fmtPercentage(goal[1])] },
			]);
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
	height: 100px;
	width: 100%;
}
.soc-chart--labels {
	height: 126px;
}
</style>
