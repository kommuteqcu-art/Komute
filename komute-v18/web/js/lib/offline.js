// Offline mode: Komute keeps working without internet.
// - sw.js saves the page, scripts, route data and map pieces on the device
// - when the server cannot be reached, commute plans are made on the device from the saved route data
// - "Save map for offline" downloads the Quezon City map once
(function (K) {
  const $ = (id) => document.getElementById(id);
  let engine = null;

  async function load() {
    if (engine) return engine;
    const m = await import("/js/offline/plan-core.js");
    const raw = window.KOMUTE_DATA && window.KOMUTE_DATA.network;
    if (!raw || !m.setNetwork(raw)) throw new Error(K.t("off.noData"));
    engine = m;
    return m;
  }

  // The same answer the server gives for a plan made from route data
  async function plan(body) {
    const m = await load();
    return m.planOffline({
      origin: { text: body.originText, location: body.origin },
      destination: { text: body.destinationText, location: body.destination },
      language: body.language
    });
  }

  const isOffline = () => navigator.onLine === false;

  // ---------- notice bar ----------
  function paintBar() {
    const bar = $("offlineBar"); if (!bar) return;
    bar.classList.toggle("d-none", !isOffline());
  }

  // ---------- save the map ----------
  const QC = { w: 120.95, s: 14.55, e: 121.17, n: 14.82 };
  const tileXY = (lon, lat, z) => {
    const n = 2 ** z, r = (lat * Math.PI) / 180;
    return [Math.floor(((lon + 180) / 360) * n), Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n)];
  };
  async function getJson(url) { const r = await fetch(url); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }

  async function saveMap(onProgress) {
    const cfg = window.KOMUTE_CONFIG || {};
    const styles = [cfg.MAP_STYLE || "https://tiles.openfreemap.org/styles/liberty", "https://tiles.openfreemap.org/styles/positron"];
    const jobs = new Set();
    let template = "", maxZ = 14;
    for (const url of styles) {
      let st; try { st = await getJson(url); } catch { continue; }
      for (const src of Object.values(st.sources || {})) {
        if (src.type === "vector" && src.url && !template) {
          const tj = await getJson(src.url);
          template = (tj.tiles || [])[0] || "";
          maxZ = Math.min(14, tj.maxzoom || 14);
        }
      }
      if (st.sprite) ["", "@2x"].forEach((r) => [".json", ".png"].forEach((x) => jobs.add(st.sprite + r + x)));
      if (st.glyphs) {
        const fonts = new Set();
        (st.layers || []).forEach((l) => { const f = l.layout && l.layout["text-font"]; if (Array.isArray(f) && f.every((x) => typeof x === "string")) fonts.add(f.join(",")); });
        for (const f of fonts) for (const rg of ["0-255", "256-511"]) jobs.add(st.glyphs.replace("{fontstack}", encodeURIComponent(f)).replace("{range}", rg));
      }
    }
    if (!template) throw new Error("no tiles");
    for (let z = 10; z <= maxZ; z++) {
      const [x0, y1] = tileXY(QC.w, QC.s, z), [x1, y0] = tileXY(QC.e, QC.n, z);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) jobs.add(template.replace("{z}", z).replace("{x}", x).replace("{y}", y));
    }
    const list = [...jobs];
    let done = 0, failed = 0, at = 0;
    const worker = async () => {
      while (at < list.length) {
        const u = list[at++];
        try { const r = await fetch(u); if (!r.ok) failed++; else await r.arrayBuffer(); } catch { failed++; }
        done++;
        if (onProgress) onProgress(Math.round((done / list.length) * 100));
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker()]);
    if (failed > list.length * 0.2) throw new Error("many failed");
    K.store.set("offlineMap", { at: Date.now(), n: list.length });
    return list.length;
  }

  function paintMapStatus(msg, cls) {
    const el = $("offlineMapStatus"); if (!el) return;
    el.className = "small mt-2 " + (cls || "text-muted");
    el.textContent = msg || "";
  }
  function showSaved() {
    const s = K.store.get("offlineMap", null);
    paintMapStatus(s ? K.t("off.saved", { d: new Date(s.at).toLocaleDateString() }) : "", s ? "text-success" : "");
  }

  function init() {
    paintBar();
    window.addEventListener("online", paintBar);
    window.addEventListener("offline", paintBar);
    showSaved();
    const btn = $("btnSaveMap");
    if (btn) btn.onclick = async () => {
      if (isOffline()) { paintMapStatus(K.t("off.needNet"), "text-danger"); return; }
      btn.disabled = true;
      try {
        await saveMap((p) => paintMapStatus(K.t("off.saving", { n: p })));
        showSaved();
      } catch { paintMapStatus(K.t("off.failed"), "text-danger"); }
      finally { btn.disabled = false; }
    };
    if ("serviceWorker" in navigator && location.pathname !== "/auth/callback") {
      const v = (document.querySelector('script[src^="js/config.js"]') || {}).src || "";
      const ver = (/[?&]v=([^&]+)/.exec(v) || [])[1] || "0";
      const reg = () => navigator.serviceWorker.register("/sw.js?v=" + ver).catch(() => {});
      if (document.readyState === "complete") reg(); else window.addEventListener("load", reg);
    }
  }

  K.offline = { init, plan, isOffline, saveMap, relabel: () => { showSaved(); } };
})(window.Komute);
