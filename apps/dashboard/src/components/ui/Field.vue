<script setup lang="ts">
/** A long label wraps; the value keeps its width so it is never squeezed to one character per line. */
defineProps<{ label: string; hint?: string }>();
</script>

<template>
  <div class="flex items-baseline justify-between gap-4 py-1">
    <dt class="muted min-w-0 text-sm">
      {{ label }}
      <span v-if="hint" class="block text-xs opacity-80">{{ hint }}</span>
    </dt>
    <dd class="max-w-[65%] shrink-0 text-right text-sm font-medium break-words"><slot /></dd>
  </div>
</template>
