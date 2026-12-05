"""Engine dispatcher and baseline/proposed comparison."""

from __future__ import annotations

from typing import Literal

from imvt.models import Comparison, Results, Scenario

_LOS_ORDER = "ABCDEF"


def evaluate(scenario: Scenario, engine: Literal["analytic", "sumo"] = "analytic") -> Results:
    """Evaluate a scenario with the chosen engine (sumo is imported lazily)."""
    if engine == "analytic":
        from imvt.engine import analytic

        return analytic.evaluate(scenario)
    if engine == "sumo":
        from imvt.engine import sumo

        return sumo.evaluate(scenario)
    raise ValueError(f"unknown engine {engine!r}")


def _summary(base: Results, prop: Results, pct: float | None) -> str:
    b, p = base.avg_delay_s, prop.avg_delay_s
    diff = p - b
    pct_txt = ""
    if pct is not None:
        sign = "+" if pct > 0 else "−" if pct < 0 else ""
        pct_txt = f" ({sign}{abs(round(pct))}%)"
    if abs(diff) < 0.5:
        first = f"Proposed design leaves average delay essentially unchanged at {round(p)} s per vehicle"
    else:
        verb = "cuts" if diff < 0 else "raises"
        first = (
            f"Proposed design {verb} average delay from {round(b)} s to {round(p)} s "
            f"per vehicle{pct_txt}"
        )
    bl, pl = base.los, prop.los
    if bl == pl:
        second = f"LOS stays {bl}."
    else:
        better = _LOS_ORDER.index(pl) < _LOS_ORDER.index(bl)
        second = f"LOS {'improves' if better else 'worsens'} {bl} → {pl}."
    return f"{first}; {second}"


def compare(
    baseline: Scenario, proposed: Scenario, engine: Literal["analytic", "sumo"] = "analytic"
) -> Comparison:
    """Evaluate both scenarios; deltas are proposed minus baseline."""
    rb = evaluate(baseline, engine)
    rp = evaluate(proposed, engine)
    delta = rp.avg_delay_s - rb.avg_delay_s
    pct = delta / rb.avg_delay_s * 100.0 if rb.avg_delay_s > 0 else None
    return Comparison(
        baseline=rb,
        proposed=rp,
        delta_avg_delay_s=delta,
        delta_avg_delay_pct=pct,
        delta_total_delay_veh_h=rp.total_delay_veh_h - rb.total_delay_veh_h,
        delta_worst_v_c=rp.worst_v_c - rb.worst_v_c,
        summary=_summary(rb, rp, pct),
    )
