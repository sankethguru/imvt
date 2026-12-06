"""Shared network fixtures for the v0.8 tests (generic names, no real places)."""

from __future__ import annotations

from imvt import osm
from imvt.models import (
    ArmRef,
    Control,
    GreenWave,
    Link,
    MovementRef,
    NetJunction,
    Network,
    Scenario,
    SignalPhase,
)


def junction(
    jid: str = "J1",
    ns_green: float = 40.0,
    ew_green: float = 40.0,
    ew_first: bool = False,
    lanes: int = 2,
    arm_len: float = 150.0,
    auto: bool = False,
) -> NetJunction:
    """4-arm signal junction N/E/S/W, two phases (N-S, E-W), amber 3 s and all-red 2 s (cycle = sum + 10 s)."""
    sc = osm.blank_junction(4)
    sc = sc.model_copy(deep=True)
    for a in sc.approaches:
        a.length_m = arm_len
        a.lanes = lanes
        a.exit_lanes = lanes
    ns = SignalPhase(
        name="N-S",
        green_s=ns_green,
        movements=[MovementRef(from_approach=a, turn=t) for a in ("N", "S") for t in ("left", "through", "right")],
    )
    ew = SignalPhase(
        name="E-W",
        green_s=ew_green,
        movements=[MovementRef(from_approach=a, turn=t) for a in ("E", "W") for t in ("left", "through", "right")],
    )
    sc.control = Control(type="signal", phases=[ew, ns] if ew_first else [ns, ew], auto_timing=auto)
    sc.name = jid
    return NetJunction(id=jid, scenario=sc)


def corridor(n: int = 3, spacing_m: float = 300.0, cycle_s: float = 90.0, inflow: float = 600.0) -> Network:
    """W-E corridor J1..Jn. Cycle = 2 x (green + 5) so green = cycle/2 - 5. Link = two arms of spacing/2 each."""
    g = cycle_s / 2.0 - 5.0
    js = [junction(f"J{i + 1}", g, g, arm_len=spacing_m / 2.0) for i in range(n)]
    links = [Link(id=f"L{i + 1}", a=ArmRef(junction=f"J{i + 1}", arm="E"), b=ArmRef(junction=f"J{i + 2}", arm="W"))
             for i in range(n - 1)]
    inflows = {"J1:W": inflow, f"J{n}:E": inflow}
    for i in range(n):
        inflows[f"J{i + 1}:N"] = 100.0
        inflows[f"J{i + 1}:S"] = 100.0
    turns = {f"J{i + 1}:{a}": {"left": 10, "through": 80, "right": 10} for i in range(n) for a in "NESW"}
    return Network(name="Corridor", junctions=js, links=links, inflows=inflows, turns=turns,
                   green_wave=GreenWave(route=[f"J{i + 1}" for i in range(n)], speed_kmh=30.0, direction="forward"))


def grid_2x2(inflow: float = 500.0) -> Network:
    """2x2 grid: J1 J2 on the top row, J3 J4 below. J1:E-J2:W (L1), J3:E-J4:W (L2), J1:S-J3:N (L3), J2:S-J4:N (L4)."""
    js = [junction(f"J{i}", 30, 30, arm_len=150.0) for i in (1, 2, 3, 4)]
    links = [
        Link(id="L1", a=ArmRef(junction="J1", arm="E"), b=ArmRef(junction="J2", arm="W")),
        Link(id="L2", a=ArmRef(junction="J3", arm="E"), b=ArmRef(junction="J4", arm="W")),
        Link(id="L3", a=ArmRef(junction="J1", arm="S"), b=ArmRef(junction="J3", arm="N")),
        Link(id="L4", a=ArmRef(junction="J2", arm="S"), b=ArmRef(junction="J4", arm="N")),
    ]
    linked = {"J1:E", "J2:W", "J3:E", "J4:W", "J1:S", "J3:N", "J2:S", "J4:N"}
    inflows = {f"J{i}:{a}": inflow for i in (1, 2, 3, 4) for a in "NESW" if f"J{i}:{a}" not in linked}
    turns = {f"J{i}:{a}": {"left": 20, "through": 60, "right": 20} for i in (1, 2, 3, 4) for a in "NESW"}
    return Network(name="Grid", junctions=js, links=links, inflows=inflows, turns=turns)


def single(sc: Scenario | None = None) -> Network:
    return Network(junctions=[NetJunction(id="J1", scenario=sc or junction("J1").scenario)])
