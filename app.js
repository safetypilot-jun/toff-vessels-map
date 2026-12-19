// 海洋之心友善漁船航跡與通路查詢 — 純靜態前端 (v0.2 方案 B)
// 零 API 金鑰、全面使用純 DOM API 建構節點（防 XSS）、點擊後才載入 VesselFinder 嵌入地圖

const MAP_STYLES = [
  "https://tiles.openfreemap.org/styles/liberty",
  "https://tiles.openfreemap.org/styles/bright",
];

const OUTLETS_PAGE_SIZE = 20;

const FLEET_SHORT_NAMES = {
  "宜蘭南方澳扒網": "南方澳",
  "台東新港延繩釣": "新港",
  "東北海域一支釣": "東北釣",
  "西北海域籠具": "西北",
  "東北海域延繩釣": "東北延",
  "新北瑞芳鎖管棒受網": "瑞芳",
  "屏東東港延繩釣": "東港",
  "新北澳底扒網": "澳底",
  "台東富山一支釣": "富山",
  "大溪櫻花蝦拖網": "大溪",
  "宜蘭光榮定置漁場": "光榮",
  "高雄一支釣": "高雄",
  "澎湖鎖管棒受網": "澎湖",
  "宜蘭萬尚興定置漁場": "萬尚興",
  "宜蘭源興定置漁場": "源興",
  "新竹金吉利定置漁場": "新竹",
};

