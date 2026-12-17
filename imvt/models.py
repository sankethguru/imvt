"""IMVT data contract.

This module is the single source of truth for data passed between the
importers (link parser, OSM), the engines (analytic, SUMO), the HTTP API
and the web UI. Do not change field names without updating SPEC.md.

Conventions
-----------
* Bearings are degrees clockwise from true north, in [0, 360).
  ``Approach.bearing_deg`` is the direction of the arm *as seen from the
  junction centre*, i.e. the direction traffic on that approach comes FROM.
* Traffic is left-hand (India). Roundabouts circulate clockwise.
  Turn destinations: ``left`` -> arm nearest bearing+90, ``through`` ->
  nearest bearing+180, ``right`` -> nearest bearing+270, ``u_turn`` -> same arm.
* Volumes are in vehicles per hour (veh/h). Engines convert to PCU/h using
  ``Scenario.vehicle_mix`` and ``Scenario.pcu_factors``.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

Turn = Literal["left", "through", "right", "u_turn"]
ControlType = Literal["signal", "roundabout", "uncontrolled"]
LOS = Literal["A", "B", "C", "D", "E", "F"]

VEHICLE_CLASSES = ("two_wheeler", "auto", "car", "taxi", "bus", "truck", "bicycle")

# Default PCU factors (approximate, after IRC:106-1990 urban values).
DEFAULT_PCU_FACTORS: dict[str, float] = {
    "two_wheeler": 0.5,
    "auto": 1.2,
    "car": 1.0,
    "taxi": 1.0,
    "bus": 2.2,
    "truck": 2.2,
    "bicycle": 0.4,
}

# Default vehicle mix: typical Indian urban arterial (fractions sum to 1).
DEFAULT_VEHICLE_MIX: dict[str, float] = {
    "two_wheeler": 0.55,
    "car": 0.21,
    "taxi": 0.04,
    "auto": 0.10,
    "bus": 0.04,
    "truck": 0.03,
    "bicycle": 0.03,
}


class BusLane(BaseModel):
    """A bus-only kerbside entry lane on one road (v0.10). Buses only; signals are the same for everyone."""

    start_m: float | None = Field(
        default=None, ge=0, le=2000,
        description="Distance from the junction where the bus lane begins (upstream end). None = the whole road.",
    )
    end_m: float = Field(
        default=30, ge=0, le=200,
        description="Setback: the bus lane stops this far before the junction so left-turners can move across",
    )
    compliance: float = Field(
        default=0.7, ge=0, le=1, description="Share of non-bus vehicles that keep out of the bus lane (0..1)"
    )

    @model_validator(mode="after")
    def _check_stretch(self) -> BusLane:
        if self.start_m is not None and self.start_m < self.end_m + 10:
            raise ValueError("bus lane must be at least 10 m long (start_m >= end_m + 10)")
        return self


class LaneChange(BaseModel):
    """A point along a road where the lane count changes (v0.11), with a smooth taper.

    `Approach.lanes` / `exit_lanes` are the counts AT the junction. A LaneChange at distance `s_m` from the junction
    says how many lanes that direction has BEYOND that point (farther from the junction), up to the next change.
    """

    s_m: float = Field(ge=5, le=2000, description="Distance from the junction along the road, in metres")
    direction: Literal["in", "out"] = Field(description="in = traffic towards the junction, out = away from it")
    lanes: int = Field(ge=1, le=8, description="Lane count beyond this point (farther from the junction)")
    taper_m: float | None = Field(
        default=None, ge=5, le=300, description="Length of the widening/narrowing; None = automatic from speed"
    )


RoadLevel = Literal["ground", "flyover", "flyover2", "underpass", "underpass2"]


class Approach(BaseModel):
    id: str = Field(min_length=1, max_length=16, description="Short unique id, e.g. 'N', 'SE', 'E2'")
    name: str = ""
    bearing_deg: float = Field(ge=0, lt=360)
    lanes: int = Field(default=2, ge=0, le=8, description="Inbound (entry) lanes; 0 if exit-only")
    exit_lanes: int = Field(default=2, ge=0, le=8)
    lane_width_m: float = Field(default=3.5, ge=2.5, le=5.0)
    free_left: bool = Field(
        default=False,
        description="Left turn may go without waiting for the signal (gives way); uses the normal junction corner",
    )
    kerb_lane_left_only: bool = Field(
        default=False, description="Kerbside entry lane is reserved for left turns (keeps a free left clear)"
    )
    speed_kmh: float = Field(default=40, ge=10, le=120, description="Speed limit on this road")
    parallel_group: str | None = Field(
        default=None,
        max_length=16,
        description=(
            "Roads sharing a group are parallel destinations (split carriageways, service roads, parallel roads): "
            "turning traffic is shared among them. Chosen by the user; never changed by angle."
        ),
    )
    corner_radius_m: float | None = Field(
        default=None, ge=3, le=50,
        description="Kerb corner radius where this road meets the junction (v0.12); None = automatic",
    )
    zebra: bool = Field(default=True, description="Draw a zebra crossing at this road's mouth (v0.12; visual only)")
    lane_changes: list[LaneChange] = Field(
        default_factory=list, description="Lane count changes along the road (v0.11), per direction"
    )
    bus_lane: BusLane | None = Field(
        default=None, description="Bus-only kerbside entry lane (v0.10); needs at least 2 entry lanes"
    )
    exit_only: bool = False
    median_m: float = Field(default=0, ge=0, le=30, description="Central divider width; 0 = painted centre line")
    length_m: float = Field(default=120, ge=15, le=2000, description="Drawn/simulated arm length (v0.13.2: up to 2 km)")
    attach_offset_m: tuple[float, float] = Field(
        default=(0.0, 0.0),
        description="Where this road joins the junction, in local metres (x east, y north) from the junction centre",
    )
    role: Literal["main", "service"] = "main"
    service_of: str | None = Field(default=None, description="For a service road: id of the main road it runs beside")
    flyover: bool = Field(
        default=False,
        description="Through traffic is grade-separated (flyover or underpass). Kept in sync with grade_sep.",
    )
    grade_sep: Literal["none", "flyover", "underpass"] = Field(
        default="none", description="How this main road's through traffic crosses the junction"
    )
    level: RoadLevel = Field(
        default="ground",
        description=(
            "Level this road runs at (v0.14.1, drawn roads): sets the draw order of its vehicles. "
            "v0.18: 'flyover2' / 'underpass2' are the second levels; "
            "plain 'flyover' / 'underpass' (older files) are level 1"
        ),
    )
    level_to: RoadLevel | None = Field(
        default=None,
        description="Level at the far end (v0.17): None or equal to `level` = plain road, different = ramp",
    )

    @model_validator(mode="after")
    def _sync_grade_sep(self) -> Approach:
        # older files only carry `flyover`; newer ones carry `grade_sep` (authoritative when not "none")
        if self.grade_sep == "none" and self.flyover:
            self.grade_sep = "flyover"
        self.flyover = self.grade_sep != "none"
        if self.level_to == self.level:
            self.level_to = None
        return self

    @model_validator(mode="after")
    def _check_lane_changes(self) -> Approach:
        seen = set()
        for lc in self.lane_changes:
            if lc.s_m >= self.length_m:
                raise ValueError(f"road {self.id}: a lane change at {lc.s_m:g} m is beyond the road's length")
            key = (lc.direction, round(lc.s_m, 1))
            if key in seen:
                raise ValueError(f"road {self.id}: two {lc.direction} lane changes at {lc.s_m:g} m")
            seen.add(key)
            if lc.direction == "in" and self.exit_only:
                raise ValueError(f"road {self.id}: an exit-only road has no incoming lanes to change")
            if lc.direction == "out" and self.exit_lanes == 0:
                raise ValueError(f"road {self.id}: an entry-only road has no outgoing lanes to change")
        self.lane_changes.sort(key=lambda c: (c.direction, c.s_m))
        return self

    @model_validator(mode="after")
    def _check_bus_lane(self) -> Approach:
        if self.bus_lane is not None and self.lanes < 2:
            raise ValueError(f"road {self.id}: a bus lane needs at least 2 entry lanes (one stays for other traffic)")
        return self
    shape: list[tuple[float, float]] = Field(
        default_factory=list,
        max_length=200,
        description=(
            "Optional road centreline breakpoints in local metres (x east, y north) from the junction centre outward, "
            "excluding the centre; the last point is the arm end. Empty = straight along bearing_deg for length_m. "
            "bearing_deg should equal the direction of the first segment."
        ),
    )


class Movement(BaseModel):
    from_approach: str
    turn: Turn
    volume_vph: float = Field(default=0, ge=0)
    allowed: bool = True
    grade_separated: bool = Field(default=False, description="Carried by flyover/underpass, bypasses junction")
    volume_source: Literal["estimated", "counted"] = "estimated"
    split: dict[str, float] | None = Field(
        default=None,
        description=(
            "Optional shares of this movement's traffic across parallel destination roads (approach id -> weight). "
            "None = automatic: parallel destinations share in proportion to their exit lanes."
        ),
    )


class MovementRef(BaseModel):
    from_approach: str
    turn: Turn


PlacementType = Literal["bus_stop", "barricade", "median_barrier", "kerb_railing", "speed_breaker", "lane_divider"]

# Who stops at a bus stop, and for how long (editable per stop).
DEFAULT_STOP_SHARE: dict[str, float] = {"bus": 1.0, "auto": 0.2, "taxi": 0.15, "car": 0.05, "two_wheeler": 0.02}
DEFAULT_DWELL_S: dict[str, float] = {"bus": 30, "auto": 15, "taxi": 20, "car": 20, "two_wheeler": 8}


class Placement(BaseModel):
    """An object built on a road (the Build palette).

    Position: ``s_m`` metres from the junction mouth along the road (on the entry side: upstream of the stop line;
    on the exit side: downstream of the junction), ``length_m`` for objects that cover a stretch.
    """

    id: str = Field(min_length=1, max_length=24)
    type: PlacementType
    road: str
    side: Literal["entry", "exit"] = "entry"
    s_m: float = Field(default=30, ge=0, le=2000)
    length_m: float = Field(default=0, ge=0, le=2000)
    lanes: list[int] = Field(default_factory=list, description="Lane indices covered (0 = kerbside); barricades only")
    # bus stop
    stop_kind: Literal["kerbside", "bay"] = "kerbside"
    buses_per_hour: float | None = Field(default=None, ge=0, le=600, description="None = buses in the road's mix")
    stop_share: dict[str, float] = Field(default_factory=lambda: dict(DEFAULT_STOP_SHARE))
    dwell_s: dict[str, float] = Field(default_factory=lambda: dict(DEFAULT_DWELL_S))
    # speed breaker
    speed_kmh: float = Field(default=15, ge=5, le=60)
    # lane divider (v0.12): sits on the line between lane `lane_line - 1` and lane `lane_line` (0 = kerbside lane)
    lane_line: int = Field(default=1, ge=1, le=7, description="Lane divider: lane line (1 = lanes 0|1)")
    divider_style: Literal["painted", "bollards", "concrete"] = Field(
        default="painted",
        description="painted = advisory (obeyed per lane discipline); bollards/concrete = no lane changes across it",
    )


class SignalPhase(BaseModel):
    name: str = ""
    green_s: float = Field(default=30, ge=5, le=180)
    movements: list[MovementRef] = Field(default_factory=list)


class Control(BaseModel):
    type: ControlType = "signal"
    # signal
    phases: list[SignalPhase] = Field(default_factory=list)
    amber_s: float = Field(default=3, ge=0, le=6)
    all_red_s: float = Field(default=2, ge=0, le=10)
    auto_timing: bool = Field(default=False, description="Recompute cycle/greens with Webster's method")
    # roundabout
    inscribed_diameter_m: float = Field(default=40, ge=10, le=200)
    circulating_lanes: int = Field(default=2, ge=1, le=4)


class Scenario(BaseModel):
    name: str = "Baseline"
    junction_name: str = ""
    lat: float | None = Field(default=None, ge=-90, le=90)
    lon: float | None = Field(default=None, ge=-180, le=180)
    approaches: list[Approach]
    movements: list[Movement] = Field(default_factory=list)
    control: Control = Field(default_factory=Control)
    vehicle_mix: dict[str, float] = Field(default_factory=lambda: dict(DEFAULT_VEHICLE_MIX))
    pcu_factors: dict[str, float] = Field(default_factory=lambda: dict(DEFAULT_PCU_FACTORS))
    analysis_period_h: float = Field(default=0.25, gt=0, le=2)
    objects: list[Placement] = Field(default_factory=list, description="Built objects: bus stops, barriers, signs")
    lane_discipline: float = Field(
        default=1.0, ge=0, le=1,
        description=(
            "Simulation behaviour: 1 = strict lane-based, "
            "0 = no lane discipline (vehicles use the whole carriageway)"
        ),
    )

    @model_validator(mode="after")
    def _check_refs(self) -> Scenario:
        ids = [a.id for a in self.approaches]
        if len(ids) < 2:
            raise ValueError("a junction needs at least 2 approaches")
        if len(set(ids)) != len(ids):
            raise ValueError("approach ids must be unique")
        idset = set(ids)
        seen: set[tuple[str, str]] = set()
        for m in self.movements:
            if m.from_approach not in idset:
                raise ValueError(f"movement references unknown approach {m.from_approach!r}")
            key = (m.from_approach, m.turn)
            if key in seen:
                raise ValueError(f"duplicate movement {key}")
            seen.add(key)
        for m in self.movements:
            if m.split is not None:
                bad = [k for k in m.split if k not in idset]
                if bad:
                    raise ValueError(f"movement {m.from_approach}:{m.turn} splits to unknown roads {bad}")
                if any(v < 0 for v in m.split.values()) or (m.split and sum(m.split.values()) <= 0):
                    raise ValueError(f"movement {m.from_approach}:{m.turn} split weights must be >= 0 and not all 0")
        for p in self.control.phases:
            for r in p.movements:
                if r.from_approach not in idset:
                    raise ValueError(f"phase references unknown approach {r.from_approach!r}")
        if len(ids) > 12:
            raise ValueError("a junction can have at most 12 roads")
        for a in self.approaches:
            if a.role == "service" and a.service_of is not None and a.service_of not in idset:
                raise ValueError(f"service road {a.id} refers to unknown road {a.service_of!r}")
            ox, oy = a.attach_offset_m
            if abs(ox) > 150 or abs(oy) > 150:
                raise ValueError(f"approach {a.id}: joining point is more than 150 m from the junction centre")
            for x, y in a.shape:
                if abs(x) > 2000 or abs(y) > 2000:
                    raise ValueError(f"approach {a.id}: shape point ({x}, {y}) is more than 2 km from the junction")
        oids: set[str] = set()
        for o in self.objects:
            if o.id in oids:
                raise ValueError(f"duplicate object id {o.id!r}")
            oids.add(o.id)
            if o.road not in idset:
                raise ValueError(f"object {o.id} is on unknown road {o.road!r}")
            for cls in set(o.stop_share) | set(o.dwell_s):
                if cls not in VEHICLE_CLASSES:
                    raise ValueError(f"object {o.id}: unknown vehicle class {cls!r}")
            if any(not 0 <= v <= 1 for v in o.stop_share.values()):
                raise ValueError(f"object {o.id}: stop shares must be between 0 and 1")
            if any(v < 0 or v > 600 for v in o.dwell_s.values()):
                raise ValueError(f"object {o.id}: dwell times must be 0-600 s")
        unknown = (set(self.vehicle_mix) | set(self.pcu_factors)) - set(VEHICLE_CLASSES)
        if unknown:
            raise ValueError(f"unknown vehicle classes: {sorted(unknown)}")
        if self.vehicle_mix and abs(sum(self.vehicle_mix.values()) - 1.0) > 0.02:
            raise ValueError("vehicle_mix fractions must sum to 1")
        return self

    def mean_pcu_per_vehicle(self) -> float:
        """Average PCU of one vehicle given the mix (falls back to defaults)."""
        mix = self.vehicle_mix or DEFAULT_VEHICLE_MIX
        return sum(frac * self.pcu_factors.get(cls, DEFAULT_PCU_FACTORS[cls]) for cls, frac in mix.items())


class MovementResult(BaseModel):
    from_approach: str
    turn: Turn
    to_approach: str | None = None
    split: dict[str, float] | None = Field(default=None, description="Destination shares used (sum 1) when split")
    volume_vph: float
    volume_pcu: float
    capacity_pcu: float
    v_c: float
    delay_s: float
    queue_m: float
    los: LOS
    grade_separated: bool = False


class ApproachResult(BaseModel):
    approach: str
    volume_vph: float
    delay_s: float
    v_c: float
    queue_m: float
    los: LOS


class SignalTiming(BaseModel):
    cycle_s: float
    greens_s: list[float]


class Results(BaseModel):
    scenario_name: str
    engine: Literal["analytic", "sumo"]
    movements: list[MovementResult]
    approaches: list[ApproachResult]
    avg_delay_s: float
    total_delay_veh_h: float
    throughput_vph: float
    worst_v_c: float
    los: LOS
    signal_timing: SignalTiming | None = None
    warnings: list[str] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list, description="Plain-language effects of built objects")
    bus_delay_s: float | None = Field(default=None, description="Average delay per bus (v0.10); None = no buses")
    other_delay_s: float | None = Field(default=None, description="Average delay per non-bus vehicle (v0.10)")


class Comparison(BaseModel):
    baseline: Results
    proposed: Results
    delta_avg_delay_s: float
    delta_avg_delay_pct: float | None
    delta_total_delay_veh_h: float
    delta_worst_v_c: float
    summary: str


class LatLon(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)


# --------------------------------------------------------------------------------------------------------------------
# Networks (v0.8): up to four junctions (a 2x2 grid) joined by link roads.
#
# Traffic is entered as Option A: veh/h entering from outside at each boundary arm (``inflows``) plus turn percentages
# at every arm (``turns``). Movement volumes inside each junction's Scenario are derived by the network solver
# (imvt/network.py) and overwritten on evaluation, so what leaves one junction is exactly what arrives at the next.
# --------------------------------------------------------------------------------------------------------------------

MAX_NETWORK_JUNCTIONS = 16  # v0.14: drawn road networks (interchanges have many merge/diverge points)
# v0.17.1: a plain road with no junction on it (a flyover passing over everything, a lone road) is modelled as a
# 2-arm "through" pseudo-junction (``NetJunction.kind == "road"``). Those do not count toward the 16-junction cap;
# the whole network may hold up to 24 entries.
MAX_NETWORK_ENTRIES = 24


class ArmRef(BaseModel):
    junction: str
    arm: str

    def key(self) -> str:
        return f"{self.junction}:{self.arm}"


class Link(BaseModel):
    """A link road joining arm ``a`` of one junction to arm ``b`` of another (both directions)."""

    id: str = Field(min_length=1, max_length=16)
    a: ArmRef
    b: ArmRef


class NetJunction(BaseModel):
    id: str = Field(min_length=1, max_length=8, description="e.g. J1")
    scenario: Scenario
    offset_s: float = Field(default=0, ge=0, le=300, description="Signal offset relative to the network clock")
    kind: Literal["junction", "road", "merge", "split"] = Field(
        default="junction",
        description=(
            '"road" = a 2-arm pseudo-junction: a road that meets nothing at its level (uncontrolled). '
            '"merge" / "split" (v0.18) = a junction where a ramp joins / leaves a road: '
            "an ordinary junction, shown in an accent colour"
        ),
    )
    label: str | None = Field(
        default=None, max_length=8, description='Short display label, e.g. "M1" (merge) or "S1" (split)'
    )
    accel_m: float | None = Field(
        default=None,
        ge=60,
        le=250,
        description="Merge point: length of the acceleration lane beside the road (v0.18.1, default 120 m)",
    )


class GreenWave(BaseModel):
    enabled: bool = False
    route: list[str] = Field(default_factory=list, description="Junction ids in travel order along the corridor")
    speed_kmh: float = Field(default=30, ge=10, le=80)
    direction: Literal["forward", "both"] = "both"


class Network(BaseModel):
    name: str = "Network"
    junctions: list[NetJunction]
    links: list[Link] = Field(default_factory=list)
    inflows: dict[str, float] = Field(
        default_factory=dict, description='veh/h entering from outside, keyed "J1:N" (boundary arms only)'
    )
    turns: dict[str, dict[str, float]] = Field(
        default_factory=dict,
        description='Turn percentages per arm, keyed "J1:N" -> {"left": 20, "through": 60, "right": 20}; normalised',
    )
    green_wave: GreenWave = Field(default_factory=GreenWave)

    @model_validator(mode="after")
    def _check_network(self) -> Network:
        real = sum(1 for j in self.junctions if j.kind != "road")
        if not 1 <= len(self.junctions) <= MAX_NETWORK_ENTRIES or real > MAX_NETWORK_JUNCTIONS:
            raise ValueError(
                f"a network has 1 to {MAX_NETWORK_JUNCTIONS} junctions "
                f"(plus roads without junctions, {MAX_NETWORK_ENTRIES} in all)"
            )
        jids = [j.id for j in self.junctions]
        if len(set(jids)) != len(jids):
            raise ValueError("junction ids must be unique")
        arms = {j.id: {a.id for a in j.scenario.approaches} for j in self.junctions}
        used: set[str] = set()
        lids: set[str] = set()
        for link in self.links:
            if link.id in lids:
                raise ValueError(f"duplicate link id {link.id!r}")
            lids.add(link.id)
            if link.a.junction == link.b.junction:
                raise ValueError(f"link {link.id} must join two different junctions")
            for end in (link.a, link.b):
                if end.junction not in arms or end.arm not in arms[end.junction]:
                    raise ValueError(f"link {link.id} refers to unknown arm {end.key()}")
                if end.key() in used:
                    raise ValueError(f"arm {end.key()} is already joined by another link")
                used.add(end.key())
        all_arms = {f"{j}:{a}" for j, ids in arms.items() for a in ids}
        for key in self.inflows:
            if key not in all_arms:
                raise ValueError(f"inflow for unknown arm {key!r}")
            if key in used:
                raise ValueError(f"inflow given for {key!r}, but that arm is a link road (its traffic is derived)")
            if self.inflows[key] < 0:
                raise ValueError(f"inflow for {key} must be >= 0")
        for key, pct in self.turns.items():
            if key not in all_arms:
                raise ValueError(f"turn percentages for unknown arm {key!r}")
            bad = set(pct) - {"left", "through", "right", "u_turn"}
            if bad or any(v < 0 for v in pct.values()):
                raise ValueError(f"turn percentages for {key} must be non-negative left/through/right/u_turn values")
        for jid in self.green_wave.route:
            if jid not in arms:
                raise ValueError(f"green wave route refers to unknown junction {jid!r}")
        return self


class LinkResult(BaseModel):
    id: str
    length_m: float
    volume_ab_vph: float
    volume_ba_vph: float
    queue_ab_m: float
    queue_ba_m: float
    spillback_ab: bool = False
    spillback_ba: bool = False


class NetworkResults(BaseModel):
    network_name: str
    engine: Literal["analytic", "sumo"]
    junctions: dict[str, Results]
    links: list[LinkResult]
    avg_delay_s: float
    total_delay_veh_h: float
    throughput_vph: float
    worst_v_c: float
    los: LOS
    offsets_s: dict[str, float] = Field(default_factory=dict)
    warnings: list[str] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)
    bus_delay_s: float | None = None
    other_delay_s: float | None = None


class NetworkComparison(BaseModel):
    baseline: NetworkResults
    proposed: NetworkResults
    delta_avg_delay_s: float
    delta_avg_delay_pct: float | None
    delta_total_delay_veh_h: float
    summary: str
