import json
import os
import re
import sys
import math
import urllib.request
from typing import Optional

from dotenv import load_dotenv
from pydantic import BaseModel
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware

load_dotenv()  # Load environment variables from .env before DB imports

from core.scanner import get_local_hardware
from steam_parser import fetch_steam_specs_by_name

# Check both ../database and ../../database to handle nested project folders
base_dir = os.path.dirname(os.path.abspath(__file__))
for rel_path in (("..", "database"), ("..", "..", "database")):
    candidate = os.path.abspath(os.path.join(base_dir, *rel_path))
    if os.path.exists(candidate) and candidate not in sys.path:
        sys.path.insert(0, candidate)

try:
    from database import get_connection  # type: ignore
except ImportError:
    get_connection = None

try:
    from ebay_api import get_price  # type: ignore
except ImportError:
    get_price = None

app = FastAPI(
    title="NextSpec API",
    version="1.2",
    description="Backend API for NextSpec, a PC hardware diagnostic and recommendation tool."
)

# --- CORS CONFIGURATION ---
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://localhost:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# --- LOCAL SAVE DIR & TELEMETRY CACHE ---
SAVE_DIR = os.path.join(base_dir, "local_saves")
os.makedirs(SAVE_DIR, exist_ok=True)
LAST_SCAN: dict = {}

# --- MOCK DATABASE (Presentation Fail-Safe with Reference Pricing) ---
MOCK_DB = {
    "12th Gen Intel(R) Core(TM) i7-12700K": {"raw_score": 34650, "type": "cpu", "tdp": 125, "price": 279.99},
    "NVIDIA GeForce RTX 4070": {"raw_score": 26980, "type": "gpu", "tdp": 200, "price": 549.99},
    "12th Gen Intel(R) Core(TM) i7-1260P": {"raw_score": 17150, "type": "cpu", "tdp": 28, "price": 320.00},
    "12th Gen Intel(R) Core(TM) i7-1260p": {"raw_score": 17150, "type": "cpu", "tdp": 28, "price": 320.00},
    "Intel(R) Iris(R) Xe Graphics": {"raw_score": 2800, "type": "gpu", "tdp": 15, "price": 0.00},
    "Intel Iris Xe Graphics": {"raw_score": 2800, "type": "gpu", "tdp": 15, "price": 0.00},
    "Intel Core i3-8100": {"raw_score": 6000, "type": "cpu", "tdp": 65, "price": 65.00},
    "NVIDIA GTX 1060": {"raw_score": 10000, "type": "gpu", "tdp": 120, "price": 110.00}
}

SCORE_MIN = 2000
SCORE_MAX = 34000


# --- SCORE NORMALIZATION ---
def normalize_score(raw_score: int) -> float:
    """Converts a raw benchmark score to a 1.0 - 10.0 scale."""
    if raw_score == 0:
        return 0.0
    normalized = ((raw_score - SCORE_MIN) / (SCORE_MAX - SCORE_MIN)) * 10
    return round(max(1.0, min(10.0, normalized)), 1)


# --- DATABASE LOOKUP (Neon DB) ---
PART_TABLES = {
    "cpu": {"table": "cpu_benchmarks", "name_col": "cpu_name", "perf_col": "cpu_mark"},
    "gpu": {"table": "gpu_benchmarks", "name_col": "gpu_name", "perf_col": "g3d_mark"},
}


# --- PART NAME CLEANING ---
def clean_part_name(kind: str, raw: str) -> str:
    """Standardizes WMI names to match PassMark database entries."""
    name = re.sub(r"\((R|TM)\)", "", raw, flags=re.IGNORECASE)
    name = re.sub(r"\b\d+(st|nd|rd|th) Gen\b", "", name)
    name = re.sub(r"\s+CPU\s*@.*$", "", name)
    name = re.sub(r"\s+\d+-Core Processor.*$", "", name)
    if kind == "gpu":
        name = re.sub(r"^(NVIDIA|AMD)\s+", "", name)
    return re.sub(r"\s+", " ", name).strip()


# --- FIND PART IN DATABASE ---
def find_part(kind: str, scanned_name: str):
    """Finds the database row for a scanned part."""
    if not get_connection:
        return None
    cfg = PART_TABLES[kind]
    cleaned = clean_part_name(kind, scanned_name)
    with get_connection() as conn:
        row = conn.execute(
            f"""SELECT {cfg['name_col']}, {cfg['perf_col']}, tdp, price
                FROM {cfg['table']}
                WHERE {cfg['name_col']} ILIKE %s
                ORDER BY LENGTH({cfg['name_col']}) LIMIT 1""",
            (cleaned + "%",),
        ).fetchone()
    if row is None:
        return None
    return {
        "db_name": row[0],
        "raw_score": row[1],
        "tdp": float(row[2]) if row[2] is not None else None,
        "list_price": float(row[3]) if row[3] is not None else None,
    }


# --- SAFE DATABASE LOOKUP ---
def safe_find_part(kind: str, scanned_name: str):
    """Safe wrapper around find_part to prevent database errors from crashing the scan."""
    try:
        return find_part(kind, scanned_name)
    except Exception as e:
        print(f"DB lookup failed for {kind} '{scanned_name}': {e}")
        return None


# --- FIND UPGRADE ---
def find_upgrade(kind: str, current_raw: int, current_name: str, min_gain: float = 1.15, max_budget: Optional[float] = None):
    """Best performance-per-dollar part faster than current_raw, filtered by budget when provided."""
    if not get_connection:
        return None
    cfg = PART_TABLES[kind]
    filters = f"{cfg['perf_col']} >= %s AND price IS NOT NULL AND price > 0"
    params: list = [current_raw * min_gain]

    if max_budget is not None and max_budget > 0:
        filters += " AND price <= %s"
        params.append(max_budget)

    if kind == "cpu":
        filters += " AND socket = (SELECT socket FROM cpu_benchmarks WHERE cpu_name = %s)"
        params.append(current_name)

    with get_connection() as conn:
        row = conn.execute(
            f"""SELECT {cfg['name_col']}, {cfg['perf_col']}, price
                FROM {cfg['table']}
                WHERE {filters}
                ORDER BY {cfg['perf_col']}::float / price DESC LIMIT 1""",
            params,
        ).fetchone()
    if row is None:
        return None
    return {"db_name": row[0], "raw_score": row[1], "list_price": float(row[2])}


# --- RAM SCORE & UPGRADE ---
def find_ram_score(ddr_type, speed_mts, capacity_gb):
    """Looks up median RAM benchmark score matching installed type and speed."""
    if not (get_connection and ddr_type and speed_mts and capacity_gb):
        return None
    with get_connection() as conn:
        row = conn.execute(
            """SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY memory_score)
               FROM ram_specs WHERE ddr_type = %s AND speed_mts = %s AND capacity_gb = %s""",
            (ddr_type, speed_mts, capacity_gb),
        ).fetchone()
    return round(row[0]) if row and row[0] is not None else None


# --- RAM UPGRADE RECOMMENDATION ---
def find_ram_upgrade(ddr_type: str, current_gb: int, current_score):
    """Recommends next-tier RAM kit upgrades."""
    target_gb = 8 if current_gb < 8 else 16 if current_gb < 16 else 32 if current_gb < 32 else None
    if target_gb is None or not (get_connection and ddr_type):
        return None
    with get_connection() as conn:
        row = conn.execute(
            """SELECT ram_name, memory_score, price, capacity_gb FROM ram_specs
               WHERE ddr_type = %s AND capacity_gb = %s AND price IS NOT NULL AND price > 0
                     AND memory_score >= %s
               ORDER BY memory_score::float / price DESC LIMIT 1""",
            (ddr_type, target_gb, current_score or 0),
        ).fetchone()
    if row is None:
        return None
    return {"db_name": row[0], "memory_score": row[1], "list_price": float(row[2]), "capacity_gb": row[3]}


