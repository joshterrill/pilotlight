from __future__ import annotations

import pytest

from idle_guard.system import MANAGED_UNIT_PATTERN, resolve_idle_timeout


@pytest.mark.parametrize(
    ("env", "expected"),
    [
        ({}, 900.0),
        ({"LAB_IDLE_SECONDS": "900"}, 900.0),
        ({"LAB_IDLE_SECONDS": "0"}, 900.0),
        ({"LAB_IDLE_SECONDS": "-5"}, 900.0),
        ({"LAB_IDLE_SECONDS": "off"}, 900.0),
        ({"LAB_IDLE_SECONDS": "inf"}, 900.0),
        ({"LAB_IDLE_SECONDS": "nan"}, 900.0),
        ({"LAB_IDLE_SECONDS": "86400"}, 900.0),
        ({"LAB_IDLE_SECONDS": "60"}, 900.0),
        ({"LAB_IDLE_SECONDS": "60", "LAB_IDLE_OVERRIDE_APPROVED": "1"}, 60.0),
        ({"LAB_IDLE_SECONDS": "0", "LAB_IDLE_OVERRIDE_APPROVED": "1"}, 900.0),
    ],
)
def test_idle_timeout_falls_back_to_900_and_cannot_be_disabled(env, expected):
    assert resolve_idle_timeout(env) == expected


@pytest.mark.parametrize(
    ("unit", "allowed"),
    [
        ("lab-engine.service", True),
        ("lab-download@11111111-1111-4111-8111-111111111111.service", True),
        ("ssh.service", False),
        ("lab-engine.service; reboot", False),
        ("lab-download@../../x.service", False),
        ("amazon-ssm-agent.service", False),
    ],
)
def test_guard_only_ever_touches_managed_lab_units(unit, allowed):
    assert bool(MANAGED_UNIT_PATTERN.match(unit)) is allowed
