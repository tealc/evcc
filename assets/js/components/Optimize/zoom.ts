import { defineComponent, type PropType } from "vue";
import slotChart from "./slotChart";
import colors, { setAlpha } from "@/colors";

// a span of the plan in epoch ms, the visible window shared by the charging plan and SoC charts
export interface ZoomRange {
  start: number;
  end: number;
}

// echarts rounds while zooming, a minute is noise
const EPSILON_MS = 60 * 1000;

// the plan's whole time span
export function horizonOf(timestamp: string, dt: number[]): ZoomRange {
  const start = new Date(timestamp).getTime();
  return { start, end: start + dt.reduce((sum, s) => sum + s, 0) * 1000 };
}

// a window stays at its clock time when the horizon moves with a new plan, cut to what is
// left of it; the whole horizon when nothing is
export function clampRange(range: ZoomRange | null, horizon: ZoomRange): ZoomRange {
  if (!range) return horizon;
  const start = Math.max(range.start, horizon.start);
  const end = Math.min(range.end, horizon.end);
  return start < end ? { start, end } : horizon;
}

const PRESET_HOURS = [12, 24];

// the narrowest window: the handles stop there instead of closing up or crossing
const MIN_SPAN_MS = 2 * 3600 * 1000;

// the quick ranges from the plan start: short presets that fit into the horizon, then all of it
export function presetRanges(horizon: ZoomRange): { hours: number; range: ZoomRange }[] {
  const totalHours = (horizon.end - horizon.start) / 3600000;
  const short = PRESET_HOURS.filter((h) => h < totalHours - 1).map((hours) => ({
    hours,
    range: { start: horizon.start, end: horizon.start + hours * 3600000 },
  }));
  return [...short, { hours: Math.round(totalHours), range: horizon }];
}

export function isZoomed(range: ZoomRange, horizon: ZoomRange): boolean {
  return range.start > horizon.start + EPSILON_MS || range.end < horizon.end - EPSILON_MS;
}

// the range a `dataZoom` event reports (as percent of the horizon), null when it is the one
// we already show
export function rangeFromEvent(
  event: { start?: number; end?: number; batch?: { start?: number; end?: number }[] },
  horizon: ZoomRange,
  current: ZoomRange
): ZoomRange | null {
  const { start, end } = event.batch?.[0] ?? event;
  if (start === undefined || end === undefined) return null;
  const span = horizon.end - horizon.start;
  const range = {
    start: horizon.start + (start / 100) * span,
    end: horizon.start + (end / 100) * span,
  };
  if (
    Math.abs(range.start - current.start) < EPSILON_MS &&
    Math.abs(range.end - current.end) < EPSILON_MS
  ) {
    return null;
  }
  return range;
}

// x axis label step in hours: denser the further zoomed in
export function labelStepHours(range: ZoomRange, fullStep: number): number {
  const visibleHours = (range.end - range.start) / 3600000;
  if (visibleHours <= 8) return 1;
  if (visibleHours <= 16) return Math.min(2, fullStep);
  // several days on a narrow screen: thin out so the labels do not run into each other
  if (visibleHours > 72) return Math.max(fullStep, 12);
  if (visibleHours > 36) return Math.max(fullStep, 6);
  return fullStep;
}

// dataZoom window of a range, in percent of the horizon. With start/endValue the day divider
// axis ticks hourly instead of daily
function windowOf(range: ZoomRange, horizon: ZoomRange) {
  const span = horizon.end - horizon.start;
  return {
    start: ((range.start - horizon.start) / span) * 100,
    end: ((range.end - horizon.start) / span) * 100,
  };
}

// slider geometry, ChargeChart also needs it for the touch pass-through zone
export const SLIDER_HEIGHT = 44;
export const SLIDER_BOTTOM = 10;
// touch tolerance above the slider, in px
const SLIDER_SLOP = 12;

// the touch tooltip gate keeps raw touches from the chart, except for gestures that start on the
// slider (chart height and the touch's y relative to the chart)
export function isOnSlider(chartHeight: number, y: number): boolean {
  return y >= chartHeight - SLIDER_BOTTOM - SLIDER_HEIGHT - SLIDER_SLOP;
}