# --- PSU RECOMMENDATION ---
def find_psu(watts: int):
    """Recommends lowest cost 80+ Bronze or better PSU matching wattage requirement."""
    if not get_connection:
        return None
    with get_connection() as conn:
        row = conn.execute(
            """SELECT psu_name, wattage, price FROM psu_specs
               WHERE wattage >= %s AND wattage <= %s AND price IS NOT NULL AND price > 0
                     AND efficiency IN ('80+ Bronze', '80+ Silver', '80+ Gold', '80+ Platinum', '80+ Titanium')
               ORDER BY price LIMIT 1""",
            (watts, watts + 300),
        ).fetchone()
    if row is None:
        return None
    return {"db_name": row[0], "wattage": row[1], "list_price": float(row[2])}


# --- POWER & TDP ESTIMATOR ---
def estimate_power_requirements(cpu_name: str, gpu_name: str) -> dict:
    """Estimates peak CPU + GPU + system TDP (W) and recommended PSU wattage (+30% headroom)."""
    cpu_u = (cpu_name or "").upper()
    gpu_u = (gpu_name or "").upper()

    gpu_w = 180
    gpu_map = [
        ("4090", 450), ("5090", 575), ("4080", 320), ("5080", 360),
        ("4070 TI", 285), ("4070 SUPER", 220), ("4070", 200), ("5070", 250),
        ("4060 TI", 165), ("4060", 115), ("3090", 350), ("3080 TI", 350),
        ("3080", 320), ("3070", 220), ("3060 TI", 200), ("3060", 170),
        ("7900 XTX", 355), ("7900 XT", 315), ("7800 XT", 263), ("7700 XT", 245),
        ("7600", 165), ("6800 XT", 300), ("6700 XT", 230), ("6600", 132),
    ]
    for key, watts in gpu_map:
        if key in gpu_u:
            gpu_w = watts
            break

    cpu_w = 105
    if any(k in cpu_u for k in ["I9", "RYZEN 9", "7950", "14900", "13900", "12900"]):
        cpu_w = 210
    elif any(k in cpu_u for k in ["I7", "RYZEN 7", "7800X3D", "9800X3D", "14700", "13700", "12700"]):
        cpu_w = 150
    elif any(k in cpu_u for k in ["I5", "RYZEN 5", "7600", "14600", "13600", "12600", "12400", "5600"]):
        cpu_w = 95
    elif any(k in cpu_u for k in ["I3", "RYZEN 3"]):
        cpu_w = 65

    system_overhead_w = 75
    estimated_tdp = cpu_w + gpu_w + system_overhead_w
    recommended_psu = int(math.ceil((estimated_tdp * 1.30) / 50.0) * 50)

    return {
        "cpu_tdp_w": cpu_w,
        "gpu_tdp_w": gpu_w,
        "estimated_tdp_w": estimated_tdp,
        "recommended_psu_w": recommended_psu,
    }


# --- LIVE EBAY PRICING ---
def safe_price(kind: str, part: dict):
    """Fetches live eBay market pricing with fallback to database list pricing."""
    if get_price:
        try:
            result = get_price(kind, part["db_name"])
            if result and result.get("price") is not None:
                return result["price"], True
        except Exception as e:
            print(f"eBay price failed for '{part['db_name']}': {e}")
    return part.get("list_price"), False


# --- BENCHMARK CATALOG & DYNAMIC BOOST CALCULATION ---
HARDWARE_CATALOG = [
    {"type": "gpu", "name": "NVIDIA GeForce RTX 4090", "raw_score": 38900, "price": 1599.99, "tdp": 450},
    {"type": "gpu", "name": "NVIDIA GeForce RTX 4080 Super", "raw_score": 34650, "price": 999.99, "tdp": 320},
    {"type": "gpu", "name": "NVIDIA GeForce RTX 4070 Ti Super", "raw_score": 31850, "price": 799.99, "tdp": 285},
    {"type": "gpu", "name": "AMD Radeon RX 7900 XTX", "raw_score": 31500, "price": 899.99, "tdp": 355},
    {"type": "gpu", "name": "NVIDIA GeForce RTX 4070 Super", "raw_score": 30150, "price": 599.99, "tdp": 220},
    {"type": "gpu", "name": "AMD Radeon RX 7800 XT", "raw_score": 24350, "price": 479.99, "tdp": 263},
    {"type": "gpu", "name": "NVIDIA GeForce RTX 4060", "raw_score": 19580, "price": 299.99, "tdp": 115},
    {"type": "gpu", "name": "NVIDIA GeForce RTX 3060", "raw_score": 17100, "price": 279.99, "tdp": 170},
    {"type": "gpu", "name": "AMD Radeon RX 6600", "raw_score": 14950, "price": 199.99, "tdp": 132},
    {"type": "gpu", "name": "NVIDIA GeForce GTX 1660 Super", "raw_score": 12750, "price": 169.99, "tdp": 125},

    {"type": "cpu", "name": "Intel Core i9-14900K", "raw_score": 60100, "price": 529.99, "socket": "LGA1700", "tdp": 253},
    {"type": "cpu", "name": "Intel Core i7-14700K", "raw_score": 53200, "price": 389.99, "socket": "LGA1700", "tdp": 253},
    {"type": "cpu", "name": "Intel Core i7-13700K", "raw_score": 46450, "price": 349.99, "socket": "LGA1700", "tdp": 253},
    {"type": "cpu", "name": "AMD Ryzen 7 7800X3D", "raw_score": 34280, "price": 389.99, "socket": "AM5", "tdp": 120},
    {"type": "cpu", "name": "Intel Core i5-12600K", "raw_score": 27600, "price": 175.00, "socket": "LGA1700", "tdp": 150},
    {"type": "cpu", "name": "AMD Ryzen 5 5600X", "raw_score": 21800, "price": 145.00, "socket": "AM4", "tdp": 65},

    {"type": "ram", "name": "Corsair Vengeance 32GB DDR5-6000", "raw_score": 100, "price": 99.99, "ddr_type": "DDR5", "spec": "DDR5 • 6000 MT/s • 2x16GB"},
    {"type": "ram", "name": "Corsair Vengeance 32GB DDR4-3600", "raw_score": 78, "price": 65.00, "ddr_type": "DDR4", "spec": "DDR4 • 3600 MT/s • 2x16GB"},

    {"type": "psu", "name": "Corsair CX650M 650W 80+ Bronze", "raw_score": 650, "price": 69.99, "wattage": 650, "spec": "650W • 80+ Bronze • Semi-Modular"},
    {"type": "psu", "name": "Corsair RM750e 750W 80+ Gold", "raw_score": 750, "price": 99.99, "wattage": 750, "spec": "750W • 80+ Gold • ATX 3.0"},
    {"type": "psu", "name": "MSI MAG A850GL 850W 80+ Gold", "raw_score": 850, "price": 109.99, "wattage": 850, "spec": "850W • 80+ Gold • PCIe 5.0"},
    {"type": "psu", "name": "Corsair RM1000e 1000W 80+ Gold", "raw_score": 1000, "price": 159.99, "wattage": 1000, "spec": "1000W • 80+ Gold • High-Headroom"},

    {"type": "motherboard", "name": "MSI PRO B760-P WiFi DDR4", "raw_score": 85, "price": 149.99, "socket": "LGA1700", "ddr_type": "DDR4", "spec": "LGA1700 • DDR4 • PCIe 4.0"},
    {"type": "motherboard", "name": "ASUS TUF Gaming Z790-Plus WiFi DDR5", "raw_score": 95, "price": 219.99, "socket": "LGA1700", "ddr_type": "DDR5", "spec": "LGA1700 • DDR5 • PCIe 5.0"},
    {"type": "motherboard", "name": "MSI B550-A PRO ATX", "raw_score": 80, "price": 109.99, "socket": "AM4", "ddr_type": "DDR4", "spec": "AM4 • DDR4 • PCIe 4.0"},
    {"type": "motherboard", "name": "ASUS TUF Gaming B650-PLUS WiFi", "raw_score": 90, "price": 189.99, "socket": "AM5", "ddr_type": "DDR5", "spec": "AM5 • DDR5 • PCIe 5.0"}
]