const state = {
  vessels: [],
  outlets: [],
  meta: null,
  outletBySpecies: new Map(),
  vesselOutletIds: new Map(),
  viewMode: "map",
  listFilter: "all",
  searchQuery: "",
  map: null,
  markers: [],
  activeFleetGroup: null,
  activeVessel: null,
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    if (k === "className") {
      node.className = v;
    } else if (k === "textContent") {
      node.textContent = String(v);
    } else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function isSafeHttpsUrl(url) {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function createBoatSvg(isSingle) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("aria-hidden", "true");

  const hullColor = isSingle ? "#E8744F" : "#2B7A9B";
  const paths = [
    { d: "M7 13V9.8C7 9.2 7.5 8.8 8 8.8H14.5C15 8.8 15.5 9.2 15.5 9.8V13", fill: "#FFFDF9", stroke: hullColor, "stroke-width": "1.5" },
    { d: "M11.5 8.8V6", stroke: "#E8744F", "stroke-width": "1.5", "stroke-linecap": "round" },
    { d: "M4 13.5H20L18.3 17C18 17.6 17.4 18 16.7 18H7.3C6.6 18 6 17.6 5.7 17L4 13.5Z", fill: hullColor },
  ];
  for (const attrs of paths) {
    const p = document.createElementNS(ns, "path");
    for (const [k, v] of Object.entries(attrs)) p.setAttribute(k, v);
    svg.appendChild(p);
  }
  return svg;
}

function expandSpeciesWithAliases(species) {
  const out = [species];
  if (state.meta && state.meta.speciesAliasesEnabled && state.meta.speciesAliases) {
    const aliases = state.meta.speciesAliases[species];
    if (Array.isArray(aliases)) {
      for (const a of aliases) out.push(a);
    }
  }
  return out;
}

function buildIndices() {
  state.outletBySpecies.clear();
  state.outlets.forEach((o, idx) => {
    for (const sp of o.species || []) {
      if (!state.outletBySpecies.has(sp)) state.outletBySpecies.set(sp, new Set());
      state.outletBySpecies.get(sp).add(idx);
    }
  });

  state.vesselOutletIds.clear();
  for (const v of state.vessels) {
    const matchedIdxSet = new Set();
    for (const sp of v.allSpecies || []) {
      for (const querySp of expandSpeciesWithAliases(sp)) {
        const s = state.outletBySpecies.get(querySp);
        if (s) {
          for (const idx of s) matchedIdxSet.add(idx);
        }
      }
    }
    state.vesselOutletIds.set(v.id, Array.from(matchedIdxSet));
  }
}

function speciesHasOutlets(sp) {
  for (const q of expandSpeciesWithAliases(sp)) {
    const s = state.outletBySpecies.get(q);
    if (s && s.size > 0) return true;
  }
  return false;
}

function getFilteredVessels() {
  const q = state.searchQuery.trim().toLowerCase();
  return state.vessels.filter((v) => {
    if (q) {
      const hay = [
        v.name,
        ...(v.allFleets || []),
        ...(v.allSpecies || []),
        ...(v.allGears || []),
        v.areaLabel || "",
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (state.viewMode === "list") {
      const count = (state.vesselOutletIds.get(v.id) || []).length;
      if (state.listFilter === "matched" && count === 0) return false;
      if (state.listFilter === "unmatched" && count > 0) return false;
    }
    return true;
  });
}

function groupVesselsByLocation(vessels) {
  const map = new Map();
  for (const v of vessels) {
    const key = v.primaryFleet;
    if (!map.has(key)) {
      map.set(key, {
        fleet: v.primaryFleet,
        shortName: FLEET_SHORT_NAMES[v.primaryFleet] || v.primaryFleet,
        lat: v.lat,
        lng: v.lng,
        areaLabel: v.areaLabel,
        vessels: [],
      });
    }
    map.get(key).vessels.push(v);
  }
  return Array.from(map.values());
}

function initMap() {
  const fallbackEl = document.getElementById("map-fallback");
  if (typeof window.maplibregl === "undefined") {
    fallbackEl.classList.remove("hidden");
    return;
  }

  let styleIndex = 0;
  let styleLoaded = false;

  const isMobile = window.innerWidth <= 520;
  const map = new window.maplibregl.Map({
    container: "map",
    style: MAP_STYLES[styleIndex],
    center: [120.95, 23.78],
    zoom: isMobile ? 5.95 : 6.8,
    minZoom: 5.5,
    maxZoom: 12,
    attributionControl: true,
  });

  state.map = map;

  map.addControl(new window.maplibregl.NavigationControl({ showCompass: false }), "bottom-right");

  map.on("load", () => {
    styleLoaded = true;
    fallbackEl.classList.add("hidden");
    renderMapMarkers();
  });

  map.on("error", () => {
    if (!styleLoaded && styleIndex + 1 < MAP_STYLES.length) {
      styleIndex += 1;
      map.setStyle(MAP_STYLES[styleIndex]);
    } else if (!styleLoaded) {
      fallbackEl.classList.remove("hidden");
    }
  });

  map.on("zoomend", () => renderMapMarkers());

  renderMapMarkers();
}

// 大區域合併：預設全台灣視野（低縮放）時，把鄰近船隊合併成柔和的大區域點；
// 點擊大區域點會平順放大，展開成各船隊標點。
const REGION_DEFS = [
  { id: "northwest", label: "西北・新竹", fleets: ["西北海域籠具", "新竹金吉利定置漁場"], displayOffset: [-0.42, 0.78] },
  { id: "northeast", label: "北部・東北", fleets: ["東北海域一支釣", "東北海域延繩釣", "新北瑞芳鎖管棒受網", "新北澳底扒網", "大溪櫻花蝦拖網"] },
  { id: "yilan", label: "宜蘭", fleets: ["宜蘭南方澳扒網", "宜蘭光榮定置漁場", "宜蘭源興定置漁場", "宜蘭萬尚興定置漁場"] },
  { id: "penghu", label: "澎湖", fleets: ["澎湖鎖管棒受網"] },
  { id: "taitung", label: "台東", fleets: ["台東新港延繩釣", "台東富山一支釣"] },
  { id: "south", label: "高雄・屏東", fleets: ["高雄一支釣", "屏東東港延繩釣"] },
];
const REGION_OF_FLEET = new Map();
for (const r of REGION_DEFS) for (const f of r.fleets) REGION_OF_FLEET.set(f, r);

const CLUSTER_BREAK_ZOOM = 7.35;

function buildRegions(groups) {
  const byRegion = new Map();
  for (const g of groups) {
    const def = REGION_OF_FLEET.get(g.fleet) || { id: g.fleet, label: g.shortName };
    if (!byRegion.has(def.id)) byRegion.set(def.id, { id: def.id, label: def.label, groups: [] });
    byRegion.get(def.id).groups.push(g);
  }
  return Array.from(byRegion.values());
}

function expandRegion(region) {
  const map = state.map;
  if (!map) return;
  const bounds = new window.maplibregl.LngLatBounds();
  for (const g of region.groups) bounds.extend([g.lng, g.lat]);
  const isMobile = window.innerWidth <= 520;
  map.fitBounds(bounds, {
    padding: isMobile
      ? { top: 190, bottom: 120, left: 70, right: 70 }
      : { top: 170, bottom: 100, left: 120, right: 120 },
    maxZoom: 9,
    duration: 750,
  });
  window.setTimeout(() => {
    if (map.getZoom() < CLUSTER_BREAK_ZOOM + 0.15) {
      map.easeTo({ zoom: CLUSTER_BREAK_ZOOM + 0.4, duration: 400 });
    }
  }, 800);
}

function renderMapMarkers() {
  if (!state.map) return;
  for (const m of state.markers) m.remove();
  state.markers = [];

  const q = state.searchQuery.trim().toLowerCase();
  const matchingVessels = state.vessels.filter((v) => {
    if (!q) return true;
    const hay = [
      v.name,
      ...(v.allFleets || []),
      ...(v.allSpecies || []),
      ...(v.allGears || []),
      v.areaLabel || "",
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(q);
  });

  const groups = groupVesselsByLocation(matchingVessels);

  if (state.map.getZoom() < CLUSTER_BREAK_ZOOM) {
    const regions = buildRegions(groups);
    for (const region of regions) {
      if (region.groups.length < 2) continue;
      const total = region.groups.reduce((sum, g) => sum + g.vessels.length, 0);
      const off = (REGION_DEFS.find((d) => d.id === region.id) || {}).displayOffset || [0, 0];
      const lat = region.groups.reduce((sum, g) => sum + g.lat, 0) / region.groups.length + off[1];
      const lng = region.groups.reduce((sum, g) => sum + g.lng, 0) / region.groups.length + off[0];
      const btn = el(
        "button",
        {
          type: "button",
          className: "region-marker",
          "aria-label": region.label + "，共 " + total + " 艘友善漁船，點擊放大查看各船隊",
          "data-region": region.id,
          onClick: (ev) => {
            ev.stopPropagation();
            expandRegion(region);
          },
        },
        [
          el("span", { className: "region-marker-icon" }, [createBoatSvg(false)]),
          el("span", { className: "region-marker-text" }, [
            el("span", { className: "region-marker-label", textContent: region.label }),
            
          ]),
          el("span", { className: "region-marker-count", textContent: total }),
        ]
      );
      const marker = new window.maplibregl.Marker({ element: btn, anchor: "center" })
        .setLngLat([lng, lat])
        .addTo(state.map);
      state.markers.push(marker);
    }
    const remaining = groups.filter((g) => {
      const def = REGION_OF_FLEET.get(g.fleet);
      const region = regions.find((rr) => rr.id === (def ? def.id : g.fleet));
      return !region || region.groups.length < 2;
    });
    groups.length = 0;
    groups.push(...remaining);
  }

  for (const g of groups) {
    const isSingle = g.vessels.length === 1;
    const btn = el(
      "button",
      {
        type: "button",
        className: "fleet-marker" + (isSingle ? " single-vessel" : ""),
        "aria-label": g.fleet + "，共 " + g.vessels.length + " 艘友善漁船",
        "data-fleet": g.fleet,
        onClick: (ev) => {
          ev.stopPropagation();
          if (isSingle) {
            openVesselSheet(g.vessels[0], null);
          } else {
            openFleetSheet(g);
          }
        },
      },
      [
        el("span", { className: "fleet-marker-icon" }, [createBoatSvg(isSingle)]),
        el("span", { className: "fleet-marker-label", textContent: g.shortName }),
        el("span", { className: "fleet-marker-count", textContent: g.vessels.length }),
      ]
    );

    const marker = new window.maplibregl.Marker({ element: btn, anchor: "center" })
      .setLngLat([g.lng, g.lat])
      .addTo(state.map);
    state.markers.push(marker);
  }
}

function renderList() {
  const listEl = document.getElementById("vessel-list");
  clearNode(listEl);

  const items = getFilteredVessels();
  if (items.length === 0) {
    listEl.appendChild(
      el("div", { className: "empty-state-box" }, [
        el("h4", { textContent: "找不到符合條件的漁船" }),
        el("p", { textContent: "試試看換個關鍵字，例如「金吉利」、「鯖魚」、「鬼頭刀」或「新竹」。" }),
      ])
    );
    return;
  }

  const frag = document.createDocumentFragment();
  for (const v of items) {
    const outletCount = (state.vesselOutletIds.get(v.id) || []).length;
    const speciesPreview = (v.allSpecies || []).slice(0, 5);
    const extraCount = (v.allSpecies || []).length - speciesPreview.length;

    const tags = speciesPreview.map((sp) =>
      el("span", {
        className: "tag " + (speciesHasOutlets(sp) ? "tag-seaweed" : "tag-sand"),
        textContent: sp,
      })
    );
    if (extraCount > 0) {
      tags.push(el("span", { className: "tag tag-sand", textContent: "+" + extraCount }));
    }

    const card = el(
      "button",
      {
        type: "button",
        className: "vessel-list-card",
        role: "listitem",
        "data-vessel": v.name,
        onClick: () => openVesselSheet(v, null),
      },
      [
        el("div", { className: "vessel-card-top" }, [
          el("h3", { className: "vessel-card-name", textContent: v.name }),
          el("span", {
            className: "outlet-count-pill " + (outletCount > 0 ? "has-match" : "no-match"),
            textContent: outletCount > 0 ? outletCount.toLocaleString() + " 家愛海店家" : "尚無對應店家",
          }),
        ]),
        el("p", {
          className: "vessel-card-meta",
          textContent: v.allFleets.join("・") + " ｜ " + v.allGears.join("／"),
        }),
        el("div", { className: "tag-row" }, tags),
      ]
    );
    frag.appendChild(card);
  }
  listEl.appendChild(frag);
}

function showBottomSheet(titleText, showBack) {
  document.getElementById("sheet-title").textContent = titleText;
  document.getElementById("btn-sheet-back").classList.toggle("hidden", !showBack);
  document.getElementById("sheet-backdrop").classList.remove("hidden");
  document.getElementById("bottom-sheet").classList.remove("hidden");
  document.getElementById("sheet-body").scrollTop = 0;
}

function closeBottomSheet() {
  document.getElementById("sheet-backdrop").classList.add("hidden");
  document.getElementById("bottom-sheet").classList.add("hidden");
  clearNode(document.getElementById("sheet-body"));
  state.activeVessel = null;
  state.activeFleetGroup = null;
}

function openFleetSheet(group) {
  state.activeFleetGroup = group;
  state.activeVessel = null;

  const body = document.getElementById("sheet-body");
  clearNode(body);

  body.appendChild(
    el("div", { className: "sheet-section" }, [
      el("p", { className: "fleet-sheet-intro", textContent: group.areaLabel }),
      el("h3", { className: "fleet-sheet-title", textContent: group.fleet + "（" + group.vessels.length + " 艘）" }),
    ])
  );

  const listWrap = el("div", { className: "vessel-list", role: "list" });
  for (const v of group.vessels) {
    const outletCount = (state.vesselOutletIds.get(v.id) || []).length;
    const tags = (v.allSpecies || []).slice(0, 5).map((sp) =>
      el("span", {
        className: "tag " + (speciesHasOutlets(sp) ? "tag-seaweed" : "tag-sand"),
        textContent: sp,
      })
    );
    listWrap.appendChild(
      el(
        "button",
        {
          type: "button",
          className: "vessel-list-card",
          role: "listitem",
          "data-vessel": v.name,
          onClick: () => openVesselSheet(v, group),
        },
        [
          el("div", { className: "vessel-card-top" }, [
            el("h4", { className: "vessel-card-name", textContent: v.name }),
            el("span", {
              className: "outlet-count-pill " + (outletCount > 0 ? "has-match" : "no-match"),
              textContent: outletCount > 0 ? outletCount.toLocaleString() + " 家店家" : "尚無對應店家",
            }),
          ]),
          el("p", {
            className: "vessel-card-meta",
            textContent: v.allGears.join("／") + " ｜ " + (v.tonnage || "友善漁船"),
          }),
          el("div", { className: "tag-row" }, tags),
        ]
      )
    );
  }
  body.appendChild(listWrap);
  showBottomSheet(group.fleet, false);
}

function openVesselSheet(vessel, fromFleetGroup) {
  state.activeVessel = vessel;
  state.activeFleetGroup = fromFleetGroup;

  const body = document.getElementById("sheet-body");
  clearNode(body);

  // SECTION 1: 這艘船與即時航跡
  const metaTags = [];
  for (const fl of vessel.allFleets) {
    metaTags.push(el("span", { className: "tag tag-ocean", textContent: fl }));
  }
  for (const g of vessel.allGears) {
    metaTags.push(el("span", { className: "tag tag-coral", textContent: g }));
  }
  if (vessel.tonnage) {
    metaTags.push(el("span", { className: "tag tag-sand", textContent: vessel.tonnage }));
  }

  const trackArea = el("div", { className: "track-area" });
  if (vessel.vfStatus === "404") {
    trackArea.appendChild(
      el("div", { className: "fallback-404-box" }, [
        el("strong", { textContent: "航跡頁自動切換提醒：" }),
        "此船的 VesselFinder 頁面目前無法開啟，已改用 MarineTraffic 查詢。",
      ])
    );
    if (isSafeHttpsUrl(vessel.marineTrafficUrl)) {
      trackArea.appendChild(
        el("a", {
          href: vessel.marineTrafficUrl,
          target: "_blank",
          rel: "noopener noreferrer",
          className: "primary-btn",
          textContent: "在 MarineTraffic 查看位置 ↗",
        })
      );
    }
  } else {
    const embedHost = el("div", { className: "vf-embed-host" });
    const loadBtn = el("button", {
      type: "button",
      className: "primary-btn",
      id: "btn-load-vf",
      textContent: "查看即時位置與 24 小時航跡",
      onClick: () => {
        if (embedHost.childElementCount > 0) return;
        loadBtn.textContent = "已載入即時位置與 24 小時航跡";
        loadBtn.disabled = true;
        loadBtn.style.opacity = "0.78";

        const iframe = el("iframe", {
          className: "vf-iframe",
          src: "./vf-embed.html?mmsi=" + encodeURIComponent(vessel.mmsi),
          sandbox: "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox",
          loading: "lazy",
          title: vessel.name + " 即時位置與 24 小時航跡",
        });
        embedHost.appendChild(
          el("div", { className: "vf-embed-card" }, [
            iframe,
            el("p", {
              className: "vf-caption",
              textContent: "即時船位與最近 24 小時航跡由 VesselFinder 官方免費嵌入地圖即時提供，本網站不儲存航跡資料。",
            }),
          ])
        );
      },
    });
    trackArea.appendChild(loadBtn);
    trackArea.appendChild(embedHost);

    if (isSafeHttpsUrl(vessel.vesselFinderUrl)) {
      trackArea.appendChild(
        el("a", {
          href: vessel.vesselFinderUrl,
          target: "_blank",
          rel: "noopener noreferrer",
          className: "secondary-link-btn",
          textContent: "在 VesselFinder 開啟 ↗",
        })
      );
    }
  }

  const techDl = el("dl", { className: "tech-grid" }, [
    el("dt", { textContent: "MMSI" }),
    el("dd", { textContent: vessel.mmsi || "—" }),
    el("dt", { textContent: "統一編號" }),
    el("dd", { textContent: vessel.ctNumber || "—" }),
    el("dt", { textContent: "英文船名" }),
    el("dd", { textContent: vessel.englishName || "—" }),
  ]);
  if (vessel.notes && vessel.notes.length > 0) {
    techDl.appendChild(el("dt", { textContent: "名單備註" }));
    techDl.appendChild(el("dd", { textContent: vessel.notes.join("；") }));
  }

  const techDetails = el("details", { className: "tech-details" }, [
    el("summary", { textContent: "船隻技術資訊" }),
    techDl,
  ]);

  const sec1 = el("section", { className: "sheet-section" }, [
    el("p", { className: "section-kicker", textContent: "1. 這艘船與即時航跡" }),
    el("h3", { className: "vessel-hero-name", textContent: vessel.name }),
    el("div", { className: "tag-row" }, metaTags),
    el("p", { className: "area-note", textContent: "📍 " + vessel.areaLabel + "（首頁標點為作業海域示意，非即時船位）" }),
    trackArea,
    techDetails,
  ]);
  body.appendChild(sec1);

  // SECTION 2 & SECTION 3
  const allMatchedOutletIndices = state.vesselOutletIds.get(vessel.id) || [];
  let selectedSpecies = "ALL";
  let selectedCity = "ALL";
  let visibleCount = OUTLETS_PAGE_SIZE;

  const sec2 = el("section", { className: "sheet-section" }, [
    el("p", { className: "section-kicker", textContent: "2. 這艘船捕的海洋之心認證漁獲" }),
  ]);

  const speciesChipNodes = [];

  for (const fe of vessel.fleets) {
    const groupDiv = el("div", { className: "fleet-group" });
    if (vessel.fleets.length > 1) {
      groupDiv.appendChild(
        el("p", { className: "fleet-group-title", textContent: fe.fleet + "（" + fe.gear + "）" })
      );
    }
    const row = el("div", { className: "tag-row" });
    for (const sp of fe.species) {
      const hasMatch = speciesHasOutlets(sp);
      const chip = el("button", {
        type: "button",
        className: "species-chip " + (hasMatch ? "matched" : "unmatched"),
        textContent: hasMatch ? "✓ " + sp : sp,
        onClick: () => {
          if (!hasMatch) return;
          selectedSpecies = selectedSpecies === sp ? "ALL" : sp;
          visibleCount = OUTLETS_PAGE_SIZE;
          syncSpeciesChipStates();
          renderOutletsSection();
        },
      });
      chip.dataset.species = sp;
      speciesChipNodes.push(chip);
      row.appendChild(chip);
    }
    groupDiv.appendChild(row);
    sec2.appendChild(groupDiv);
  }

  if (allMatchedOutletIndices.length > 0) {
    sec2.appendChild(
      el("p", {
        className: "species-hint",
        textContent: "綠色標籤代表有對應的愛海店家，點選魚種可直接篩選下方店家清單。",
      })
    );
  }
  body.appendChild(sec2);

  const sec3 = el("section", { className: "sheet-section" }, [
    el("p", { className: "section-kicker", textContent: "3. 哪裡買得到同類認證漁獲" }),
    el("div", { className: "honest-disclaimer", role: "note" }, [
      el("strong", { textContent: "誠實標示（通路對應說明）" }),
      "以下依本船認證魚種對應海洋之心認證「愛海店家」名單，呈現可買到同類認證漁獲的通路，並非單一漁船個別批次流向紀錄。實際販售品項以店家現場為準。",
    ]),
  ]);

  const outletsDynamicHost = el("div");
  sec3.appendChild(outletsDynamicHost);
  body.appendChild(sec3);

  function syncSpeciesChipStates() {
    for (const chip of speciesChipNodes) {
      chip.classList.toggle("active", selectedSpecies === chip.dataset.species);
    }
  }

  function getFilteredOutlets() {
    let baseIndices = allMatchedOutletIndices;
    if (selectedSpecies !== "ALL") {
      const spSet = new Set();
      for (const q of expandSpeciesWithAliases(selectedSpecies)) {
        const s = state.outletBySpecies.get(q);
        if (s) for (const idx of s) spSet.add(idx);
      }
      baseIndices = baseIndices.filter((idx) => spSet.has(idx));
    }
    let items = baseIndices.map((idx) => state.outlets[idx]);
    if (selectedCity !== "ALL") {
      items = items.filter((o) => o.city === selectedCity);
    }
    return items;
  }

  function renderOutletsSection() {
    clearNode(outletsDynamicHost);

    if (allMatchedOutletIndices.length === 0) {
      outletsDynamicHost.appendChild(
        el("div", { className: "empty-state-box" }, [
          el("h4", { textContent: "目前查無販售這個魚種的愛海店家資料" }),
          el("p", {
            textContent: "本船認證漁獲（" + vessel.allSpecies.join("、") + "）目前尚未收錄於海洋之心愛海店家公開名單中，歡迎點選其他友善漁船認識更多永續海味。",
          }),
        ])
      );
      return;
    }

    const matchedSpeciesList = vessel.allSpecies.filter((sp) => speciesHasOutlets(sp));
    const speciesBar = el("div", { className: "outlet-species-bar" });
    speciesBar.appendChild(
      el("button", {
        type: "button",
        className: "species-chip matched" + (selectedSpecies === "ALL" ? " active" : ""),
        textContent: "全部魚種",
        onClick: () => {
          selectedSpecies = "ALL";
          visibleCount = OUTLETS_PAGE_SIZE;
          syncSpeciesChipStates();
          renderOutletsSection();
        },
      })
    );
    for (const sp of matchedSpeciesList) {
      speciesBar.appendChild(
        el("button", {
          type: "button",
          className: "species-chip matched" + (selectedSpecies === sp ? " active" : ""),
          textContent: sp,
          onClick: () => {
            selectedSpecies = selectedSpecies === sp ? "ALL" : sp;
            visibleCount = OUTLETS_PAGE_SIZE;
            syncSpeciesChipStates();
            renderOutletsSection();
          },
        })
      );
    }

    let speciesFilteredOutlets = allMatchedOutletIndices.map((idx) => state.outlets[idx]);
    if (selectedSpecies !== "ALL") {
      const spSet = new Set();
      for (const q of expandSpeciesWithAliases(selectedSpecies)) {
        const s = state.outletBySpecies.get(q);
        if (s) for (const idx of s) spSet.add(idx);
      }
      speciesFilteredOutlets = allMatchedOutletIndices
        .filter((idx) => spSet.has(idx))
        .map((idx) => state.outlets[idx]);
    }

    const cityCounts = new Map();
    for (const o of speciesFilteredOutlets) {
      cityCounts.set(o.city, (cityCounts.get(o.city) || 0) + 1);
    }
    const sortedCities = Array.from(cityCounts.entries()).sort((a, b) => b[1] - a[1]);

    if (selectedCity !== "ALL" && !cityCounts.has(selectedCity)) {
      selectedCity = "ALL";
    }

    const citySelect = el("select", {
      className: "city-select",
      "aria-label": "依縣市篩選愛海店家",
      onChange: (ev) => {
        selectedCity = ev.target.value;
        visibleCount = OUTLETS_PAGE_SIZE;
        renderOutletsSection();
      },
    });
    citySelect.appendChild(
      el("option", {
        value: "ALL",
        textContent: "全部縣市（" + speciesFilteredOutlets.length.toLocaleString() + " 家）",
      })
    );
    for (const [city, cnt] of sortedCities) {
      const opt = el("option", { value: city, textContent: city + "（" + cnt.toLocaleString() + " 家）" });
      if (city === selectedCity) opt.selected = true;
      citySelect.appendChild(opt);
    }

    const filtered = getFilteredOutlets();

    const controls = el("div", { className: "outlet-controls" }, [
      el("div", { className: "outlet-summary-row" }, [
        el("span", {
          className: "outlet-count-text",
          textContent: "共 " + filtered.length.toLocaleString() + " 家愛海店家",
        }),
        citySelect,
      ]),
      matchedSpeciesList.length > 1 ? speciesBar : null,
    ]);
    outletsDynamicHost.appendChild(controls);

    const listEl = el("div", { className: "outlet-list" });
    const slice = filtered.slice(0, visibleCount);
    const vesselSpeciesSet = new Set(vessel.allSpecies);

    for (const o of slice) {
      const spTags = (o.species || []).map((sp) =>
        el("span", {
          className: "tag " + (vesselSpeciesSet.has(sp) ? "tag-seaweed" : "tag-sand"),
          textContent: sp,
        })
      );
      const mapQuery = encodeURIComponent((o.name || "") + " " + (o.address || ""));
      const metaParts = [];
      if (o.mealType) metaParts.push("餐點類型：" + o.mealType);
      if (o.notes) metaParts.push("備註：" + o.notes);

      listEl.appendChild(
        el("article", { className: "outlet-card" }, [
          el("div", { className: "outlet-card-head" }, [
            el("h4", { className: "outlet-name", textContent: o.name }),
            el("span", { className: "tag tag-ocean", textContent: o.city }),
          ]),
          el("p", { className: "outlet-addr", textContent: o.address || "（未提供地址）" }),
          el("div", { className: "tag-row" }, spTags),
          metaParts.length > 0 ? el("p", { className: "outlet-meta", textContent: metaParts.join(" ｜ ") }) : null,
          el("a", {
            href: "https://www.google.com/maps/search/?api=1&query=" + mapQuery,
            target: "_blank",
            rel: "noopener noreferrer",
            className: "outlet-map-link",
            textContent: "Google 地圖搜尋 ↗",
          }),
        ])
      );
    }
    outletsDynamicHost.appendChild(listEl);

    const remaining = filtered.length - slice.length;
    if (remaining > 0) {
      outletsDynamicHost.appendChild(
        el("button", {
          type: "button",
          className: "secondary-link-btn",
          textContent: "顯示更多（尚餘 " + remaining.toLocaleString() + " 家）",
          onClick: () => {
            visibleCount += OUTLETS_PAGE_SIZE;
            renderOutletsSection();
          },
        })
      );
    }
  }

  renderOutletsSection();
  showBottomSheet(vessel.name, Boolean(fromFleetGroup));
}

function renderInfoModal() {
  const body = document.getElementById("info-modal-body");
  clearNode(body);
  const m = state.meta || {};
  body.appendChild(
    el("div", {}, [
      el("p", {
        textContent: "本網站為免費公益／教育查詢工具，協助一般家庭更直覺地認識「海洋之心永續標章」白名單友善漁船、認證魚種與愛海店家。",
      }),
      el("ul", {}, [
        el("li", { textContent: "目前收錄：已確認 MMSI 之友善漁船 " + (m.vesselCount || 168) + " 艘（共 " + (m.fleetCount || 16) + " 個友善船隊）、愛海店家 " + (m.outletCount || 2011).toLocaleString() + " 筆。" }),
        el("li", { textContent: "首頁地圖標點為各友善船隊之作業海域示意位置，並非即時船位；單船即時位置與 24 小時航跡於點擊後由 VesselFinder 官方免費嵌入地圖即時載入（7 艘 404 船自動改連 MarineTraffic）。" }),
        el("li", { textContent: "愛海店家清單係依漁船認證魚種對應同類認證通路，並非單一漁船個別批次流向紀錄，實際販售品項以店家現場為準。" }),
        el("li", { textContent: "個資保護：已完整剝除原名單隱藏之船主姓名，且不提供航行安全用途。" }),
        el("li", { textContent: "資料整理時間：" + (m.generatedAt || "—") }),
      ]),
      el("p", { textContent: "底圖來源：OpenFreeMap © OpenMapTiles，資料來自 OpenStreetMap。" }),
    ])
  );
}

function setViewMode(mode) {
  state.viewMode = mode;
  const isList = mode === "list";
  document.getElementById("list-view").classList.toggle("hidden", !isList);
  const toggleBtn = document.getElementById("btn-toggle-view");
  toggleBtn.textContent = isList ? "地圖" : "清單";
  toggleBtn.setAttribute("aria-pressed", String(isList));
  if (isList) {
    renderList();
  }
}

function updateSearchStatus() {
  const statusEl = document.getElementById("search-status");
  const q = state.searchQuery.trim();
  if (!q) {
    statusEl.classList.add("hidden");
    return;
  }
  const count = state.vessels.filter((v) => {
    const hay = [v.name, ...v.allFleets, ...v.allSpecies, ...v.allGears, v.areaLabel].join(" ").toLowerCase();
    return hay.includes(q.toLowerCase());
  }).length;
  statusEl.textContent = "搜尋「" + q + "」：找到 " + count + " 艘友善漁船";
  statusEl.classList.remove("hidden");
}

function bindEvents() {
  document.getElementById("btn-toggle-view").addEventListener("click", () => {
    setViewMode(state.viewMode === "map" ? "list" : "map");
  });

  document.getElementById("btn-fallback-list").addEventListener("click", () => {
    setViewMode("list");
  });

  const searchInput = document.getElementById("search-input");
  const clearBtn = document.getElementById("btn-clear-search");
  searchInput.addEventListener("input", () => {
    state.searchQuery = searchInput.value;
    clearBtn.classList.toggle("hidden", !state.searchQuery);
    updateSearchStatus();
    renderMapMarkers();
    if (state.viewMode === "list") renderList();
  });

  clearBtn.addEventListener("click", () => {
    searchInput.value = "";
    state.searchQuery = "";
    clearBtn.classList.add("hidden");
    updateSearchStatus();
    renderMapMarkers();
    if (state.viewMode === "list") renderList();
    searchInput.focus();
  });

  document.querySelectorAll(".filter-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.listFilter = btn.dataset.filter;
      document.querySelectorAll(".filter-pill").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", String(active));
      });
      renderList();
    });
  });

  document.getElementById("sheet-backdrop").addEventListener("click", closeBottomSheet);
  document.getElementById("btn-sheet-close").addEventListener("click", closeBottomSheet);
  document.getElementById("btn-sheet-back").addEventListener("click", () => {
    if (state.activeFleetGroup) {
      openFleetSheet(state.activeFleetGroup);
    }
  });

  const infoModal = document.getElementById("info-modal");
  document.getElementById("btn-info").addEventListener("click", () => {
    renderInfoModal();
    infoModal.classList.remove("hidden");
  });
  document.getElementById("btn-info-close").addEventListener("click", () => {
    infoModal.classList.add("hidden");
  });
  infoModal.addEventListener("click", (ev) => {
    if (ev.target === infoModal) infoModal.classList.add("hidden");
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (!infoModal.classList.contains("hidden")) {
        infoModal.classList.add("hidden");
      } else if (!document.getElementById("bottom-sheet").classList.contains("hidden")) {
        closeBottomSheet();
      }
    }
  });
}

