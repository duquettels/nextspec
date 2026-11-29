import React, { useState, useEffect, useCallback, useRef } from "react";

const QUICK_SEARCHES = [
  { label: "RTX 4080 Super", query: "RTX 4080 Super", cat: "gpu" },
  { label: "RX 7900 XTX", query: "RX 7900 XTX", cat: "gpu" },
  { label: "i7-14700K", query: "i7-14700K", cat: "cpu" },
  { label: "32GB DDR5", query: "DDR5 32GB", cat: "ram" },
  { label: "850W PSU", query: "850W", cat: "psu" },
];

export default function PriceChecker({ scannedData, pricing }) {
  const [savedBuilds, setSavedBuilds] = useState([]);
  const [recommendedParts, setRecommendedParts] = useState([]);
  const [loadingRecs, setLoadingRecs] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [category, setCategory] = useState("all");
  const [searchResults, setSearchResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);

  const [saveToast, setSaveToast] = useState("");
  const [budget] = useState(() => Number(localStorage.getItem("nextspec_budget")) || 500);
  const didInitialSearch = useRef(false);

  const cpuName = scannedData?.cpu?.name || "Intel Core i7-12700K";
  const gpuName = scannedData?.gpu?.name || "NVIDIA GeForce RTX 4070";
  const bottleneck = scannedData?.analysis?.bottleneck_detected || "None";
  const baseScore = scannedData?.analysis?.overall_score || 94;

  const loadSavedBuilds = useCallback(async () => {
    try {
      const res = await fetch("http://localhost:8080/api/saved-builds");
      const data = await res.json();
      if (data.success) {
        setSavedBuilds(data.builds);
      }
    } catch {
      // Ignore if backend is still starting
    }
  }, []);

  const loadRecommendedParts = useCallback(async () => {
    setLoadingRecs(true);
    try {
      const recRes = await fetch(
        `http://localhost:8080/api/quick-upgrades?budget=${budget}&bottleneck=${encodeURIComponent(bottleneck)}&cpu=${encodeURIComponent(cpuName)}&gpu=${encodeURIComponent(gpuName)}`
      );
      const recData = await recRes.json();

      if (recData.success && recData.recommendations?.length > 0) {
        setRecommendedParts(recData.recommendations);
      } else {
        const catRes = await fetch(
          `http://localhost:8080/api/catalog?cpu=${encodeURIComponent(cpuName)}&gpu=${encodeURIComponent(gpuName)}`
        );
        const catData = await catRes.json();
        if (catData.success) {
          const nextTier = catData.catalog
          .filter((item) => item.is_upgrade && ["cpu", "gpu"].includes(item.type))
          .sort((a, b) => a.price - b.price)
          .slice(0, 3);
          setRecommendedParts(nextTier);
        }
      }
    } catch {
      setRecommendedParts([]);
    } finally {
      setLoadingRecs(false);
    }
  }, [budget, bottleneck, cpuName, gpuName]);

  const executeSearch = useCallback(async (queryToRun, catToRun = "all") => {
    if (!queryToRun.trim()) return;
    setSearchQuery(queryToRun);
    setCategory(catToRun);
    setSearching(true);
    setHasSearched(true);

    try {
      const res = await fetch(
        `http://localhost:8080/api/parts/search?q=${encodeURIComponent(queryToRun)}&category=${catToRun}`
      );
      const data = await res.json();
      if (data.success) {
        setSearchResults(data.results);
      }
    } catch {
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  }, []);

  useEffect(() => {
    loadSavedBuilds();
  }, [loadSavedBuilds]);

  useEffect(() => {
    if (scannedData) {
      loadRecommendedParts();
    }
  }, [scannedData, loadRecommendedParts]);

  // Pre-populate eBay + Neon DB market search on first load
  useEffect(() => {
    if (!didInitialSearch.current) {
      didInitialSearch.current = true;
      executeSearch("RTX 4070", "gpu");
    }
  }, [executeSearch]);

  const handleSavePartToBuild = async (partName, partCategory, partPrice, gainPct = 0) => {
    const isCpu = String(partCategory).toLowerCase() === "cpu";
    const isGpu = String(partCategory).toLowerCase() === "gpu";
    const nextCpu = isCpu ? partName : cpuName;
    const nextGpu = isGpu ? partName : gpuName;
    const projectedScore = Math.min(100, Math.round(baseScore + Math.max(0, gainPct) * 0.25));
    const profileName = `${partName.replace(/[^a-zA-Z0-9 ]/g, "").slice(0, 26)} Build`;

    try {
      const res = await fetch("http://localhost:8080/api/save-build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profile_name: profileName,
          cpu: nextCpu,
          gpu: nextGpu,
          total_cost_usd: Number(partPrice) || 0,
          ram_gb: scannedData?.ram_gb || 32,
          storage_gb: scannedData?.storage_gb || 512,
          upgraded_part: partName,
          upgraded_category: String(partCategory).toUpperCase(),
          new_score: projectedScore,
          perf_gain_pct: gainPct
        })
      });
      const data = await res.json();
      if (data.success) {
        setSaveToast(`Saved "${profileName}" to local_saves/ on your PC.`);
        loadSavedBuilds();
        setTimeout(() => setSaveToast(""), 4000);
      }
    } catch {
      setSaveToast("Failed to save build locally.");
    }
  };

  const handleDeleteSaved = async (profileName) => {
    try {
      await fetch(`http://localhost:8080/api/saved-builds/${encodeURIComponent(profileName)}`, {
        method: "DELETE"
      });
      loadSavedBuilds();
    } catch {
      // Ignore
    }
  };

  return (
    <div style={{ padding: "20px", color: "var(--text-main)", maxWidth: "1150px", margin: "0 auto" }}>
      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", marginBottom: "20px" }}>
        <div>
          <h2 style={{ color: "var(--accent-cyan)", margin: "0 0 5px 0" }}>Saved Builds & Live eBay Price Checker</h2>
          <p style={{ color: "var(--text-muted)", margin: 0, fontSize: "14px" }}>
            Matches Neon DB benchmark parts against live eBay API market pricing and manages saved builds.
          </p>
        </div>
        <div style={{ textAlign: "right" }}>
          <span style={{ fontSize: "11px", color: "var(--text-muted)", display: "block" }}>CURRENT RIG SCORE</span>
          <span style={{ fontSize: "20px", fontWeight: "bold", color: "#44ff44" }}>{baseScore} / 100</span>
        </div>
      </div>

      {saveToast && (
        <div style={{
          padding: "12px 16px",
          marginBottom: "18px",
          background: "rgba(68, 255, 68, 0.12)",
          border: "1px solid #44ff44",
          borderRadius: "8px",
          color: "#44ff44",
          fontSize: "13px",
          fontWeight: "600"
        }}>
          ✓ {saveToast}
        </div>
      )}

      {/* 1. SAVED BUILDS ON THIS PC */}
      <div style={{ marginBottom: "28px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
          <h3 style={{ color: "#fff", fontSize: "16px", margin: 0 }}>
            Saved Builds on This PC ({savedBuilds.length})
          </h3>
          <button
            type="button"
            onClick={() => handleSavePartToBuild(gpuName, "GPU", pricing?.current_value || 0, 0)}
            style={{
              padding: "6px 12px",
              background: "rgba(6, 182, 212, 0.15)",
              border: "1px solid var(--accent-cyan)",
              color: "var(--accent-cyan)",
              borderRadius: "6px",
              fontSize: "12px",
              fontWeight: "bold",
              cursor: "pointer"
            }}
          >
            + Save Current Rig Baseline
          </button>
        </div>

        {savedBuilds.length > 0 ? (
          <div style={{ display: "grid", gap: "15px", gridTemplateColumns: "repeat(auto-fit, minmax(310px, 1fr))" }}>
            {savedBuilds.map((build, idx) => (
              <div
                key={idx}
                className="panel"
                style={{
                  background: "var(--bg-panel)",
                  padding: "18px",
                  border: "1px solid var(--accent-cyan)",
                  borderRadius: "8px"
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                  <span style={{ fontSize: "12px", fontWeight: "bold", color: "var(--accent-cyan)" }}>
                    {build.profile_name}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleDeleteSaved(build.profile_name)}
                    style={{ background: "transparent", border: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: "14px" }}
                    title="Remove saved build"
                  >
                    ✕
                  </button>
                </div>

                {build.upgraded_part && (
                  <div style={{ fontSize: "13px", color: "#44ff44", fontWeight: "bold", marginBottom: "8px" }}>
                    Selected Upgrade: {build.upgraded_part} ({build.perf_gain_pct > 0 ? `+${build.perf_gain_pct}%` : "Baseline"})
                  </div>
                )}

                <div style={{ fontSize: "12px", color: "var(--text-muted)", lineHeight: "1.6", marginBottom: "12px" }}>
                  <div><strong style={{ color: "#fff" }}>CPU:</strong> {build.cpu}</div>
                  <div><strong style={{ color: "#fff" }}>GPU:</strong> {build.gpu}</div>
                  {build.new_score && (
                    <div><strong style={{ color: "#fff" }}>Projected Score:</strong> {build.new_score} / 100</div>
                  )}
                </div>

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", paddingTop: "10px", borderTop: "1px solid var(--border-light)" }}>
                  <span style={{ fontWeight: "bold", fontSize: "16px", color: "#fff" }}>
                    ${Number(build.total_cost_usd || 0).toFixed(2)}
                  </span>
                  <a
                    href={`https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(build.upgraded_part || build.gpu)}`}
                    target="_blank"
                    rel="noreferrer"
                    style={{ fontSize: "12px", color: "var(--accent-cyan)", textDecoration: "none", fontWeight: "bold" }}
                  >
                    Compare on eBay →
                  </a>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="panel" style={{ padding: "18px", color: "var(--text-muted)", fontSize: "13px", border: "1px dashed var(--border-light)" }}>
            No builds saved yet. Click <strong>Save to Build</strong> on any recommended or searched part below to store it on your PC.
          </div>
        )}
      </div>

      {/* 2. AUTOMATICALLY RECOMMENDED PARTS (MATCHED TO SCANNED HARDWARE & DB SCORES) */}
      <div style={{ marginBottom: "30px" }}>
        <h3 style={{ color: "var(--accent-cyan)", fontSize: "16px", marginBottom: "12px" }}>
          {bottleneck === "None"
            ? "Next-Tier Database Upgrades (Optional Step-Up)"
            : `Recommended Upgrades for Your ${bottleneck} Bottleneck`}
        </h3>

        {loadingRecs ? (
          <p style={{ color: "var(--text-muted)" }}>Calculating benchmark gains and live eBay pricing...</p>
        ) : recommendedParts.length > 0 ? (
          <div style={{ display: "grid", gap: "15px", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))" }}>
            {recommendedParts.map((part, idx) => (
              <div
                key={idx}
                className="panel"
                style={{
                  background: "var(--bg-panel)",
                  padding: "18px",
                  border: "1px solid var(--border-light)",
                  borderRadius: "8px",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between"
                }}
              >
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
                    <span style={{
                      fontSize: "11px",
                      padding: "2px 8px",
                      borderRadius: "4px",
                      background: "rgba(6, 182, 212, 0.15)",
                      color: "var(--accent-cyan)",
                      fontWeight: "bold"
                    }}>
                      {String(part.type || "GPU").toUpperCase()}
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      {part.is_live !== undefined && (
                        <span style={{
                          fontSize: "10px",
                          padding: "2px 6px",
                          borderRadius: "4px",
                          background: part.is_live ? "rgba(68,255,68,0.15)" : "rgba(255,255,255,0.08)",
                          color: part.is_live ? "#44ff44" : "var(--text-muted)",
                          fontWeight: "600"
                        }}>
                          {part.is_live ? "Live eBay" : "DB Ref"}
                        </span>
                      )}
                      <span style={{ fontSize: "18px", fontWeight: "bold", color: "#fff" }}>
                        ${Number(part.price).toFixed(2)}
                      </span>
                    </div>
                  </div>

                  <h4 style={{ margin: "6px 0 8px 0", color: "#fff", fontSize: "15px" }}>{part.name}</h4>

                  <div style={{ fontSize: "13px", color: "#44ff44", fontWeight: "600", marginBottom: "4px" }}>
                    Calc. Performance Gain: {part.performance_boost}
                  </div>
                  {part.raw_score && (
                    <div style={{ fontSize: "12px", color: "var(--text-muted)", marginBottom: "14px" }}>
                      Benchmark: {part.raw_score.toLocaleString()} ({part.normalized_score}/10)
                    </div>
                  )}
                </div>

                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    type="button"
                    onClick={() => handleSavePartToBuild(part.name, part.type || "GPU", part.price, part.gain_pct || 0)}
                    style={{
                      flex: 1,
                      padding: "9px",
                      background: "var(--accent-cyan)",
                      color: "#fff",
                      border: "none",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: "bold",
                      cursor: "pointer"
                    }}
                  >
                    Save to Build
                  </button>
                  <button
                    type="button"
                    onClick={() => executeSearch(part.name, part.type || "gpu")}
                    style={{
                      padding: "9px 11px",
                      background: "rgba(59, 130, 246, 0.15)",
                      color: "var(--accent-blue)",
                      border: "1px solid var(--accent-blue)",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: "bold",
                      cursor: "pointer"
                    }}
                  >
                    Match eBay
                  </button>
                  <a
                    href={`https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(part.name)}`}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      padding: "9px 12px",
                      background: "rgba(255,255,255,0.05)",
                      color: "var(--accent-cyan)",
                      textDecoration: "none",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: "bold",
                      border: "1px solid var(--border-light)"
                    }}
                  >
                    eBay →
                  </a>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="panel" style={{ padding: "18px", color: "var(--text-muted)", fontSize: "13px" }}>
            Your current system is already at top benchmark tier for this budget.
          </div>
        )}
      </div>

      {/* 3. DATABASE + LIVE EBAY API COMPONENT MATCHER */}
      <div className="panel" style={{ background: "var(--bg-panel)", padding: "20px", border: "1px solid var(--border-light)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "10px" }}>
          <div style={{ fontSize: "14px", fontWeight: "bold", color: "#fff" }}>
            Database & Live eBay Market Matcher
          </div>
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {QUICK_SEARCHES.map((qs, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => executeSearch(qs.query, qs.cat)}
                style={{
                  padding: "4px 9px",
                  background: "rgba(6, 182, 212, 0.12)",
                  border: "1px solid rgba(6, 182, 212, 0.35)",
                  color: "var(--accent-cyan)",
                  borderRadius: "12px",
                  fontSize: "11px",
                  cursor: "pointer"
                }}
              >
                {qs.label}
              </button>
            ))}
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            executeSearch(searchQuery, category);
          }}
          style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}
        >
          <select
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              if (searchQuery.trim()) executeSearch(searchQuery, e.target.value);
            }}
            style={{
              padding: "10px",
              background: "rgba(7, 11, 20, 0.9)",
              color: "#fff",
              border: "1px solid var(--border-light)",
              borderRadius: "6px"
            }}
          >
            <option value="all">All Parts</option>
            <option value="gpu">GPUs</option>
            <option value="cpu">CPUs</option>
            <option value="ram">RAM</option>
            <option value="psu">PSUs</option>
            <option value="motherboard">Motherboards</option>
          </select>

          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search any CPU, GPU, RAM, PSU, or Motherboard in Neon DB + eBay API..."
            style={{
              flex: 1,
              minWidth: "220px",
              padding: "10px 14px",
              background: "rgba(7, 11, 20, 0.9)",
              color: "#fff",
              border: "1px solid var(--border-light)",
              borderRadius: "6px"
            }}
          />

          <button
            type="submit"
            disabled={searching}
            style={{
              padding: "10px 20px",
              background: "var(--accent-cyan)",
              color: "#fff",
              border: "none",
              borderRadius: "6px",
              fontWeight: "bold",
              cursor: "pointer"
            }}
          >
            {searching ? "Matching eBay..." : "Search"}
          </button>
        </form>

        {hasSearched && (
          <div style={{ marginTop: "18px", display: "grid", gap: "14px", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
            {searchResults.length > 0 ? (
              searchResults.map((part, idx) => (
                <div key={idx} style={{ padding: "14px", background: "rgba(7, 11, 20, 0.65)", borderRadius: "6px", border: "1px solid var(--border-light)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                    <span style={{ fontSize: "11px", color: "var(--accent-cyan)", fontWeight: "bold" }}>{part.category}</span>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <span
                        style={{
                          fontSize: "10px",
                          padding: "2px 6px",
                          borderRadius: "4px",
                          background: part.is_live ? "rgba(68, 255, 68, 0.15)" : "rgba(255, 255, 255, 0.08)",
                          color: part.is_live ? "#44ff44" : "var(--text-muted)",
                          fontWeight: "600"
                        }}
                      >
                        {part.is_live ? "Live eBay" : "DB Cached"}
                      </span>
                      <span style={{ fontWeight: "bold", color: "#fff" }}>
                        {part.price != null ? `$${Number(part.price).toFixed(2)}` : "N/A"}
                      </span>
                    </div>
                  </div>
                  <div style={{ fontWeight: "bold", fontSize: "14px", color: "#fff", marginBottom: "4px" }}>{part.name}</div>
                  <div style={{ fontSize: "12px", color: "#44ff44", marginBottom: "2px" }}>{part.benchmark}</div>
                  {part.spec && (
                    <div style={{ fontSize: "11px", color: "var(--text-muted)", marginBottom: "10px" }}>{part.spec}</div>
                  )}
                  {part.compatibility && (
                    <div
                      style={{
                        marginBottom: "10px",
                        padding: "6px 8px",
                        borderRadius: "5px",
                        fontSize: "11px",
                        background:
                          part.compatibility.status === "incompatible"
                            ? "rgba(255, 68, 68, 0.14)"
                            : part.compatibility.status === "warning"
                            ? "rgba(255, 170, 0, 0.14)"
                            : "rgba(68, 255, 68, 0.12)",
                        border:
                          part.compatibility.status === "incompatible"
                            ? "1px solid rgba(255, 68, 68, 0.45)"
                            : part.compatibility.status === "warning"
                            ? "1px solid rgba(255, 170, 0, 0.45)"
                            : "1px solid rgba(68, 255, 68, 0.35)",
                        color:
                          part.compatibility.status === "incompatible"
                            ? "#ff5555"
                            : part.compatibility.status === "warning"
                            ? "#ffbb33"
                            : "#44ff44",
                      }}
                    >
                      <strong>
                        {part.compatibility.status === "incompatible"
                          ? "✕ "
                          : part.compatibility.status === "warning"
                          ? "⚠ "
                          : "✓ "}
                        {part.compatibility.label}:
                      </strong>{" "}
                      <span style={{ color: "#e2e8f0" }}>{part.compatibility.reason}</span>
                    </div>
                  )}
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button
                      type="button"
                      onClick={() => handleSavePartToBuild(part.name, part.category, part.price || 0, 0)}
                      style={{
                        flex: 1,
                        padding: "7px",
                        background: "rgba(6, 182, 212, 0.2)",
                        border: "1px solid var(--accent-cyan)",
                        color: "var(--accent-cyan)",
                        borderRadius: "4px",
                        fontSize: "12px",
                        fontWeight: "bold",
                        cursor: "pointer"
                      }}
                    >
                      + Save to Build
                    </button>
                    <a
                      href={`https://www.ebay.com/sch/i.html?_nkw=${encodeURIComponent(part.name)}`}
                      target="_blank"
                      rel="noreferrer"
                      style={{
                        padding: "7px 10px",
                        background: "rgba(255,255,255,0.05)",
                        border: "1px solid var(--border-light)",
                        color: "#fff",
                        borderRadius: "4px",
                        fontSize: "12px",
                        textDecoration: "none"
                      }}
                    >
                      eBay →
                    </a>
                  </div>
                </div>
              ))
            ) : (
              <div style={{ color: "var(--text-muted)", fontSize: "13px" }}>No matching components found.</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}