def resolve_part_benchmark(kind: str, part_name: str) -> tuple[int, float]:
    """
    Resolves (raw_score, price) from Neon DB first, then MOCK_DB, then HARDWARE_CATALOG.
    """
    clean_name = part_name.strip()
    if kind in PART_TABLES:
        db_row = safe_find_part(kind, clean_name)
        if db_row and db_row.get("raw_score"):
            price, _ = safe_price(kind, db_row)
            return int(db_row["raw_score"]), float(price or db_row.get("list_price") or 0.0)

    if clean_name in MOCK_DB:
        entry = MOCK_DB[clean_name]
        return int(entry["raw_score"]), float(entry.get("price", 0.0))

    norm_query = clean_part_name(kind, clean_name).lower()
    for item in HARDWARE_CATALOG:
        if item["type"] == kind:
            item_norm = clean_part_name(kind, item["name"]).lower()
            if norm_query in item_norm or item_norm in norm_query:
                return int(item["raw_score"]), float(item["price"])

    return 0, 0.0


CATALOG_CACHE: dict = {}


def get_enriched_catalog(current_cpu: str = "", current_gpu: str = "") -> list[dict]:
    """
    Syncs HARDWARE_CATALOG with Neon DB benchmark scores and prices, and dynamically
    calculates real performance_boost (% gain) against the user's current hardware.
    """
    cache_key = f"{current_cpu.strip()}|{current_gpu.strip()}"
    if cache_key in CATALOG_CACHE:
        return CATALOG_CACHE[cache_key]

    cpu_raw, _ = resolve_part_benchmark("cpu", current_cpu) if current_cpu else (0, 0.0)
    gpu_raw, _ = resolve_part_benchmark("gpu", current_gpu) if current_gpu else (0, 0.0)

    enriched = []
    for item in HARDWARE_CATALOG:
        kind = item["type"]
        raw_score = item["raw_score"]
        price = item["price"]

        if kind in PART_TABLES:
            db_match = safe_find_part(kind, item["name"])
            if db_match:
                raw_score = int(db_match.get("raw_score") or raw_score)
                live_p, _ = safe_price(kind, db_match)
                if live_p is not None:
                    price = float(live_p)

        baseline_raw = cpu_raw if kind == "cpu" else (gpu_raw if kind == "gpu" else 65)
        gain_pct = round(((raw_score - baseline_raw) / baseline_raw) * 100) if baseline_raw > 0 else 0
        boost_label = f"+{gain_pct}%" if gain_pct > 0 else f"{gain_pct}%"

        enriched.append({
            "type": kind,
            "name": item["name"],
            "raw_score": raw_score,
            "normalized_score": normalize_score(raw_score) if kind in ("cpu", "gpu") else round(min(10.0, raw_score / 10), 1),
            "price": round(float(price), 2),
            "gain_pct": gain_pct,
            "performance_boost": boost_label,
            "is_upgrade": gain_pct > 5 if kind in ("cpu", "gpu") else False,
            "spec": item.get("spec", ""),
            "socket": item.get("socket"),
            "ddr_type": item.get("ddr_type"),
            "wattage": item.get("wattage"),
            "compatibility": evaluate_part_compatibility(kind.upper(), item["name"], item),
        })

    CATALOG_CACHE[cache_key] = enriched
    return enriched


# --- DATA MODELS ---
class ComponentDetail(BaseModel):
    name: str
    score: float
    current_value_usd: float = 0.0
    upgrade_msrp_usd: float = 0.0


class AnalysisDetail(BaseModel):
    bottleneck_detected: str
    system_status: str
    overall_score: int
    insight_text: str


class RamDetail(BaseModel):
    type: str | None
    speed_mts: int | None
    score: float | None


class HardwareProfile(BaseModel):
    cpu: ComponentDetail
    gpu: ComponentDetail
    ram_gb: int
    storage_gb: int
    psu: str
    psu_watts: int | None = None
    ram: RamDetail | None = None
    is_laptop: bool = False
    motherboard: str | None = None
    ram_sticks: int | None = None
    ram_slots: int | None = None
    ram_summary: str | None = None
    power: dict | None = None
    analysis: AnalysisDetail


class ScanResponse(BaseModel):
    success: bool
    message: str
    data: HardwareProfile


class UpgradePick(BaseModel):
    kind: str
    name: str
    price: float | None
    gain_pct: int


class RamPick(BaseModel):
    name: str
    price: float | None
    capacity_gb: int


class PsuPick(BaseModel):
    name: str
    price: float | None
    wattage: int


class PricingResponse(BaseModel):
    success: bool
    current_value: float | None
    upgraded_value: float | None
    perf_gain_pct: int | None
    upgrade: UpgradePick | None
    prices_outdated: bool
    ram_upgrade: RamPick | None = None
    psu_pick: PsuPick | None = None


class ConsultationRequest(BaseModel):
    budget: int
    current_bottleneck: str
    purpose: Optional[str] = None
    target_fps: Optional[int] = None
    target_resolution: Optional[str] = None
    game_name: Optional[str] = None
    game_requirements: Optional[str] = None
    cpu_name: Optional[str] = None
    gpu_name: Optional[str] = None
    ram_gb: Optional[int] = None
    motherboard: Optional[str] = None
    ram_summary: Optional[str] = None
    ram_sticks: Optional[int] = None
    estimated_tdp_w: Optional[int] = None
    recommended_psu_w: Optional[int] = None
    user_psu_w: Optional[int] = None


class BuildAnalyzeRequest(BaseModel):
    current_cpu: str
    current_gpu: str
    selected_cpu: Optional[str] = None
    selected_gpu: Optional[str] = None
    selected_ram: Optional[str] = None
    selected_psu: Optional[str] = None
    selected_motherboard: Optional[str] = None


class SaveBuild(BaseModel):
    profile_name: str
    cpu: str
    gpu: str
    ram: Optional[str] = None
    psu: Optional[str] = None
    motherboard: Optional[str] = None
    total_cost_usd: float
    ram_gb: Optional[int] = 32
    storage_gb: Optional[int] = 512
    upgraded_part: Optional[str] = None
    upgraded_category: Optional[str] = None
    new_score: Optional[int] = None
    perf_gain_pct: Optional[int] = None


# --- ROUTES ---
@app.get("/")
def read_root():
    return {"status": "NextSpec Backend is online and routing correctly."}


