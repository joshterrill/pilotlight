<script setup lang="ts">
import type { CostsResponse } from "@lab/contracts";
import { useApp } from "../../app-context.ts";
import { fmtDuration, fmtPercent, fmtUsd } from "../../lib/format.ts";
import Field from "../ui/Field.vue";

defineProps<{ costs: CostsResponse }>();
const ctx = useApp();

const BUDGET_TEXT: Record<CostsResponse["budget"]["state"], string> = {
  unset: "No hard GPU budget is set",
  ok: "Within budget",
  soft_alert: "Soft alert threshold reached",
  hard_limit: "Hard limit reached — new GPU starts and jobs are denied",
};
</script>

<template>
  <section class="card" aria-labelledby="costs-title">
    <h2 id="costs-title" class="card-title">Costs · estimates</h2>

    <p
      v-if="!costs.rates"
      class="mb-3 rounded-md border border-amber-500/40 bg-amber-50 p-2 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200"
      data-testid="rates-missing"
    >
      No dollar estimates: {{ costs.rates_missing_reason ?? "no rate file is configured" }}. Running time is still tracked below.
    </p>

    <dl>
      <Field label="GPU session (running now)">
        {{ fmtDuration(costs.gpu.session_elapsed_seconds) }} · est. {{ fmtUsd(costs.gpu.session_estimate_usd) }}
      </Field>
      <Field label="GPU today">{{ fmtDuration(costs.gpu.today_seconds) }} · est. {{ fmtUsd(costs.gpu.today_estimate_usd) }}</Field>
      <Field label="GPU this month">{{ fmtDuration(costs.gpu.month_seconds) }} · est. {{ fmtUsd(costs.gpu.month_estimate_usd) }}</Field>
      <Field label="Worker compute (fixed, per month)">est. {{ fmtUsd(costs.fixed_monthly.worker_compute_usd) }}</Field>
      <Field label="EBS storage (per month)">est. {{ fmtUsd(costs.fixed_monthly.storage_usd) }}</Field>
      <Field label="Public IPv4 (per month)">est. {{ fmtUsd(costs.fixed_monthly.public_ipv4_usd) }}</Field>
      <Field label="GPU cost per million committed tokens" hint="Allocated GPU time this month, not only decode time">
        est. {{ fmtUsd(costs.cost_per_million_tokens_usd) }}
      </Field>
      <Field label="GPU budget">
        <span data-testid="budget-state" :class="costs.budget.state === 'unset' || costs.budget.state === 'hard_limit' ? 'font-bold text-amber-700 dark:text-amber-300' : ''">
          {{ BUDGET_TEXT[costs.budget.state] }}
        </span>
      </Field>
      <Field label="Hard limit / used">{{ fmtUsd(costs.budget.hard_limit_usd) }} / {{ fmtPercent(costs.budget.percent_used) }}</Field>
      <Field label="Soft alert thresholds">{{ costs.budget.soft_thresholds_percent.map((p) => `${p}%`).join(", ") || "N/A" }}</Field>
      <Field label="Actual AWS billing (lagged)">
        <template v-if="costs.actual_billing">
          {{ fmtUsd(costs.actual_billing.month_to_date_usd) }} month to date, synced {{ ctx.fmtTime(costs.actual_billing.synced_at) }}
        </template>
        <template v-else>Not configured</template>
      </Field>
    </dl>

    <div v-if="costs.rates" class="muted mt-3 text-xs" data-testid="rate-assumptions">
      <p>
        Rate assumptions ({{ costs.rates.region }}, as of {{ costs.rates.as_of }}, source: {{ costs.rates.source }}): GPU
        {{ fmtUsd(costs.rates.gpu_hourly_usd) }}/h · worker {{ fmtUsd(costs.rates.worker_hourly_usd) }}/h · gp3
        {{ fmtUsd(costs.rates.ebs_gp3_gb_month_usd) }}/GB-month · public IPv4 {{ fmtUsd(costs.rates.public_ipv4_hourly_usd) }}/h.
      </p>
    </div>
    <p class="muted mt-2 text-xs">
      All figures are estimates from observed instance running time
      <template v-if="costs.gpu.intervals_estimated">(some interval boundaries were inferred, not observed)</template>
      and configured rates, generated {{ ctx.fmtTime(costs.generated_at) }}. They are not an AWS bill. The idle shutdown stays on
      whether or not a budget is set.
    </p>
  </section>
</template>
