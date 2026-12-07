<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from "vue";

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    confirmLabel: string;
    tone?: "primary" | "danger";
    requireText?: string;
    busy?: boolean;
    error?: string | null;
    confirmDisabled?: boolean;
  }>(),
  { tone: "primary", requireText: undefined, busy: false, error: null, confirmDisabled: false },
);
const emit = defineEmits<{ confirm: []; cancel: [] }>();

const titleId = useId();
const inputId = useId();
const typed = ref("");
const panel = ref<HTMLElement | null>(null);

const canConfirm = computed(
  () => !props.busy && !props.confirmDisabled && (props.requireText === undefined || typed.value === props.requireText),
);

const FOCUSABLE = "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]";

watch(
  () => props.open,
  async (open) => {
    if (!open) return;
    typed.value = "";
    await nextTick();
    panel.value?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  },
  { immediate: true },
);

function trapFocus(event: KeyboardEvent) {
  const items = [...(panel.value?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
  const first = items[0];
  const last = items.at(-1);
  if (!first || !last) return;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function submit() {
  if (canConfirm.value) emit("confirm");
}
</script>

<template>
  <div v-if="open" class="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" @keydown.esc="emit('cancel')">
    <div
      ref="panel"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
      class="card max-h-[90vh] w-full max-w-xl overflow-y-auto shadow-xl"
      @keydown.tab="trapFocus"
    >
      <h2 :id="titleId" class="mb-3 text-lg font-semibold">{{ title }}</h2>
      <div class="space-y-2 text-sm leading-relaxed">
        <slot />
      </div>

      <div v-if="requireText !== undefined" class="mt-4">
        <label :for="inputId" class="label">
          Type <code class="mono font-semibold">{{ requireText }}</code> to confirm
        </label>
        <input
          :id="inputId"
          v-model="typed"
          data-testid="confirm-input"
          class="input mono"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          @keydown.enter="submit"
        />
      </div>

      <p v-if="error" role="alert" data-testid="dialog-error" class="mt-3 rounded-md bg-red-50 p-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
        {{ error }}
      </p>

      <div class="mt-5 flex justify-end gap-2">
        <button type="button" class="btn" data-testid="confirm-cancel" @click="emit('cancel')">Cancel</button>
        <button
          type="button"
          class="btn"
          :class="tone === 'danger' ? 'btn-danger' : 'btn-primary'"
          data-testid="confirm-submit"
          :disabled="!canConfirm"
          @click="submit"
        >
          {{ busy ? "Working…" : confirmLabel }}
        </button>
      </div>
    </div>
  </div>
</template>
