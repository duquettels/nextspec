import React, { useState, useEffect, useCallback, useRef } from "react";
import HardwareInfo from "../components/HardwareInfo";
import ThreeDBuilder from "./threeDBuilder";

export default function Dashboard({ scannedData, budget: initialBudget, purpose: initialPurpose, pricing, pricingLoading }) {
  const [budget, setBudget] = useState(initialBudget || 500);
  const [purpose, setPurpose] = useState(initialPurpose || "Gaming");
  const [fps, setFPS] = useState(60);
  const [resolution, setResolution] = useState("1080p");
  const [userPsu, setUserPsu] = useState("");

  const [aiInsight, setAiInsight] = useState("Analyzing hardware telemetry...");
  const [aiLoading, setAiLoading] = useState(false);
  const [recommendations, setRecommendations] = useState([]);
  const [localPricing, setLocalPricing] = useState(pricing);
  const [savedNotice, setSavedNotice] = useState("");

  // Catalog & Interactive Swap Sandbox
  const [fullCatalog, setFullCatalog] = useState([]);
  const [catalogCpus, setCatalogCpus] = useState([]);
  const [catalogGpus, setCatalogGpus] = useState([]);
  const [catalogRams, setCatalogRams] = useState([]);
  const [catalogPsus, setCatalogPsus] = useState([]);
  const [catalogBoards, setCatalogBoards] = useState([]);

  const [selectedCpu, setSelectedCpu] = useState("");
  const [selectedGpu, setSelectedGpu] = useState("");
  const [selectedRam, setSelectedRam] = useState("");
  const [selectedPsu, setSelectedPsu] = useState("");
  const [selectedBoard, setSelectedBoard] = useState("");
  const [customBuildName, setCustomBuildName] = useState("");
  const [buildAnalysis, setBuildAnalysis] = useState(null);

  // "View All Compatible Upgrades" Model State
  const [showAllModel, setShowAllModel] = useState(false);

  // Local Saved Builds State (Save, Load, Delete)
  const [savedBuilds, setSavedBuilds] = useState([]);
  const [showSavedDrawer, setShowSavedDrawer] = useState(false);

  const hasInitialFetched = useRef(false);
  const latestRequestId = useRef(0);

  useEffect(() => {
    if (pricing) setLocalPricing(pricing);
  }, [pricing]);

  const isGaming = (purpose || "").includes("Gaming");
  const isLaptop = Boolean(scannedData?.is_laptop);
  const money = (v) => (v != null ? `$${Number(v).toFixed(2)}` : "...");

  const outdatedNote = localPricing?.prices_outdated ? (
    <div style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "6px" }}>
      * Using cached pricing where live market prices were unavailable.
    </div>
  ) : null;

  // Fetch saved builds from backend/local_saves
  const fetchSavedBuilds = useCallback(async () => {
    try {
      const res = await fetch("http://localhost:8080/api/saved-builds");
      const data = await res.json();
      if (data.success) {
        setSavedBuilds(data.builds || []);
      }
    } catch {
      // Ignore if backend offline
    }
  }, []);

  useEffect(() => {
    fetchSavedBuilds();
  }, [fetchSavedBuilds]);

  // 1. Load enriched catalog options (CPU, GPU, RAM, PSU, Motherboard)
  useEffect(() => {
    if (!scannedData) return;
    const currCpu = scannedData.cpu?.name || "";
    const currGpu = scannedData.gpu?.name || "";

    fetch(`http://localhost:8080/api/catalog?cpu=${encodeURIComponent(currCpu)}&gpu=${encodeURIComponent(currGpu)}`)
      .then((res) => res.json())
      .then((data) => {
        if (data.success) {
          setFullCatalog(data.catalog || []);
          setCatalogCpus(data.cpus || []);
          setCatalogGpus(data.gpus || []);
          setCatalogRams(data.rams || []);
          setCatalogPsus(data.psus || []);
          setCatalogBoards(data.motherboards || []);
        }
      })
      .catch(() => {});
  }, [scannedData]);

  // 2. Recalculate build value, upgrade cost, % gain, compatibility, and new 0-100 score whenever swap dropdowns change
  useEffect(() => {
    if (!scannedData) return;
    const currCpu = scannedData.cpu?.name || "";
    const currGpu = scannedData.gpu?.name || "";

    fetch("http://localhost:8080/api/analyze-build", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        current_cpu: currCpu,
        current_gpu: currGpu,
        selected_cpu: selectedCpu || currCpu,
        selected_gpu: selectedGpu || currGpu,
        selected_ram: selectedRam || null,
        selected_psu: selectedPsu || null,
        selected_motherboard: selectedBoard || null,
      }),
    })
      .then((res) => res.json())
      .then((data) => {
        if (data.success) {
          setBuildAnalysis(data);
        }
      })
      .catch(() => {});
  }, [scannedData, selectedCpu, selectedGpu, selectedRam, selectedPsu, selectedBoard]);

  // 3. Debounced DB Recommendations + Pricing refresh on Upgrade Constraints changes (no Ollama calls)
  useEffect(() => {
    if (!scannedData) return;

    const timer = setTimeout(async () => {
      const bottleneck = scannedData.analysis?.bottleneck_detected || "None";
      const cpuName = scannedData.cpu?.name || "";
      const gpuName = scannedData.gpu?.name || "";

      try {
        const params = new URLSearchParams({
          budget: String(budget),
          bottleneck,
          cpu: cpuName,
          gpu: gpuName,
          purpose,
          fps: String(isGaming ? fps : 60),
          resolution: isGaming ? resolution : "1080p",
        });

        const recsRes = await fetch(`http://localhost:8080/api/quick-upgrades?${params.toString()}`);
        const recsData = await recsRes.json();
        const nextRecs = recsData.success ? recsData.recommendations : [];
        if (recsData.success) {
          setRecommendations(nextRecs);
        }

        if (!isLaptop) {
          const activeTarget =
            nextRecs.length > 0
              ? nextRecs[0].type
              : bottleneck === "None"
              ? "none"
              : bottleneck.toLowerCase();

          const priceRes = await fetch(
            `http://localhost:8080/api/pricing?cpu=${encodeURIComponent(cpuName)}&gpu=${encodeURIComponent(gpuName)}&target=${activeTarget}&budget=${budget}`
          );
          const priceData = await priceRes.json();
          if (priceData.success) {
            setLocalPricing(priceData);
          }
        }
      } catch {
        // Keep previous recommendations/pricing if offline
      }
    }, 250);

    return () => clearTimeout(timer);
  }, [scannedData, budget, purpose, isGaming, fps, resolution, isLaptop]);

  // 4. Hardware-aware Ollama AI Insight (includes Motherboard, RAM sticks/speed, and PSU headroom)
  const handleUpdateData = useCallback(async () => {
    if (!scannedData) return;

    const requestId = ++latestRequestId.current;
    setAiLoading(true);
    const bottleneck = scannedData.analysis?.bottleneck_detected || "None";
    const cpuName = scannedData.cpu?.name || "";
    const gpuName = scannedData.gpu?.name || "";

    try {
      const aiResponse = await fetch("http://localhost:8080/api/advisor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          budget: parseInt(budget, 10),
          purpose,
          current_bottleneck: bottleneck,
          target_fps: isGaming ? parseInt(fps, 10) : null,
          target_resolution: isGaming ? resolution : null,
          cpu_name: cpuName,
          gpu_name: gpuName,
          ram_gb: scannedData.ram_gb,
          motherboard: scannedData.motherboard || null,
          ram_summary: scannedData.ram_summary || null,
          ram_sticks: scannedData.ram_sticks ?? null,
          estimated_tdp_w: scannedData.power?.estimated_tdp_w ?? null,
          recommended_psu_w: scannedData.power?.recommended_psu_w ?? null,
          user_psu_w: userPsu ? parseInt(userPsu, 10) : null,
        }),
      });
      const aiResult = await aiResponse.json();
      if (requestId === latestRequestId.current && aiResult.success) {
        setAiInsight(aiResult.ai_insight);
      }
    } catch {
      if (requestId === latestRequestId.current) {
        setAiInsight("Error fetching AI insight.");
      }
    } finally {
      if (requestId === latestRequestId.current) {
        setAiLoading(false);
      }
    }
  }, [scannedData, budget, purpose, isGaming, fps, resolution, userPsu]);

  useEffect(() => {
    if (scannedData && !hasInitialFetched.current) {
      hasInitialFetched.current = true;
      handleUpdateData();
    }
  }, [scannedData, handleUpdateData]);

  // Save a baseline, recommended upgrade, or custom swapped build to backend/local_saves
  const handleSaveBuild = async (upgradePart = null, customLabel = null) => {
    if (!scannedData) return;
    const isCpu = upgradePart?.type === "cpu";
    const isGpu = upgradePart?.type === "gpu";
    const isCustomSwap = Boolean(upgradePart?.isCustomSwap);

    const finalCpu = isCustomSwap
      ? upgradePart.cpu
      : isCpu
      ? upgradePart.name
      : scannedData.cpu?.name;

    const finalGpu = isCustomSwap
      ? upgradePart.gpu
      : isGpu
      ? upgradePart.name
      : scannedData.gpu?.name;

    const finalRam = isCustomSwap
      ? selectedRam || scannedData.ram_summary || null
      : scannedData.ram_summary || null;

    const finalPsu = isCustomSwap
      ? selectedPsu || scannedData.psu || null
      : scannedData.psu || null;

    const finalBoard = isCustomSwap
      ? selectedBoard || scannedData.motherboard || null
      : scannedData.motherboard || null;

    const changedParts = isCustomSwap
      ? [
          finalCpu !== scannedData.cpu?.name ? finalCpu : null,
          finalGpu !== scannedData.gpu?.name ? finalGpu : null,
          selectedRam || null,
          selectedPsu || null,
          selectedBoard || null,
        ].filter(Boolean)
      : [];

    const profileName =
      customLabel ||
      (isCustomSwap && customBuildName.trim()
        ? customBuildName.trim()
        : isCustomSwap
        ? `Custom ${finalGpu.replace(/^NVIDIA GeForce |^AMD Radeon /i, "").slice(0, 18)} Build`
        : upgradePart
        ? `${upgradePart.name.slice(0, 24)} Upgrade`
        : "Current PC Baseline");

    try {
      const res = await fetch("http://localhost:8080/api/save-build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          profile_name: profileName,
          cpu: finalCpu,
          gpu: finalGpu,
          ram: finalRam,
          psu: finalPsu,
          motherboard: finalBoard,
          total_cost_usd: upgradePart
            ? Number(upgradePart.price ?? 0)
            : Number(buildAnalysis?.current_value ?? localPricing?.current_value ?? 0),
          ram_gb: scannedData.ram_gb,
          storage_gb: scannedData.storage_gb,
          upgraded_part: isCustomSwap
            ? changedParts.join(" + ") || `${finalCpu} + ${finalGpu}`
            : upgradePart
            ? upgradePart.name
            : null,
          upgraded_category: isCustomSwap
            ? "CUSTOM"
            : upgradePart
            ? upgradePart.type?.toUpperCase()
            : null,
          new_score: isCustomSwap
            ? buildAnalysis?.new_overall_score ?? scannedData.analysis?.overall_score
            : scannedData.analysis?.overall_score,
          perf_gain_pct: upgradePart?.gain_pct || 0,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setSavedNotice(`Saved "${data.build?.profile_name || profileName}"!`);
        if (isCustomSwap) setCustomBuildName("");
        fetchSavedBuilds();
        setTimeout(() => setSavedNotice(""), 3500);
      }
    } catch {
      setSavedNotice("Could not save build (backend offline).");
      setTimeout(() => setSavedNotice(""), 3000);
    }
  };

  // Load a saved build straight into the interactive sandbox
  const handleLoadSavedBuild = (build) => {
    const currCpu = scannedData?.cpu?.name || "";
    const currGpu = scannedData?.gpu?.name || "";
    setSelectedCpu(build.cpu && build.cpu !== currCpu ? build.cpu : "");
    setSelectedGpu(build.gpu && build.gpu !== currGpu ? build.gpu : "");
    setSelectedRam(catalogRams.some((r) => r.name === build.ram) ? build.ram : "");
    setSelectedPsu(catalogPsus.some((p) => p.name === build.psu) ? build.psu : "");
    setSelectedBoard(catalogBoards.some((b) => b.name === build.motherboard) ? build.motherboard : "");
    setShowSavedDrawer(false);
    setSavedNotice(`Loaded "${build.profile_name}" into sandbox!`);
    setTimeout(() => setSavedNotice(""), 3000);
  };

  const handleDeleteSavedBuild = async (profileName) => {
    try {
      const res = await fetch(`http://localhost:8080/api/saved-builds/${encodeURIComponent(profileName)}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (data.success) {
        fetchSavedBuilds();
      }
    } catch {
      // Ignore save errors if offline
    }
  };

  const performanceScore = Math.max(0, Math.min(Number(scannedData?.analysis?.overall_score || 0), 100));
  const compatibleUpgrades = fullCatalog.filter((item) => item.is_upgrade && ["cpu", "gpu"].includes(item.type));
  const hasAnySelection = Boolean(selectedCpu || selectedGpu || selectedRam || selectedPsu || selectedBoard);

  return (
    <div
      className="dashboard-wrapper"
      style={{ width: "100%", maxWidth: "100%", boxSizing: "border-box", overflowX: "hidden" }}
    >
      <div
        className="top-section"
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(255px, 290px) minmax(0, 1fr)",
          gap: "20px",
          width: "100%",
        }}
      >
        <div className="col" style={{ minWidth: 0 }}>
          <HardwareInfo scannedData={scannedData} />

          {/* Extended Board & RAM Telemetry Card */}
          {(scannedData?.motherboard || scannedData?.ram_summary) && (
            <div className="panel" style={{ padding: "12px 14px", fontSize: "12px" }}>
              <div className="panel-title" style={{ marginBottom: "8px" }}>Board & Memory</div>
              {scannedData?.motherboard && (
                <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", marginBottom: "5px" }}>
                  <span style={{ color: "var(--text-muted)" }}>Motherboard</span>
                  <strong style={{ textAlign: "right", wordBreak: "break-word" }}>{scannedData.motherboard}</strong>
                </div>
              )}
              {scannedData?.ram_summary && (
                <div style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
                  <span style={{ color: "var(--text-muted)" }}>Memory Config</span>
                  <strong
                    style={{
                      textAlign: "right",
                      color: scannedData?.ram_sticks === 1 ? "#ffaa00" : "var(--text-main)",
                    }}
                  >
                    {scannedData.ram_summary}
                  </strong>
                </div>
              )}
            </div>
          )}

          <div className="panel" style={{ textAlign: "center" }}>
            <div className="panel-title">Performance Overview</div>

            <div
              className="perf-circle"
              style={{ "--score": `${performanceScore * 3.6}deg`, margin: "15px auto" }}
            >
              <span style={{ fontSize: "36px", fontWeight: "bold" }}>
                {scannedData?.analysis?.overall_score ?? "--"}
              </span>
              <small style={{ color: "var(--text-muted)", display: "block" }}>/ 100</small>
            </div>
            <div
              style={{
                display: "inline-block",
                padding: "6px 14px",
                borderRadius: "20px",
                fontSize: "12px",
                fontWeight: "600",
                letterSpacing: "0.5px",
                background:
                  scannedData?.analysis?.bottleneck_detected === "None"
                    ? "rgba(68, 255, 68, 0.15)"
                    : "rgba(255, 68, 68, 0.15)",
                color: scannedData?.analysis?.bottleneck_detected === "None" ? "#44ff44" : "#ff4444",
                border:
                  scannedData?.analysis?.bottleneck_detected === "None"
                    ? "1px solid #44ff44"
                    : "1px solid #ff4444",
              }}
            >
              {scannedData?.analysis?.system_status?.toUpperCase() || "ANALYZING"}
            </div>
          </div>

          <div className="panel">
            <div className="panel-title">Upgrade Constraints</div>
            <div style={{ marginBottom: "15px" }}>
              <label style={{ display: "block", fontSize: "13px", color: "var(--text-muted)", marginBottom: "5px" }}>
                Primary Purpose
              </label>
              <select
                value={purpose}
                onChange={(e) => setPurpose(e.target.value)}
                style={{
                  width: "100%",
                  padding: "8px",
                  background: "rgba(7, 11, 20, 0.8)",
                  color: "var(--text-main)",
                  border: "1px solid var(--border-light)",
                  borderRadius: "6px",
                }}
              >
                <option value="Gaming">Gaming</option>
                <option value="Streaming">Streaming</option>
                <option value="Video Editing">Video Editing</option>
                <option value="Office Work">Office Work</option>
                <option value="School">School</option>
              </select>
            </div>

            {isGaming && (
              <div style={{ display: "flex", gap: "10px", marginBottom: "15px" }}>
                <div style={{ flex: 1 }}>
                  <label
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      fontSize: "13px",
                      color: "var(--text-muted)",
                      marginBottom: "5px",
                    }}
                  >
                    <span>Target FPS</span>
                    <span style={{ color: "var(--accent-cyan)" }}>{fps}</span>
                  </label>
                  <input
                    type="range"
                    min="30"
                    max="240"
                    step="10"
                    value={fps}
                    onChange={(e) => setFPS(e.target.value)}
                    style={{ width: "100%" }}
                  />
                </div>
                <div style={{ flex: 1 }}>
                  <label style={{ display: "block", fontSize: "13px", color: "var(--text-muted)", marginBottom: "5px" }}>
                    Resolution
                  </label>
                  <select
                    value={resolution}
                    onChange={(e) => setResolution(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "8px",
                      background: "rgba(7, 11, 20, 0.8)",
                      color: "var(--text-main)",
                      border: "1px solid var(--border-light)",
                      borderRadius: "6px",
                    }}
                  >
                    <option value="1080p">1080p</option>
                    <option value="1440p">1440p</option>
                    <option value="4K">4K</option>
                  </select>
                </div>
              </div>
            )}

            <div>
              <label
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  fontSize: "13px",
                  color: "var(--text-muted)",
                  marginBottom: "5px",
                }}
              >
                <span>Budget ($)</span>
                <span style={{ color: "var(--accent-cyan)", fontWeight: "bold" }}>${budget}</span>
              </label>
              <input
                type="range"
                min="100"
                max="2000"
                step="50"
                value={budget}
                onChange={(e) => setBudget(e.target.value)}
                style={{ width: "100%" }}
              />
            </div>

            {/* PSU Wattage & TDP Headroom Calculator */}
            <div style={{ marginTop: "14px", paddingTop: "12px", borderTop: "1px solid var(--border)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: "11px", marginBottom: "5px" }}>
                <span style={{ color: "var(--text-muted)" }}>Current PSU</span>
                <span
                  style={{
                    color:
                      userPsu &&
                      scannedData?.power?.recommended_psu_w &&
                      Number(userPsu) < scannedData.power.recommended_psu_w
                        ? "#ff4444"
                        : "var(--accent-cyan)",
                    fontWeight: "600",
                  }}
                >
                  Load: ~{scannedData?.power?.estimated_tdp_w ?? 425}W (Rec: {scannedData?.power?.recommended_psu_w ?? 600}W+)
                </span>
              </div>
              <select
                value={userPsu}
                onChange={(e) => setUserPsu(e.target.value)}
                style={{
                  width: "100%",
                  padding: "7px 8px",
                  background: "rgba(7, 11, 20, 0.8)",
                  color: "var(--text-main)",
                  border: "1px solid var(--border-light)",
                  borderRadius: "6px",
                  fontSize: "12px",
                }}
              >
                <option value="">Auto / Unspecified PSU</option>
                <option value="450">450W PSU</option>
                <option value="550">550W PSU</option>
                <option value="650">650W PSU</option>
                <option value="750">750W PSU</option>
                <option value="850">850W PSU</option>
                <option value="1000">1000W+ PSU</option>
              </select>
            </div>

            <button
              onClick={handleUpdateData}
              disabled={aiLoading}
              style={{
                width: "100%",
                padding: "10px",
                marginTop: "15px",
                background: "var(--accent-cyan)",
                color: "#fff",
                border: "none",
                borderRadius: "6px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              {aiLoading ? "Generating Insight..." : "Ask AI for Upgrade Advice"}
            </button>
          </div>

          <div className="panel">
            <div className="panel-title">How It Works</div>
            <div className="step">
              <div className="step-num">1</div>Scan local WMI hardware info
            </div>
            <div className="step">
              <div className="step-num">2</div>AI maps compatibility
            </div>
            <div className="step">
              <div className="step-num">3</div>Fetch live vendor pricing
            </div>
          </div>
        </div>

        <div className="panel visualizer-panel" style={{ minWidth: 0, overflow: "hidden" }}>
          <div className="panel-title" style={{ marginBottom: 0 }}>
            System Visualizer
          </div>
          <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 5 }}>
            Interactive Telemetry Layout
          </div>
          <div className="canvas-area" style={{ width: "100%", height: "420px" }}>
            <ThreeDBuilder scannedData={scannedData} />
          </div>
        </div>
      </div>

      <div
        className="bottom-section"
        style={{
          marginTop: "20px",
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
          gap: "20px",
          width: "100%",
          maxWidth: "100%",
        }}
      >
        {/* Panel 1: DB-Matched Upgrade Recommendations */}
        <div className="panel" style={{ minWidth: 0 }}>
          <div className="panel-title">Upgrade Recommendations</div>
          {recommendations.length > 0 ? (
            recommendations.map((rec, index) => (
              <div className="rec-item" key={index} style={{ marginBottom: "10px" }}>
                <div className="rec-header">
                  <span>{rec.name}</span>
                  <span className="rec-price">${Number(rec.price).toFixed(2)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "4px" }}>
                  <span className="value-score" style={{ color: "#44ff44" }}>
                    Est. Perf Gain: {rec.performance_boost}
                    {rec.over_budget ? " (Above Budget)" : ""}
                  </span>
                  <div style={{ display: "flex", gap: "6px" }}>
                    <button
                      type="button"
                      onClick={() => {
                        if (rec.type === "cpu") setSelectedCpu(rec.name);
                        else setSelectedGpu(rec.name);
                      }}
                      style={{
                        padding: "3px 8px",
                        background: "rgba(59, 130, 246, 0.2)",
                        border: "1px solid var(--accent-blue)",
                        color: "var(--accent-blue)",
                        borderRadius: "4px",
                        fontSize: "11px",
                        fontWeight: "bold",
                        cursor: "pointer",
                      }}
                    >
                      Analyze
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSaveBuild(rec)}
                      style={{
                        padding: "3px 8px",
                        background: "rgba(6, 182, 212, 0.2)",
                        border: "1px solid var(--accent-cyan)",
                        color: "var(--accent-cyan)",
                        borderRadius: "4px",
                        fontSize: "11px",
                        fontWeight: "bold",
                        cursor: "pointer",
                      }}
                    >
                      Save
                    </button>
                  </div>
                </div>
              </div>
            ))
          ) : (
            <div
              style={{
                padding: "12px",
                borderRadius: "8px",
                background: "rgba(68, 255, 68, 0.08)",
                border: "1px solid rgba(68, 255, 68, 0.35)",
                fontSize: "13px",
                lineHeight: "1.5",
              }}
            >
              <div style={{ color: "#44ff44", fontWeight: "bold", marginBottom: "4px" }}>✓ No Upgrade Needed</div>
              <div style={{ color: "var(--text-muted)" }}>
                Your {scannedData?.gpu?.name} and {scannedData?.cpu?.name} already score{" "}
                <strong style={{ color: "#fff" }}>{scannedData?.analysis?.overall_score}/100</strong> with no bottlenecks
                detected.
              </div>
            </div>
          )}

          {savedNotice && (
            <div style={{ fontSize: "12px", color: "#44ff44", marginTop: "10px", fontWeight: "bold" }}>
              ✓ {savedNotice}
            </div>
          )}

          <button
            type="button"
            onClick={() => handleSaveBuild(recommendations[0] || null)}
            style={{
              marginTop: "12px",
              width: "100%",
              padding: "9px",
              background: "rgba(6, 182, 212, 0.15)",
              border: "1px solid var(--accent-cyan)",
              color: "var(--accent-cyan)",
              borderRadius: "6px",
              fontWeight: "bold",
              fontSize: "12px",
              cursor: "pointer",
            }}
          >
            {recommendations.length > 0 ? "SAVE RECOMMENDED BUILD TO PC →" : "SAVE CURRENT BUILD TO PC →"}
          </button>

          <button
            className="view-more"
            type="button"
            onClick={() => setShowAllModel(true)}
            style={{ marginTop: "8px", width: "100%", cursor: "pointer" }}
          >
            VIEW ALL COMPATIBLE UPGRADES ({compatibleUpgrades.length}) →
          </button>
        </div>

        {/* Panel 2: Interactive Build & Price Value Analysis + Saved Build Loader */}
        <div className="panel" style={{ minWidth: 0 }}>
          <div className="panel-title">
            <span>Price and Value Analysis</span>
            <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
              <button
                type="button"
                onClick={() => {
                  fetchSavedBuilds();
                  setShowSavedDrawer((prev) => !prev);
                }}
                style={{
                  background: "rgba(6, 182, 212, 0.15)",
                  border: "1px solid var(--accent-cyan)",
                  color: "var(--accent-cyan)",
                  borderRadius: "4px",
                  fontSize: "10px",
                  padding: "2px 6px",
                  cursor: "pointer",
                  fontWeight: "bold",
                }}
              >
                Saved ({savedBuilds.length})
              </button>
              {hasAnySelection && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedCpu("");
                    setSelectedGpu("");
                    setSelectedRam("");
                    setSelectedPsu("");
                    setSelectedBoard("");
                  }}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "var(--accent-cyan)",
                    fontSize: "10px",
                    cursor: "pointer",
                    padding: 0,
                    textTransform: "uppercase",
                  }}
                >
                  Reset
                </button>
              )}
            </div>
          </div>

          {showSavedDrawer && (
            <div
              style={{
                marginBottom: "12px",
                padding: "10px",
                background: "rgba(7, 11, 20, 0.9)",
                border: "1px solid var(--border-light)",
                borderRadius: "6px",
                maxHeight: "150px",
                overflowY: "auto",
              }}
            >
              <div style={{ fontSize: "11px", fontWeight: "bold", color: "var(--accent-cyan)", marginBottom: "6px" }}>
                Saved Builds on This PC
              </div>
              {savedBuilds.length === 0 ? (
                <div style={{ fontSize: "11px", color: "var(--text-muted)" }}>No builds saved yet.</div>
              ) : (
                savedBuilds.map((b, i) => (
                  <div
                    key={i}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "6px",
                      padding: "5px 0",
                      borderBottom: "1px solid rgba(255,255,255,0.06)",
                      fontSize: "11px",
                    }}
                  >
                    <div style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      <strong>{b.profile_name}</strong>
                      <div style={{ color: "var(--text-muted)", fontSize: "10px" }}>
                        {b.upgraded_part || b.gpu} • ${Number(b.total_cost_usd || 0).toFixed(0)}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: "4px", flexShrink: 0 }}>
                      <button
                        type="button"
                        onClick={() => handleLoadSavedBuild(b)}
                        style={{
                          padding: "2px 6px",
                          background: "var(--accent-cyan)",
                          color: "#fff",
                          border: "none",
                          borderRadius: "3px",
                          fontSize: "10px",
                          fontWeight: "bold",
                          cursor: "pointer",
                        }}
                      >
                        Load
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteSavedBuild(b.profile_name)}
                        style={{
                          padding: "2px 5px",
                          background: "rgba(255, 68, 68, 0.2)",
                          color: "#ff4444",
                          border: "1px solid #ff4444",
                          borderRadius: "3px",
                          fontSize: "10px",
                          cursor: "pointer",
                        }}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {!isLaptop && (
            <div style={{ display: "grid", gap: "8px", marginBottom: "12px" }}>
              {/* GPU Selector */}
              <div>
                <label style={{ display: "block", fontSize: "11px", color: "var(--text-muted)", marginBottom: "3px" }}>
                  Test GPU Swap
                </label>
                <select
                  value={selectedGpu}
                  onChange={(e) => setSelectedGpu(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "6px 8px",
                    background: "rgba(7, 11, 20, 0.85)",
                    color: "var(--text-main)",
                    border: "1px solid var(--border-light)",
                    borderRadius: "5px",
                    fontSize: "12px",
                  }}
                >
                  <option value="">Current: {scannedData?.gpu?.name || "Detected GPU"}</option>
                  {catalogGpus.map((g, i) => (
                    <option key={i} value={g.name}>
                      {g.compatibility?.status === "warning" ? "⚠ " : "✓ "}
                      {g.name} (${g.price})
                    </option>
                  ))}
                </select>
              </div>

              {/* CPU Selector */}
              <div>
                <label style={{ display: "block", fontSize: "11px", color: "var(--text-muted)", marginBottom: "3px" }}>
                  Test CPU Swap
                </label>
                <select
                  value={selectedCpu}
                  onChange={(e) => setSelectedCpu(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "6px 8px",
                    background: "rgba(7, 11, 20, 0.85)",
                    color: "var(--text-main)",
                    border: "1px solid var(--border-light)",
                    borderRadius: "5px",
                    fontSize: "12px",
                  }}
                >
                  <option value="">Current: {scannedData?.cpu?.name || "Detected CPU"}</option>
                  {catalogCpus.map((c, i) => (
                    <option key={i} value={c.name}>
                      {c.compatibility?.status === "incompatible" ? "✕ " : "✓ "}
                      {c.name} (${c.price})
                    </option>
                  ))}
                </select>
              </div>

              {/* RAM & PSU Row */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                <div>
                  <label style={{ display: "block", fontSize: "11px", color: "var(--text-muted)", marginBottom: "3px" }}>
                    Memory Kit
                  </label>
                  <select
                    value={selectedRam}
                    onChange={(e) => setSelectedRam(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "6px 8px",
                      background: "rgba(7, 11, 20, 0.85)",
                      color: "var(--text-main)",
                      border: "1px solid var(--border-light)",
                      borderRadius: "5px",
                      fontSize: "11.5px",
                    }}
                  >
                    <option value="">Current: {scannedData?.ram_gb || 32}GB RAM</option>
                    {catalogRams.map((r, i) => (
                      <option key={i} value={r.name}>
                        {r.compatibility?.status === "incompatible" ? "✕ " : "✓ "}
                        {r.name} (${r.price})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "11px", color: "var(--text-muted)", marginBottom: "3px" }}>
                    Power Supply
                  </label>
                  <select
                    value={selectedPsu}
                    onChange={(e) => setSelectedPsu(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "6px 8px",
                      background: "rgba(7, 11, 20, 0.85)",
                      color: "var(--text-main)",
                      border: "1px solid var(--border-light)",
                      borderRadius: "5px",
                      fontSize: "11.5px",
                    }}
                  >
                    <option value="">Current: {scannedData?.psu_watts || 600}W Base</option>
                    {catalogPsus.map((p, i) => (
                      <option key={i} value={p.name}>
                        {p.compatibility?.status === "incompatible" ? "✕ " : "✓ "}
                        {p.name} (${p.price})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Motherboard Selector */}
              <div>
                <label style={{ display: "block", fontSize: "11px", color: "var(--text-muted)", marginBottom: "3px" }}>
                  Motherboard
                </label>
                <select
                  value={selectedBoard}
                  onChange={(e) => setSelectedBoard(e.target.value)}
                  style={{
                    width: "100%",
                    padding: "6px 8px",
                    background: "rgba(7, 11, 20, 0.85)",
                    color: "var(--text-main)",
                    border: "1px solid var(--border-light)",
                    borderRadius: "5px",
                    fontSize: "11.5px",
                  }}
                >
                  <option value="">Current: {scannedData?.motherboard || "Detected Board"}</option>
                  {catalogBoards.map((b, i) => (
                    <option key={i} value={b.name}>
                      {b.name} (${b.price})
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {/* Cross-Part Compatibility Status Banner */}
          {buildAnalysis?.any_changed && (
            <div
              style={{
                marginBottom: "10px",
                padding: "8px 10px",
                borderRadius: "6px",
                fontSize: "11.5px",
                background:
                  buildAnalysis.warnings?.length > 0
                    ? "rgba(255, 170, 0, 0.14)"
                    : "rgba(68, 255, 68, 0.12)",
                border:
                  buildAnalysis.warnings?.length > 0
                    ? "1px solid rgba(255, 170, 0, 0.45)"
                    : "1px solid rgba(68, 255, 68, 0.35)",
                color: buildAnalysis.warnings?.length > 0 ? "#ffbb33" : "#44ff44",
              }}
            >
              {buildAnalysis.warnings?.length > 0 ? (
                <div>
                  <strong>⚠ Compatibility Note:</strong>
                  <div style={{ color: "#e2e8f0", marginTop: "2px" }}>
                    {buildAnalysis.warnings.join(" • ")}
                  </div>
                </div>
              ) : (
                <strong>✓ All Selected Parts Compatible</strong>
              )}
            </div>
          )}

          <div className="metrics" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px", margin: "8px 0" }}>
            <div>
              <span className="sys-label" style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                Current Build:
              </span>
              <strong className="val">{money(buildAnalysis?.current_value ?? localPricing?.current_value)}</strong>
            </div>
            <div>
              <span className="sys-label" style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                New Build Value:
              </span>
              <strong className="val">{money(buildAnalysis?.upgraded_value ?? localPricing?.upgraded_value)}</strong>
            </div>
            <div>
              <span className="sys-label" style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                New Parts Cost:
              </span>
              <strong className="val" style={{ color: "var(--accent-cyan)" }}>
                {money(buildAnalysis?.upgrade_cost ?? 0)}
              </strong>
            </div>
            <div>
              <span className="sys-label" style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                Perf & Score:
              </span>
              <strong
                className="val gain"
                style={{
                  color: (buildAnalysis?.perf_gain_pct ?? 0) < 0 ? "#ff4444" : "#44ff44",
                }}
              >
                {pricingLoading
                  ? "..."
                  : buildAnalysis
                  ? `${buildAnalysis.perf_gain_pct >= 0 ? "+" : ""}${buildAnalysis.perf_gain_pct}% (${buildAnalysis.new_overall_score}/100)`
                  : "+0%"}
              </strong>
            </div>
          </div>

          {/* Optional Custom Build Name + Save Button */}
          {buildAnalysis?.any_changed && (
            <div style={{ marginTop: "10px", display: "grid", gap: "6px" }}>
              <input
                type="text"
                value={customBuildName}
                onChange={(e) => setCustomBuildName(e.target.value)}
                placeholder="Optional build name (e.g. 1440p DDR5 Overhaul)..."
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: "7px 9px",
                  background: "rgba(7, 11, 20, 0.9)",
                  color: "#fff",
                  border: "1px solid var(--border-light)",
                  borderRadius: "5px",
                  fontSize: "11.5px",
                }}
              />
              <button
                type="button"
                onClick={() =>
                  handleSaveBuild({
                    isCustomSwap: true,
                    cpu: buildAnalysis.selected_cpu,
                    gpu: buildAnalysis.selected_gpu,
                    price: buildAnalysis.upgrade_cost,
                    gain_pct: buildAnalysis.perf_gain_pct,
                  })
                }
                style={{
                  width: "100%",
                  padding: "8px",
                  background: "var(--accent-cyan)",
                  color: "#fff",
                  border: "none",
                  borderRadius: "6px",
                  fontWeight: "bold",
                  fontSize: "12px",
                  cursor: "pointer",
                }}
              >
                SAVE CUSTOM BUILD TO PC →
              </button>
            </div>
          )}

          {outdatedNote}
          {isLaptop && (
            <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 8 }}>
              Part prices don't apply to laptops.
            </div>
          )}
        </div>

        {/* Panel 3: AI Insight */}
        <div className="panel ai-panel" style={{ minWidth: 0 }}>
          <div className="panel-title">AI Insight</div>
          <div className="ai-text" style={{ fontSize: "13px", lineHeight: "1.5", margin: "10px 0" }}>
            {aiInsight || "No AI insight available."}
          </div>
          <div className="sources" style={{ display: "flex", gap: "5px", marginTop: "10px" }}>
            <div
              className="source-tag"
              style={{ fontSize: "10px", background: "rgba(255,255,255,0.05)", padding: "2px 6px", borderRadius: "3px" }}
            >
              Neon DB + Ollama
            </div>
          </div>
        </div>
      </div>

      {/* Model: All Compatible Upgrades */}
      {showAllModel && (
        <div
          onClick={() => setShowAllModel(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0, 0, 0, 0.75)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1000,
            padding: "20px",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "100%",
              maxWidth: "620px",
              maxHeight: "80vh",
              overflowY: "auto",
              background: "#0d1322",
              border: "1px solid var(--accent-cyan)",
              borderRadius: "10px",
              padding: "20px",
              boxShadow: "0 20px 50px rgba(0, 0, 0, 0.7)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px" }}>
              <div>
                <h3 style={{ margin: 0, fontSize: "16px", color: "#fff" }}>All Compatible Hardware Upgrades</h3>
                <div style={{ fontSize: "12px", color: "var(--text-muted)", marginTop: "2px" }}>
                  Filtered above your {scannedData?.cpu?.name} & {scannedData?.gpu?.name} (Budget: ${budget})
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAllModel(false)}
                style={{
                  background: "transparent",
                  border: "1px solid var(--border-light)",
                  color: "#fff",
                  borderRadius: "6px",
                  padding: "4px 10px",
                  cursor: "pointer",
                  fontWeight: "bold",
                }}
              >
                ✕
              </button>
            </div>

            {compatibleUpgrades.length === 0 ? (
              <div style={{ color: "var(--text-muted)", fontSize: "13px", padding: "16px 0" }}>
                Your hardware already sits at the top of the benchmark catalog!
              </div>
            ) : (
              <div style={{ display: "grid", gap: "10px" }}>
                {compatibleUpgrades.map((item, idx) => {
                  const withinBudget = Number(item.price) <= Number(budget);
                  return (
                    <div
                      key={idx}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "12px",
                        padding: "10px 12px",
                        background: "rgba(255, 255, 255, 0.03)",
                        border: "1px solid var(--border-light)",
                        borderRadius: "8px",
                      }}
                    >
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <span
                            style={{
                              fontSize: "10px",
                              fontWeight: "bold",
                              padding: "2px 6px",
                              borderRadius: "4px",
                              background: "rgba(6, 182, 212, 0.2)",
                              color: "var(--accent-cyan)",
                              textTransform: "uppercase",
                            }}
                          >
                            {item.type}
                          </span>
                          <strong style={{ fontSize: "13px", color: "#fff" }}>{item.name}</strong>
                        </div>
                        <div style={{ fontSize: "12px", marginTop: "4px" }}>
                          <span style={{ color: "#44ff44", fontWeight: "600" }}>{item.performance_boost}</span>
                          <span style={{ color: "var(--text-muted)" }}>
                            {" "}
                            • Score {item.normalized_score}/10 •{" "}
                          </span>
                          <span style={{ color: withinBudget ? "#44ff44" : "#ffaa00" }}>
                            {withinBudget ? "Within Budget" : "Over Budget"}
                          </span>
                        </div>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                        <strong style={{ fontSize: "13px", color: "#fff" }}>${Number(item.price).toFixed(2)}</strong>
                        <button
                          type="button"
                          onClick={() => {
                            if (item.type === "cpu") setSelectedCpu(item.name);
                            else setSelectedGpu(item.name);
                            setShowAllModel(false);
                          }}
                          style={{
                            padding: "5px 9px",
                            background: "rgba(59, 130, 246, 0.2)",
                            border: "1px solid var(--accent-blue)",
                            color: "var(--accent-blue)",
                            borderRadius: "5px",
                            fontSize: "11px",
                            fontWeight: "bold",
                            cursor: "pointer",
                          }}
                        >
                          Analyze
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            handleSaveBuild(item);
                            setShowAllModel(false);
                          }}
                          style={{
                            padding: "5px 9px",
                            background: "var(--accent-cyan)",
                            border: "none",
                            color: "#fff",
                            borderRadius: "5px",
                            fontSize: "11px",
                            fontWeight: "bold",
                            cursor: "pointer",
                          }}
                        >
                          Save
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}