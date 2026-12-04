<template>
	<div>
		<div ref="chartEl" class="charge-chart my-3"></div>
		<LegendList :legends="legends" :device-colors="deviceColors" />
	</div>
</template>

<script lang="ts">
import { defineComponent, type PropType } from "vue";
import {
	axisNameStyle,
	FONT_FAMILY,
	forecastXAxes,
	forecastYAxis,
	lineCasing,
	tooltipStyle,
	tooltipTable,
	type TooltipRow,
	lineDefaults,
	markPointLabel,
} from "../Forecast/echarts";
import type { EvoptData } from "./TimeSeriesDataTable.vue";
import type { Absence, BatteryDetail, DemandDetail, DeviceColors } from "@/types/evcc";
import { absenceCommentAt } from "../ChargingPlans/absences";
import formatter, { POWER_UNIT } from "@/mixins/formatter";
import colors, { setAlpha } from "@/colors";
import { is12hFormat } from "@/units";
import escapeHtml from "@/utils/escapeHtml";
import { energyAxisScale, type EnergyAxisScale } from "@/utils/energyAxis";
import LegendList from "../Sessions/LegendList.vue";
import type { Legend } from "../Sessions/types";
import {
	slotTimes,
	slotParents,
	splitSlots,
	whToKW,
	loadpointTitle,
	demandTitle,
	dayDividers,
	transientHoverDot,
	awayPattern,
	awayRanges,
	awaySlots,
	type AwayRange,
} from "./chart";
import zoomChart, { insideZoom, isOnSlider, labelStepHours, sliderZoom } from "./zoom";

const GRID_LABEL = "Grid Power";
const GRID_ID = "grid-power";
// below this the grid line counts as idle and is drawn gray
const GRID_IDLE_KW = 0.05;
const SOLAR_LABEL = "Solar Forecast";

// away bands of one vehicle
interface AwayEntry {
	label: string;
	title: string;
	color: string;
	ranges: AwayRange[];
	// per chart slot
	slots: boolean[];
	// Wh per chart slot
	energy: number[];
	name: string;
	id?: string;
}

interface MarkPoint {
	coord: [number, number];
	value: string;
	label?: { position: "top" | "bottom"; offset: [number, number]; backgroundColor?: string };
}

