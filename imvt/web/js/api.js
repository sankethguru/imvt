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

async function request(path, options = {}) {
  let res;
  try {
    res = await fetch(path, options);
  } catch (e) {
    throw new Error("Cannot reach the IMVT server. Check your connection and try again.");
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (!res.ok) {
    const msg = detailToText(data && data.detail) || `Request failed (HTTP ${res.status}).`;
    throw new Error(msg);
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
export const locate = (text) => post("/api/locate", { text });
export const junction = (lat, lon, radius_m = 120) =>
  request(`/api/junction?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&radius_m=${encodeURIComponent(radius_m)}`);
export const junctions = (lat, lon, radius_m = 150) =>
  request(`/api/junctions?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&radius_m=${encodeURIComponent(radius_m)}`);
export const template = (arms = 4) => request(`/api/template?arms=${encodeURIComponent(arms)}`);
export const evaluate = (scenario, engine = "analytic") => post("/api/evaluate", { scenario, engine });
export const compare = (baseline, proposed, engine = "analytic") => post("/api/compare", { baseline, proposed, engine });

export { detailToText };