// mouse: ctrl + wheel (also a trackpad pinch) zooms, shift + wheel and dragging pan, the plain
// wheel keeps scrolling the page. Touch only reaches the slider, see isOnSlider.
export function insideZoom(
  range: ZoomRange,
  horizon: ZoomRange,
  xAxisIndex: number[],
  filterMode = "none"
) {
  return {
    type: "inside",
    xAxisIndex,
    ...windowOf(range, horizon),
    filterMode,
    minValueSpan: MIN_SPAN_MS,
    zoomOnMouseWheel: "ctrl",
    moveOnMouseWheel: "shift",
    moveOnMouseMove: true,
  };
}

// scrollbar below the plot: tall enough for a thumb, a shadow of the data shows what is
// outside the window, round handles mark its edges
export function sliderZoom(
  range: ZoomRange,
  horizon: ZoomRange,
  xAxisIndex: number[],
  filterMode = "none"
) {
  const accent = colors.self || "";
  return {
    type: "slider",
    xAxisIndex,
    ...windowOf(range, horizon),
    filterMode,
    minValueSpan: MIN_SPAN_MS,
    height: SLIDER_HEIGHT,
    bottom: SLIDER_BOTTOM,
    left: 14,
    right: 50,
    showDetail: false,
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
    handleIcon: "path://M512,512m-512,0a512,512,0,1,0,1024,0a512,512,0,1,0,-1024,0",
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
    emphasis: { handleStyle: { borderColor: colors.text || "" } },
  };
}

// keeps the charts' zoom in the `range` model: user zooms are reported as `update:range`,
// the shared range is applied by the chart's own `dataZoom` options. Builds on slotChart, which
// shares the hovered position between the stacked charts
export default defineComponent({
  mixins: [slotChart],
  props: {
    // without them the chart shows the whole plan, like a chart on its own (stories)
    range: { type: Object as PropType<ZoomRange | null>, default: null },
    horizon: { type: Object as PropType<ZoomRange | null>, default: null },
  },
  emits: ["update:range"],
  computed: {
    // the plan's whole time span
    bounds(): ZoomRange {
      return this.horizon ?? horizonOf(this.timestamp, this.evopt.req.time_series.dt);
    },
    // the visible window
    view(): ZoomRange {
      return this.range ?? this.bounds;
    },
  },
  data() {
    // a finger or mouse button is down on the chart, option updates wait for its release
    return { gesture: false, pendingApply: false };
  },
  mounted() {
    window.addEventListener("pointerdown", this.onPointerDown, true);
    window.addEventListener("pointerup", this.onPointerEnd, true);
    window.addEventListener("pointercancel", this.onPointerEnd, true);
  },
  beforeUnmount() {
    window.removeEventListener("pointerdown", this.onPointerDown, true);
    window.removeEventListener("pointerup", this.onPointerEnd, true);
    window.removeEventListener("pointercancel", this.onPointerEnd, true);
  },
  methods: {
    // Writing the dragged range back as an option rebuilds the slider mid-gesture. A mouse
    // survives that, a touch drag stops after a few millimeters.
    applyChartOption() {
      if (this.gesture) {
        this.pendingApply = true;
        return;
      }
      this.chart?.setOption(
        (this as unknown as { chartOption: Record<string, unknown> }).chartOption
      );
    },
    onPointerDown(e: PointerEvent) {
      const el = this.chart?.getDom();
      this.gesture = !!el && e.target instanceof Node && el.contains(e.target);
    },
    onPointerEnd() {
      if (!this.gesture) return;
      this.gesture = false;
      // pointerup is captured before the chart handles the release, rebuilding the slider now
      // would cut its drag end short
      setTimeout(() => {
        if (!this.pendingApply) return;
        this.pendingApply = false;
        this.applyChartOption();
      });
    },
    onChartInit() {
      slotChart.methods?.onChartInit?.call(this);
      const chart = this.chart;
      if (!chart) return;
      chart.on("dataZoom", (event) => {
        const range = rangeFromEvent(
          event as Parameters<typeof rangeFromEvent>[0],
          this.bounds,
          this.view
        );
        if (range) this.$emit("update:range", range);
      });
      chart.getZr().on("dblclick", () => this.$emit("update:range", this.bounds));
    },
  },
});
