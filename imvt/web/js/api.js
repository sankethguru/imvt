// Thin fetch wrappers for the IMVT API. Errors become readable Error messages.

function detailToText(detail) {
  if (detail == null) return "";
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((d) => {
        if (typeof d === "string") return d;
        const loc = Array.isArray(d.loc) ? d.loc.filter((x) => x !== "body").join(".") : "";
        return loc ? `${loc}: ${d.msg}` : d.msg || JSON.stringify(d);
      })
      .join("; ");
  }
  return typeof detail === "object" ? JSON.stringify(detail) : String(detail);
}

/** Error from the API: `status`, machine `code` (e.g. "map_server_unavailable", "no_junction"), and `fallback` (a Scenario) when given. */
export class ApiError extends Error {
  constructor(message, { status = 0, code = null, fallback = null, network = false } = {}) {
    super(message);
    this.name = "ApiError";
    this.status = status; this.code = code; this.fallback = fallback; this.network = network;
  }
}

async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(path, options);
  } catch (e) {
    throw new ApiError("Cannot reach the IMVT server. Check your connection and try again.", { network: true });
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!res.ok) {
    // FastAPI nests custom bodies under `detail` when raised via HTTPException(detail={...}); accept both shapes
    const body = data && data.detail && typeof data.detail === "object" && !Array.isArray(data.detail) ? { ...data, ...data.detail } : data;
    const msg = detailToText(body && body.detail) || `Request failed (HTTP ${res.status}).`;
    throw new ApiError(msg, { status: res.status, code: (body && body.code) || null, fallback: (body && body.fallback) || null });
  }
  return data;
}

function post(path, body) {
  return request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export const health = () => request("/api/health");
export const config = () => request("/api/config");
export const locate = (text) => post("/api/locate", { text });
export const junction = (lat, lon, radius_m = 120) =>
  request(`/api/junction?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&radius_m=${encodeURIComponent(radius_m)}`);
export const junctions = (lat, lon, radius_m = 150) =>
  request(`/api/junctions?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&radius_m=${encodeURIComponent(radius_m)}`);
export const template = (arms = 4) => request(`/api/template?arms=${encodeURIComponent(arms)}`);
export const evaluate = (scenario, engine = "analytic") => post("/api/evaluate", { scenario, engine });
export const compare = (baseline, proposed, engine = "analytic") => post("/api/compare", { baseline, proposed, engine });

// v0.8 networks
export const networkEvaluate = (network, engine = "analytic") => post("/api/network/evaluate", { network, engine });
export const networkCompare = (baseline, proposed, engine = "analytic") => post("/api/network/compare", { baseline, proposed, engine });
export const networkSolve = (network) => post("/api/network/solve", { network });
export const networkGreenwave = (network) => post("/api/network/greenwave", { network });
export const networkNearby = (lat, lon, radius_m = 400, max = 3) =>
  request(`/api/network/nearby?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&radius_m=${encodeURIComponent(radius_m)}&max=${encodeURIComponent(max)}`);

export { detailToText };
