<template>
	<div class="range-chips" role="group" aria-label="Time range">
		<button
			v-for="chip in chips"
			:key="chip.hours"
			type="button"
			class="btn btn-sm rounded-pill range-chip"
			:class="chip.active ? 'btn-primary' : 'btn-outline-secondary'"
			:aria-pressed="chip.active"
			@click="$emit('update:range', chip.range)"
		>
			{{ chip.hours }} h
		</button>
	</div>
</template>

<script lang="ts">
import { defineComponent, type PropType } from "vue";
import { presetRanges, type ZoomRange } from "./zoom";

export default defineComponent({
	name: "RangeChips",
	props: {
		range: { type: Object as PropType<ZoomRange>, required: true },
		horizon: { type: Object as PropType<ZoomRange>, required: true },
	},
	emits: ["update:range"],
	computed: {
		chips(): { hours: number; range: ZoomRange; active: boolean }[] {
			return presetRanges(this.horizon).map((preset) => ({
				...preset,
				active:
					Math.abs(preset.range.end - this.range.end) < 60000 &&
					Math.abs(preset.range.start - this.range.start) < 60000,
			}));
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
</style>
