"""Network solver and evaluation (v0.8): up to four junctions joined by link roads.

* :func:`solve_volumes` turns entry volumes (``Network.inflows``) and turn percentages (``Network.turns``) into
  every junction's movement volumes, with a fixed-point iteration over the link graph (a 2x2 grid has a loop).
* :func:`evaluate_network` runs the analytic engine per junction and iterates three couplings: capacity capping
  (served = min(demand, capacity) feeds the next junction), spillback (a queue longer than the link blocks the
  upstream exits) and the HCM progression factor for green-wave through movements.
* :func:`compare_networks` evaluates two networks and reports the deltas.

See ``docs/methodology.md`` ("Networks and coordination") for the formulas and limits.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

from imvt.engine import analytic, geometry
from imvt.models import (
    Approach,
    Link,
    LinkResult,
    Network,
    NetworkComparison,
    NetworkResults,
    Results,
    Scenario,
)

FIXED_POINT_TOL_VPH = 0.01  # the spec asks for 1 veh/h; tighter keeps conservation exact to ~0.01 veh/h
FIXED_POINT_MAX_ITER = 50
CAPPING_MAX_ITER = 10
CAPPING_TOL = 0.005
DEFAULT_TURN_SPLIT = {"through": 0.6, "left": 0.2, "right": 0.2}
SPILLBACK_MARGIN_M = 10.0  # a queue longer than (link length - this) reaches the upstream junction
SPILLBACK_MIN_FACTOR = 0.1  # an upstream junction never loses more than 90% of its capacity into a blocked link

_HEADINGS = (
    "northbound",
    "north-eastbound",
    "eastbound",
    "south-eastbound",
    "southbound",
    "south-westbound",
    "westbound",
    "north-westbound",
)

MovKey = tuple[str, str, str]  # (junction, arm, turn)
ArmKey = tuple[str, str]  # (junction, arm)


# --------------------------------------------------------------------------------------------------------------------
# geometry helpers
# --------------------------------------------------------------------------------------------------------------------
def arm_length_m(a: Approach) -> float:
    """Length of an arm: ``length_m`` (the editor keeps it equal to the drawn length, shape included)."""
    return a.length_m


def _scenario(network: Network, jid: str) -> Scenario:
    return next(j.scenario for j in network.junctions if j.id == jid)


def link_length_m(network: Network, link: Link) -> float:
    """Link length = arm a's length + arm b's length (the arms meet at the link's midpoint)."""
    arm_a = next(a for a in _scenario(network, link.a.junction).approaches if a.id == link.a.arm)
    arm_b = next(a for a in _scenario(network, link.b.junction).approaches if a.id == link.b.arm)
    return arm_length_m(arm_a) + arm_length_m(arm_b)


def link_speed_kmh(network: Network, link: Link) -> float:
    """Speed limit along a link: the slower of the two arms that meet at its midpoint (``Approach.speed_kmh``)."""
    arm_a = next(a for a in _scenario(network, link.a.junction).approaches if a.id == link.a.arm)
    arm_b = next(a for a in _scenario(network, link.b.junction).approaches if a.id == link.b.arm)
    return min(arm_a.speed_kmh, arm_b.speed_kmh)


def link_travel_s(network: Network, link: Link) -> float:
    """Free-flow travel time along a link at its speed limit, seconds (length / speed)."""
    return link_length_m(network, link) / (link_speed_kmh(network, link) / 3.6)


def link_between(network: Network, ja: str, jb: str) -> tuple[Link, str, str] | None:
    """The first link joining junctions ``ja`` and ``jb``, as ``(link, arm at ja, arm at jb)``."""
    for link in network.links:
        if link.a.junction == ja and link.b.junction == jb:
            return link, link.a.arm, link.b.arm
        if link.a.junction == jb and link.b.junction == ja:
            return link, link.b.arm, link.a.arm
    return None


def heading_word(bearing_deg: float) -> str:
    return _HEADINGS[int(((bearing_deg % 360.0) + 22.5) // 45.0) % 8]


def _partners(network: Network) -> dict[ArmKey, ArmKey]:
    out: dict[ArmKey, ArmKey] = {}
    for link in network.links:
        a = (link.a.junction, link.a.arm)
        b = (link.b.junction, link.b.arm)
        out[a] = b
        out[b] = a
    return out


# --------------------------------------------------------------------------------------------------------------------
# volume solver
# --------------------------------------------------------------------------------------------------------------------
@dataclass
class _ArmModel:
    shares: dict[str, float]  # turn -> share of the arm's arrivals (sums to 1, or empty = nothing can leave)
    dests: dict[str, list[tuple[str, float]]]  # turn -> [(exit arm, share)]
    default_inflow: float  # sum of the junction's current movement volumes on this arm
    dropped: dict[str, float] = field(default_factory=dict)  # v0.13 turn -> intended share with no destination


@dataclass
class FlowSolution:
    """Result of one solve (all flows in veh/h)."""

    arrivals: dict[ArmKey, float]  # traffic arriving at each arm's stop line
    demand: dict[MovKey, float]  # demand per movement
    exits: dict[ArmKey, float]  # served traffic leaving the junction through each arm
    boundary_in: float
    boundary_out: float
    lost: float  # arrivals that cannot leave: no usable movement, or unserved (capacity capping)
    iterations: int
    converged: bool
    warnings: list[str] = field(default_factory=list)

    @property
    def conservation_error(self) -> float:
        """boundary_in - boundary_out - lost (zero at convergence)."""
        return self.boundary_in - self.boundary_out - self.lost


class _Model:
    """Turn shares, destinations and boundary inflows of a network (fixed; the volumes are solved on top)."""

    def __init__(self, network: Network) -> None:
        self.network = network
        self.partner = _partners(network)
        self.arms: dict[ArmKey, _ArmModel] = {}
        for j in network.junctions:
            sc = j.scenario
            for a in sc.approaches:
                moves = {m.turn: m for m in sc.movements if m.from_approach == a.id and m.allowed}
                dests = {t: geometry.destinations(sc, a.id, t) for t in moves}  # type: ignore[arg-type]
                dests = {t: d for t, d in dests.items() if d}
                pct = network.turns.get(f"{j.id}:{a.id}")
                shares = self._shares(pct, {t: moves[t].volume_vph for t in dests})
                self.arms[(j.id, a.id)] = _ArmModel(
                    shares=shares,
                    dests=dests,
                    default_inflow=sum(moves[t].volume_vph for t in dests),
                    dropped=self._dropped(pct, {t: m.volume_vph for t, m in moves.items()}, set(dests)),
                )
        self.inflow: dict[ArmKey, float] = {}
        for key, am in self.arms.items():
            if key in self.partner:
                continue
            given = network.inflows.get(f"{key[0]}:{key[1]}")
            self.inflow[key] = float(given) if given is not None else am.default_inflow

    @staticmethod
    def _dropped(pct: dict[str, float] | None, volumes: dict[str, float], usable: set[str]) -> dict[str, float]:
        """Turns that the file gives demand (a percentage, else a volume) but that have no destination road, with the
        share of the arm's intended traffic they stand for."""
        by_pct = {t: float(pct.get(t, 0.0)) for t in volumes} if pct else {}
        w = by_pct if sum(by_pct.values()) > 0 else dict(volumes)
        total = sum(w.values())
        if total <= 0:
            return {}
        return {t: v / total for t, v in w.items() if v > 0 and t not in usable}

    @staticmethod
    def _shares(pct: dict[str, float] | None, volumes: dict[str, float]) -> dict[str, float]:
        """Turn shares over the usable movements: given percentages, else current volume shares, else 60/20/20."""
        turns = list(volumes)
        if not turns:
            return {}
        if pct:
            w = {t: float(pct.get(t, 0.0)) for t in turns}
            if sum(w.values()) > 0:
                total = sum(w.values())
                return {t: v / total for t, v in w.items() if v > 0}
        total_v = sum(volumes.values())
        if total_v > 0:
            return {t: v / total_v for t, v in volumes.items() if v > 0}
        base = {t: DEFAULT_TURN_SPLIT[t] for t in turns if t in DEFAULT_TURN_SPLIT}
        if not base:
            return {turns[0]: 1.0}
        total = sum(base.values())
        return {t: v / total for t, v in base.items()}

    def flows(self, served: dict[MovKey, float] | None = None) -> FlowSolution:
        """Fixed-point solve. ``served`` maps a movement to the fraction of its demand that is served (default 1)."""
        served = served or {}
        arrivals: dict[ArmKey, float] = {k: self.inflow.get(k, 0.0) for k in self.arms}
        exits: dict[ArmKey, float] = {}
        demand: dict[MovKey, float] = {}
        converged = False
        it = 0

        def sweep() -> None:
            exits.clear()
            demand.clear()
            for (jid, arm), am in self.arms.items():
                for turn, share in am.shares.items():
                    d = arrivals[(jid, arm)] * share
                    demand[(jid, arm, turn)] = d
                    f = d * served.get((jid, arm, turn), 1.0)
                    for to, s in am.dests[turn]:
                        exits[(jid, to)] = exits.get((jid, to), 0.0) + f * s

        for n_iter in range(1, FIXED_POINT_MAX_ITER + 1):
            it = n_iter
            sweep()
            delta = 0.0
            for key, other in self.partner.items():
                new = exits.get(other, 0.0)
                delta = max(delta, abs(new - arrivals[key]))
                arrivals[key] = new
            if delta < FIXED_POINT_TOL_VPH:
                converged = True
                break
        sweep()
        warnings = []
        if not converged:
            warnings.append(
                f"Volume solver did not converge in {FIXED_POINT_MAX_ITER} iterations "
                "(a loop that returns almost all its traffic, for example many U-turns); volumes are approximate"
            )
        b_in = sum(self.inflow.values())
        b_out = sum(v for k, v in exits.items() if k not in self.partner)
        link_arr = sum(arrivals[k] for k in self.partner)
        link_out = sum(exits.get(k, 0.0) for k in self.partner)
        lost = (b_in + link_arr) - (b_out + link_out)
        return FlowSolution(
            arrivals=arrivals,
            demand=dict(demand),
            exits=dict(exits),
            boundary_in=b_in,
            boundary_out=b_out,
            lost=max(0.0, lost) if abs(lost) > 1e-9 else 0.0,
            iterations=it,
            converged=converged,
            warnings=warnings,
        )

    def apply(self, flow: FlowSolution) -> Network:
        out = self.network.model_copy(deep=True)
        for j in out.junctions:
            for m in j.scenario.movements:
                m.volume_vph = flow.demand.get((j.id, m.from_approach, m.turn), 0.0) if m.allowed else 0.0
        return out


def solve_flows(network: Network, served: dict[MovKey, float] | None = None) -> FlowSolution:
    """Flows without writing them into the network (see :class:`FlowSolution`)."""
    return _Model(network).flows(served)


def solve(network: Network, served: dict[MovKey, float] | None = None) -> tuple[Network, FlowSolution]:
    model = _Model(network)
    flow = model.flows(served)
    return model.apply(flow), flow


def solve_volumes(network: Network) -> Network:
    """A copy of the network with every movement's ``volume_vph`` derived from the inflows and turn percentages.

    Boundary arms without an inflow keep the junction's current volume on that arm; arms without turn percentages
    keep their current movement shares (else 60/20/20 over through/left/right). Traffic leaving by a linked arm
    arrives at the neighbour; a fixed point over the links (50 iterations, 1 veh/h) resolves loops.
    """
    return solve(network)[0]


# --------------------------------------------------------------------------------------------------------------------
# evaluation
# --------------------------------------------------------------------------------------------------------------------
def _served_factors(
    model: _Model, solved: Network, flow: FlowSolution, results: dict[str, Results]
) -> dict[MovKey, float]:
    """Fraction of each movement's demand that the junction serves: min(demand, capacity) / demand."""
    out: dict[MovKey, float] = {}
    for (jid, arm, turn), d in flow.demand.items():
        if d <= 0:
            out[(jid, arm, turn)] = 1.0
            continue
        r = next((m for m in results[jid].movements if m.from_approach == arm and m.turn == turn), None)
        if r is None:
            out[(jid, arm, turn)] = 0.0  # blocked (for example by a median barrier)
            continue
        carried = r.volume_vph
        if r.volume_pcu > 0:
            carried *= min(1.0, r.capacity_pcu / r.volume_pcu)
        out[(jid, arm, turn)] = max(0.0, min(1.0, carried / d))
    return out


def _cap_scales(model: _Model, spill: dict[ArmKey, float]) -> dict[str, dict[tuple[str, str], float]]:
    """Spillback: movements into a blocked link lose ``share x (1 - f)`` of their capacity."""
    out: dict[str, dict[tuple[str, str], float]] = {}
    for (jid, arm), am in model.arms.items():
        scales: dict[tuple[str, str], float] = {}
        for turn, dests in am.dests.items():
            f = 1.0
            for to, share in dests:
                blocked = spill.get((jid, to), 1.0)
                f -= share * (1.0 - blocked)
            if f < 1.0 - 1e-12:
                scales[(arm, turn)] = max(SPILLBACK_MIN_FACTOR, f)
        if scales:
            out.setdefault(jid, {}).update(scales)
    return out


# v0.11 lane changes
def link_inflow_caps(network: Network) -> dict[str, dict[str, float]]:
    """Per junction: approach id -> PCU/h the link feeding that approach can carry, where the link is narrower than
    the approach (the partner's outgoing lanes or the approach's own far lane count: the link tapers automatically)."""
    from imvt.engine import lane_changes

    out: dict[str, dict[str, float]] = {}
    for link in network.links:
        for up, down in ((link.a, link.b), (link.b, link.a)):
            ja = next((j for j in network.junctions if j.id == up.junction), None)
            jb = next((j for j in network.junctions if j.id == down.junction), None)
            if ja is None or jb is None:
                continue
            ua = next((a for a in ja.scenario.approaches if a.id == up.arm), None)
            da = next((a for a in jb.scenario.approaches if a.id == down.arm), None)
            if ua is None or da is None or ua.exit_lanes == 0 or da.exit_only:
                continue
            lanes = min(lane_changes.far_lanes(ua, "out"), lane_changes.far_lanes(da, "in"))
            if 0 < lanes < da.lanes:
                cap = lane_changes.section_capacity_pcu_h(lanes, da.lane_width_m)
                out.setdefault(down.junction, {})[down.arm] = cap
    return out


def evaluate_network(network: Network, engine: Literal["analytic", "sumo"] = "analytic") -> NetworkResults:
    """Evaluate every junction with the derived volumes, links, spillback and (analytic) coordination.

    ``engine="sumo"`` hands the solved network to ``imvt.engine.sumo.evaluate_network``.
    """
    if engine == "sumo":
        from imvt.engine import sumo

        solved, flow = solve(network)
        res = sumo.evaluate_network(solved)
        res.warnings = [*flow.warnings, *dropped_demand_warnings(network, flow), *res.warnings]
        return res
    if engine != "analytic":
        raise ValueError(f"unknown engine {engine!r}")

    from imvt import greenwave

    model = _Model(network)
    served: dict[MovKey, float] = {}
    spill: dict[ArmKey, float] = {}
    max_queue: dict[tuple[str, str], float] = {}  # (link id, "ab"|"ba") -> worst queue seen
    flagged: set[tuple[str, str]] = set()
    lengths = {link.id: link_length_m(network, link) for link in network.links}
    stable = False
    solved = network
    flow = model.flows(served)
    results: dict[str, Results] = {}
    cw_warn: list[str] = []
    cw_notes: list[str] = []
    inflow_caps = link_inflow_caps(network)

    for _ in range(CAPPING_MAX_ITER):
        flow = model.flows(served)
        solved = model.apply(flow)
        coord, cw_warn, cw_notes = greenwave.coordinated_movements(solved)
        scales = _cap_scales(model, spill)
        results = {}
        for j in solved.junctions:
            try:
                results[j.id] = analytic.evaluate(
                    j.scenario,
                    progression=coord.get(j.id),
                    cap_scale=scales.get(j.id),
                    inflow_cap=inflow_caps.get(j.id),
                    ramp_kind=j.kind if j.kind in ("merge", "split") else None,
                )
            except ValueError as exc:
                raise ValueError(f"{j.id}: {exc}") from exc
        new_served = _served_factors(model, solved, flow, results)
        changed = max((abs(new_served[k] - served.get(k, 1.0)) for k in new_served), default=0.0)
        # spillback: a queue longer than the link storage throttles the upstream exits (compounding while it persists)
        spill_changed = False
        for link in network.links:
            storage = max(1.0, lengths[link.id] - SPILLBACK_MARGIN_M)
            for tag, up, down in (("ab", link.a, link.b), ("ba", link.b, link.a)):
                ar = next((a for a in results[down.junction].approaches if a.approach == down.arm), None)
                q = ar.queue_m if ar else 0.0
                max_queue[(link.id, tag)] = max(max_queue.get((link.id, tag), 0.0), q)
                if q > storage:
                    key = (up.junction, up.arm)
                    f = max(SPILLBACK_MIN_FACTOR, spill.get(key, 1.0) * storage / q)
                    if f < spill.get(key, 1.0) - 0.005:
                        spill[key] = f
                        spill_changed = True
                    flagged.add((link.id, tag))
        served = new_served
        if changed < CAPPING_TOL and not spill_changed:
            stable = True
            break

    flow = model.flows(served)
    return _assemble(
        network, solved, flow, results, spill, max_queue, flagged, lengths, stable, cw_warn, cw_notes
    )


def dropped_demand_warnings(network: Network, flow: FlowSolution, model: _Model | None = None) -> list[str]:
    """v0.13: one warning per turn that has demand (turn percentage > 0, else a movement volume) but no destination."""
    model = model or _Model(network)
    out: list[str] = []
    for (jid, arm), am in model.arms.items():
        for turn, frac in am.dropped.items():
            vph = flow.arrivals.get((jid, arm), 0.0) * frac
            if vph < 0.5:
                continue
            msg = analytic.dropped_demand_message(_scenario(network, jid), arm, turn, vph, approx=True)
            out.append(f"{jid}: {msg} The turn is left out and its traffic is spread over the other turns.")
    return out


def _assemble(
    network: Network,
    solved: Network,
    flow: FlowSolution,
    results: dict[str, Results],
    spill: dict[ArmKey, float],
    max_queue: dict[tuple[str, str], float],
    flagged: set[tuple[str, str]],
    lengths: dict[str, float],
    stable: bool,
    cw_warn: list[str],
    cw_notes: list[str],
) -> NetworkResults:
    warnings: list[str] = list(flow.warnings)
    warnings.extend(dropped_demand_warnings(network, flow))
    notes: list[str] = list(cw_notes)
    links: list[LinkResult] = []
    for link in network.links:
        la, lb = (link.a.junction, link.a.arm), (link.b.junction, link.b.arm)
        links.append(
            LinkResult(
                id=link.id,
                length_m=lengths[link.id],
                volume_ab_vph=flow.exits.get(la, 0.0),
                volume_ba_vph=flow.exits.get(lb, 0.0),
                queue_ab_m=max_queue.get((link.id, "ab"), 0.0),
                queue_ba_m=max_queue.get((link.id, "ba"), 0.0),
                spillback_ab=(link.id, "ab") in flagged,
                spillback_ba=(link.id, "ba") in flagged,
            )
        )
        for tag, up, down in (("ab", link.a, link.b), ("ba", link.b, link.a)):
            if (link.id, tag) in flagged:
                arm = next(a for a in _scenario(network, up.junction).approaches if a.id == up.arm)
                warnings.append(
                    f"Queue on {link.id} towards {down.junction} reaches {up.junction}: {up.junction}'s "
                    f"{heading_word(arm.bearing_deg)} exits are blocked"
                )
    warnings.extend(cw_warn)
    if not stable:
        notes.append("Capacity capping and spillback did not fully settle in 10 passes; figures are approximate")
    if any(f < 1.0 - 1e-9 for f in spill.values()):
        notes.append("Spillback cuts the upstream capacity into the blocked link in proportion to the overflow")
    for jid, r in results.items():
        warnings.extend(f"{jid}: {w}" for w in r.warnings)
        notes.extend(f"{jid}: {n}" for n in r.notes)

    vols = {jid: sum(m.volume_vph for m in r.movements) for jid, r in results.items()}
    total_v = sum(vols.values())
    avg = sum(vols[j] * r.avg_delay_s for j, r in results.items()) / total_v if total_v > 0 else 0.0
    bus_w = {j.id: vols[j.id] * analytic.bus_mix(j.scenario)[0] for j in network.junctions if j.id in vols}
    bus_tot = sum(w for jid, w in bus_w.items() if results[jid].bus_delay_s is not None)
    bus_avg = other_avg = None
    if bus_tot > 0:
        bus_avg = sum(w * (results[j].bus_delay_s or 0.0) for j, w in bus_w.items()) / bus_tot
        oth_w = {j: vols[j] - w for j, w in bus_w.items()}
        oth_tot = sum(w for j, w in oth_w.items() if results[j].other_delay_s is not None)
        if oth_tot > 0:
            other_avg = sum(w * (results[j].other_delay_s or 0.0) for j, w in oth_w.items()) / oth_tot
    any_signal = any(j.scenario.control.type == "signal" for j in network.junctions)
    table = analytic.LOS_SIGNAL if any_signal else analytic.LOS_UNSIG
    worst = max((r.worst_v_c for r in results.values()), default=0.0)
    return NetworkResults(
        network_name=network.name,
        engine="analytic",
        junctions=results,
        links=links,
        avg_delay_s=analytic._finite(avg, analytic.DELAY_CAP_S),
        total_delay_veh_h=analytic._finite(sum(r.total_delay_veh_h for r in results.values()), 1e9),
        throughput_vph=analytic._finite(flow.boundary_out, 1e9),
        worst_v_c=worst,
        los=analytic._los(avg, 0.0, table),  # type: ignore[arg-type]
        offsets_s={j.id: j.offset_s for j in network.junctions},
        warnings=warnings,
        notes=notes,
        bus_delay_s=analytic._finite(bus_avg, analytic.DELAY_CAP_S) if bus_avg is not None else None,
        other_delay_s=analytic._finite(other_avg, analytic.DELAY_CAP_S) if other_avg is not None else None,
    )


def compare_networks(
    baseline: Network, proposed: Network, engine: Literal["analytic", "sumo"] = "analytic"
) -> NetworkComparison:
    """Evaluate both networks; deltas are proposed minus baseline."""
    from imvt.engine import _summary

    rb = evaluate_network(baseline, engine)
    rp = evaluate_network(proposed, engine)
    delta = rp.avg_delay_s - rb.avg_delay_s
    pct = delta / rb.avg_delay_s * 100.0 if rb.avg_delay_s > 0 else None
    return NetworkComparison(
        baseline=rb,
        proposed=rp,
        delta_avg_delay_s=delta,
        delta_avg_delay_pct=pct,
        delta_total_delay_veh_h=rp.total_delay_veh_h - rb.total_delay_veh_h,
        summary=_summary(rb, rp, pct),  # type: ignore[arg-type]
    )
