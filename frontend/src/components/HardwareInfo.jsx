export default function HardwareInfo({ scannedData }) {
  const bottleneck = scannedData?.analysis?.bottleneck_detected || "Unknown";

  const getDotClass = (component) => {
    return bottleneck === component ? "warn" : "good";
  };

  const rows = [
    {
      key: "CPU",
      label: "CPU",
      value: scannedData?.cpu?.name || scannedData?.cpu || "Unknown CPU",
    },
    {
      key: "GPU",
      label: "GPU",
      value: scannedData?.gpu?.name || scannedData?.gpu || "Unknown GPU",
    },
    {
      key: "RAM",
      label: "RAM",
      value: scannedData?.ram_gb ? `${scannedData.ram_gb} GB` : "Unknown RAM",
    },
    {
      key: "Storage",
      label: "Storage",
      value: scannedData?.storage_gb ? `${scannedData.storage_gb} GB` : "Unknown Storage",
    },
    {
      key: "PSU",
      label: "PSU",
      value: scannedData?.psu || "Unknown PSU",
    },
  ];

  return (
    <div className="panel hardware-info-panel">
      <div className="panel-title">
        <span>System Summary</span>
        <span>↻ LIVE</span>
      </div>

      {rows.map((row) => (
        <div
          key={row.key}
          className="sys-item"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <span className="sys-label" style={{ flexShrink: 0 }}>
            {row.label}
          </span>
          <span
            className="sys-val"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: "8px",
              textAlign: "right",
              minWidth: 0,
            }}
          >
            <span
              className={`dot ${getDotClass(row.key)}`}
              style={{ flexShrink: 0, margin: 0 }}
            />
            <span style={{ lineHeight: "1.35" }}>{row.value}</span>
          </span>
        </div>
      ))}
    </div>
  );
}