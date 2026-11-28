<template>
	<div>
		<div class="range-chips px-4 pt-3" role="group" aria-label="Time range">
			<button
				v-for="chip in rangeChips"
				:key="chip.hours"
				type="button"
				class="btn btn-sm rounded-pill range-chip"
				:class="chip.active ? 'btn-primary' : 'btn-outline-secondary'"
				:aria-pressed="chip.active"
				@click="zoomTo(chip.slots)"
			>
				{{ chip.hours }} h
			</button>
		</div>
		<div ref="chartEl" class="charge-chart my-3"></div>
		<LegendList :legends="legends" :device-colors="deviceColors" />
	</div>
</template>

<script lang="ts">
import { defineComponent, type PropType } from "vue";
import {
	axisNameStyle,
	boundaryAxis,
	FONT_FAMILY,
	forecastYAxis,
	lineCasing,
	tooltipStyle,
	tooltipTable,
	type TooltipRow,
	lineDefaults,
	markPointLabel,
} from "../Forecast/echarts";
import type { EvoptData } from "./TimeSeriesDataTable.vue";
import type { BatteryDetail, DemandDetail, DeviceColors } from "@/types/evcc";
import formatter, { POWER_UNIT } from "@/mixins/formatter";
import echartsChart from "@/mixins/echartsChart";
import colors, { setAlpha } from "@/colors";
import { energyAxisScale, type EnergyAxisScale } from "@/utils/energyAxis";
import LegendList from "../Sessions/LegendList.vue";
import type { Legend } from "../Sessions/types";
import {
	slotTimes,
	slotXAxis,
	slotParents,
	splitSlots,
	dayBoundarySeries,
	formatSlotRange,
	whToKW,
	loadpointTitle,
	demandTitle,
	transientHoverDot,
} from "./chart";

const GRID_LABEL = "Grid Power";
const SOLAR_LABEL = "Solar Forecast";
const SLOTS_PER_HOUR = 4;
const RANGE_HOURS = [12, 24, 48];
const MIN_SLOTS = 8;
const SLIDER_HEIGHT = 44;
const SLIDER_BOTTOM = 10;
const SLIDER_SLOP = 12;
const HANDLE_ICON = "path://M512,512m-512,0a512,512,0,1,0,1024,0a512,512,0,1,0,-1024,0";

interface MarkPoint {
	coord: [number, number];
	value: string;
	label?: { position: "top" | "bottom" };
}

// one stacked bar series, data in kW
interface StackEntry {
	label: string;
	color: string;
	data: number[];
	id?: string;
}

