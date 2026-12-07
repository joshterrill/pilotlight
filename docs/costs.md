# Costs

This repository contains **no prices**. AWS rates change and differ by region; put current ones in
`config/pricing.json` (copy `config/pricing.example.json`, record the source and date). Everything the lab
shows in dollars is an estimate built from that file and from EC2 state it observed.

## What is billed

| Item | When |
|---|---|
| GPU instance | per second while `running`: boot, provisioning, downloads, model load, inference, and the idle minutes before the cutoff |
| Worker instance | always, unless you shut it down from the dashboard |
| EBS: 30 + 250 + 100 + 1024 GiB gp3 | always, including while instances are stopped |
| Extra gp3 performance on the model volume | always: IOPS above 3000 and throughput above 125 MiB/s (defaults 6000 / 500) |
| Public IPv4 | one per running instance (default network mode). With `public` dashboard access the worker's is an Elastic IP: same rate, but billed also while the worker is shut down |
| S3 | release bundles (~100 MB each), backups, Terraform state |
| Snapshots, NAT gateway, AWS Budgets, watchdog Lambda | only if you create or enable them |

A stopped GPU costs no compute. It also holds no capacity: starting it can fail when AWS is out of that
instance type.

## Formulas

```text
gpu_month      = gpu_hours_per_day × 30 × gpu_hourly
worker_month   = 730 × worker_hourly
storage_month  = (30 + 250 + 100 + 1024) × gp3_gb_month
               + (6000 − 3000) × gp3_iops_month + (500 − 125) × gp3_throughput_month
ipv4_month     = 730 × ipv4_hourly  +  gpu_hours_per_day × 30 × ipv4_hourly
cost_per_million_tokens = allocated_gpu_cost / committed_output_tokens × 1,000,000
```

`allocated_gpu_cost` is all GPU time in the period — idle, loading and warm-up included — not just decoding.

## Worked table (fill in your rates)

| GPU use per day | GPU compute / month | + fixed (worker + storage + IPv4) |
|---|---|---|
| 1 h | 30 × gpu_hourly | worker_month + storage_month + ipv4_month |
| 4 h | 120 × gpu_hourly | same |
| 8 h | 240 × gpu_hourly | same |
| 24 h | 730 × gpu_hourly | same |

Each session also pays for its cold start (boot + model load, minutes) and its last 15 idle minutes, so many
short sessions cost more than their inference time suggests.

## Controls

- **Idle shutdown** (always on): 900 seconds without work.
- **Hard GPU budget** (off until you set an amount in Settings; needs the rate file): at the limit, new
  wakes, jobs, keep-alive and inference are refused and a running GPU is drained, then stops. The worker and
  all data are never touched. It is an estimate-based control, not a billing guarantee.
- **Soft alerts** at 50/80/100% of that budget in the dashboard.
- **AWS Budgets** (`monthly_budget_usd`) and the **watchdog** (`enable_watchdog`) are independent AWS-side
  alerts. Billing data lags by hours; neither is a real-time cutoff.

## Why on-demand

The lab depends on stopping and restarting one EBS-backed instance. One-time Spot requests cannot be
stopped, and Spot can be reclaimed mid-request. Capacity Reservations guarantee a start but bill around the
clock. Neither is implemented; `gpu_purchase_mode` accepts only `on-demand`.
