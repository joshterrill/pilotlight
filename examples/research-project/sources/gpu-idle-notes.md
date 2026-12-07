# GPU idle shutdown notes

These notes are a synthetic fixture. They describe an example policy; they are not measurements.

## Policy

The GPU instance stops itself after 900 continuous seconds without qualifying work.
Qualifying work is an accepted inference request, a model download, a model load or a benchmark.
Dashboard polling, health probes and metrics collection never extend the timer.

## Watchdog

A watchdog on the GPU host checks the lease ledger every five seconds.
When the idle interval reaches the cutoff it closes admission first and only then powers the host off.
The host is configured so that an operating-system poweroff leaves the instance stopped, not terminated.

## Storage

Model weights live on a separate persistent volume mounted at /srv/models.
Stopping and starting the instance keeps that volume attached, so weights are not downloaded again.
Scratch data on instance-store NVMe is lost on every stop and must be treated as disposable.

## Open questions

It has not been measured how long a cold start takes from the stopped state to the first token.
The watchdog tick could be shortened, but the effect on shutdown latency has not been tested.
