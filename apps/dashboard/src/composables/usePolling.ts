import { computed, onScopeDispose, ref, shallowRef, type ComputedRef } from "vue";
import { describeError } from "../api/client.ts";
import { useApp } from "../app-context.ts";
import type { Fetcher } from "../lib/polling.ts";

export interface Polled<T> {
  data: ComputedRef<T | null>;
  error: ComputedRef<string | null>;
  loading: ComputedRef<boolean>;
  receivedAt: ComputedRef<number | null>;
  stale: ComputedRef<boolean>;
  paused: ComputedRef<boolean>;
  refresh(): Promise<void>;
  restart(): void;
}

export function usePolling<T>(key: string, fetcher: Fetcher<T>): Polled<T> {
  const { pollers, nowMs } = useApp();
  const poller = pollers.acquire<T>(key, fetcher);
  const state = shallowRef(poller.state);
  const unsubscribe = poller.subscribe((next) => (state.value = next));
  onScopeDispose(() => {
    unsubscribe();
    pollers.release(key);
  });

  return {
    data: computed(() => state.value.data),
    error: computed(() => (state.value.error ? describeError(state.value.error) : null)),
    loading: computed(() => state.value.loading),
    receivedAt: computed(() => state.value.lastSuccessAt),
    stale: computed(() => {
      // Re-evaluated each second and on every poll result.
      void nowMs.value;
      void state.value;
      return poller.isStale();
    }),
    paused: computed(() => state.value.paused),
    refresh: () => poller.refresh(),
    restart: () => poller.restart(),
  };
}

export function useAsync<T>(load: () => Promise<T>) {
  const data = shallowRef<T | null>(null);
  const error = ref<string | null>(null);
  const loading = ref(false);
  let sequence = 0;

  async function run(): Promise<void> {
    const current = ++sequence;
    loading.value = true;
    error.value = null;
    try {
      const result = await load();
      if (current === sequence) data.value = result;
    } catch (failure) {
      if (current === sequence) error.value = describeError(failure);
    } finally {
      if (current === sequence) loading.value = false;
    }
  }

  return { data, error, loading, run };
}

export function useAction() {
  const pending = ref(false);
  const error = ref<string | null>(null);

  async function run<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (pending.value) return undefined;
    pending.value = true;
    error.value = null;
    try {
      return await action();
    } catch (failure) {
      error.value = describeError(failure);
      return undefined;
    } finally {
      pending.value = false;
    }
  }

  return { pending, error, run, clear: () => (error.value = null) };
}
