<script setup lang="ts">
withDefaults(
  defineProps<{
    hasData: boolean;
    loading?: boolean;
    error?: string | null;
    empty?: boolean;
    emptyText?: string;
  }>(),
  { loading: false, error: null, empty: false, emptyText: "Nothing to show yet." },
);
defineEmits<{ retry: [] }>();
</script>

<template>
  <div>
    <div v-if="!hasData && error" role="alert" class="card border-red-300 text-sm text-red-800 dark:border-red-900 dark:text-red-200">
      <p class="font-semibold">Could not load this data.</p>
      <p class="mt-1">{{ error }}</p>
      <button type="button" class="btn mt-3" @click="$emit('retry')">Try again</button>
    </div>
    <p v-else-if="!hasData" class="muted card text-sm" aria-live="polite">{{ loading ? "Loading…" : emptyText }}</p>
    <template v-else>
      <p v-if="error" role="status" class="mb-3 rounded-md border border-amber-500/40 bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200">
        Showing the last data received. The latest update failed: {{ error }}
      </p>
      <p v-if="empty" class="muted card text-sm">{{ emptyText }}</p>
      <slot v-else />
    </template>
  </div>
</template>