# --- DIAGNOSTIC SCAN ROUTE ---
@app.get("/api/scan", response_model=ScanResponse)
def run_diagnostic_scan():
    hardware = get_local_hardware()
    scanned_cpu = hardware.get("cpu", "Unknown CPU").strip()
    scanned_gpu = hardware.get("gpu", "Unknown GPU").strip()
    scanned_ram = hardware.get("ram_gb", 0)
    ram_type = hardware.get("ram_type")
    ram_speed = hardware.get("ram_speed_mts")
    is_laptop = hardware.get("is_laptop", False)
    scanned_storage = hardware.get("storage_gb", 0)
    motherboard = hardware.get("motherboard", "Unknown Motherboard")
    ram_summary = hardware.get("ram_summary", "Detected via OS")
    ram_sticks = hardware.get("ram_modules")
    ram_slots = hardware.get("ram_slots")

    # Database lookup with fail-safe fallback to MOCK_DB
    cpu_info = safe_find_part("cpu", scanned_cpu)
    gpu_info = safe_find_part("gpu", scanned_gpu)

    if cpu_info:
        cpu_raw_score = cpu_info.get("raw_score", 30000)
    else:
        mock_cpu = MOCK_DB.get(scanned_cpu, {})
        cpu_raw_score = mock_cpu.get("raw_score", 30000)

    if gpu_info:
        gpu_raw_score = gpu_info.get("raw_score", 5000)
    else:
        mock_gpu = MOCK_DB.get(scanned_gpu, {})
        gpu_raw_score = mock_gpu.get("raw_score", 5000)

    try:
        ram_score = find_ram_score(ram_type, ram_speed, scanned_ram)
    except Exception as e:
        print(f"RAM lookup failed: {e}")
        ram_score = None

    cpu_rating = normalize_score(cpu_raw_score)
    gpu_rating = normalize_score(gpu_raw_score)

    power_info = estimate_power_requirements(scanned_cpu, scanned_gpu)
    estimated_watts = power_info["recommended_psu_w"]
    scanned_psu = "N/A (laptop)" if is_laptop else f"Estimated Required: {estimated_watts}W"

    bottleneck = "None"
    if abs(gpu_rating - cpu_rating) > 2.5:
        if cpu_rating < gpu_rating:
            bottleneck = "CPU"
        else:
            bottleneck = "GPU"

    overall_score = int((cpu_rating + gpu_rating) / 2 * 10)

    if is_laptop and bottleneck == "None":
        insight = "Your CPU and GPU are well balanced."
    elif is_laptop:
        insight = f"Your {bottleneck} is the weaker component. Laptop processors and graphics chips are integrated, so RAM and storage are your primary upgrade paths."
    elif bottleneck == "GPU":
        insight = f"Your CPU is severely outpacing your graphics card. Upgrading your GPU is recommended, but a stronger GPU means you will likely need a PSU larger than your current {estimated_watts}W requirement."
    elif bottleneck == "CPU":
        insight = "Your GPU is being bottlenecked by your processor. Upgrading your CPU will unlock missing performance, and usually doesn't require a major PSU wattage jump."
    else:
        insight = f"Your system is perfectly balanced. If you plan to upgrade to next-gen components in the future, remember your baseline power requirement will exceed {estimated_watts}W."

    LAST_SCAN.update({
        "cpu": scanned_cpu,
        "gpu": scanned_gpu,
        "ram_gb": scanned_ram,
        "bottleneck": bottleneck,
        "overall_score": overall_score,
        "motherboard": motherboard,
        "ram_summary": ram_summary,
        "ram_sticks": ram_sticks,
        "power": power_info,
    })
    CATALOG_CACHE.clear()

    return {
        "success": True,
        "message": "Local hardware successfully scanned and analyzed.",
        "data": {
            "cpu": {"name": scanned_cpu, "score": cpu_rating},
            "gpu": {"name": scanned_gpu, "score": gpu_rating},
            "ram_gb": scanned_ram,
            "storage_gb": scanned_storage,
            "psu": scanned_psu,
            "psu_watts": None if is_laptop else estimated_watts,
            "ram": {
                "type": ram_type,
                "speed_mts": ram_speed,
                "score": round(min(10.0, ram_score / 10), 1) if ram_score is not None else None,
            },
            "is_laptop": is_laptop,
            "motherboard": motherboard,
            "ram_sticks": ram_sticks,
            "ram_slots": ram_slots,
            "ram_summary": ram_summary,
            "power": power_info,
            "analysis": {
                "bottleneck_detected": bottleneck,
                "system_status": "Optimal" if bottleneck == "None" else ("Bottleneck Detected" if is_laptop else "Upgrade Recommended"),
                "overall_score": overall_score,
                "insight_text": insight
            }
        }
    }


# --- LIVE PRICING ROUTE ---
@app.get("/api/pricing", response_model=PricingResponse)
def get_pricing(cpu: str, gpu: str, target: str = "gpu", ram_gb: int | None = None,
                ram_type: str | None = None, ram_speed: int | None = None,
                watts: int | None = None, budget: int | None = None):
    cpu_clean = cpu.strip()
    gpu_clean = gpu.strip()
    cpu_part = safe_find_part("cpu", cpu_clean)
    gpu_part = safe_find_part("gpu", gpu_clean)

    outdated = False
    cpu_price = None
    gpu_price = None

    if cpu_part:
        cpu_price, live = safe_price("cpu", cpu_part)
        outdated = outdated or (not live and cpu_price is not None)
    if cpu_price is None and cpu_clean in MOCK_DB:
        cpu_price = MOCK_DB[cpu_clean].get("price")
        outdated = True

    if gpu_part:
        gpu_price, live = safe_price("gpu", gpu_part)
        outdated = outdated or (not live and gpu_price is not None)
    if gpu_price is None and gpu_clean in MOCK_DB:
        gpu_price = MOCK_DB[gpu_clean].get("price")
        outdated = True

    current_value = round(cpu_price + gpu_price, 2) if cpu_price is not None and gpu_price is not None else None

    if target.lower() == "none":
        return {
            "success": True,
            "current_value": current_value,
            "upgraded_value": current_value,
            "perf_gain_pct": 0,
            "upgrade": None,
            "prices_outdated": outdated,
            "ram_upgrade": None,
            "psu_pick": None,
        }

    kind = "cpu" if target == "cpu" else "gpu"
    target_part = cpu_part if kind == "cpu" else gpu_part
    upgrade = None
    upgraded_value = current_value
    perf_gain_pct = 0

    if target_part:
        try:
            pick = find_upgrade(kind, target_part["raw_score"], target_part["db_name"], min_gain=1.10, max_budget=budget)
            if pick is None:
                pick = find_upgrade(kind, target_part["raw_score"], target_part["db_name"], min_gain=1.10, max_budget=None)
        except Exception as e:
            print(f"Upgrade lookup failed: {e}")
            pick = None

        if pick:
            new_price, live = safe_price(kind, pick)
            outdated = outdated or (not live and new_price is not None)
            perf_gain_pct = round((pick["raw_score"] / target_part["raw_score"] - 1) * 100)
            old_price = cpu_price if kind == "cpu" else gpu_price
            if current_value is not None and old_price is not None and new_price is not None:
                upgraded_value = round(current_value - old_price + new_price, 2)
            upgrade = {"kind": kind, "name": pick["db_name"], "price": new_price, "gain_pct": perf_gain_pct}

    ram_upgrade = None
    if ram_gb and ram_type:
        try:
            current_ram_score = find_ram_score(ram_type, ram_speed, ram_gb)
            ram_pick = find_ram_upgrade(ram_type, ram_gb, current_ram_score)
        except Exception as e:
            print(f"RAM upgrade lookup failed: {e}")
            ram_pick = None
        if ram_pick:
            ram_price, live = safe_price("ram", ram_pick)
            outdated = outdated or (not live and ram_price is not None)
            ram_upgrade = {"name": ram_pick["db_name"], "price": ram_price, "capacity_gb": ram_pick["capacity_gb"]}

    psu_pick = None
    if watts:
        try:
            psu_found = find_psu(watts)
        except Exception as e:
            print(f"PSU lookup failed: {e}")
            psu_found = None
        if psu_found:
            psu_price, live = safe_price("psu", psu_found)
            outdated = outdated or (not live and psu_price is not None)
            psu_pick = {"name": psu_found["db_name"], "price": psu_price, "wattage": psu_found["wattage"]}

    return {
        "success": True,
        "current_value": current_value,
        "upgraded_value": upgraded_value,
        "perf_gain_pct": perf_gain_pct,
        "upgrade": upgrade,
        "prices_outdated": outdated,
        "ram_upgrade": ram_upgrade,
        "psu_pick": psu_pick,
    }


# --- STEAM REQUIREMENTS ROUTE ---
@app.get("/api/game/{game_name}")
def get_game_requirements_endpoint(game_name: str):
    specs = fetch_steam_specs_by_name(game_name)
    if "error" in specs:
        return {"success": False, "message": specs["error"]}
    return {"success": True, "data": specs}


# --- ENRICHED CATALOG & INTERACTIVE BUILD SANDBOX ROUTES ---
@app.get("/api/catalog")
def get_hardware_catalog(cpu: Optional[str] = None, gpu: Optional[str] = None):
    enriched = get_enriched_catalog(cpu or "", gpu or "")
    return {
        "success": True,
        "catalog": enriched,
        "cpus": [item for item in enriched if item["type"] == "cpu"],
        "gpus": [item for item in enriched if item["type"] == "gpu"],
        "rams": [item for item in enriched if item["type"] == "ram"],
        "psus": [item for item in enriched if item["type"] == "psu"],
        "motherboards": [item for item in enriched if item["type"] == "motherboard"],
    }


