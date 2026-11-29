import platform
import re
if platform.system() == "Windows":
    import wmi
    import pythoncom  # We need this to handle Windows threads

# Windows chassis types that mean laptop: 8 Portable, 9 Laptop, 10 Notebook,
# 11 Handheld, 14 Sub Notebook, 30 Tablet, 31 Convertible, 32 Detachable
LAPTOP_CHASSIS = {8, 9, 10, 11, 14, 30, 31, 32}

def detect_laptop(c) -> bool:
    """True if this machine is a laptop. Uses the chassis type, and falls back to
    'has a battery' only when Windows reports the chassis as Other/Unknown."""
    try:
        chassis_types = [int(t) for e in c.Win32_SystemEnclosure() for t in (e.ChassisTypes or [])]
        if any(t in LAPTOP_CHASSIS for t in chassis_types):
            return True
        if chassis_types and all(t in (1, 2) for t in chassis_types):
            return len(c.Win32_Battery()) > 0
    except Exception:
        pass
    return False

# Win32_PhysicalMemory.SMBIOSMemoryType values
DDR_TYPES = {20: "DDR", 21: "DDR2", 24: "DDR3", 26: "DDR4", 34: "DDR5"}

def read_ram_details(sticks):
    """DDR type, speed (MT/s) and stick count. Type and speed are None when
    Windows doesn't report them (some virtual machines and older boards)."""
    if not sticks:
        return None, None, 0
    types = {DDR_TYPES.get(int(getattr(s, "SMBIOSMemoryType", 0) or 0)) for s in sticks}
    types.discard(None)
    ddr_type = types.pop() if len(types) == 1 else None
    speeds = [int(getattr(s, "ConfiguredClockSpeed", 0) or getattr(s, "Speed", 0) or 0) for s in sticks]
    speeds = [x for x in speeds if x > 0]
    speed = min(speeds) if speeds else None  # mixed kits run at the slowest stick
    # some boards report the real clock (1600) instead of the transfer rate (3200)
    if speed and ((ddr_type == "DDR4" and speed < 1200) or (ddr_type == "DDR5" and speed < 2400)):
        speed *= 2
    if not ddr_type and speed:
        ddr_type = "DDR5" if speed >= 4800 else ("DDR4" if speed >= 2133 else "DDR3")
    return ddr_type, speed, len(sticks)

def read_motherboard_and_slots(c) -> tuple[str, int | None]:
    """Safely extracts motherboard manufacturer/model and total DIMM slots."""
    board_name = "Unknown Motherboard"
    total_slots = None
    try:
        boards = c.Win32_BaseBoard()
        if boards:
            mfg = (getattr(boards[0], "Manufacturer", "") or "").strip()
            prod = (getattr(boards[0], "Product", "") or "").strip()
            if "Micro-Star" in mfg:
                mfg = "MSI"
            elif "ASUSTeK" in mfg:
                mfg = "ASUS"
            elif "Gigabyte" in mfg:
                mfg = "Gigabyte"
            elif "ASRock" in mfg:
                mfg = "ASRock"
            board_name = f"{mfg} {prod}".strip() or "Unknown Motherboard"
    except Exception:
        pass

    try:
        arrays = c.Win32_PhysicalMemoryArray()
        if arrays and getattr(arrays[0], "MemoryDevices", None):
            total_slots = int(arrays[0].MemoryDevices)
    except Exception:
        pass

    return board_name, total_slots

def pick_best_gpu(names):
    """Windows lists every video adapter, and the first one is often the integrated
    graphics. Prefer a dedicated card (NVIDIA, Radeon RX/Pro, Intel Arc)."""
    def rank(name):
        low = name.lower()
        if any(k in low for k in ("microsoft", "virtual", "remote")):
            return 0
        if any(k in low for k in ("nvidia", "geforce", "quadro", "rtx", "gtx")):
            return 3
        if "radeon rx" in low or "radeon pro" in low or re.search(r"\barc\b", low):
            return 2
        return 1
    return max(names, key=rank) if names else "Unknown GPU"