// share of the window at each end where labels slide inwards, and the shift at the very edge in px
const EDGE_SHARE = 0.12;
const EDGE_SHIFT = 44;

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
	mixins: [formatter, zoomChart],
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
		// absences per vehicle name, only used for the comment in the tooltip
		absences: { type: Object as PropType<Record<string, Absence[]>>, default: () => ({}) },
	},
	computed: {
		consumptionLabel(): string {
			return this.$t("energy.group.consumer");
		},
		importColor(): string {
			return colors.gridImport || "";
		},
		exportColor(): string {
			return colors.gridExport || "";
		},
		idleColor(): string {
			return setAlpha(colors.muted, "73") || "";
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
		// vehicles with unavailable slots, from cAvail/eAway of the battery details
		awayEntries(): AwayEntry[] {
			const dt = this.evopt.req.time_series.dt;
			const slots = slotTimes(this.timestamp, dt);
			return this.batteryDetails.flatMap((detail, index) => {
				const ranges = awayRanges(detail.cAvail, slots, dt);
				if (!ranges.length) return [];
				const title = detail.title || detail.name;
				return [
					{
						label: this.$t("optimize.awayLegend", { vehicle: title }),
						title,
						color: this.batteryColors[index] || colors.muted || "",
						ranges,
						slots: awaySlots(detail.cAvail, dt),
						energy: this.split(detail.eAway || []),
						name: detail.name,
						id: detail.type === "vehicle" ? loadpointTitle(detail) : undefined,
					},
				];
			});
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
		// a slot's bar and points sit at its middle, the axis is time like the SoC charts'
		centers(): number[] {
			return this.times.map((t, i) => t + (this.dt[i] || 0) * 500);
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
		// series values are kW, the shared scale works in W
		axisScale(): EnergyAxisScale {
			const peak = Math.max(
				0,
				...this.chartSeries.flatMap((s) =>
					(s["data"] as [number, number][]).map(([, v]) => Math.abs(v))
				)
			);
			return energyAxisScale(peak * 1000);
		},
		// value labels at the peaks inside the visible window
		solarMarkPoints(): MarkPoint[] {
			const solar = this.atSlots(this.split(this.evopt.req.time_series.ft).map(this.toKW));
			return this.peak(solar, "max");
		},
		gridMarkPoints(): MarkPoint[] {
			const grid = this.atSlots(this.gridPower);
			// import peak above the line, export peak below it
			return [
				...this.peak(grid, "max", this.importColor),
				...this.peak(grid, "min", this.exportColor),
			];
		},
		// dot and line colors follow the side of zero, the emphasis must not set a line color
		gridHoverDot(): Record<string, unknown> {
			const color = ({ value }: { value: [number, number] }) =>
				value[1] > 0 ? this.importColor : this.exportColor;
			return {
				...transientHoverDot(this.importColor),
				emphasis: {
					disabled: false,
					scale: false,
					lineStyle: { ...lineDefaults },
					itemStyle: { color, borderColor: color, borderWidth: 2, opacity: 1 },
				},
			};
		},
		// import above zero, export below it. Finite piece bounds are needed, echarts builds no
		// gradient from open ones. The series sets no line color, that would win over the map
		gridVisualMap(): Record<string, unknown> {
			const bound = 2 * Math.max(0, ...this.gridPower.map(Math.abs)) + 1;
			return {
				show: false,
				type: "piecewise",
				dimension: 1,
				seriesId: [GRID_ID],
				pieces: [
					{ gt: GRID_IDLE_KW, lte: bound, color: this.importColor },
					// idle: a dimmed gray line stays as the zero baseline
					{ gt: -GRID_IDLE_KW, lte: GRID_IDLE_KW, color: this.idleColor },
					{ gte: -bound, lte: -GRID_IDLE_KW, color: this.exportColor },
				],
			};
		},
		chartSeries(): Record<string, unknown>[] {
			const grid = {
				id: GRID_ID,
				name: GRID_LABEL,
				type: "line",
				z: 4,
				data: this.atSlots(this.gridPower),
				smooth: 0.2,
				...this.gridHoverDot,
				lineStyle: { ...lineDefaults },
				markPoint: markPointLabel(this.importColor, this.gridMarkPoints),
			};
			const solar = {
				name: SOLAR_LABEL,
				type: "line",
				z: 4,
				data: this.atSlots(this.split(this.evopt.req.time_series.ft).map(this.toKW)),
				smooth: 0.2,
				...transientHoverDot(colors.forecast || ""),
				lineStyle: { color: colors.forecast || "", ...lineDefaults },
				markPoint: markPointLabel(colors.forecast || "", this.solarMarkPoints),
			};
			// shaded bands behind the bars, on the time axis so they follow the zoom
			const away = this.awayEntries.map((e) => ({
				name: e.label,
				type: "line",
				data: [] as number[],
				silent: true,
				z: 1,
				markArea: {
					silent: true,
					itemStyle: { color: awayPattern(e.color) },
					data: e.ranges.map((r) => [{ xAxis: r.start }, { xAxis: r.end }]),
				},
			}));
			const series: Record<string, unknown>[] = [
				...away,
				dayDividers(this.horizon.start, this.horizon.end),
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
					data: this.atSlots(e.data),
					itemStyle: { color: e.color },
					emphasis: { disabled: true },
				})),
			];
			return series;
		},
		xAxes(): Record<string, unknown>[] {
			const [hourAxis] = forecastXAxes(
				this.horizon.start,
				this.horizon.end,
				this.hourShort,
				this.weekdayShort,
				labelStepHours(this.range, is12hFormat() ? 6 : 4)
			);
			// no extra room for the edge bars, unzoomed the axis must match the SoC charts
			return [{ ...hourAxis, containShape: false }];
		},
		chartOption(): Record<string, unknown> {
			return {
				animation: false,
				textStyle: { fontFamily: FONT_FAMILY },
				grid: {
					top: 28,
					right: 36,
					bottom: 92,
					left: 0,
					borderWidth: 0,
				},
				// filtering rescales the kW axis to the window
				dataZoom: [
					insideZoom(this.range, this.horizon, [0], "filter"),
					sliderZoom(this.range, this.horizon, [0], "filter"),
				],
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
				visualMap: this.gridVisualMap,
				series: this.chartSeries,
			};
		},
		legends(): Legend[] {
			const legends: Legend[] = [
				{ label: "Grid Import", color: this.importColor, value: "", type: "line" },
				{ label: "Grid Export", color: this.exportColor, value: "", type: "line" },
				{ label: SOLAR_LABEL, color: colors.forecast || "", value: "", type: "line" },
				...this.stackEntries.map((e) => ({
					label: e.label,
					color: e.color,
					value: "",
					type: "area" as const,
					id: e.id,
				})),
				...this.awayEntries.map((e) => ({
					label: e.label,
					color: e.color,
					value: "",
					type: "hatched" as const,
				})),
			];
			return legends;
		},
	},
	methods: {
		isTouchPassThrough(_x: number, y: number): boolean {
			return isOnSlider(this.chart?.getHeight() ?? 0, y);
		},
		// label for the highest or lowest point in the window, none for a flat or one-sided series
		peak(
			points: [number, number][],
			kind: "max" | "min",
			backgroundColor?: string
		): MarkPoint[] {
			const visible = points.filter(([t]) => t >= this.range.start && t <= this.range.end);
			if (!visible.length) return [];
			const values = visible.map(([, v]) => v);
			const value = kind === "max" ? Math.max(...values) : Math.min(...values);
			if (kind === "max" ? value <= 0 : value >= 0) return [];
			const point = visible[values.indexOf(value)]!;
			return [
				{
					coord: point,
					value: this.formatValue(Math.abs(value)),
					label: {
						position: kind === "max" ? "top" : "bottom",
						offset: [this.edgeShift(point[0]), -2],
						backgroundColor,
					},
				},
			];
		},
		// pushes a label inwards near the window edges so it is not clipped by the plot
		edgeShift(time: number): number {
			const span = this.range.end - this.range.start;
			if (span <= 0) return 0;
			const share = (time - this.range.start) / span;
			if (share < EDGE_SHARE) return EDGE_SHIFT * (1 - share / EDGE_SHARE);
			if (share > 1 - EDGE_SHARE) return -EDGE_SHIFT * (1 - (1 - share) / EDGE_SHARE);
			return 0;
		},
		atSlots(values: number[]): [number, number][] {
			return values.map((v, i) => [this.centers[i] ?? 0, v]);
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
			params: { dataIndex: number; seriesName?: string; value?: [number, number] }[]
		): string {
			const arr = Array.isArray(params) ? params : [params];
			if (!arr.length) return "";
			const start = new Date(this.times[arr[0]!.dataIndex] ?? 0);
			const end = new Date(start.getTime() + (this.dt[arr[0]!.dataIndex] || 0) * 1000);
			const head = this.fmtSlotTitle(start, end);
			const rows: TooltipRow[] = arr
				.filter((p) => p.value?.[1] != null && !Number.isNaN(p.value[1]))
				.filter((p) => !p.seriesName?.endsWith("-casing"))
				.map((p) => {
					const value = p.value![1];
					if (p.seriesName === GRID_LABEL) {
						const name = value > 0 ? "Grid Import" : value < 0 ? "Grid Export" : "Grid";
						return { name, values: [this.formatValue(Math.abs(value))] };
					}
					return { name: p.seriesName, values: [this.formatValue(value)] };
				});
			const index = arr[0]!.dataIndex;
			this.awayEntries
				.filter((e) => e.slots[index])
				.forEach((e) => {
					const wh = e.energy[index] || 0;
					const away = this.$t("optimize.away");
					const comment = absenceCommentAt(
						this.absences[e.name] || [],
						this.times[index]!
					);
					rows.push({
						name: e.title,
						values: [wh > 0 ? `${away} · ${this.fmtWh(wh, POWER_UNIT.AUTO)}` : away],
					});
					if (comment) rows.push({ name: "", values: [`<i>${escapeHtml(comment)}</i>`] });
				});
			return tooltipTable(head, rows);
		},
	},
});
</script>

<style scoped>
.charge-chart {
	height: 300px;
	width: 100%;
}
</style>
