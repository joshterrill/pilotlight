# ADR 0003 — The GPU stops itself: a local guard over a shared lease ledger

**Status:** accepted · 2026-12-06

**Decision.** Qualifying work holds a lease in a SQLite ledger on the GPU. A separate root-owned service
decides, under the same write lock admission uses, when 900 seconds have passed with no lease on the
boot-time monotonic clock, then powers the host off. The instance's shutdown behaviour makes that an EC2 stop.

**Alternatives rejected.** Worker-driven stop (fails when the worker is down or wrong about state);
CloudWatch utilisation alarms (blind to downloads and long prefill, and add delay); a timer inside the
supervisor (dies with the supervisor).

**Consequences.** Shutdown works with the worker offline. The race at the cutoff is resolved by one lock: a
request is either leased before the decision or refused before admission. The guard and ledger must stay
standard-library-only so they run before any virtualenv exists. Process restarts never reset the timer; a new
boot ID starts a new epoch.