export default defineComponent({
	name: "ChargeChart",
	components: { LegendList },
	mixins: [formatter, echartsChart],
	props: {
		evopt: {
			type: Object as PropType<EvoptData>,
			required: true,
		},
		batteryDetails: {
			type: Array as PropType<BatteryDetail[]>,
			required: true,
		},
		demandDetails: {
			type: Array as PropType<DemandDetail[]>,
			default: () => [],
		},
		demandColors: {
			type: Array as PropType<string[]>,
			default: () => [],
		},
		timestamp: {
			type: String,
			default: "",
		},
		batteryColors: {
			type: Array as PropType<string[]>,
			default: () => [],
		},
		deviceColors: { type: Object as PropType<DeviceColors>, default: () => ({}) },
	},
	data() {
		return { zoomSpan: 0, zoomStart: 0 };
	},
	computed: {
		rangeChips(): { hours: number; slots: number; active: boolean }[] {
			const total = this.times.length;
			const slots = RANGE_HOURS.map((h) => h * SLOTS_PER_HOUR).filter((n) => n < total);
			return [...slots, total].map((n) => ({
				hours: Math.round(n / SLOTS_PER_HOUR),
				slots: n,
				active: this.zoomStart === 0 && (this.zoomSpan || total) === n,
			}));
		},
		consumptionLabel(): string {
			return this.$t("energy.group.consumer");
		},
		consumptionColor(): string {
			return colors.muted || "";
		},
		// stack order from the zero line: fixed loads first (consumption, unmodelled, heating),
		// flexible ones outer (charging loadpoints, home batteries)
		stackEntries(): StackEntry[] {
			// the summed gt when there is no breakdown
			const details: DemandDetail[] = this.demandDetails.length
				? this.demandDetails
				: [{ type: "home", values: this.evopt.req.time_series.gt }];
			return [
				...details.map((d, i) => ({
					label: demandTitle(d, this.consumptionLabel),
					color: this.demandColors[i] || this.consumptionColor,
					data: this.split(d.values).map(this.toKW),
					id: d.title ? loadpointTitle(d) : undefined,
				})),
				...this.batteryEntries("vehicle"),
				...this.batteryEntries("battery"),
			];
		},
		// request slots beyond 48h may be clock hours, the chart shows them as quarters
		parents(): number[] {
			return slotParents(this.evopt.req.time_series.dt);
		},
		dt(): number[] {
			return this.split(this.evopt.req.time_series.dt);
		},
		times(): number[] {
			return slotTimes(this.timestamp, this.dt);
		},
		gridPower(): number[] {
			const gridImport = this.split(this.evopt.res.grid_import || []);
			const gridExport = this.split(this.evopt.res.grid_export || []);
			return gridImport.map((imp, i) => {
				const importKW = this.toKW(imp, i);
				const exportKW = this.toKW(gridExport[i] || 0, i);
				return importKW > 0 ? importKW : -exportKW;
			});
		},
		solarMarkPoints(): MarkPoint[] {
			const solar = this.split(this.evopt.req.time_series.ft).map(this.toKW);
			return [this.extreme(solar, "max")].flatMap((p) => (p ? [p] : []));
		},
		gridMarkPoints(): MarkPoint[] {
			// import peak above the line, export peak below it
			const peaks = [
				this.extreme(this.gridPower, "max"),
				this.extreme(this.gridPower, "min"),
			];
			return peaks.flatMap((p) => (p ? [p] : []));
		},
		// series values are kW, the shared scale works in W
		axisScale(): EnergyAxisScale {
			const peak = Math.max(
				0,
				...this.chartSeries.flatMap((s) => (s["data"] as number[]).map(Math.abs))
			);
			return energyAxisScale(peak * 1000);
		},
		chartSeries(): Record<string, unknown>[] {
			const grid = {
				name: GRID_LABEL,
				type: "line",
				z: 4,
				data: this.gridPower,
				smooth: 0.2,
				...transientHoverDot(colors.grid || ""),
				lineStyle: { color: colors.grid || "", ...lineDefaults },
				markPoint: markPointLabel(colors.grid || "", this.gridMarkPoints),
			};
			const solar = {
				name: SOLAR_LABEL,
				type: "line",
				z: 4,
				data: this.split(this.evopt.req.time_series.ft).map(this.toKW),
				smooth: 0.2,
				...transientHoverDot(colors.forecast || ""),
				lineStyle: { color: colors.forecast || "", ...lineDefaults },
				markPoint: markPointLabel(colors.forecast || "", this.solarMarkPoints),
			};
			const series: Record<string, unknown>[] = [
				dayBoundarySeries(this.times),
				lineCasing(grid, 3),
				grid,
				lineCasing(solar, 3),
				solar,
				...this.stackEntries.map((e) => ({
					name: e.label,
					type: "bar",
					stack: "charge",
					// one path per series instead of an svg element per slot. Stacking works in
					// large mode despite the outdated TODO in echarts' barGrid layout
					large: true,
					largeThreshold: 0,
					data: e.data,
					itemStyle: { color: e.color },
					emphasis: { disabled: true },
				})),
			];
			return series;
		},
		chartOption(): Record<string, unknown> {
			return {
				animation: false,
				textStyle: { fontFamily: FONT_FAMILY },
				grid: { top: 28, right: 36, bottom: 92, left: 0, borderWidth: 0 },
				dataZoom: this.dataZoom,
				tooltip: {
					trigger: "axis",
					axisPointer: {
						type: "line",
						lineStyle: { color: colors.muted || "", opacity: 0.4 },
					},
					...tooltipStyle(colors.text || ""),
					formatter: this.tooltipFormatter,
				},
				xAxis: [slotXAxis(this.times, this.weekdayShort), boundaryAxis(this.times.length)],
				yAxis: forecastYAxis({
					min: undefined,
					position: "right",
					// the day boundary value axis contains 0, keep the axis on the right
					axisLine: { show: false, onZero: false },
					splitNumber: 5,
					name: this.axisScale.unit,
					...axisNameStyle(),
					axisLabel: {
						color: colors.muted || "",
						formatter: (v: number) =>
							this.fmtW(v * 1000, this.axisScale.unit, false, this.axisScale.digits),
					},
				}),
				series: this.chartSeries,
			};
		},
		dataZoom(): Record<string, unknown>[] {
			const accent = colors.self || "";
			return [
				{
					type: "inside",
					xAxisIndex: 0,
					zoomOnMouseWheel: "shift",
					moveOnMouseWheel: false,
					minValueSpan: MIN_SLOTS,
				},
				{
					type: "slider",
					xAxisIndex: 0,
					height: SLIDER_HEIGHT,
					bottom: SLIDER_BOTTOM,
					left: 14,
					right: 50,
					minValueSpan: MIN_SLOTS,
					brushSelect: false,
					borderColor: colors.border || "",
					backgroundColor: "transparent",
					fillerColor: setAlpha(accent, "24"),
					dataBackground: {
						lineStyle: { color: colors.muted || "", opacity: 0.5 },
						areaStyle: { color: colors.muted || "", opacity: 0.18 },
					},
					selectedDataBackground: {
						lineStyle: { color: accent },
						areaStyle: { color: accent, opacity: 0.35 },
					},
					handleIcon: HANDLE_ICON,
					handleSize: 28,
					handleStyle: {
						color: colors.background || "#fff",
						borderColor: accent,
						borderWidth: 2,
						shadowBlur: 4,
						shadowColor: "rgba(0,0,0,0.25)",
					},
					moveHandleSize: 8,
					moveHandleStyle: { color: accent, opacity: 0.4 },
					textStyle: { color: colors.muted || "" },
					labelFormatter: (_: number, value: string) => this.fmtSliderLabel(value),
				},
			];
		},
		legends(): Legend[] {
			const legends: Legend[] = [
				{ label: GRID_LABEL, color: colors.grid || "", value: "", type: "line" },
				{ label: SOLAR_LABEL, color: colors.forecast || "", value: "", type: "line" },
				...this.stackEntries.map((e) => ({
					label: e.label,
					color: e.color,
					value: "",
					type: "area" as const,
					id: e.id,
				})),
			];
			return legends;
		},
	},
	methods: {
		// label for the highest or lowest slot, nothing for a flat or one-sided series
		extreme(values: number[], kind: "max" | "min"): MarkPoint | null {
			if (!values.length) return null;
			const value = kind === "max" ? Math.max(...values) : Math.min(...values);
			if (kind === "max" ? value <= 0 : value >= 0) return null;
			const index = values.indexOf(value);
			return {
				coord: [index, value],
				value: this.formatValue(Math.abs(value)),
				label: kind === "max" ? { position: "top" } : { position: "bottom" },
			};
		},
		isTouchPassThrough(_x: number, y: number): boolean {
			const height = this.chart?.getHeight() ?? 0;
			return y >= height - SLIDER_BOTTOM - SLIDER_HEIGHT - SLIDER_SLOP;
		},
		onChartInit() {
			this.chart?.on("datazoom", this.syncZoom);
		},
		syncZoom() {
			const zoom = (
				this.chart?.getOption()["dataZoom"] as
					| { startValue: number; endValue: number }[]
					| undefined
			)?.[0];
			if (!zoom) return;
			this.zoomStart = Math.round(zoom.startValue);
			this.zoomSpan = Math.round(zoom.endValue) - this.zoomStart + 1;
		},
		zoomTo(slots: number) {
			this.chart?.dispatchAction({ type: "dataZoom", startValue: 0, endValue: slots - 1 });
		},
		fmtSliderLabel(value: string): string {
			const d = new Date(Number(value));
			return `${this.weekdayShort(d)} ${this.fmtHourMinute(d)}`;
		},
		split(values: number[]): number[] {
			return splitSlots(values, this.parents);
		},
		toKW(wh: number, index: number): number {
			return whToKW(wh, this.dt[index] || 0);
		},
		formatValue(value: number): string {
			return this.fmtW(value * 1000, POWER_UNIT.AUTO);
		},
		batteryEntries(type: BatteryDetail["type"]): StackEntry[] {
			return this.batteryDetails.flatMap((detail, index) => {
				const battery = this.evopt.res.batteries[index];
				if (detail.type !== type || !battery) return [];
				// charging positive, discharging negative; one of both is always zero
				const discharging = this.split(battery.discharging_power);
				const data = this.split(battery.charging_power).map((charging, i) => {
					const chargingKW = this.toKW(charging, i);
					const dischargingKW = this.toKW(discharging[i] || 0, i);
					return chargingKW > 0 ? chargingKW : -dischargingKW;
				});
				return [
					{
						label: detail.title || detail.name,
						color: this.batteryColors[index] || "",
						data,
						id: type === "vehicle" ? loadpointTitle(detail) : undefined,
					},
				];
			});
		},
		tooltipFormatter(
			params: { dataIndex: number; seriesName?: string; value?: number }[]
		): string {
			const arr = Array.isArray(params) ? params : [params];
			if (!arr.length) return "";
			const head = formatSlotRange(this.times, this.dt, arr[0]!.dataIndex);
			const rows: TooltipRow[] = arr
				.filter((p) => p.value != null && !Number.isNaN(p.value))
				.filter((p) => !p.seriesName?.endsWith("-casing"))
				.map((p) => {
					const value = p.value as number;
					if (p.seriesName === GRID_LABEL) {
						const name = value > 0 ? "Grid Import" : value < 0 ? "Grid Export" : "Grid";
						return { name, values: [this.formatValue(Math.abs(value))] };
					}
					return { name: p.seriesName, values: [this.formatValue(value)] };
				});
			return tooltipTable(head, rows);
		},
	},
});
</script>

<style scoped>
.range-chips {
	display: flex;
	flex-wrap: wrap;
	gap: 0.5rem;
}
.range-chip {
	min-height: 44px;
	min-width: 44px;
	padding-inline: 1rem;
}
.charge-chart {
	height: 380px;
	width: 100%;
}
</style>
