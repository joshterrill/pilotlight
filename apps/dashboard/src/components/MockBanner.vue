<script setup lang="ts">
defineProps<{ mock: boolean }>();
</script>

<template>
  <div
    v-if="mock"
    role="status"
    data-testid="mock-banner"
    class="bg-amber-400 px-4 py-1.5 text-center text-sm font-bold tracking-wide text-amber-950"
  >
    MOCK DATA — local development. Nothing on this page reflects real AWS or GPU state.
  </div>
</template>