@app.post("/api/analyze-build")
def analyze_custom_build(req: BuildAnalyzeRequest):
    curr_cpu = req.current_cpu.strip()
    curr_gpu = req.current_gpu.strip()
    new_cpu = (req.selected_cpu or curr_cpu).strip()
    new_gpu = (req.selected_gpu or curr_gpu).strip()
    new_ram = (req.selected_ram or "").strip()
    new_psu = (req.selected_psu or "").strip()
    new_board = (req.selected_motherboard or "").strip()

    curr_cpu_raw, curr_cpu_price = resolve_part_benchmark("cpu", curr_cpu)
    curr_gpu_raw, curr_gpu_price = resolve_part_benchmark("gpu", curr_gpu)
    new_cpu_raw, new_cpu_price = resolve_part_benchmark("cpu", new_cpu)
    new_gpu_raw, new_gpu_price = resolve_part_benchmark("gpu", new_gpu)

    def catalog_item(kind: str, name: str) -> dict:
        if not name:
            return {}
        for item in HARDWARE_CATALOG:
            if item["type"] == kind and item["name"].lower() == name.lower():
                return item
        return {}

    ram_item = catalog_item("ram", new_ram)
    psu_item = catalog_item("psu", new_psu)
    board_item = catalog_item("motherboard", new_board)

    ram_cost = float(ram_item.get("price", 0.0))
    psu_cost = float(psu_item.get("price", 0.0))
    board_cost = float(board_item.get("price", 0.0))

    cpu_changed = new_cpu.lower() != curr_cpu.lower()
    gpu_changed = new_gpu.lower() != curr_gpu.lower()
    ram_changed = bool(new_ram)
    psu_changed = bool(new_psu)
    board_changed = bool(new_board)

    current_value = round(curr_cpu_price + curr_gpu_price, 2)
    upgraded_value = round(new_cpu_price + new_gpu_price + ram_cost + psu_cost + board_cost, 2)
    upgrade_cost = round(
        (new_cpu_price if cpu_changed else 0.0)
        + (new_gpu_price if gpu_changed else 0.0)
        + ram_cost
        + psu_cost
        + board_cost,
        2,
    )

    curr_total_raw = max(1, curr_cpu_raw + curr_gpu_raw)
    new_total_raw = new_cpu_raw + new_gpu_raw
    perf_gain_pct = round(((new_total_raw - curr_total_raw) / curr_total_raw) * 100)
    new_overall_score = int((normalize_score(new_cpu_raw) + normalize_score(new_gpu_raw)) / 2 * 10)

    # Cross-component compatibility check across all selected interchangeable parts
    warnings = []
    scan_ram = (LAST_SCAN.get("ram_summary") or "").upper()
    active_ddr = ram_item.get("ddr_type") or ("DDR5" if "DDR5" in scan_ram else "DDR4")
    active_board_ddr = board_item.get("ddr_type") or ("DDR5" if "DDR5" in scan_ram else "DDR4")
    if active_ddr and active_board_ddr and active_ddr != active_board_ddr:
        warnings.append(f"{active_ddr} RAM is incompatible with {active_board_ddr} motherboard")

    cpu_cat_item = catalog_item("cpu", new_cpu)
    cpu_socket = cpu_cat_item.get("socket") or "LGA1700"
    board_socket = board_item.get("socket") or "LGA1700"
    if cpu_socket and board_socket and cpu_socket != board_socket:
        warnings.append(f"{new_cpu} ({cpu_socket}) does not fit {board_socket} motherboard")

    power_est = estimate_power_requirements(new_cpu, new_gpu)
    needed_psu = power_est["recommended_psu_w"]
    selected_psu_w = psu_item.get("wattage") or (LAST_SCAN.get("power") or {}).get("recommended_psu_w") or 600
    if selected_psu_w < power_est["estimated_tdp_w"]:
        warnings.append(f"{selected_psu_w}W PSU is below {power_est['estimated_tdp_w']}W peak draw")
    elif selected_psu_w < needed_psu:
        warnings.append(f"Recommended PSU is {needed_psu}W+ (currently {selected_psu_w}W)")

    return {
        "success": True,
        "selected_cpu": new_cpu,
        "selected_gpu": new_gpu,
        "selected_ram": new_ram,
        "selected_psu": new_psu,
        "selected_motherboard": new_board,
        "any_changed": any([cpu_changed, gpu_changed, ram_changed, psu_changed, board_changed]),
        "current_value": current_value,
        "upgraded_value": upgraded_value,
        "upgrade_cost": upgrade_cost,
        "perf_gain_pct": perf_gain_pct,
        "new_overall_score": new_overall_score,
        "warnings": warnings,
    }


# --- QUICK UPGRADE ROUTE ---
@app.get("/api/quick-upgrades")
def get_quick_upgrades(
    budget: int,
    bottleneck: str,
    cpu: Optional[str] = None,
    gpu: Optional[str] = None,
    purpose: Optional[str] = None,
    fps: Optional[int] = None,
    resolution: Optional[str] = None,
):
    btnk = (bottleneck or "None").strip().lower()
    purpose_clean = (purpose or "Gaming").strip().lower()
    res_clean = (resolution or "1080p").strip().upper()
    target_fps = fps or 60

    demanding_workload = (
        res_clean in ("1440P", "4K")
        or target_fps >= 120
        or purpose_clean in ("video editing", "streaming")
    )

    # Keep "No Upgrade Needed" at default baseline on a balanced rig,
    # but unlock optional next-tier upgrades when budget or constraints increase.
    if btnk in ("none", "unknown", ""):
        if not demanding_workload and budget <= 550:
            return {
                "success": True,
                "budget": budget,
                "no_upgrade_needed": True,
                "recommendations": [],
            }
        target_kind = "cpu" if purpose_clean == "video editing" else "gpu"
        min_multiplier = 1.05
    else:
        target_kind = "cpu" if btnk == "cpu" else "gpu"
        min_multiplier = 1.10

    current_name = ((cpu if target_kind == "cpu" else gpu) or "").strip()
    current_raw, _ = resolve_part_benchmark(target_kind, current_name)
    if current_raw == 0:
        current_raw = 26900 if target_kind == "gpu" else 31000

    recs = []
    seen_names = set()

    # 1. Query Neon DB for faster parts within budget
    if get_connection and target_kind in PART_TABLES:
        cfg = PART_TABLES[target_kind]
        try:
            with get_connection() as conn:
                socket_clause = ""
                params: list = [int(current_raw * min_multiplier), budget]
                if target_kind == "cpu" and current_name:
                    db_cpu = safe_find_part("cpu", current_name)
                    if db_cpu:
                        socket_clause = " AND socket = (SELECT socket FROM cpu_benchmarks WHERE cpu_name = %s)"
                        params.append(db_cpu["db_name"])

                rows = conn.execute(
                    f"""SELECT {cfg['name_col']}, {cfg['perf_col']}, price
                        FROM {cfg['table']}
                        WHERE {cfg['perf_col']} >= %s
                          AND price IS NOT NULL
                          AND price > 0
                          AND price <= %s{socket_clause}
                        ORDER BY {cfg['perf_col']} DESC LIMIT 3""",
                    params,
                ).fetchall()

                for r in rows:
                    gain_pct = round(((r[1] - current_raw) / max(1, current_raw)) * 100)
                    if gain_pct >= 5:
                        seen_names.add(r[0].lower())
                        live_p, is_live = safe_price(target_kind, {"db_name": r[0], "list_price": float(r[2])})
                        final_price = float(live_p) if live_p is not None else float(r[2])
                        if final_price <= budget:
                            recs.append({
                                "type": target_kind,
                                "name": r[0],
                                "raw_score": int(r[1]),
                                "normalized_score": normalize_score(int(r[1])),
                                "price": round(final_price, 2),
                                "is_live": is_live,
                                "gain_pct": gain_pct,
                                "performance_boost": f"+{gain_pct}%"
                            })
        except Exception as e:
            print(f"Quick upgrades DB query failed: {e}")

    # 2. Supplement/fallback from HARDWARE_CATALOG if DB has fewer than 3 priced matches
    if len(recs) < 3:
        catalog = get_enriched_catalog(cpu or "", gpu or "")
        for item in sorted(catalog, key=lambda x: x["raw_score"], reverse=True):
            if (
                item["type"] == target_kind
                and item["gain_pct"] >= 5
                and item["price"] <= budget
                and item["name"].lower() not in seen_names
            ):
                seen_names.add(item["name"].lower())
                recs.append(item)
            if len(recs) >= 3:
                break

    recs.sort(key=lambda x: x["raw_score"], reverse=True)
    return {
        "success": True,
        "budget": budget,
        "no_upgrade_needed": len(recs) == 0,
        "recommendations": recs[:3],
    }


