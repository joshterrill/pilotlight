from __future__ import annotations

import random
import sqlite3
import threading
from datetime import timedelta

import pytest

from idle_guard.guard import IdleGuard
from supervisor.ledger import AdmissionClosed, Ledger

from .conftest import IDLE, Rig

SUPERVISOR_PID = 4242
DOWNLOAD_UNIT = "lab-download@11111111-1111-4111-8111-111111111111.service"


def heartbeat_run(rig: Rig, lease_id: str, seconds: float) -> None:
    for _ in range(int(seconds // 5)):
        rig.clock.advance(5)
        rig.ledger.heartbeat([lease_id])
        rig.guard.tick()


def test_L01_boot_with_no_work_powers_off_900s_after_bootstrap_lease_ends(rig: Rig):
    bootstrap = rig.ledger.acquire("bootstrap", "firstboot", ttl=1800)
    rig.run(600)
    assert not rig.actions.powered_off

    assert rig.ledger.release(bootstrap.id) is True
    rig.run(895)
    assert not rig.actions.powered_off
    rig.run(5)
    assert rig.actions.powered_off
    assert rig.ledger.state().drain_reason == "idle_timeout"


def test_L01_boot_with_no_lease_at_all_still_stops_after_one_idle_interval(rig: Rig):
    rig.guard.tick()  # first tick records idle_since
    rig.run(895)
    assert not rig.actions.powered_off
    rig.run(5)
    assert rig.actions.powered_off


def test_L02_no_shutdown_before_T_plus_900_and_admission_closed_by_T_plus_905(rig: Rig):
    lease = rig.ledger.acquire("inference", "req-1", ttl=3600, owner_pid=SUPERVISOR_PID)
    rig.probe.alive_pids.add(SUPERVISOR_PID)
    rig.run(60)
    rig.clock.advance(2)  # release lands between guard ticks
    released_at = rig.clock.now
    rig.ledger.release(lease.id)

    while rig.clock.now + 5 < released_at + IDLE:
        rig.run(5)
        assert not rig.actions.powered_off, f"stopped {released_at + IDLE - rig.clock.now:.0f}s early"
        assert not rig.ledger.state().admission_closed

    rig.run(5)
    assert rig.ledger.state().admission_closed
    assert rig.actions.powered_off
    assert released_at + IDLE <= rig.clock.now <= released_at + IDLE + 5


def test_L03_reading_state_never_moves_the_idle_timer(rig: Rig):
    rig.guard.tick()
    before = rig.ledger.state()
    for _ in range(200):
        rig.clock.advance(1)
        rig.ledger.state()
        rig.ledger.active()
    after = rig.ledger.state()
    assert after.idle_since == before.idle_since
    assert after.sequence == before.sequence

    rig.run(IDLE)
    assert rig.actions.powered_off


def test_L04_lease_one_second_before_cutoff_wins_and_timer_restarts_only_at_release(rig: Rig):
    rig.guard.tick()
    rig.run(895)
    rig.clock.advance(4)
    lease = rig.ledger.acquire("inference", "req-late", ttl=3600, owner_pid=SUPERVISOR_PID)
    rig.probe.alive_pids.add(SUPERVISOR_PID)

    heartbeat_run(rig, lease.id, 300)
    assert not rig.actions.powered_off
    assert rig.ledger.state().idle_since is None

    rig.ledger.release(lease.id)
    rig.run(895)
    assert not rig.actions.powered_off
    rig.run(5)
    assert rig.actions.powered_off


def test_L05_request_after_drain_wins_gets_pre_admission_rejection(rig: Rig):
    rig.guard.tick()
    rig.run(IDLE)
    assert rig.actions.powered_off

    with pytest.raises(AdmissionClosed) as rejected:
        rig.ledger.acquire("inference", "req-too-late", ttl=3600)
    assert rejected.value.reason == "idle_timeout"
    assert rig.ledger.active() == []


def test_L06_long_prefill_with_zero_output_is_protected_past_900s(rig: Rig):
    lease = rig.ledger.acquire("inference", "req-prefill", ttl=3600, owner_pid=SUPERVISOR_PID)
    rig.probe.alive_pids.add(SUPERVISOR_PID)
    heartbeat_run(rig, lease.id, 1500)
    assert not rig.actions.powered_off
    assert not rig.ledger.state().admission_closed


@pytest.mark.parametrize("kind", ["download", "verify", "load", "benchmark"])
def test_L07_long_jobs_are_protected_and_timer_starts_when_the_last_one_ends(rig: Rig, kind: str):
    job = rig.ledger.acquire(kind, "job-1", ttl=2 * 3600, owner_unit=DOWNLOAD_UNIT)
    rig.probe.active_units.add(DOWNLOAD_UNIT)
    other = rig.ledger.acquire("inference", "req-during-job", ttl=3600, owner_pid=SUPERVISOR_PID)
    rig.probe.alive_pids.add(SUPERVISOR_PID)

    heartbeat_run(rig, job.id, 2000)
    rig.ledger.release(other.id)
    heartbeat_run(rig, job.id, 1000)
    assert not rig.actions.powered_off

    rig.probe.active_units.discard(DOWNLOAD_UNIT)
    rig.ledger.release(job.id)
    rig.run(895)
    assert not rig.actions.powered_off
    rig.run(5)
    assert rig.actions.powered_off


def test_L09_supervisor_restart_while_idle_keeps_the_original_deadline(rig: Rig):
    lease = rig.ledger.acquire("inference", "req-1", ttl=3600, owner_pid=SUPERVISOR_PID)
    rig.ledger.release(lease.id)
    idle_since = rig.ledger.state().idle_since
    rig.run(300)

    restarted = Ledger(rig.path, rig.clock, idle_timeout=IDLE)
    restarted.begin_boot()
    assert restarted.state().idle_since == idle_since

    rig.run(595)
    assert not rig.actions.powered_off
    rig.run(5)
    assert rig.actions.powered_off


def test_L10_supervisor_crash_during_inference_is_reconciled_then_a_full_idle_interval_runs(rig: Rig):
    rig.probe.alive_pids.add(SUPERVISOR_PID)
    lease = rig.ledger.acquire("inference", "req-1", ttl=3600, owner_pid=SUPERVISOR_PID)
    heartbeat_run(rig, lease.id, 60)

    rig.probe.alive_pids.discard(SUPERVISOR_PID)
    rig.run(20)
    assert len(rig.ledger.active()) == 1, "heartbeat grace not yet elapsed"

    rig.run(20)
    assert rig.ledger.active() == []
    orphaned_at = rig.ledger.state().idle_since
    assert orphaned_at is not None

    rig.run(orphaned_at + IDLE - rig.clock.now - 5)
    assert not rig.actions.powered_off
    rig.run(10)
    assert rig.actions.powered_off


def test_L10_job_unit_outlives_a_dead_supervisor_and_stays_protected_until_it_exits(rig: Rig):
    job = rig.ledger.acquire("download", "job-1", ttl=6 * 3600, owner_unit=DOWNLOAD_UNIT)
    rig.probe.active_units.add(DOWNLOAD_UNIT)
    heartbeat_run(rig, job.id, 30)

    rig.run(1500)
    assert not rig.actions.powered_off
    assert len(rig.ledger.active()) == 1

    rig.probe.active_units.discard(DOWNLOAD_UNIT)
    rig.run(5)
    assert rig.ledger.active() == []
    rig.run(890)
    assert not rig.actions.powered_off
    rig.run(10)
    assert rig.actions.powered_off


def test_L11_guard_stops_the_gpu_with_no_worker_or_supervisor_involved(rig: Rig):
    rig.guard.tick()
    rig.run(IDLE)
    assert rig.actions.calls == ["stop_engine", "sync", "poweroff"]


def test_poweroff_failure_is_retried_on_the_next_tick(rig: Rig):
    rig.actions.poweroff_fails = True
    rig.guard.tick()
    rig.run(IDLE)
    rig.actions.poweroff_fails = False
    rig.run(5)
    assert rig.actions.calls.count("poweroff") == 2


def test_L17_manual_stop_drains_existing_work_and_rejects_new_work(rig: Rig):
    rig.probe.alive_pids.add(SUPERVISOR_PID)
    lease = rig.ledger.acquire("inference", "req-1", ttl=3600, owner_pid=SUPERVISOR_PID)

    assert rig.ledger.close_admission("manual_stop") is True
    with pytest.raises(AdmissionClosed) as rejected:
        rig.ledger.acquire("inference", "req-2", ttl=3600)
    assert rejected.value.reason == "manual_stop"

    heartbeat_run(rig, lease.id, 120)
    assert not rig.actions.powered_off, "existing work must be allowed to finish"

    rig.ledger.release(lease.id)
    rig.run(5)
    assert rig.actions.powered_off
    assert rig.ledger.state().drain_reason == "manual_stop"


def test_L17_force_stop_is_separate_and_cancels_live_work(rig: Rig):
    job = rig.ledger.acquire("download", "job-1", ttl=6 * 3600, owner_unit=DOWNLOAD_UNIT)
    rig.probe.active_units.add(DOWNLOAD_UNIT)

    rig.ledger.close_admission("force_stop")
    rig.run(5)
    assert f"stop:{DOWNLOAD_UNIT}" in rig.actions.calls
    assert rig.actions.powered_off
    assert rig.ledger.release(job.id) is False, "guard already ended the lease; release stays exactly-once"


def test_drain_reason_is_not_overwritten_by_a_later_request(rig: Rig):
    rig.ledger.close_admission("budget_stop")
    assert rig.ledger.close_admission("manual_stop") is False
    assert rig.ledger.state().drain_reason == "budget_stop"


def test_L18_keep_alive_expires_and_a_fresh_900s_interval_follows(rig: Rig):
    rig.ledger.acquire("keep_alive", "ka-1", ttl=600)
    rig.run(600)
    assert rig.ledger.active() == []
    assert not rig.actions.powered_off

    rig.run(895)
    assert not rig.actions.powered_off
    rig.run(5)
    assert rig.actions.powered_off


def test_keep_alive_cannot_be_made_perpetual(rig: Rig):
    with pytest.raises(ValueError):
        rig.ledger.acquire("keep_alive", "ka-forever", ttl=10 * 3600)
    with pytest.raises(ValueError):
        rig.ledger.acquire("inference", "no-bound", ttl=0)


@pytest.mark.parametrize("jump_hours", [12, -12])
def test_L20_wall_clock_jumps_do_not_affect_the_timer(rig: Rig, jump_hours: int):
    rig.guard.tick()
    rig.run(450)
    rig.clock.wall += timedelta(hours=jump_hours)
    rig.run(445)
    assert not rig.actions.powered_off
    rig.run(5)
    assert rig.actions.powered_off


def test_L22_stalled_job_hits_its_bound_is_cancelled_and_the_gpu_eventually_stops(rig: Rig):
    job = rig.ledger.acquire("download", "job-stalled", ttl=1000, owner_unit=DOWNLOAD_UNIT)
    rig.probe.active_units.add(DOWNLOAD_UNIT)

    heartbeat_run(rig, job.id, 1000)
    assert f"stop:{DOWNLOAD_UNIT}" in rig.actions.calls
    assert rig.ledger.active() == []

    rig.run(890)
    assert not rig.actions.powered_off
    rig.run(10)
    assert rig.actions.powered_off


def test_L22_failed_bootstrap_cannot_hold_the_gpu_forever(rig: Rig):
    rig.ledger.acquire("bootstrap", "firstboot", ttl=1800)
    rig.run(1800 + IDLE - 5)
    assert not rig.actions.powered_off
    rig.run(10)
    assert rig.actions.powered_off


def test_L24_concurrent_admission_and_guard_never_lose_an_accepted_request(rig: Rig):
    rig.guard.tick()
    stop = threading.Event()
    accepted: list[int] = []
    release_results: list[bool] = []
    lock = threading.Lock()

    def client(seed: int) -> None:
        ledger = Ledger(rig.path, rig.clock, idle_timeout=IDLE)
        counter = 0
        while not stop.is_set():
            counter += 1
            try:
                lease = ledger.acquire("download", f"c{seed}-{counter}", ttl=24 * 3600)
            except AdmissionClosed:
                return
            first = ledger.release(lease.id)
            second = ledger.release(lease.id)
            with lock:
                accepted.append(lease.sequence)
                release_results.extend([first, not second])

    threads = [threading.Thread(target=client, args=(seed,)) for seed in range(8)]
    for thread in threads:
        thread.start()

    rng = random.Random(99)
    for iteration in range(6000):
        rig.clock.advance(rng.uniform(50, 400))  # idle windows regularly straddle the 900s cutoff
        rig.guard.tick()
        if rig.actions.powered_off:
            break
        if iteration == 1500:
            stop.set()  # guarantees the run ends; before this, any stop is a genuine race with admission
    stop.set()
    for thread in threads:
        thread.join(timeout=10)

    state = rig.ledger.state()
    assert rig.actions.powered_off and state.admission_closed
    assert len(accepted) > 50, "stress test did not exercise admission"
    assert all(release_results), "a lease was released zero or two times"
    assert state.drain_sequence is not None
    assert all(sequence < state.drain_sequence for sequence in accepted), "a request was accepted after drain"
    assert rig.ledger.count_in_states("active", "expired", "orphaned", "canceled") == 0


def test_release_is_exactly_once_and_unknown_ids_are_ignored(rig: Rig):
    lease = rig.ledger.acquire("inference", "req-1", ttl=60)
    assert rig.ledger.release(lease.id) is True
    assert rig.ledger.release(lease.id) is False
    assert rig.ledger.release("no-such-lease") is False


def test_acquire_is_idempotent_per_request_id(rig: Rig):
    first = rig.ledger.acquire("reservation", "wake-1", ttl=600)
    again = rig.ledger.acquire("reservation", "wake-1", ttl=600)
    assert first.id == again.id
    assert len(rig.ledger.active()) == 1


def test_new_boot_starts_a_new_epoch_and_remembers_why_the_last_one_ended(rig: Rig):
    rig.ledger.acquire("inference", "req-lost", ttl=3600)
    rig.ledger.close_admission("manual_stop")
    stopped_at = rig.clock.wall

    rig.clock.reboot("boot-2")
    rig.ledger.begin_boot()
    state = rig.ledger.state()
    assert state.boot_id == "boot-2"
    assert not state.admission_closed and not state.draining
    assert state.idle_since is None
    assert rig.ledger.active() == []
    assert state.previous_shutdown == ("manual_stop", stopped_at.strftime("%Y-%m-%dT%H:%M:%SZ"), "boot-1")

    rig.guard.tick()
    rig.run(895)
    assert not rig.actions.powered_off, "a new boot must get a full interval, not the old deadline"


def test_begin_boot_is_idempotent_within_a_boot(rig: Rig):
    lease = rig.ledger.acquire("inference", "req-1", ttl=3600)
    rig.ledger.begin_boot()
    assert [active.id for active in rig.ledger.active()] == [lease.id]


def test_corrupt_state_store_fails_closed_and_the_gpu_still_stops(rig: Rig):
    with open(rig.path, "wb") as handle:
        handle.write(b"this is not a sqlite database" * 64)

    rig.guard.tick()
    with pytest.raises(AdmissionClosed):
        rig.ledger.acquire("inference", "req-after-corruption", ttl=60)
    rig.run(10)
    assert rig.actions.powered_off
    assert rig.ledger.state().drain_reason == "failure"


def test_corrupt_state_store_gives_live_units_a_bounded_window_before_stopping(rig: Rig):
    rig.probe.active_units.add("lab-engine.service")
    with open(rig.path, "wb") as handle:
        handle.write(b"garbage" * 512)

    rig.run(IDLE - 10)
    assert not rig.actions.powered_off, "possibly-live work gets a bounded recovery window"
    with pytest.raises(AdmissionClosed):
        rig.ledger.acquire("inference", "req-during-recovery", ttl=60)
    rig.run(20)
    assert "stop:lab-engine.service" in rig.actions.calls
    assert rig.actions.powered_off


def test_unrecoverable_state_store_still_stops_within_one_bounded_window(tmp_path, rig: Rig):
    rig.probe.active_units.add("lab-engine.service")
    broken = tmp_path / "missing-dir" / "ledger.sqlite"
    guard = IdleGuard(str(broken), rig.clock, rig.probe, rig.actions, idle_timeout=IDLE)
    for _ in range(int(IDLE // 5) - 1):
        rig.clock.advance(5)
        guard.tick()
    assert not rig.actions.powered_off
    for _ in range(3):
        rig.clock.advance(5)
        guard.tick()
    assert "stop:lab-engine.service" in rig.actions.calls
    assert rig.actions.powered_off


def test_a_lease_that_expires_late_never_backdates_the_idle_timer(rig: Rig):
    stale = rig.ledger.acquire("reservation", "wake-1", ttl=100)
    work = rig.ledger.acquire("inference", "req-1", ttl=3600, owner_pid=SUPERVISOR_PID)
    rig.probe.alive_pids.add(SUPERVISOR_PID)
    rig.clock.advance(500)  # guard was not ticking; the reservation is long past its deadline
    rig.ledger.release(work.id)
    finished = rig.clock.now

    rig.guard.tick()
    assert rig.ledger.get(stale.id)[1] == "expired"
    assert rig.ledger.state().idle_since == finished
    rig.run(895)
    assert not rig.actions.powered_off


def test_busy_database_is_not_treated_as_corruption(rig: Rig):
    rig.guard.tick()
    blocker = sqlite3.connect(rig.path, isolation_level=None)
    blocker.execute("BEGIN EXCLUSIVE")
    try:
        guard = IdleGuard(rig.path, rig.clock, rig.probe, rig.actions, idle_timeout=IDLE, busy_timeout_ms=50)
        guard.tick()
    finally:
        blocker.execute("ROLLBACK")
        blocker.close()
    assert not rig.actions.powered_off
    assert not rig.ledger.state().draining


def test_guard_heartbeat_is_visible_for_health_checks(rig: Rig):
    rig.guard.tick()
    assert rig.ledger.guard_age() == 0
    rig.clock.advance(60)
    assert rig.ledger.guard_age() == 60


@pytest.mark.parametrize("bad", [0, -1, float("nan")])
def test_idle_timeout_cannot_be_disabled(rig: Rig, bad: float):
    with pytest.raises(ValueError):
        IdleGuard(rig.path, rig.clock, rig.probe, rig.actions, idle_timeout=bad)
    with pytest.raises(ValueError):
        Ledger(rig.path, rig.clock, idle_timeout=bad)
