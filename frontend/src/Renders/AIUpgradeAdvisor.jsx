import React, { useState, useRef, useEffect } from "react";

function FormattedMessage({ text }) {
  const lines = String(text || "").split("\n");

  const renderInlineBold = (line) => {
    const parts = line.split(/(\*\*[^*]+\*\*)/g);
    return parts.map((part, idx) => {
      if (part.startsWith("**") && part.endsWith("**")) {
        return (
          <strong key={idx} style={{ color: "#fff", fontWeight: 600 }}>
            {part.slice(2, -2)}
          </strong>
        );
      }
      return part;
    });
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
      {lines.map((line, i) => {
        const trimmed = line.trim();
        if (!trimmed) return <div key={i} style={{ height: "4px" }} />;
        if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
          return (
            <div key={i} style={{ display: "flex", gap: "8px", paddingLeft: "4px" }}>
              <span style={{ color: "var(--accent-cyan)", fontWeight: "bold" }}>•</span>
              <span>{renderInlineBold(trimmed.slice(2))}</span>
            </div>
          );
        }
        return <div key={i}>{renderInlineBold(line)}</div>;
      })}
    </div>
  );
}

export default function AIUpgradeAdvisor({ scannedData }) {
  const cpu = scannedData?.cpu?.name || "Detected CPU";
  const gpu = scannedData?.gpu?.name || "Detected GPU";
  const board = scannedData?.motherboard || "Detected Motherboard";
  const ramSummary = scannedData?.ram_summary || `${scannedData?.ram_gb || 32}GB RAM`;
  const score = scannedData?.analysis?.overall_score ?? 89;
  const estTdp = scannedData?.power?.estimated_tdp_w ?? 425;
  const recPsu = scannedData?.power?.recommended_psu_w ?? 600;

  const shortGpu = gpu.replace(/^NVIDIA GeForce |^AMD Radeon /i, "");
  const shortCpu = cpu.replace(/^\d+th Gen Intel\(R\) Core\(TM\) |^AMD /i, "");

  const quickPrompts = [
    `Can my ${recPsu}W PSU baseline handle an RTX 4080 Super?`,
    `Is ${ramSummary} bottlenecking my ${shortGpu}?`,
    `Best upgrade for ${shortCpu} + ${shortGpu} under $600?`,
    `How well will my rig run Cyberpunk 2077 at 1440p Ultra?`,
  ];

  const initialGreeting = {
    role: "assistant",
    content: `Telemetry synced for your **${shortCpu}** and **${shortGpu}** (**${score}/100** Optimal).\n- **Board & Memory:** ${board} • ${ramSummary}\n- **Power Envelope:** ~${estTdp}W peak draw (${recPsu}W+ PSU recommended)\n\nAsk me anything about part compatibility, PSU headroom, or upgrade paths!`,
  };

  const [messages, setMessages] = useState([initialGreeting]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [copiedIdx, setCopiedIdx] = useState(null);
  const bottomRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  const sendMessage = async (textToSend, overrideHistory = null) => {
    const trimmed = (textToSend ?? input).trim();
    if (!trimmed || loading) return;

    const baseHistory = overrideHistory ?? messages;
    const nextMessages = [...baseHistory, { role: "user", content: trimmed }];
    setMessages(nextMessages);
    setInput("");
    setLoading(true);

    try {
      const res = await fetch("http://localhost:8080/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message: trimmed,
          history: nextMessages.slice(-6),
        }),
      });
      const data = await res.json();
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: data.success ? data.reply : "Unable to reach local Ollama advisor.",
        },
      ]);
    } catch {
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: "Connection error reaching NextSpec backend (:8080)." },
      ]);
    } finally {
      setLoading(false);
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  };

  const handleRegenerate = () => {
    if (loading || messages.length < 2) return;
    const lastUserIdx = [...messages].map((m) => m.role).lastIndexOf("user");
    if (lastUserIdx === -1) return;
    const promptToRetry = messages[lastUserIdx].content;
    const truncated = messages.slice(0, lastUserIdx);
    sendMessage(promptToRetry, truncated);
  };

  const handleCopy = (text, idx) => {
    navigator.clipboard.writeText(text);
    setCopiedIdx(idx);
    setTimeout(() => setCopiedIdx(null), 1800);
  };

  const handleClear = () => {
    if (loading) return;
    setMessages([initialGreeting]);
  };

  return (
    <div style={{ padding: "20px", color: "var(--text-main)", maxWidth: "1050px", margin: "0 auto" }}>
      {/* Header Bar */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          marginBottom: "16px",
        }}
      >
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <h2 style={{ color: "var(--accent-cyan)", margin: 0, fontSize: "20px" }}>
              NextSpec AI Hardware Assistant
            </h2>
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                fontSize: "11px",
                fontWeight: 600,
                padding: "3px 9px",
                borderRadius: "999px",
                background: "rgba(68, 255, 68, 0.12)",
                border: "1px solid rgba(68, 255, 68, 0.35)",
                color: "#44ff44",
              }}
            >
              <span
                style={{
                  width: "6px",
                  height: "6px",
                  borderRadius: "50%",
                  background: "#44ff44",
                  boxShadow: "0 0 6px #44ff44",
                }}
              />
              llama3.2:3b • Telemetry Synced
            </span>
          </div>
          <p style={{ color: "var(--text-muted)", margin: "4px 0 0 0", fontSize: "13px" }}>
            Local LLM hardware diagnostics grounded in your live WMI scan & Neon benchmark scores.
          </p>
        </div>

        <div style={{ display: "flex", gap: "8px" }}>
          {messages.length > 1 && (
            <>
              <button
                type="button"
                onClick={handleRegenerate}
                disabled={loading}
                style={{
                  padding: "6px 12px",
                  background: "rgba(59, 130, 246, 0.14)",
                  border: "1px solid rgba(59, 130, 246, 0.45)",
                  color: "var(--accent-blue)",
                  borderRadius: "6px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                ↻ Retry Last
              </button>
              <button
                type="button"
                onClick={handleClear}
                disabled={loading}
                style={{
                  padding: "6px 12px",
                  background: "rgba(255, 255, 255, 0.05)",
                  border: "1px solid var(--border-light)",
                  color: "var(--text-muted)",
                  borderRadius: "6px",
                  fontSize: "12px",
                  cursor: "pointer",
                }}
              >
                Clear Chat
              </button>
            </>
          )}
        </div>
      </div>

      {/* Active Rig Context Strip */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: "12px",
          marginBottom: "16px",
        }}
      >
        <div
          className="panel"
          style={{
            padding: "12px 14px",
            background: "linear-gradient(145deg, rgba(13, 19, 34, 0.95), rgba(7, 11, 20, 0.9))",
            borderLeft: "3px solid var(--accent-cyan)",
          }}
        >
          <span style={{ fontSize: "10px", letterSpacing: "0.6px", color: "var(--text-muted)", display: "block" }}>
            CPU & MOTHERBOARD
          </span>
          <strong style={{ fontSize: "13px", color: "#fff", display: "block", marginTop: "2px" }}>{cpu}</strong>
          <div style={{ fontSize: "11px", color: "var(--accent-cyan)", marginTop: "3px" }}>Board: {board}</div>
        </div>

        <div
          className="panel"
          style={{
            padding: "12px 14px",
            background: "linear-gradient(145deg, rgba(13, 19, 34, 0.95), rgba(7, 11, 20, 0.9))",
            borderLeft: "3px solid #44ff44",
          }}
        >
          <span style={{ fontSize: "10px", letterSpacing: "0.6px", color: "var(--text-muted)", display: "block" }}>
            GRAPHICS & RATING
          </span>
          <strong style={{ fontSize: "13px", color: "#fff", display: "block", marginTop: "2px" }}>{gpu}</strong>
          <div style={{ fontSize: "11px", color: "#44ff44", marginTop: "3px" }}>
            System Score: {score} / 100 ({scannedData?.analysis?.system_status || "Optimal"})
          </div>
        </div>

        <div
          className="panel"
          style={{
            padding: "12px 14px",
            background: "linear-gradient(145deg, rgba(13, 19, 34, 0.95), rgba(7, 11, 20, 0.9))",
            borderLeft: "3px solid var(--accent-blue)",
          }}
        >
          <span style={{ fontSize: "10px", letterSpacing: "0.6px", color: "var(--text-muted)", display: "block" }}>
            MEMORY & POWER ENVELOPE
          </span>
          <strong style={{ fontSize: "13px", color: "#fff", display: "block", marginTop: "2px" }}>{ramSummary}</strong>
          <div style={{ fontSize: "11px", color: "var(--text-muted)", marginTop: "3px" }}>
            Peak Draw: ~{estTdp}W • Rec PSU: {recPsu}W+
          </div>
        </div>
      </div>

      {/* Main Chat Container */}
      <div
        className="panel"
        style={{
          background: "var(--bg-panel)",
          border: "1px solid var(--border-light)",
          borderRadius: "12px",
          padding: "18px",
          display: "flex",
          flexDirection: "column",
          height: "470px",
          boxShadow: "0 12px 32px rgba(0, 0, 0, 0.35)",
        }}
      >
        {/* Scrollable Message Feed */}
        <div
          style={{
            flex: 1,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: "14px",
            paddingRight: "6px",
          }}
        >
          {messages.map((msg, i) => {
            const isUser = msg.role === "user";
            return (
              <div
                key={i}
                style={{
                  display: "flex",
                  gap: "10px",
                  alignSelf: isUser ? "flex-end" : "flex-start",
                  maxWidth: "82%",
                  flexDirection: isUser ? "row-reverse" : "row",
                }}
              >
                {/* Avatar Badge */}
                <div
                  style={{
                    width: "30px",
                    height: "30px",
                    borderRadius: "8px",
                    flexShrink: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontSize: "11px",
                    fontWeight: "bold",
                    background: isUser
                      ? "rgba(59, 130, 246, 0.25)"
                      : "rgba(6, 182, 212, 0.18)",
                    border: isUser
                      ? "1px solid var(--accent-blue)"
                      : "1px solid var(--accent-cyan)",
                    color: isUser ? "#93c5fd" : "var(--accent-cyan)",
                  }}
                >
                  {isUser ? "YOU" : "AI"}
                </div>

                {/* Message Bubble */}
                <div
                  style={{
                    padding: "12px 15px",
                    borderRadius: isUser ? "12px 2px 12px 12px" : "2px 12px 12px 12px",
                    fontSize: "13.5px",
                    lineHeight: "1.6",
                    background: isUser
                      ? "linear-gradient(135deg, rgba(6, 182, 212, 0.25), rgba(59, 130, 246, 0.25))"
                      : "rgba(7, 11, 20, 0.9)",
                    color: "#e2e8f0",
                    border: isUser
                      ? "1px solid rgba(6, 182, 212, 0.5)"
                      : "1px solid var(--border-light)",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "12px",
                      marginBottom: "5px",
                    }}
                  >
                    <span
                      style={{
                        fontSize: "10px",
                        fontWeight: "bold",
                        letterSpacing: "0.5px",
                        color: isUser ? "var(--accent-cyan)" : "#94a3b8",
                      }}
                    >
                      {isUser ? "USER QUERY" : "NEXTSPEC AI • OLLAMA"}
                    </span>

                    {!isUser && (
                      <button
                        type="button"
                        onClick={() => handleCopy(msg.content, i)}
                        style={{
                          background: "transparent",
                          border: "none",
                          color: copiedIdx === i ? "#44ff44" : "var(--text-muted)",
                          fontSize: "10px",
                          cursor: "pointer",
                          padding: 0,
                        }}
                      >
                        {copiedIdx === i ? "✓ Copied" : "Copy"}
                      </button>
                    )}
                  </div>

                  {isUser ? msg.content : <FormattedMessage text={msg.content} />}
                </div>
              </div>
            );
          })}

          {loading && (
            <div style={{ display: "flex", gap: "10px", alignSelf: "flex-start", alignItems: "center" }}>
              <div
                style={{
                  width: "30px",
                  height: "30px",
                  borderRadius: "8px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  fontSize: "11px",
                  fontWeight: "bold",
                  background: "rgba(6, 182, 212, 0.18)",
                  border: "1px solid var(--accent-cyan)",
                  color: "var(--accent-cyan)",
                }}
              >
                AI
              </div>
              <div
                style={{
                  padding: "10px 14px",
                  borderRadius: "2px 12px 12px 12px",
                  background: "rgba(7, 11, 20, 0.9)",
                  border: "1px solid var(--border-light)",
                  fontSize: "12.5px",
                  color: "var(--accent-cyan)",
                }}
              >
                Analyzing {shortCpu} + {shortGpu} telemetry...
              </div>
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        {/* Dynamic Quick-Prompt Chips */}
        <div
          style={{
            display: "flex",
            gap: "7px",
            flexWrap: "wrap",
            margin: "12px 0 10px 0",
            paddingTop: "10px",
            borderTop: "1px solid rgba(255,255,255,0.06)",
          }}
        >
          {quickPrompts.map((q, i) => (
            <button
              key={i}
              type="button"
              disabled={loading}
              onClick={() => sendMessage(q)}
              style={{
                padding: "5px 11px",
                background: "rgba(6, 182, 212, 0.1)",
                border: "1px solid rgba(6, 182, 212, 0.35)",
                color: "var(--accent-cyan)",
                borderRadius: "999px",
                fontSize: "11px",
                cursor: "pointer",
              }}
            >
              {q}
            </button>
          ))}
        </div>

        {/* Input Form */}
        <form
          onSubmit={(e) => {
            e.preventDefault();
            sendMessage();
          }}
          style={{ display: "flex", gap: "10px" }}
        >
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={`Ask about your ${shortCpu}, ${shortGpu}, ${board}, or PSU headroom...`}
            style={{
              flex: 1,
              padding: "11px 14px",
              background: "rgba(7, 11, 20, 0.95)",
              color: "#fff",
              border: "1px solid var(--border-light)",
              borderRadius: "8px",
              fontSize: "13px",
              outline: "none",
            }}
          />
          <button
            type="submit"
            disabled={loading || !input.trim()}
            style={{
              padding: "11px 22px",
              background: loading || !input.trim() ? "rgba(6, 182, 212, 0.35)" : "var(--accent-cyan)",
              color: "#fff",
              border: "none",
              borderRadius: "8px",
              fontWeight: "bold",
              fontSize: "13px",
              cursor: loading || !input.trim() ? "not-allowed" : "pointer",
            }}
          >
            Send →
          </button>
        </form>
      </div>
    </div>
  );
}