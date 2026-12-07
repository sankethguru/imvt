"""Green wave (signal coordination) for a corridor of linked junctions.

Pure functions, mirrored in JavaScript (``web/js/greenwave.js``); the two are parity-tested against
``web-tests/greenwave-v08.json``. See ``docs/methodology.md`` ("Networks and coordination").

Model
-----
* The route is an ordered list of junction ids; consecutive junctions must be joined by a link. Distance along
  the route is the sum of the link lengths (arm a ``length_m`` + arm b ``length_m``); travel time
  is distance / speed.
* Common cycle ``C`` = the largest cycle of the route junctions (each junction's Webster cycle when its
  ``auto_timing`` is on). Every route junction's phase times (green + amber + all-red) are scaled by ``C / cycle`` so
  all share ``C``.
* A junction's signal clock starts its cycle (phase 1) at network time ``offset_s + n C``. Its coordinated green
  starts ``s`` seconds into the cycle, where ``s`` is the start of the first phase that serves the through movement
  from the entry arm. Forward (route order) the entry arm is the arm linked to the previous junction (for the first
  junction: the arm whose through movement leaves along the route). Backward it is the arm linked to the next
  junction (for the last junction: the arm whose through movement leaves along the route).
* Forward ideal: ``offset_k + s_k = offset_1 + s_1 + D_k / v`` (mod C). The first junction keeps offset 0.
* ``direction="both"``: pick integer offsets (1 s steps) minimising the sum over junctions and both directions of the
  squared misalignment, each wrapped to [-C/2, C/2). The route's last junction is searched in the outer loop; each
  middle junction is then independent. Ties go to the smallest offset.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

from imvt import network as net
from imvt.engine import analytic, geometry
from imvt.models import NetJunction, Network, Scenario

MIN_GREEN_S = 5.0  # SignalPhase.green_s lower bound
MAX_GREEN_S = 180.0
CYCLE_EQUAL_TOL_S = 0.5  # route cycles closer than this count as one common cycle
ALIGN_TOL_FRACTION = 0.5  # a coordinated movement is "aligned" within +/- this fraction of its green


def _round_half_up(x: float) -> int:
    return math.floor(x + 0.5)


def wrap(x: float, cycle: float) -> float:
    """Wrap ``x`` into [-cycle/2, cycle/2)."""
    return ((x + cycle / 2.0) % cycle) - cycle / 2.0


# --------------------------------------------------------------------------------------------------------------------
# route geometry
# --------------------------------------------------------------------------------------------------------------------
@dataclass
class RouteJunction:
    id: str
    scenario: Scenario
    in_arm: str | None  # arm linked to the previous route junction (first junction: opposite of out_arm)
    out_arm: str | None  # arm linked to the next route junction (last junction: where through leaves)
    dist_m: float = 0.0  # distance from the first route junction


def _through_source(sc: Scenario, target_arm: str) -> str | None:
    """The arm whose through movement leaves via ``target_arm`` (entry lanes required)."""
    for a in sc.approaches:
        if a.id != target_arm and a.lanes > 0 and geometry.destination(sc, a.id, "through") == target_arm:
            return a.id
    return None


def route_info(network: Network) -> list[RouteJunction]:
    """Route junctions with their corridor arms and distances. Raises ``ValueError`` for an unusable route."""
    route = network.green_wave.route
    if len(route) < 2:
        raise ValueError("a green wave needs a route of at least 2 junctions")
    if len(set(route)) != len(route):
        raise ValueError("a green wave route cannot visit a junction twice")
    byid = {j.id: j for j in network.junctions}
    out: list[RouteJunction] = []
    dist = 0.0
    prev_arm: str | None = None
    for k, jid in enumerate(route):
        j = byid[jid]
        sc = j.scenario
        if sc.control.type != "signal" or not sc.control.phases:
            raise ValueError(f"green wave route junction {jid} is not signal-controlled")
        in_arm = prev_arm
        out_arm: str | None = None
        if k + 1 < len(route):
            found = net.link_between(network, jid, route[k + 1])
            if found is None:
                raise ValueError(f"green wave route: {jid} and {route[k + 1]} are not joined by a link")
            link, mine, theirs = found
            out_arm = mine
            prev_arm = theirs
            length = net.link_length_m(network, link)
        else:
            length = 0.0
        if k == 0:
            in_arm = _through_source(sc, out_arm) if out_arm else None
        elif out_arm is None:
            out_arm = geometry.destination(sc, in_arm, "through") if in_arm else None
        out.append(RouteJunction(id=jid, scenario=sc, in_arm=in_arm, out_arm=out_arm, dist_m=dist))
        dist += length
    return out


def _timing(j: NetJunction, solved: Network | None) -> tuple[list[float], float]:
    """Greens and cycle used by the junction (Webster when ``auto_timing``; needs solved volumes)."""
    ctl = j.scenario.control
    if ctl.auto_timing:
        sc = j.scenario
        if solved is not None:
            sc = next(x.scenario for x in solved.junctions if x.id == j.id)
        t = analytic.webster_timing(sc)
        return list(t.greens_s), t.cycle_s
    greens = [p.green_s for p in ctl.phases]
    return greens, sum(g + ctl.amber_s + ctl.all_red_s for g in greens)


def scale_greens(sc: Scenario, greens: list[float], cycle: float) -> list[float]:
    """Scale phase times (green + amber + all-red) so they add up to ``cycle``; greens stay in [5, 180]."""
    ctl = sc.control
    lost = ctl.amber_s + ctl.all_red_s
    total = sum(g + lost for g in greens)
    k = cycle / total if total > 0 else 1.0
    return [min(MAX_GREEN_S, max(MIN_GREEN_S, (g + lost) * k - lost)) for g in greens]


def _phase_of(sc: Scenario, arm: str | None, greens: list[float]) -> tuple[float, float]:
    """(start of the first phase serving ``arm`` through, its green) within the cycle; (0, 0) when none."""
    if arm is None:
        return 0.0, 0.0
    ctl = sc.control
    t = 0.0
    for p, g in zip(ctl.phases, greens, strict=True):
        if any(r.from_approach == arm and r.turn == "through" for r in p.movements):
            return t, g
        t += g + ctl.amber_s + ctl.all_red_s
    return 0.0, 0.0


def _directions(network: Network) -> list[str]:
    return ["forward", "backward"] if network.green_wave.direction == "both" else ["forward"]


def _entry_arm(rj: RouteJunction, k: int, n: int, direction: str) -> str | None:
    """Entry arm of the coordinated through movement at route position ``k`` for a direction."""
    if direction == "forward":
        return rj.in_arm
    # backward: entry from the next junction; the last junction is entered from the arm opposite in_arm
    if k == n - 1:
        return _through_source(rj.scenario, rj.in_arm) if rj.in_arm else None
    return rj.out_arm


# --------------------------------------------------------------------------------------------------------------------
# plan
# --------------------------------------------------------------------------------------------------------------------
@dataclass
class GreenWavePlan:
    route: list[str]
    cycle_s: float
    speed_kmh: float
    direction: str
    offsets_s: dict[str, float]
    greens_s: dict[str, list[float]]
    distances_m: dict[str, float]
    travel_s: dict[str, float]
    warnings: list[str] = field(default_factory=list)
    suggested_speed_kmh: float | None = None  # slowest speed limit along the route's links (``Approach.speed_kmh``)

    def as_dict(self) -> dict:
        return {
            "route": self.route,
            "cycle_s": self.cycle_s,
            "speed_kmh": self.speed_kmh,
            "direction": self.direction,
            "offsets_s": self.offsets_s,
            "greens_s": self.greens_s,
            "distances_m": self.distances_m,
            "travel_s": self.travel_s,
            "warnings": self.warnings,
            "suggested_speed_kmh": self.suggested_speed_kmh,
        }


def _search_offsets(
    n: int, cycle: float, fwd_target: list[float], bwd_target: list[float] | None, s_f: list[float], s_b: list[float]
) -> list[float]:
    """Integer offsets (1 s steps) for route positions 0..n-1 minimising the squared misalignment.

    Forward misalignment at k: wrap(o_k + s_f[k] - (o_0 + s_f[0]) - F_k), F_k = fwd_target[k].
    Backward at k:            wrap(o_k + s_b[k] - (o_{n-1} + s_b[n-1]) - B_k), B_k = bwd_target[k].
    """
    if bwd_target is None:
        return [float(_round_half_up(wrap_pos(fwd_target[k] + s_f[0] - s_f[k], cycle))) for k in range(n)]
    steps = max(1, _round_half_up(cycle))
    best_cost = math.inf
    best: list[float] = []

    def f_err(k: int, ok: float) -> float:
        return wrap(ok + s_f[k] - s_f[0] - fwd_target[k], cycle)

    def b_err(k: int, ok: float, olast: float) -> float:
        return wrap(ok + s_b[k] - (olast + s_b[n - 1]) - bwd_target[k], cycle)

    for last in range(steps):
        olast = float(last)
        if n == 1:
            continue
        cost = f_err(n - 1, olast) ** 2  # b_err(n-1) is zero by definition
        offs = [0.0] * n
        offs[n - 1] = olast
        cost += b_err(0, 0.0, olast) ** 2
        for k in range(1, n - 1):
            kb, kc = 0.0, math.inf
            for o in range(steps):
                c = f_err(k, float(o)) ** 2 + b_err(k, float(o), olast) ** 2
                if c < kc - 1e-9:
                    kb, kc = float(o), c
            offs[k] = kb
            cost += kc
        if cost < best_cost - 1e-9:
            best_cost, best = cost, offs
    return best


def wrap_pos(x: float, cycle: float) -> float:
    """``x`` modulo ``cycle`` in [0, cycle)."""
    return x % cycle


def suggested_speed_kmh(network: Network, route: list[str] | None = None) -> float | None:
    """The speed to suggest for a green wave: the lowest speed limit on the links joining consecutive route
    junctions. None when the route has no links."""
    ids = list(route if route is not None else network.green_wave.route)
    speeds = []
    for ja, jb in zip(ids, ids[1:], strict=False):
        found = net.link_between(network, ja, jb)
        if found is not None:
            speeds.append(net.link_speed_kmh(network, found[0]))
    return min(speeds) if speeds else None


def green_wave_plan(network: Network) -> GreenWavePlan:
    """Offsets, common cycle and scaled greens for the network's green-wave route (ignores ``enabled``).

    Raises ``ValueError`` when the route is unusable (fewer than 2 junctions, not linked, not signal-controlled).
    """
    gw = network.green_wave
    info = route_info(network)
    solved = None
    if any(j.scenario.control.auto_timing for j in network.junctions if j.id in gw.route):
        solved = net.solve_volumes(network)
    byid = {j.id: j for j in network.junctions}
    timings = {rj.id: _timing(byid[rj.id], solved) for rj in info}
    cycle = max(c for _, c in timings.values())
    greens = {rj.id: scale_greens(rj.scenario, timings[rj.id][0], cycle) for rj in info}
    n = len(info)
    v = gw.speed_kmh / 3.6
    warnings: list[str] = []
    s_f: list[float] = []
    s_b: list[float] = []
    for k, rj in enumerate(info):
        for direction, bucket in (("forward", s_f), ("backward", s_b)):
            arm = _entry_arm(rj, k, n, direction)
            if arm is None and (direction == "forward" or gw.direction == "both"):
                warnings.append(f"{rj.id}: no straight-through road along the route ({direction}); phase start ignored")
            bucket.append(_phase_of(rj.scenario, arm, greens[rj.id])[0])
    suggested = suggested_speed_kmh(network)
    if suggested is not None and gw.speed_kmh > suggested + 5:
        warnings.append(
            f"Green wave speed {gw.speed_kmh:.0f} km/h is above the {suggested:.0f} km/h limit on the route; "
            f"{suggested:.0f} km/h is suggested"
        )
    dist = [rj.dist_m for rj in info]
    total = dist[-1]
    fwd_target = [d / v for d in dist]
    bwd_target = [(total - d) / v for d in dist] if gw.direction == "both" else None
    offs = _search_offsets(n, cycle, fwd_target, bwd_target, s_f, s_b)
    for k, o in enumerate(offs):
        if o >= 300.0:
            warnings.append(f"{info[k].id}: offset {o:.0f} s exceeds 300 s; wrapped")
            offs[k] = o % 300.0
    return GreenWavePlan(
        route=list(gw.route),
        cycle_s=cycle,
        speed_kmh=gw.speed_kmh,
        direction=gw.direction,
        offsets_s={rj.id: o for rj, o in zip(info, offs, strict=True)},
        greens_s=greens,
        distances_m={rj.id: rj.dist_m for rj in info},
        travel_s={rj.id: t for rj, t in zip(info, fwd_target, strict=True)},
        warnings=warnings,
        suggested_speed_kmh=suggested,
    )


def green_wave_offsets(network: Network) -> dict[str, float]:
    """``{junction id: offset_s}`` for the route junctions (whole seconds; the first junction is 0)."""
    return green_wave_plan(network).offsets_s


def apply_green_wave(network: Network) -> tuple[Network, GreenWavePlan]:
    """A copy of the network with the plan applied: offsets, scaled greens, fixed timing, ``enabled`` on."""
    plan = green_wave_plan(network)
    out = network.model_copy(deep=True)
    for j in out.junctions:
        if j.id not in plan.offsets_s:
            continue
        j.offset_s = plan.offsets_s[j.id]
        for p, g in zip(j.scenario.control.phases, plan.greens_s[j.id], strict=True):
            p.green_s = g
        j.scenario.control.auto_timing = False
    out.green_wave.enabled = True
    return out, plan


# --------------------------------------------------------------------------------------------------------------------
# which movements are coordinated (for the analytic engine)
# --------------------------------------------------------------------------------------------------------------------
def coordinated_movements(network: Network) -> tuple[dict[str, set[tuple[str, str]]], list[str], list[str]]:
    """Through movements that get arrival type 4, as ``({junction: {(arm, "through")}}, warnings, notes)``.

    Needs ``green_wave.enabled`` and a valid route. A movement is coordinated when it has an upstream signal on the
    route in that direction (the first junction of each direction does not), the route junctions share one cycle
    (within 0.5 s) and the signal offsets put the green within +/- half its length of the platoon's arrival. Anything
    else is reported in ``warnings`` and stays arrival type 3.
    """
    gw = network.green_wave
    if not gw.enabled or len(gw.route) < 2:
        return {}, [], []
    try:
        info = route_info(network)
    except ValueError as exc:
        return {}, [f"Green wave ignored: {exc}"], []
    byid = {j.id: j for j in network.junctions}
    timings = {rj.id: _timing(byid[rj.id], network) for rj in info}
    cycles = [c for _, c in timings.values()]
    if max(cycles) - min(cycles) > CYCLE_EQUAL_TOL_S:
        txt = ", ".join(f"{rj.id} {timings[rj.id][1]:.0f} s" for rj in info)
        msg = f"Green wave not active: the route junctions have different cycles ({txt}); press Green wave to set one"
        return {}, [msg], []
    cycle = cycles[0]
    n = len(info)
    v = gw.speed_kmh / 3.6
    dist = [rj.dist_m for rj in info]
    total = dist[-1]
    result: dict[str, set[tuple[str, str]]] = {}
    warnings: list[str] = []
    notes: list[str] = []
    for direction in _directions(network):
        order = list(range(n)) if direction == "forward" else list(range(n - 1, -1, -1))
        ref = order[0]
        s_ref, _ = _phase_of(info[ref].scenario, _entry_arm(info[ref], ref, n, direction), timings[info[ref].id][0])
        for k in order[1:]:
            rj = info[k]
            arm = _entry_arm(rj, k, n, direction)
            if arm is None:
                continue
            travel = (dist[k] if direction == "forward" else total - dist[k]) / v
            s_k, g_k = _phase_of(rj.scenario, arm, timings[rj.id][0])
            err = wrap(
                byid[rj.id].offset_s + s_k - (byid[info[ref].id].offset_s + s_ref) - travel,
                cycle,
            )
            exit_arm = rj.out_arm if direction == "forward" else rj.in_arm
            straight = exit_arm is None or geometry.destination(rj.scenario, arm, "through") == exit_arm
            if not straight:
                warnings.append(f"{rj.id}: the green wave route turns here; no progression on {arm}")
                continue
            tol = max(2.0, ALIGN_TOL_FRACTION * g_k)
            if abs(err) <= tol:
                result.setdefault(rj.id, set()).add((arm, "through"))
            else:
                warnings.append(
                    f"{rj.id}: offset is {abs(err):.0f} s off the green wave ({direction}); platoons are not "
                    "progressed (press Green wave to realign)"
                )
    if result:
        notes.append(
            f"Green wave {' > '.join(gw.route)} at {gw.speed_kmh:.0f} km/h, cycle {cycle:.0f} s: coordinated through "
            "movements use HCM arrival type 4"
        )
    return result, warnings, notes