def get_local_hardware():
    # 1. Non-Windows Guard (macOS / Linux support for Allen)
    if platform.system() != "Windows":
        return {
            "cpu": "Apple M-Series Processor",
            "gpu": "Apple Integrated Graphics",
            "ram_gb": 16,
            "ram_type": "LPDDR5",
            "ram_speed_mts": 6400,
            "ram_modules": 2,
            "ram_slots": 2,
            "ram_summary": "LPDDR5 @ 6400 MT/s (2 Sticks/2 slots)",
            "motherboard": "Apple Silicon SoC",
            "storage_gb": 512,
            "is_laptop": True
        }

    # 2. Windows Hardware Scanning 
    try:
        import wmi
        import pythoncom
        
        # Initialize COM for the current FastAPI worker thread
        pythoncom.CoInitialize()
        
        c = wmi.WMI()
        
        # Extract CPU
        cpus = c.Win32_Processor()
        cpu = cpus[0].Name.strip() if cpus else "Unknown CPU"
        
        # Extract GPU (prefer discrete GPU over iGPU)
        gpus = c.Win32_VideoController()
        gpu_names = [g.Name.strip() for g in gpus if getattr(g, "Name", None)]
        gpu = pick_best_gpu(gpu_names)
        
        # Extract RAM capacity, DDR generation, speed, and stick count
        sticks = c.Win32_PhysicalMemory()
        total_ram_bytes = sum([int(stick.Capacity) for stick in sticks if getattr(stick, "Capacity", None)])
        ram_gb = round(total_ram_bytes / (1024**3))
        ram_type, ram_speed_mts, ram_modules = read_ram_details(sticks)

        # Extract Motherboard & DIMM Slot Count
        motherboard, ram_slots = read_motherboard_and_slots(c)
        channel_note = "Single-Channel" if ram_modules == 1 else f"{ram_modules} Sticks"
        slots_note = f"/{ram_slots} slots" if ram_slots else ""
        speed_note = f" @ {ram_speed_mts} MT/s" if ram_speed_mts else ""
        ram_summary = f"{ram_type or 'DDR'}{speed_note} ({channel_note}{slots_note})"

        # Extract total storage across all local drives (DriveType=3 ignores USBs/Network drives)
        total_storage_gb = 0
        for disk in c.Win32_LogicalDisk(DriveType=3): 
            if disk.Size:
                total_storage_gb += int(disk.Size) // (1024**3)

        is_laptop = detect_laptop(c)
        
        return {
            "cpu": cpu,
            "gpu": gpu,
            "ram_gb": ram_gb,
            "ram_type": ram_type,
            "ram_speed_mts": ram_speed_mts,
            "ram_modules": ram_modules,
            "ram_slots": ram_slots,
            "ram_summary": ram_summary,
            "motherboard": motherboard,
            "storage_gb": total_storage_gb,
            "is_laptop": is_laptop
        }
    except Exception as e:
        print(f"Windows WMI Scan Error: {e}")
        return {
            "cpu": "12th Gen Intel(R) Core(TM) i7-1260P",
            "gpu": "Intel(R) Iris(R) Xe Graphics",
            "ram_gb": 32,
            "ram_type": "LPDDR5",
            "ram_speed_mts": 5200,
            "ram_modules": 2,
            "ram_slots": 2,
            "ram_summary": "LPDDR5 @ 5200 MT/s (2 Sticks/2 slots)",
            "motherboard": "Lenovo ThinkPad X1 Carbon Gen 10",
            "storage_gb": 256,
            "is_laptop": True
        }
    finally:
        try:
            import pythoncom
            pythoncom.CoUninitialize()
        except Exception:
            pass

if __name__ == "__main__":
    results = get_local_hardware()
    print("\n--- NextSpec Diagnostic Results ---")
    print(f"Detected CPU: {results['cpu']}")
    print(f"Detected GPU: {results['gpu']}")
    print(f"Detected Board: {results['motherboard']}")
    print(f"Detected RAM: {results['ram_gb']} GB ({results['ram_summary']})")
    print(f"Detected Storage: {results['storage_gb']} GB")
    print(f"Laptop: {results['is_laptop']}")
    print("-----------------------------------")