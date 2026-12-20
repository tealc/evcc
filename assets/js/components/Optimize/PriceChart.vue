<template>
	<div>
		<div ref="chartEl" class="price-chart mb-3"></div>
		<LegendList :legends="legends" />
	</div>
</template>

<script lang="ts">
import { defineComponent, type PropType } from "vue";
import {
	axisNameStyle,
	echarts,
	FONT_FAMILY,
	forecastXAxes,
	forecastYAxis,
	hoverDot,
	tooltipStyle,
	tooltipTable,
	lineDefaults,
} from "../Forecast/echarts";
import type { CURRENCY } from "@/types/evcc";
import formatter from "@/mixins/formatter";
import zoomChart, { insideZoom, labelStepHours } from "./zoom";
import colors, { lighterColor, setAlpha } from "@/colors";
import LegendList from "../Sessions/LegendList.vue";
import type { Legend } from "../Sessions/types";
import { dayDividers } from "./chart";
import { is12hFormat } from "@/units";

export default defineComponent({
	name: "PriceChart",
	components: { LegendList },
	mixins: [formatter, zoomChart],
	props: {
		currency: {
			type: String as PropType<CURRENCY>,
			required: true,
		},
	},
	computed: {
		lines(): { label: string; color: string; data: number[] }[] {
			const ts = this.evopt.req.time_series;
			return [
				{ label: "Grid Import", color: colors.price || "", data: this.perKWh(ts.p_N) },
				{ label: "Grid Export", color: colors.export || "", data: this.perKWh(ts.p_E) },
			];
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
		chartOption(): Record<string, unknown> {
			return {
				animation: false,
				textStyle: { fontFamily: FONT_FAMILY },
				grid: { top: 28, right: 36, bottom: 34, left: 0, borderWidth: 0 },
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
					min: (range: { min: number }) => Math.min(0, range.min),
					position: "right",
					splitNumber: 3,
					name: this.pricePerKWhUnit(this.currency, true),
					...axisNameStyle(),
					axisLabel: {
						color: colors.muted || "",
						formatter: this.fmtTick,
					},
				}),
				series: [
					dayDividers(this.bounds.start, this.bounds.end),
					...this.lines.flatMap(this.lineSeries),
				],
			};
		},
		legends(): Legend[] {
			return this.lines.map((line) => ({
				label: line.label,
				color: line.color,
				value: this.fmtPriceRange(
					Math.min(...line.data),
					Math.max(...line.data),
					this.currency
				),
				type: "line",
			}));
		},
	},
	methods: {
		// whole ct, a currency without subunit keeps its decimals
		fmtTick(value: number): string {
			const factor = this.pricePerKWhDisplayFactor(this.currency);
			return this.fmtNumber(value * factor, factor > 1 ? 0 : 2);
		},
		// request prices are per Wh, a split slot keeps its price
		perKWh(prices: number[]): number[] {
			return this.parents.map((p) => (prices[p] ?? 0) * 1000);
		},
		// stepped line with a glow fading out below, like the price forecast
		lineSeries(line: { label: string; color: string; data: number[] }) {
			const transparent = setAlpha(line.color, "00") || line.color;
			return [
				{
					type: "line",
					// a price holds for its whole slot, until the next slot's start
					step: "end",
					data: [
						...line.data.map((v, i) => [this.times[i] ?? 0, v]),
						[this.bounds.end, line.data.at(-1) ?? null],
					],
					symbol: "none",
					silent: true,
					lineStyle: { color: line.color, ...lineDefaults },
					areaStyle: {
						color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
							{ offset: 0, color: lighterColor(line.color) || line.color },
							{ offset: 0.75, color: transparent },
							{ offset: 1, color: transparent },
						]),
					},
				},
				// the stepped line has its points on the slot boundaries. This invisible line
				// carries tooltip and hover dot on the slot's center
				{
					name: line.label,
					type: "line",
					data: line.data.map((v, i) => [this.center(i), v]),
					...hoverDot(line.color, { opacity: 0 }),
					showSymbol: false,
					lineStyle: { opacity: 0 },
					z: 3,
				},
			];
		},
		// a slot's middle, where its tooltip point sits
		center(i: number): number {
			return (this.times[i] ?? 0) + (this.dt[i] || 0) * 500;
		},
		tooltipFormatter(
			params: { dataIndex: number; seriesName?: string; value?: [number, number] }[]
		): string {
			const arr = Array.isArray(params) ? params : [params];
			const first = arr[0];
			if (!first) return "";
			const rows = arr.map((p) => ({
				name: p.seriesName,
				values: [this.fmtPricePerKWh(p.value?.[1], this.currency)],
			}));
			const start = new Date(this.times[first.dataIndex] ?? 0);
			const end = new Date(start.getTime() + (this.dt[first.dataIndex] || 0) * 1000);
			return tooltipTable(this.fmtSlotTitle(start, end), rows);
		},
	},
});
</script>

<style scoped>
.price-chart {
	height: 178px;
	width: 100%;
}
</style>
