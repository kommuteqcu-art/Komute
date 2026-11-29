// Trip map tabs (Commute / Drive / Walk / Bike): road paths, alternative routes, turn list, Start navigation.
// Road paths are separate from the public-transit itineraries.
(function (K) {
  const S = K.state, $ = (id) => document.getElementById(id);
  const TRAVEL = { drive: "driving", walk: "walking", bike: "bicycling" };
  let km, mode = "commute", pts = null, routes = {}, sel = 0, run = 0;
  let commute = { options: [], selected: 0 };
  const snappedOptions = new WeakMap();
  let lastDrawn = null;
  const rail = new Set(["mrt3", "lrt1", "lrt2", "train"]);

  // Google supplies localized instructions, while OSRM steps use Komute's translations.
  function say(s) {
    if (s.instructions) return s.instructions;
    const m = s.maneuver, name = s.name || "";
    if (m.type === "depart") return name ? K.t("turn.departOn", { n: name }) : K.t("turn.depart");
    if (m.type === "arrive") return K.t("turn.arrive");
    if (/roundabout|rotary/.test(m.type)) return name ? K.t("turn.roundaboutOnto", { n: name }) : K.t("turn.roundabout");
    const key = { left: "left", right: "right", "slight left": "slightLeft", "slight right": "slightRight", "sharp left": "sharpLeft",
      "sharp right": "sharpRight", straight: "straight", uturn: "uturn" }[m.modifier] || "continue";
    return name ? K.t("turn." + key + "Onto", { n: name }) : K.t("turn." + key);
  }
  function turnIcon(s) {
    if (s.icon) return s.icon;
    const m = s.maneuver;
    if (m.type === "arrive") return "bi-flag-fill";
    if (/roundabout|rotary/.test(m.type)) return "bi-arrow-repeat";
    return { left: "bi-arrow-90deg-left", right: "bi-arrow-90deg-right", "slight left": "bi-arrow-up-left", "slight right": "bi-arrow-up-right",
      "sharp left": "bi-arrow-return-left", "sharp right": "bi-arrow-return-right", uturn: "bi-arrow-counterclockwise" }[m.modifier] || "bi-arrow-up";
  }

  function gmaps(travel, nav) {
    const q = (p, t) => (p ? p.latitude + "," + p.longitude : encodeURIComponent(t + ", Quezon City"));
    return `https://www.google.com/maps/dir/?api=1&origin=${q(pts && pts[0], S.origin)}&destination=${q(pts && pts[1], S.destination)}&travelmode=${travel}${nav ? "&dir_action=navigate" : ""}`;
  }

  function transitPath(option, endpoints) {
    const valid = (p) => p && Number.isFinite(p[0]) && Number.isFinite(p[1]);
    const segments = [];
    let previous = endpoints?.[0] && K.geo.ll(endpoints[0]);
    const addLink = (from, to) => {
      if (valid(from) && valid(to) && (from[0] !== to[0] || from[1] !== to[1])) {
        segments.push({ coordinates: [from, to], dashed: true, profile: "walk" });
      }
    };
    for (const step of option.steps) {
      if (step.kind !== "ride") continue;
      const coordinates = (step.path || [
        step.fromPt && [step.fromPt.lng, step.fromPt.lat], step.toPt && [step.toPt.lng, step.toPt.lat]
      ]).filter(valid);
      if (coordinates.length < 2) { previous = null; continue; }
      addLink(previous, coordinates[0]);
      const onRoad = !rail.has(step.mode);
      segments.push({ coordinates, profile: onRoad ? "drive" : null, dashed: onRoad });
      previous = coordinates[coordinates.length - 1];
    }
    if (!segments.length) return null;
    if (endpoints?.[1]) addLink(previous, K.geo.ll(endpoints[1]));
    return { segments };
  }

  // The road router sometimes drives to a stop that sits off the road and comes straight back, which draws small
  // blobs and loops. Cut out any piece that returns to (nearly) the same spot a short time later.
  function trimLoops(coords) {
    const out = [], n = coords.length, cos = Math.cos(coords[0][1] * Math.PI / 180);
    const near = (a, b) => Math.hypot((a[0] - b[0]) * 111320 * cos, (a[1] - b[1]) * 110540) < 25;
    for (let i = 0; i < n; i++) {
      out.push(coords[i]);
      for (let j = Math.min(n - 1, i + 120); j > i + 2; j--) {
        if (near(coords[i], coords[j])) { i = j - 1; break; }
      }
    }
    return out.length >= 2 ? out : coords;
  }

  // The main road between where you board and where you get off: the road route, cut to those two spots.
  // Used only when every ride is on the road and both spots lie close to that road.
  function mainRoadPath(option, drive) {
    const coords = drive?.geometry?.coordinates;
    const rides = option.steps.filter((x) => x.kind === "ride");
    if (!coords || coords.length < 2 || !rides.length || rides.some((x) => rail.has(x.mode))) return null;
    const end = (x, last) => (x.path && x.path.length ? x.path[last ? x.path.length - 1 : 0] : (last ? x.toPt : x.fromPt) && [(last ? x.toPt : x.fromPt).lng, (last ? x.toPt : x.fromPt).lat]);
    const a = end(rides[0], false), b = end(rides[rides.length - 1], true);
    if (!a || !b) return null;
    const near = (pt) => { let bi = 0, bd = Infinity; coords.forEach((c, i) => { const d = Math.hypot((c[0] - pt[0]) * 108000, (c[1] - pt[1]) * 110540); if (d < bd) { bd = d; bi = i; } }); return { i: bi, d: bd }; };
    const na = near(a), nb = near(b);
    if (na.d > 700 || nb.d > 700 || nb.i - na.i < 2) return null;
    return { segments: [{ coordinates: coords.slice(na.i, nb.i + 1), dashed: true }] };
  }

  function snappedPath(option, fallback) {
    if (!fallback?.segments.some((segment) => segment.profile)) return fallback;
    const key = JSON.stringify(fallback.segments);
    const cached = snappedOptions.get(option);
    if (cached?.key === key) return cached.path;

    const request = { key, path: fallback };
    snappedOptions.set(option, request);
    Promise.all(fallback.segments.map(async (segment) => {
      if (!segment.profile) return segment;
      const waypoints = segment.coordinates.filter(([lng, lat], i, points) =>
        !i || lng !== points[i - 1][0] || lat !== points[i - 1][1]);
      if (waypoints.length < 2) return segment;
      const shape = await K.api.roadPath(segment.profile, waypoints).catch(() => null);
      return shape ? { ...segment, coordinates: trimLoops(shape), dashed: segment.profile === "walk" || segment.profile === "bike", snapped: true } : segment;
    })).then((segments) => {
      if (snappedOptions.get(option) !== request) return;
      request.path = { segments };
      if (mode === "commute" && commute.options[commute.selected] === option && K.app.currentView() === "results") {
        renderCommute();
      }
    });
    return request.path;
  }

  // Turn the chosen commute plan (walk, tricycle, jeep, bus...) into a route that live navigation can follow.
  function commuteRoute() {
    const o = commute.options[commute.selected], endpoints = S.ai.guide?.endpoints || pts;
    const coords = [];
    for (const g of (lastDrawn && lastDrawn.segments) || []) for (const c of g.coordinates || []) {
      const l = coords[coords.length - 1];
      if (Number.isFinite(c[0]) && Number.isFinite(c[1]) && (!l || l[0] !== c[0] || l[1] !== c[1])) coords.push(c);
    }
    if (!o || coords.length < 2) return null;
    const icon = { start: "bi-geo-alt-fill", arrive: "bi-flag-fill", transfer: "bi-arrow-left-right", walk: "bi-person-walking" };
    const ridePt = (st) => st.fromPt && [st.fromPt.lng, st.fromPt.lat];
    const steps = [];
    o.steps.forEach((st, i) => {
      let loc = st.kind === "start" ? coords[0] : st.kind === "arrive" ? coords[coords.length - 1] : ridePt(st);
      if (!loc) { const nx = o.steps.slice(i + 1).find((x) => ridePt(x)); loc = nx ? ridePt(nx) : null; }
      if (!loc || !st.text) return;
      steps.push({ instructions: st.text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(), distance: 0,
        icon: icon[st.kind] || (st.kind === "ride" ? (st.mode === "walk" ? icon.walk : "bi-bus-front") : "bi-arrow-up"),
        maneuver: { type: st.kind === "arrive" ? "arrive" : i === 0 ? "depart" : "turn", location: loc } });
    });
    if (steps.length < 2) return null;
    const dist = K.geo.cumulative(coords).at(-1);
    const nums = String(o.duration || "").match(/\d+/g);
    const mins = nums ? nums.reduce((a, n) => a + Number(n), 0) / nums.length : dist / 1000 / 15 * 60;
    return { geometry: { type: "LineString", coordinates: coords }, legs: [{ steps }], duration: mins * 60, distance: dist };
  }

  function renderCommute(fit = false) {
    const { options, selected, onPick } = commute;
    const endpoints = S.ai.guide?.endpoints || pts;
    // Guide line when a plan has no usable stop coordinates: the road route (dashed), else a straight dashed line A to B
    const guide = (r) => {
      const g = r?.geometry?.coordinates;
      const c = g && g.length > 1 ? g : endpoints && endpoints[0] && endpoints[1] ? [K.geo.ll(endpoints[0]), K.geo.ll(endpoints[1])] : null;
      return c ? { segments: [{ coordinates: c, dashed: true }], duration: r?.duration || 0, distance: r?.distance || 0 } : null;
    };
    // Whatever else happens, the line must start at pin A and end at pin B.
    const anchor = (path) => {
      if (!path || !path.segments || !endpoints || !endpoints[0] || !endpoints[1]) return path;
      const A = K.geo.ll(endpoints[0]), B = K.geo.ll(endpoints[1]), segs = path.segments.filter((g) => g.coordinates && g.coordinates.length > 1);
      if (!segs.length) return path;
      const gap = (p, q) => Math.hypot((p[0] - q[0]) * 108000, (p[1] - q[1]) * 110540);
      const first = segs[0].coordinates[0], last = segs[segs.length - 1].coordinates.at(-1), out = segs.slice();
      if (gap(A, first) > 20) out.unshift({ coordinates: [A, first], dashed: true });
      if (gap(B, last) > 20) out.push({ coordinates: [last, B], dashed: true });
      return { ...path, segments: out };
    };
    const rendered = options.map((o, i) => {
      if (o.steps.some((s) => s.door)) return routes.drive?.[0] || null;
      // Commute guide line = the car route (main road) between where you board and get off,
      // joined to pins A and B by street-level paths (the way a tricycle goes), not by the car route's detours.
      const main = routes.drive?.[0] && mainRoadPath(o, routes.drive[0]);
      if (main && endpoints && endpoints[0] && endpoints[1]) {
        const A = K.geo.ll(endpoints[0]), B = K.geo.ll(endpoints[1]), mc = main.segments[0].coordinates;
        const gap = (p, q) => Math.hypot((p[0] - q[0]) * 108000, (p[1] - q[1]) * 110540);
        const parts = [];
        if (gap(A, mc[0]) > 20) parts.push({ coordinates: [A, mc[0]], dashed: true, profile: "bike" });
        parts.push(main.segments[0]);
        if (gap(B, mc.at(-1)) > 20) parts.push({ coordinates: [mc.at(-1), B], dashed: true, profile: "bike" });
        const path = { segments: parts };
        return anchor(km && i === selected ? snappedPath(o, path) : snappedOptions.get(o)?.path || path);
      }
      if (routes.drive?.[0]?.geometry?.coordinates?.length > 1) return guide(routes.drive[0]);
      const path = transitPath(o, endpoints);
      const out = km && i === selected ? snappedPath(o, path) : snappedOptions.get(o)?.path || path;
      return o.steps.some((x) => x.door) ? out : anchor(out || guide(routes.drive?.[0]));
    });
    $("mapFareValue").textContent = options[selected]?.fare || "";
    lastDrawn = rendered[selected] || null;
    $("commuteNav").classList.toggle("d-none", !options.length || !lastDrawn);
    if (!km) return;
    if (!options.length) { const g = guide(routes.drive?.[0]); km.setRoutes(g ? [g] : [], 0, { faint: true, labels: false }); return; }
    km.setRoutes(rendered, selected, { labels: false, onPick, compact: true });
    if (fit && rendered[selected]) {
      km.fitRoute(rendered[selected], { top: 104, bottom: 34, left: 34, right: 40 });
    }
  }

  function setCommute(options, selected, onPick) {
    commute = { options, selected, onPick };
    $("t-commute").textContent = options[selected]?.duration || "";
    const endpoints = S.ai.guide?.endpoints;
    if (km && endpoints && options.length) km.setEndpoints(...endpoints, { fit: false });
    if (mode === "commute") renderCommute(true);
  }

  function render() {
    const isCommute = mode === "commute";
    const list = routes[mode] || [];
    if (sel >= list.length) sel = 0;
    if (isCommute) renderCommute(true);
    else {
      $("mapFareValue").textContent = "";
      if (km) {
        km.setRoutes(list, sel, { onPick: (i) => { sel = i; render(); } });
        if (list[sel]) km.fitRoute(list[sel], { top: 150, bottom: 60, left: 50, right: 50 });
      }
    }
    $("panel-commute").classList.toggle("d-none", !isCommute);
    $("panel-route").classList.toggle("d-none", isCommute);
    document.querySelectorAll("[data-mode]").forEach((button) => {
      const active = button.dataset.mode === mode;
      button.setAttribute("aria-selected", String(active));
      button.tabIndex = active ? 0 : -1;
      if (active && !isCommute) $("panel-route").setAttribute("aria-labelledby", button.id);
    });
    if (!isCommute) summary(list);
  }

  function summary(list) {
    const el = $("panel-route"), r = list[sel], travel = TRAVEL[mode];
    if (!r) {
      el.innerHTML = `<p class="text-muted my-3">${K.esc(K.t(pts ? "route.failed" : "route.needPoints"))}</p>
        <a class="btn btn-outline-primary rounded-pill" target="_blank" rel="noopener noreferrer" href="${gmaps(travel)}"><i class="bi bi-google"></i> ${K.esc(K.t("route.openGoogle"))}</a>`;
      return;
    }
    const steps = r.legs[0].steps.map((s) => `<li><i class="bi ${turnIcon(s)}"></i><span>${K.esc(say(s))}</span>${s.distance ? `<small>${K.fmt.dist(s.distance)}</small>` : ""}</li>`).join("");
    const arrive = new Date(Date.now() + r.duration * 1000);
    const trafficNote = r.trafficEstimate === "live" ? "route.liveTraffic" : r.trafficEstimate === "google" ? "route.googleTraffic"
      : r.trafficEstimate === "junctions" ? "route.junctionDelays" : "route.noTraffic";
    const warnings = (r.warnings || []).map((warning) => `<p class="small text-muted mt-2 mb-0">${K.esc(warning)}</p>`).join("");
    el.innerHTML = `<div class="k-route-sum">
        <div><span class="k-time">${K.fmt.mins(r.duration)}</span> <span class="fs-5 text-muted">· ${K.fmt.dist(r.distance)}</span></div>
        <div class="small text-muted">${K.esc(K.t("route.arriveAt", { t: K.fmt.clock(arrive) }))} · ${K.esc(K.t(sel ? "route.alt" : "route.fastest"))}. ${K.esc(K.t(trafficNote))}${list.length > 1 ? " " + K.esc(K.t("route.tapAlt")) : ""}</div>
        ${warnings}
      </div>
      <div class="k-route-actions">
        <button id="btnStartNav" type="button" class="btn btn-primary btn-lg rounded-pill"><i class="bi bi-cursor-fill"></i> ${K.esc(K.t("nav.start"))}</button>
        <a class="btn btn-outline-primary rounded-pill" target="_blank" rel="noopener noreferrer" href="${gmaps(travel, true)}"><i class="bi bi-google"></i> ${K.esc(K.t("route.googleMaps"))}</a>
        <button id="btnShare" type="button" class="btn btn-outline-primary rounded-pill"><i class="bi bi-share"></i> ${K.esc(K.t("route.share"))}</button>
      </div>
      <details class="k-turns" open><summary class="fw-semibold">${K.esc(K.t("route.steps"))}</summary><ol>${steps}</ol></details>`;
    $("btnStartNav").onclick = () => K.navigate.start(r, mode, pts[1]);
    if (!km) $("btnStartNav").classList.add("d-none");
    $("btnShare").onclick = async () => {
      const url = gmaps(travel);
      try {
        if (navigator.share) await navigator.share({ title: "Komute", text: `${K.fmt.first(S.origin)} → ${K.fmt.first(S.destination)}`, url });
        else { await navigator.clipboard.writeText(url); $("btnShare").innerHTML = `<i class="bi bi-check2"></i> ${K.esc(K.t("route.copied"))}`; }
      } catch { /* cancelled */ }
    };
  }

  function startCommuteNav() {
    const r = commuteRoute(), end = (S.ai.guide?.endpoints || pts || [])[1];
    if (r && end) K.navigate.start(r, "commute", end);
  }

  function setMode(m) { mode = m; sel = 0; render(); }

  async function show(kmap) {
    km = kmap;
    const me = ++run;
    routes = {}; sel = 0; S.road = null;
    pts = null;
    Object.keys(TRAVEL).forEach((m) => { $("t-" + m).textContent = ""; });
    let resolved;
    try {
      const [a, b] = S.ai.guide?.endpoints || await Promise.all([K.fareEstimate.resolve(S.origin, S.originPoint), K.fareEstimate.resolve(S.destination, S.destinationPoint)]);
      if (a && b) resolved = [a, b];
    } catch { /* The guide can still supply endpoints when it arrives. */ }
    if (me !== run) return;
    pts = S.ai.guide?.endpoints || resolved || null;
    $("lnkTransit").href = gmaps("transit");
    if (km) km.setEndpoints(pts && pts[0], pts && pts[1], { fit: !!pts });
    if (mode === "commute") renderCommute(true);
    if (!pts) { render(); return; }
    await Promise.all(Object.keys(TRAVEL).map((m) => K.api.roadRoutes(m, pts[0], pts[1], true).then(
      (r) => {
        if (me !== run) return;
        routes[m] = r;
        $("t-" + m).textContent = K.fmt.mins(r[0].duration);
      },
      () => {})));
    if (me !== run) return;
    if (mode === "commute") renderCommute(false);
    if (routes.drive) {
      S.road = { km: routes.drive[0].distance / 1000, min: routes.drive[0].duration / 60 };
      K.fareEstimate.update($("resultsFare"));
      if (K.planView.tab() === "taxi" && K.app.currentView() === "results" && S.ai.guide) K.results.render();
    }
    render();
  }

  $("btnCommuteNav").onclick = startCommuteNav;

  function attachMap(map) {
    km = map;
    km.resize();
    const endpoints = S.ai.guide?.endpoints || pts;
    if (endpoints) km.setEndpoints(...endpoints);
    render();
  }

  K.routeView = { show, attachMap, setMode, setCommute, say, turnIcon, points: () => pts, routes: () => routes, mode: () => mode };
})(window.Komute);