# --- AI ADVISOR (BENCHMARK-SCORE VERIFIED OLLAMA + PERSISTENT CACHE) ---
AI_CACHE_FILE = os.path.join(SAVE_DIR, "ai_cache.json")


def load_ai_cache() -> dict:
    if os.path.exists(AI_CACHE_FILE):
        try:
            with open(AI_CACHE_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return {}
    return {}


def save_ai_cache(cache: dict):
    try:
        with open(AI_CACHE_FILE, "w", encoding="utf-8") as f:
            json.dump(cache, f, indent=2)
    except Exception as e:
        print(f"Failed to write AI cache: {e}")


AI_CACHE = load_ai_cache()
OLLAMA_URL = "http://localhost:11434/api/generate"
OLLAMA_MODEL = "llama3.2:3b"


def query_local_ollama(prompt: str) -> Optional[str]:
    payload = json.dumps({
        "model": OLLAMA_MODEL,
        "prompt": prompt,
        "stream": False,
        "keep_alive": "2h",
        "options": {
            "temperature": 0.2,
            "num_predict": 120
        }
    }).encode("utf-8")

    req = urllib.request.Request(
        OLLAMA_URL,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return data.get("response", "").strip() or None
    except Exception as e:
        print(f"Local Ollama unavailable: {e}")
        return None


def is_score_valid_advice(ai_text: str, cpu_raw: int, gpu_raw: int, overall_score: int, btnk: str) -> bool:
    """
    Validates Ollama output using real PassMark benchmark scores rather than hardcoded
    part blacklists: rejects any mentioned GPU/CPU whose score is <= the user's current hardware.
    """
    if not ai_text:
        return False

    gpu_mentions = re.findall(r"\b((?:RTX|GTX|RX|Arc)\s*\d{3,4}(?:\s*(?:Ti|SUPER|XT|XTX|GRE))?)\b", ai_text, flags=re.IGNORECASE)
    cpu_mentions = re.findall(r"\b((?:i[3579]-|Ryzen\s+[3579]\s+)\d{4,5}[A-Za-z0-9]*)\b", ai_text, flags=re.IGNORECASE)

    for gpu_name in gpu_mentions:
        mentioned_raw, _ = resolve_part_benchmark("gpu", gpu_name)
        if mentioned_raw > 0 and mentioned_raw <= gpu_raw:
            return False

    for cpu_name in cpu_mentions:
        mentioned_raw, _ = resolve_part_benchmark("cpu", cpu_name)
        if mentioned_raw > 0 and mentioned_raw <= cpu_raw:
            return False

    if btnk.lower() == "none" and overall_score >= 80 and not gpu_mentions and not cpu_mentions:
        if "upgrading your" in ai_text.lower() or "recommend upgrading" in ai_text.lower():
            return False

    return True


@app.post("/api/advisor")
def get_ai_hardware_advice(request: ConsultationRequest):
    if not LAST_SCAN:
        try:
            run_diagnostic_scan()
        except Exception:
            pass

    cpu_label = (request.cpu_name or LAST_SCAN.get("cpu") or "Intel Core i7-12700K").strip()
    gpu_label = (request.gpu_name or LAST_SCAN.get("gpu") or "NVIDIA GeForce RTX 4070").strip()
    ram_total = request.ram_gb or LAST_SCAN.get("ram_gb") or 32
    board_label = request.motherboard or LAST_SCAN.get("motherboard") or "Unknown Motherboard"
    ram_summary = request.ram_summary or LAST_SCAN.get("ram_summary") or "Detected via OS"
    ram_sticks = request.ram_sticks if request.ram_sticks is not None else LAST_SCAN.get("ram_sticks")
    scan_power = LAST_SCAN.get("power") or estimate_power_requirements(cpu_label, gpu_label)
    est_tdp = request.estimated_tdp_w or scan_power.get("estimated_tdp_w")
    rec_psu = request.recommended_psu_w or scan_power.get("recommended_psu_w")
    user_psu = request.user_psu_w

    cpu_raw, _ = resolve_part_benchmark("cpu", cpu_label)
    gpu_raw, _ = resolve_part_benchmark("gpu", gpu_label)
    cpu_score = normalize_score(cpu_raw) if cpu_raw else 9.0
    gpu_score = normalize_score(gpu_raw) if gpu_raw else 8.8
    overall_score = LAST_SCAN.get("overall_score") or int(((cpu_score + gpu_score) / 2) * 10)

    raw_btnk = str(request.current_bottleneck or "").strip()
    btnk = LAST_SCAN.get("bottleneck", "None") if raw_btnk.lower() in ("", "unknown") else raw_btnk

    # Detect system-level RAM and PSU flags
    issues = []
    if ram_sticks == 1:
        issues.append("Single-channel RAM detected (only 1 DIMM stick installed, hurting gaming 1% lows)")
    if ram_total and ram_total < 16:
        issues.append(f"Low RAM capacity ({ram_total}GB; 16GB-32GB recommended)")
    elif ram_total and ram_total < 32 and (request.purpose or "").lower() in ("video editing", "streaming"):
        issues.append(f"{ram_total}GB RAM is tight for {request.purpose} (32GB recommended)")

    if user_psu and est_tdp:
        if user_psu < est_tdp:
            issues.append(
                f"CRITICAL PSU DEFICIT: User's {user_psu}W PSU is below the estimated {est_tdp}W peak load ({rec_psu}W+ required)"
            )
        elif rec_psu and user_psu < rec_psu:
            issues.append(
                f"Tight PSU headroom: {user_psu}W PSU leaves minimal spike margin for {est_tdp}W peak draw ({rec_psu}W+ ideal)"
            )

    issues_text = "; ".join(issues) if issues else "No motherboard, RAM, or PSU issues detected."

    steam_data = {}
    if request.game_name:
        steam_data = fetch_steam_specs_by_name(request.game_name) or {}

    if request.game_name and isinstance(steam_data, dict):
        min_specs = steam_data.get("minimum", {})
        steam_gpu = min_specs.get("graphics", "Unknown GPU") if isinstance(min_specs, dict) else "Unknown GPU"
        game_title = steam_data.get("game_name") or request.game_name
        goal_line = f"play {game_title} (minimum GPU: {steam_gpu})"
    else:
        goal_line = f"{request.purpose or 'Gaming'}"
        if request.target_fps and request.target_resolution:
            goal_line += f" at {request.target_fps} FPS ({request.target_resolution})"

    cache_key = f"{request.game_name}_{request.purpose}_{request.budget}_{btnk}_{request.target_fps}_{request.target_resolution}_{cpu_label}_{gpu_label}_{user_psu}_{ram_sticks}"
    if cache_key in AI_CACHE:
        return {
            "success": True,
            "game_scraped": steam_data.get("game_name") if isinstance(steam_data, dict) else None,
            "steam_requirements": steam_data,
            "ai_insight": AI_CACHE[cache_key]
        }

    catalog = get_enriched_catalog(cpu_label, gpu_label)
    target_kind = "cpu" if btnk.lower() == "cpu" else "gpu"
    valid_upgrades = [
        item for item in catalog
        if item["type"] == target_kind and item["is_upgrade"] and item["price"] <= request.budget
    ]
    valid_upgrades.sort(key=lambda x: x["raw_score"], reverse=True)
    top_pick = valid_upgrades[0] if valid_upgrades else None

    is_optimal = btnk.lower() == "none" and overall_score >= 80
    system_context = (
        f"User PC: CPU={cpu_label} ({cpu_score}/10), GPU={gpu_label} ({gpu_score}/10), "
        f"Motherboard={board_label}, RAM={ram_total}GB ({ram_summary}), "
        f"Est. Load={est_tdp}W, User PSU={f'{user_psu}W' if user_psu else 'Unspecified'}. "
        f"Detected System Flags: {issues_text}."
    )

    if issues:
        prompt = (
            f"You are NextSpec AI. {system_context} Goal: {goal_line} with a ${request.budget} budget. "
            f"In two brief sentences, prioritize warning the user about the detected system flag(s) above and advise fixing that first."
        )
    elif is_optimal and not top_pick:
        prompt = (
            f"You are NextSpec AI. {system_context} Overall score is {overall_score}/100 with zero bottlenecks. "
            f"Their goal is {goal_line} with a ${request.budget} budget. "
            f"In two brief sentences, confirm their system score ({overall_score}/100) already exceeds {goal_line} and advise saving their ${request.budget} budget."
        )
    elif top_pick:
        prompt = (
            f"You are NextSpec AI. {system_context} Overall score is {overall_score}/100. "
            f"For {goal_line} within ${request.budget}, recommend upgrading to the {top_pick['name']} (${top_pick['price']}, {top_pick['performance_boost']} performance gain, {top_pick['normalized_score']}/10 score) in two brief sentences."
        )
    else:
        prompt = (
            f"You are NextSpec AI. {system_context} There is a {btnk} bottleneck for {goal_line}. "
            f"Explain in two brief sentences that no {btnk} outperforming their current score fits within ${request.budget} and advise raising the budget."
        )

    ai_text = query_local_ollama(prompt)

    if issues and ai_text and not any(k in ai_text.lower() for k in ("psu", "watt", "power", "ram", "channel", "memory")):
        ai_text = None

    if not ai_text or (not issues and not is_score_valid_advice(ai_text, cpu_raw, gpu_raw, overall_score, btnk)):
        if issues:
            ai_text = (
                f"System Diagnostic Alert: {issues[0]}. "
                f"Resolve this hardware constraint before investing your ${request.budget} budget into further CPU or GPU upgrades for {goal_line}."
            )
        elif is_optimal and not top_pick:
            ai_text = (
                f"Your {cpu_label} ({cpu_score}/10) and {gpu_label} ({gpu_score}/10) achieve a {overall_score}/100 optimal score with no bottlenecks and already exceed {goal_line}. "
                f"No upgrade is needed—save your ${request.budget} budget until you step up to a higher-tier generational card."
            )
        elif top_pick:
            ai_text = (
                f"Upgrading to the {top_pick['name']} (${top_pick['price']}, {top_pick['normalized_score']}/10 rating) delivers a {top_pick['performance_boost']} benchmark gain over your current hardware. "
                f"This fits within your ${request.budget} budget and directly optimizes performance for {goal_line}."
            )
        else:
            ai_text = (
                f"Your {btnk} is limiting performance for {goal_line}, but no higher-scoring {btnk} benchmarked above your current hardware fits under ${request.budget}. "
                f"Increasing your budget slightly will unlock a true next-tier upgrade."
            )

    AI_CACHE[cache_key] = ai_text
    save_ai_cache(AI_CACHE)

    return {
        "success": True,
        "game_scraped": steam_data.get("game_name") if isinstance(steam_data, dict) else None,
        "steam_requirements": steam_data,
        "ai_insight": ai_text
    }


# --- CHATBOT ROUTE ---
class ChatRequest(BaseModel):
    message: str
    history: list[dict] = []


@app.post("/api/chat")
def hardware_chatbot(req: ChatRequest):
    if not LAST_SCAN:
        try:
            run_diagnostic_scan()
        except Exception:
            pass

    cpu = LAST_SCAN.get("cpu", "Intel Core i7-12700K")
    gpu = LAST_SCAN.get("gpu", "NVIDIA GeForce RTX 4070")
    ram_gb = LAST_SCAN.get("ram_gb", 32)
    ram_sum = LAST_SCAN.get("ram_summary", "Detected via OS")
    board = LAST_SCAN.get("motherboard", "Unknown Motherboard")
    score = LAST_SCAN.get("overall_score", 89)
    btnk = LAST_SCAN.get("bottleneck", "None")
    power = LAST_SCAN.get("power") or estimate_power_requirements(cpu, gpu)

    recent_turns = "\n".join(
        f"{m.get('role', 'user').upper()}: {m.get('content', '')}"
        for m in req.history[-4:]
    )

    history_block = f"Recent Chat:\n{recent_turns}\n" if recent_turns else ""

    prompt = (
        f"You are NextSpec AI, a concise, accurate PC hardware assistant. Answer in 2-4 clear sentences.\n"
        f"User's Scanned PC: CPU={cpu}, GPU={gpu}, Motherboard={board}, RAM={ram_gb}GB ({ram_sum}), "
        f"Score={score}/100, Bottleneck={btnk}, Est. Draw={power.get('estimated_tdp_w')}W (Rec PSU: {power.get('recommended_psu_w')}W+).\n"
        f"{history_block}"
        f"USER QUESTION: {req.message}\n"
        f"Base your answer directly on their scanned hardware specs above."
    )

    reply = query_local_ollama(prompt)
    if not reply:
        reply = (
            f"Based on your scanned {cpu} and {gpu} ({score}/100 score, {ram_gb}GB RAM, "
            f"~{power.get('estimated_tdp_w')}W estimated load), local Ollama is temporarily offline—start Ollama (`llama3.2:3b`) for live Q&A."
        )

    return {"success": True, "reply": reply}


# --- SAVE / LIST / LOAD / DELETE BUILD ROUTES ---
@app.post("/api/save-build")
def save_build(build: SaveBuild):
    safe_name = re.sub(r"[^a-zA-Z0-9_\- ]", "", build.profile_name).strip() or "My_NextSpec_Build"
    file_path = os.path.join(SAVE_DIR, f"{safe_name.replace(' ', '_')}.json")
    payload = build.model_dump()
    payload["profile_name"] = safe_name
    payload["file_path"] = os.path.abspath(file_path)
    try:
        with open(file_path, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=4)
        return {"success": True, "message": f"Build saved locally to {file_path}", "build": payload}
    except Exception as e:
        return {"success": False, "error": str(e)}


@app.get("/api/saved-builds")
def list_saved_builds():
    builds = []
    if os.path.exists(SAVE_DIR):
        for fname in sorted(os.listdir(SAVE_DIR), key=lambda f: os.path.getmtime(os.path.join(SAVE_DIR, f)), reverse=True):
            if fname.endswith(".json") and fname != "ai_cache.json":
                fpath = os.path.join(SAVE_DIR, fname)
                try:
                    with open(fpath, "r", encoding="utf-8") as f:
                        builds.append(json.load(f))
                except Exception:
                    continue
    return {"success": True, "builds": builds}


@app.get("/api/load-build/{profile_name}")
def load_build(profile_name: str):
    file_path = os.path.join(SAVE_DIR, f"{profile_name.replace(' ', '_')}.json")
    if not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="Build profile not found.")
    try:
        with open(file_path, "r", encoding="utf-8") as f:
            build_data = json.load(f)
        return {"success": True, "data": build_data}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/api/saved-builds/{profile_name}")
def delete_saved_build(profile_name: str):
    safe_name = re.sub(r"[^a-zA-Z0-9_\- ]", "", profile_name).strip().replace(" ", "_")
    file_path = os.path.join(SAVE_DIR, f"{safe_name}.json")
    if os.path.exists(file_path):
        os.remove(file_path)
        return {"success": True}
    raise HTTPException(status_code=404, detail="Saved build not found.")


def evaluate_part_compatibility(category: str, name: str, spec_data: dict) -> dict:
    """
    Evaluates a searched CPU, GPU, RAM, or PSU against the user's scanned system
    (motherboard/socket, DDR generation, and PSU wattage headroom).
    """
    if not LAST_SCAN:
        try:
            run_diagnostic_scan()
        except Exception:
            pass

    curr_cpu = LAST_SCAN.get("cpu", "")
    curr_gpu = LAST_SCAN.get("gpu", "")
    curr_board = LAST_SCAN.get("motherboard", "")
    curr_ram_sum = (LAST_SCAN.get("ram_summary") or "").upper()
    scan_power = LAST_SCAN.get("power") or estimate_power_requirements(curr_cpu, curr_gpu)
    rec_psu_w = scan_power.get("recommended_psu_w") or 600
    cpu_tdp_w = scan_power.get("cpu_tdp_w") or 125

    cat = category.upper()

    # 1. CPU Socket Check (matches scanned CPU socket in Neon DB or inferred socket)
    if cat == "CPU":
        part_socket = (spec_data.get("socket") or "").strip().upper()
        curr_socket = ""
        if get_connection and curr_cpu:
            try:
                cleaned = clean_part_name("cpu", curr_cpu)
                with get_connection() as conn:
                    row = conn.execute(
                        "SELECT socket FROM cpu_benchmarks WHERE cpu_name ILIKE %s ORDER BY LENGTH(cpu_name) LIMIT 1",
                        (cleaned + "%",),
                    ).fetchone()
                    if row and row[0]:
                        curr_socket = str(row[0]).strip().upper()
            except Exception:
                pass

        if not curr_socket:
            u = curr_cpu.upper()
            if any(k in u for k in ("12700", "12600", "12900", "13700", "13600", "13900", "14700", "14600", "14900")):
                curr_socket = "LGA1700"
            elif any(k in u for k in ("7800", "7950", "7600", "9800", "9950")):
                curr_socket = "AM5"
            elif any(k in u for k in ("5600", "5700", "5800", "5900", "5950")):
                curr_socket = "AM4"

        if part_socket and curr_socket:
            if part_socket == curr_socket:
                return {"status": "compatible", "label": "Compatible", "reason": f"Matches {curr_socket} socket ({curr_board})"}
            return {"status": "incompatible", "label": "Incompatible", "reason": f"Requires {part_socket}; board uses {curr_socket}"}
        return {"status": "warning", "label": "Verify Socket", "reason": f"Confirm socket matches {curr_board}"}

    # 2. GPU Power Headroom Check (calculates new total TDP + 30% headroom vs current PSU requirement)
    if cat == "GPU":
        gpu_tdp = spec_data.get("tdp")
        if not gpu_tdp:
            est = estimate_power_requirements(curr_cpu, name)
            gpu_tdp = est.get("gpu_tdp_w", 200)
        new_total_tdp = int(cpu_tdp_w + float(gpu_tdp) + 75)
        needed_psu = int(math.ceil((new_total_tdp * 1.30) / 50.0) * 50)
        if needed_psu > rec_psu_w:
            return {
                "status": "warning",
                "label": f"Needs {needed_psu}W+ PSU",
                "reason": f"Est. system draw {new_total_tdp}W exceeds current {rec_psu_w}W baseline",
            }
        return {
            "status": "compatible",
            "label": "Compatible",
            "reason": f"Fits within {rec_psu_w}W PSU headroom (~{new_total_tdp}W peak load)",
        }

    # 3. RAM DDR Generation Check (DDR4 vs DDR5)
    if cat == "RAM":
        part_ddr = (spec_data.get("ddr_type") or "").upper()
        if not part_ddr:
            part_ddr = "DDR5" if "DDR5" in name.upper() else ("DDR4" if "DDR4" in name.upper() else "")
        curr_ddr = "DDR5" if "DDR5" in curr_ram_sum else ("DDR4" if "DDR4" in curr_ram_sum else "")

        if part_ddr and curr_ddr:
            if part_ddr == curr_ddr:
                return {"status": "compatible", "label": "Compatible", "reason": f"Matches motherboard {curr_ddr} memory slots"}
            return {"status": "incompatible", "label": "Incompatible", "reason": f"{part_ddr} will not fit {curr_ddr} motherboard"}
        return {"status": "warning", "label": "Check DDR Type", "reason": f"Verify DDR4/DDR5 support on {curr_board}"}

    # 4. PSU Wattage Sufficiency Check
    if cat == "PSU":
        psu_w = int(spec_data.get("wattage") or 0)
        est_tdp = scan_power.get("estimated_tdp_w") or 425
        if psu_w > 0:
            if psu_w < est_tdp:
                return {"status": "incompatible", "label": "Underpowered", "reason": f"{psu_w}W is below your {est_tdp}W peak draw"}
            if psu_w < rec_psu_w:
                return {"status": "warning", "label": "Tight Headroom", "reason": f"{psu_w}W works, but {rec_psu_w}W+ is recommended"}
            return {"status": "compatible", "label": "Compatible", "reason": f"Provides ample headroom for {est_tdp}W peak load"}

    return {"status": "compatible", "label": "Compatible", "reason": "No conflicts detected"}


# --- PARTS SEARCH ROUTE ---
@app.get("/api/parts/search")
def search_components(q: str, category: str = "all"):
    """
    Searches Neon DB (CPU, GPU) + HARDWARE_CATALOG (RAM, PSU, Motherboard, and offline fallback)
    with live eBay market pricing and hardware compatibility checks.
    """
    query = q.strip()
    if not query:
        return {"success": True, "results": []}

    results = []
    seen = set()
    cat = category.lower()

    # 1. Query Neon DB for GPUs and CPUs (where real PassMark tables live)
    if get_connection and cat in ("all", "gpu", "cpu"):
        try:
            with get_connection() as conn:
                if cat in ("all", "gpu"):
                    rows = conn.execute(
                        """SELECT gpu_name, g3d_mark, tdp, price FROM gpu_benchmarks
                           WHERE gpu_name ILIKE %s ORDER BY g3d_mark DESC LIMIT 6""",
                        (f"%{query}%",),
                    ).fetchall()
                    for r in rows:
                        price, live = safe_price("gpu", {"db_name": r[0], "list_price": float(r[3]) if r[3] else None})
                        seen.add(r[0].lower())
                        results.append({
                            "category": "GPU",
                            "name": r[0],
                            "benchmark": f"{r[1]} G3D Mark" if r[1] else "N/A",
                            "spec": f"{int(r[2])}W TDP" if r[2] else "Graphics Card",
                            "price": price,
                            "is_live": live,
                            "compatibility": evaluate_part_compatibility("GPU", r[0], {"tdp": r[2]}),
                        })

                if cat in ("all", "cpu"):
                    rows = conn.execute(
                        """SELECT cpu_name, cpu_mark, tdp, price, socket FROM cpu_benchmarks
                           WHERE cpu_name ILIKE %s ORDER BY cpu_mark DESC LIMIT 6""",
                        (f"%{query}%",),
                    ).fetchall()
                    for r in rows:
                        price, live = safe_price("cpu", {"db_name": r[0], "list_price": float(r[3]) if r[3] else None})
                        seen.add(r[0].lower())
                        results.append({
                            "category": "CPU",
                            "name": r[0],
                            "benchmark": f"{r[1]} CPU Mark" if r[1] else "N/A",
                            "spec": f"Socket {r[4]}" if r[4] else (f"{int(r[2])}W TDP" if r[2] else "Processor"),
                            "price": price,
                            "is_live": live,
                            "compatibility": evaluate_part_compatibility("CPU", r[0], {"socket": r[4]}),
                        })
        except Exception as e:
            print(f"Component search DB error: {e}")

    # 2. Search HARDWARE_CATALOG for RAM, PSU, Motherboards (always) + CPU/GPU fallback if DB returned nothing
    term = query.lower()
    for item in HARDWARE_CATALOG:
        item_type = item["type"].lower()
        if cat != "all" and item_type != cat:
            continue
        # If Neon DB already returned CPU/GPU rows, don't duplicate them from HARDWARE_CATALOG
        if item_type in ("cpu", "gpu") and any(r["category"].lower() == item_type for r in results):
            continue
        if item["name"].lower() in seen:
            continue

        haystack = f"{item['name']} {item_type} {item.get('spec', '')}".lower()
        if term in haystack:
            ebay_cat = item_type if item_type in ("cpu", "gpu", "ram", "psu") else "gpu"
            live_p, is_live = safe_price(ebay_cat, {"db_name": item["name"], "list_price": float(item["price"])})
            bench_label = item.get("spec") or f"{item['raw_score']:,} Benchmark Score"
            seen.add(item["name"].lower())
            results.append({
                "category": item_type.upper(),
                "name": item["name"],
                "benchmark": bench_label,
                "spec": item.get("spec") or ("Graphics Card" if item_type == "gpu" else "Processor"),
                "price": round(float(live_p), 2) if live_p is not None else float(item["price"]),
                "is_live": is_live,
                "compatibility": evaluate_part_compatibility(item_type.upper(), item["name"], item),
            })

    return {"success": True, "results": results[:12]}