async function boot() {
  bindEvents();
  try {
    const [vesselsRes, outletsRes, metaRes] = await Promise.all([
      fetch("./data/vessels.json"),
      fetch("./data/outlets.json"),
      fetch("./data/meta.json"),
    ]);
    if (!vesselsRes.ok || !outletsRes.ok || !metaRes.ok) {
      throw new Error("無法載入靜態資料檔案");
    }
    state.vessels = await vesselsRes.json();
    state.outlets = await outletsRes.json();
    state.meta = await metaRes.json();

    buildIndices();

    const matchedCount = state.vessels.filter((v) => (state.vesselOutletIds.get(v.id) || []).length > 0).length;
    const unmatchedCount = state.vessels.length - matchedCount;
    document.getElementById("cnt-all").textContent = String(state.vessels.length);
    document.getElementById("cnt-matched").textContent = String(matchedCount);
    document.getElementById("cnt-unmatched").textContent = String(unmatchedCount);
    document.getElementById("header-subtitle").textContent =
      state.vessels.length + " 艘漁船・" + state.outlets.length.toLocaleString() + " 家愛海店家";

    initMap();
  } catch (err) {
    document.getElementById("header-subtitle").textContent = "資料載入失敗，請重新整理";
    console.error(err);
  }
}

boot();
