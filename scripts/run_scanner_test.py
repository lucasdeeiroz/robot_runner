"""Automated Scanner Validation runner and Markdown report generator.

Drives Robot Runner Desktop (Virtual Code Visualizer) and Robot Runner Companion
on an Android device over ADB to benchmark 1D/2D barcode scanning latency in
Hot Start and Cold Start modes, then generates a filtered Markdown report.
"""

import argparse
import ctypes
from ctypes import wintypes
import math
import os
import re
import statistics
import subprocess
import time
import xml.etree.ElementTree as ET

DEFAULT_DEVICE_ID = "4173B112691400124"
OUTPUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "scanner_results")

# Desktop UI coordinates (1920x1080 - updated zoom)
DESK_SELECT_BTN = (445, 385)
DESK_INPUT_BOX = (680, 385)
DESK_ZOOM_SLIDER_Y = 477
DESK_ZOOM_BALANCED = (1062, 477)  # 60%
SIZE_PRESETS = [
    ("30% (40cm)", (1044, 477)),
    ("60% (25cm)", (1062, 477)),
    ("100% (10cm)", (1082, 477)),
]
SYMBOLOGY_Y = {
    "EAN13": 437,
    "EAN8": 473,
    "ITF14": 509,
    "CODE128": 545,
    "QR": 581,
}
SYMBOLOGIES = ["EAN13", "EAN8", "ITF14", "CODE128", "QR"]
SYMBOLOGY_LABELS = {
    "EAN13": "EAN-13",
    "EAN8": "EAN-8",
    "ITF14": "ITF-14",
    "CODE128": "CODE128",
    "QR": "QR Code",
}

user32 = ctypes.windll.user32
user32.SetProcessDPIAware()


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [
        ("dx", wintypes.LONG),
        ("dy", wintypes.LONG),
        ("mouseData", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [
        ("wVk", wintypes.WORD),
        ("wScan", wintypes.WORD),
        ("dwFlags", wintypes.DWORD),
        ("time", wintypes.DWORD),
        ("dwExtraInfo", ctypes.c_size_t),
    ]


class INPUT_UNION(ctypes.Union):
    _fields_ = [("mi", MOUSEINPUT), ("ki", KEYBDINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("u", INPUT_UNION)]


def desk_click(x: int, y: int):
    user32.SetCursorPos(x, y)
    time.sleep(0.04)
    for flag in (0x0002, 0x0004):
        inp = INPUT()
        inp.type = 0
        inp.u.mi.dwFlags = flag
        user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(INPUT))
        time.sleep(0.04)


def desk_focus():
    hwnd = user32.FindWindowW(None, "Robot Runner")
    if hwnd:
        user32.SetForegroundWindow(hwnd)
        time.sleep(0.12)


def desk_type_alnum(text: str):
    user32.keybd_event(0x11, 0, 0, 0)
    user32.keybd_event(0x41, 0, 0, 0)
    user32.keybd_event(0x41, 0, 2, 0)
    user32.keybd_event(0x11, 0, 2, 0)
    time.sleep(0.04)
    user32.keybd_event(0x08, 0, 0, 0)
    user32.keybd_event(0x08, 0, 2, 0)
    time.sleep(0.04)
    for ch in text:
        vk = ord(ch.upper())
        user32.keybd_event(vk, 0, 0, 0)
        user32.keybd_event(vk, 0, 2, 0)
        time.sleep(0.012)


def set_desktop_barcode(symbology: str, payload: str, change_symbology: bool):
    desk_focus()
    if change_symbology:
        desk_click(*DESK_SELECT_BTN)
        time.sleep(0.18)
        desk_click(DESK_SELECT_BTN[0], SYMBOLOGY_Y[symbology])
        time.sleep(0.18)
    desk_click(*DESK_INPUT_BOX)
    time.sleep(0.08)
    desk_type_alnum(payload)
    time.sleep(0.22)


def adb_shell(device_id: str, cmd: str, timeout: int = 10) -> str:
    res = subprocess.run(
        ["adb", "-s", device_id, "shell", cmd],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    return res.stdout


def adb_tap(device_id: str, x: int, y: int):
    subprocess.run(
        ["adb", "-s", device_id, "shell", f"input tap {x} {y}"],
        capture_output=True,
        timeout=5,
    )


def adb_swipe(device_id: str, x1: int, y1: int, x2: int, y2: int, ms: int = 250):
    subprocess.run(
        ["adb", "-s", device_id, "shell", f"input swipe {x1} {y1} {x2} {y2} {ms}"],
        capture_output=True,
        timeout=5,
    )


def parse_bounds(b: str) -> tuple[int, int] | None:
    m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", b)
    if not m:
        return None
    x1, y1, x2, y2 = map(int, m.groups())
    return ((x1 + x2) // 2, (y1 + y2) // 2)


def dump_ui_nodes(device_id: str) -> list[tuple[str, tuple[int, int]]]:
    xml_str = adb_shell(
        device_id,
        "uiautomator dump --compressed /data/local/tmp/ui.xml >/dev/null 2>&1 && cat /data/local/tmp/ui.xml",
        timeout=10,
    )
    idx = xml_str.find("<hierarchy")
    if idx == -1:
        return []
    try:
        root = ET.fromstring(xml_str[idx:])
        nodes = []
        for el in root.iter("node"):
            t = el.attrib.get("text", "")
            b = el.attrib.get("bounds", "")
            if t and b:
                pt = parse_bounds(b)
                if pt:
                    nodes.append((t, pt))
        return nodes
    except Exception:
        return []


def find_node_center(nodes: list[tuple[str, tuple[int, int]]], substr: str) -> tuple[int, int] | None:
    for t, pt in nodes:
        if substr in t:
            return pt
    return None


def tap_by_text(device_id: str, substr: str, scroll_dir: str | None = None) -> tuple[int, int] | None:
    for _ in range(4):
        nodes = dump_ui_nodes(device_id)
        pt = find_node_center(nodes, substr)
        if pt:
            if pt[1] >= 1400:
                adb_swipe(device_id, 360, 800, 360, 750, 500)
                time.sleep(0.3)
                continue
            adb_tap(device_id, *pt)
            return pt
        if scroll_dir == "up":
            adb_swipe(device_id, 360, 500, 360, 800, 500)
        elif scroll_dir == "down":
            adb_swipe(device_id, 360, 800, 360, 500, 500)
        time.sleep(0.3)
    return None


def wait_for_node(device_id: str, substr: str, timeout_s: float = 8.0) -> list[tuple[str, tuple[int, int]]] | None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        nodes = dump_ui_nodes(device_id)
        if find_node_center(nodes, substr):
            return nodes
        time.sleep(0.15)
    return None


def gen_ean13(idx: int) -> str:
    base = f"7891000{idx:05d}"
    total = sum(int(d) * (1 if i % 2 == 0 else 3) for i, d in enumerate(base))
    check = (10 - (total % 10)) % 10
    return base + str(check)


def gen_ean8(idx: int) -> str:
    base = f"1234{idx:03d}"
    total = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(base))
    check = (10 - (total % 10)) % 10
    return base + str(check)


def gen_itf14(idx: int) -> str:
    base = f"17891000{idx:05d}"
    total = sum(int(d) * (3 if i % 2 == 0 else 1) for i, d in enumerate(base))
    check = (10 - (total % 10)) % 10
    return base + str(check)


def gen_code128(idx: int) -> str:
    return f"RRC128{idx:03d}"


def gen_qr(idx: int) -> str:
    return f"RRQR{idx:03d}"


GENERATORS = {
    "EAN13": gen_ean13,
    "EAN8": gen_ean8,
    "ITF14": gen_itf14,
    "CODE128": gen_code128,
    "QR": gen_qr,
}


def switch_mode(device_id: str, mode: str):
    target = "Hot Start" if mode == "HOT" else "Cold Start"
    tap_by_text(device_id, target, scroll_dir="up")
    time.sleep(0.8)
    if mode == "HOT":
        adb_swipe(device_id, 360, 1100, 360, 750, 250)
        time.sleep(0.4)


def run_batch(
    device_id: str,
    mode: str,
    per_type: int,
    start_idx: int,
    log_file,
    sizes: list[tuple[str, tuple[int, int]]] | None = None,
):
    size_list = sizes if sizes else [(None, None)]
    total = per_type * len(SYMBOLOGIES) * len(size_list)
    msg = f"=== Starting {mode} batch ({per_type} per type/size = {total} rounds) ==="
    print(msg, flush=True)
    log_file.write(msg + "\n")
    log_file.flush()

    switch_mode(device_id, mode)
    current_sym = None
    current_size = None
    completed = 0

    start_label = "Iniciar Leitura" if mode == "HOT" else "Iniciar Benchmark Cold"
    cached_start_pt: tuple[int, int] | None = None
    cached_save_pt: tuple[int, int] | None = None

    round_num = 0
    for sym in SYMBOLOGIES:
        idx_offset = 0
        for size_label, size_pt in size_list:
            if size_pt and size_label != current_size:
                desk_focus()
                desk_click(*size_pt)
                current_size = size_label
                time.sleep(0.2)

            for _ in range(per_type):
                round_num += 1
                idx_offset += 1
                idx = start_idx + idx_offset - 1
                payload = GENERATORS[sym](idx)
                change_sym = sym != current_sym
                set_desktop_barcode(sym, payload, change_sym)
                current_sym = sym

                # Re-resolve start button on rounds 1 & 2 (ScrollView settles after 1st PendingLap)
                if cached_start_pt is None or round_num <= 2:
                    pt = tap_by_text(device_id, start_label, scroll_dir="down")
                    if not pt:
                        err = f"[ERR] {mode} | {sym} | {size_label or '-'} | {payload} | START BTN NOT FOUND"
                        print(err, flush=True)
                        log_file.write(err + "\n")
                        log_file.flush()
                        continue
                    if round_num >= 2:
                        cached_start_pt = pt
                else:
                    adb_tap(device_id, *cached_start_pt)

                time.sleep(0.35 if mode == "HOT" else 0.9)
                nodes = wait_for_node(device_id, "Salvar Round", timeout_s=6.0)
                if not nodes:
                    pt = tap_by_text(device_id, start_label, scroll_dir="down")
                    if pt:
                        cached_start_pt = pt
                    time.sleep(0.8)
                    nodes = wait_for_node(device_id, "Salvar Round", timeout_s=8.0)
                    if not nodes:
                        err = f"[ERR] {mode} | {sym} | {size_label or '-'} | {payload} | FAILED TO SCAN"
                        print(err, flush=True)
                        log_file.write(err + "\n")
                        log_file.flush()
                        tap_by_text(device_id, "Cancelar Leitura")
                        time.sleep(0.3)
                        continue

                ms_match = next((t for t, _ in nodes if t.endswith(" ms")), "?")
                save_pt = find_node_center(nodes, "Salvar Round") or cached_save_pt or (501, 1300)
                cached_save_pt = save_pt
                adb_tap(device_id, *save_pt)
                time.sleep(0.35 if mode == "HOT" else 0.25)

                completed += 1
                if size_label:
                    line = f"[{completed}/{total}] {mode} | {sym} | {size_label} | {payload} | {ms_match}"
                else:
                    line = f"[{completed}/{total}] {mode} | {sym} | {payload} | {ms_match}"
                print(line, flush=True)
                log_file.write(line + "\n")
                log_file.flush()

    done_msg = f"=== Finished {mode} batch: {completed}/{total} saved ==="
    print(done_msg, flush=True)
    log_file.write(done_msg + "\n")
    log_file.flush()


def get_device_info(device_id: str) -> dict[str, str]:
    try:
        out = adb_shell(
            device_id,
            "getprop ro.product.model; getprop ro.build.display.id; getprop ro.build.version.release; getprop ro.build.version.incremental",
            timeout=5,
        )
        lines = [ln.strip() for ln in out.splitlines() if ln.strip() and not ln.startswith("*")]
        return {
            "model": lines[0] if len(lines) > 0 else "O450",
            "build_display": lines[1] if len(lines) > 1 else "N/A",
            "android_version": lines[2] if len(lines) > 2 else "N/A",
            "incremental": lines[3] if len(lines) > 3 else "N/A",
        }
    except Exception:
        return {"model": "O450", "build_display": "N/A", "android_version": "N/A", "incremental": "N/A"}


def compute_stats(vals: list[int]) -> dict | None:
    if not vals:
        return None
    s = sorted(vals)
    n = len(s)
    p50 = statistics.median(s)
    p95_idx = max(0, math.ceil(0.95 * n) - 1)
    p95 = s[p95_idx]
    mean = statistics.mean(s)
    stdev = statistics.stdev(s) if n > 1 else 0.0
    le300 = sum(1 for v in s if v <= 300)
    return {
        "n": n,
        "min": s[0],
        "p50": p50,
        "mean": mean,
        "p95": p95,
        "max": s[-1],
        "stdev": stdev,
        "le300": le300,
    }


def fmt_pt(num: float, decimals: int = 1) -> str:
    return f"{num:.{decimals}f}".replace(".", ",")


def format_distance_label(size_label: str) -> str:
    m = re.search(r"\(([^)]+)\)", size_label)
    return m.group(1).strip() if m else size_label


def parse_log(log_path: str) -> list[tuple[int, str, str, str | None, str, int]]:
    rows = []
    with open(log_path, encoding="utf-8") as f:
        for line in f:
            s = line.strip()
            m_sz = re.match(r"\[(\d+)/\d+\] (HOT|COLD) \| (\w+) \| ([^|]+) \| (\S+) \| (\d+) ms", s)
            if m_sz:
                rows.append((int(m_sz.group(1)), m_sz.group(2), m_sz.group(3), m_sz.group(4).strip(), m_sz.group(5), int(m_sz.group(6))))
                continue
            m = re.match(r"\[(\d+)/\d+\] (HOT|COLD) \| (\w+) \| (\S+) \| (\d+) ms", s)
            if m:
                rows.append((int(m.group(1)), m.group(2), m.group(3), None, m.group(4), int(m.group(5))))
    return rows


def generate_report(device_id: str, log_path: str, report_path: str):
    rows = parse_log(log_path)
    if not rows:
        print(f"[WARN] No valid rows found in {log_path}; skipping report.", flush=True)
        return

    dev = get_device_info(device_id)
    hot_all = [r for r in rows if r[1] == "HOT"]
    cold_all = [r for r in rows if r[1] == "COLD"]

    hot_outliers = [r for r in hot_all if r[5] > 1000]
    hot_clean = [r for r in hot_all if r[5] <= 1000]
    hot_st = compute_stats([r[5] for r in hot_clean])

    cold_outliers = [r for r in cold_all if r[5] < 200]
    cold_clean = [r for r in cold_all if r[5] >= 200]
    cold_st = compute_stats([r[5] for r in cold_clean])

    has_sizes = any(r[3] is not None for r in hot_all)
    size_order = [lbl for lbl, _ in SIZE_PRESETS]

    total_raw = len(hot_all) + len(cold_all)
    sample_parts = []
    if hot_all:
        sample_parts.append(f"{len(hot_all)} Hot Start")
    if cold_all:
        sample_parts.append(f"{len(cold_all)} Cold Start")
    sample_desc = " + ".join(sample_parts)

    lines = [
        f"# Relatório de Validação de Scanner — Terminal {dev['model']}",
        "",
        f"**Dispositivo alvo:** Positivo {dev['model']} (`{device_id}`)  ",
        f"**Build do sistema:** `{dev['build_display']}` (Android `{dev['android_version']}`, incremental `{dev['incremental']}`)  ",
        "**Ferramentas:** Robot Runner Desktop (Visualizador de Código Virtual) + Robot Runner Companion (CameraX + ML Kit)  ",
        f"**Fonte de dados:** [{os.path.basename(log_path)}](file:///{log_path.replace(os.sep, '/')})  ",
        f"**Amostra total coletada:** {total_raw} leituras registradas ({sample_desc})",
        "",
        "---",
        "",
        "## 1. Critério de Filtragem (Descarte de Dissonantes)",
        "",
        "Para isolar o comportamento real de cada modo e eliminar ruídos de transição/cache de hardware:",
    ]
    if hot_all:
        lines.append(f"- **Hot Start:** descartadas leituras **> 1000 ms** (`{len(hot_outliers)}` ocorrências; **{len(hot_clean)} válidas**).")
    if cold_all:
        lines.append(f"- **Cold Start:** descartadas leituras **< 200 ms** (`{len(cold_outliers)}` ocorrências; **{len(cold_clean)} válidas**).")

    lines.extend([
        "",
        "---",
        "",
        "## 2. Visão Geral Comparativa (Amostra Filtrada)",
        "",
        "| Modo | Válidas / Total | Descartadas | Mín (ms) | Mediana P50 (ms) | Média (ms) | P95 (ms) | Máx (ms) | Desvio Padrão | ≤ 300 ms (GS1) |",
        "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ])
    if hot_st:
        gs1_pct = hot_st["le300"] / hot_st["n"] * 100
        lines.append(
            f"| **Hot Start** | {hot_st['n']} / {len(hot_all)} | {len(hot_outliers)} (> 1000 ms) | {hot_st['min']} | {fmt_pt(hot_st['p50'])} | **{fmt_pt(hot_st['mean'])}** | {hot_st['p95']} | {hot_st['max']} | {fmt_pt(hot_st['stdev'])} ms | **{hot_st['le300']} / {hot_st['n']} ({fmt_pt(gs1_pct)}%)** |"
        )
    if cold_st:
        gs1_pct = cold_st["le300"] / cold_st["n"] * 100
        lines.append(
            f"| **Cold Start** | {cold_st['n']} / {len(cold_all)} | {len(cold_outliers)} (< 200 ms) | {cold_st['min']} | {fmt_pt(cold_st['p50'])} | **{fmt_pt(cold_st['mean'])}** | {cold_st['p95']} | {cold_st['max']} | {fmt_pt(cold_st['stdev'])} ms | {cold_st['le300']} / {cold_st['n']} ({fmt_pt(gs1_pct)}%) |"
        )

    lines.extend(["", "---", "", "## 3. Resultados Detalhados", ""])

    if hot_all:
        lines.extend([
            "### 3.1. Hot Start (Câmera pré-aquecida — 0 ms de boot)",
            "",
            "| Simbologia | Válidas / Total | Descartadas | Mín (ms) | Mediana (ms) | Média (ms) | P95 (ms) | Máx (ms) | Desvio (ms) | ≤ 300 ms (GS1) |",
            "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
        ])
        for sym in SYMBOLOGIES:
            s_all = [r for r in hot_all if r[2] == sym]
            s_out = [r for r in hot_outliers if r[2] == sym]
            s_clean = [r[5] for r in hot_clean if r[2] == sym]
            sst = compute_stats(s_clean)
            if sst:
                pct = sst["le300"] / sst["n"] * 100
                lines.append(
                    f"| **{SYMBOLOGY_LABELS[sym]}** | {sst['n']} / {len(s_all)} | {len(s_out)} | {sst['min']} | {fmt_pt(sst['p50'])} | **{fmt_pt(sst['mean'])}** | {sst['p95']} | {sst['max']} | {fmt_pt(sst['stdev'])} | **{sst['le300']} / {sst['n']} ({fmt_pt(pct)}%)** |"
                )

        if has_sizes:
            lines.extend([
                "",
                "### 3.2. Hot Start por Distância",
                "",
                "| Distância | Válidas / Total | Descartadas | Mín (ms) | Mediana (ms) | Média (ms) | P95 (ms) | Máx (ms) | Desvio (ms) | ≤ 300 ms (GS1) |",
                "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
            ])
            for sz in size_order:
                sz_all = [r for r in hot_all if r[3] == sz]
                sz_out = [r for r in hot_outliers if r[3] == sz]
                sz_clean = [r[5] for r in hot_clean if r[3] == sz]
                sst = compute_stats(sz_clean)
                if sst:
                    pct = sst["le300"] / sst["n"] * 100
                    dist_lbl = format_distance_label(sz)
                    lines.append(
                        f"| **{dist_lbl}** | {sst['n']} / {len(sz_all)} | {len(sz_out)} | {sst['min']} | {fmt_pt(sst['p50'])} | **{fmt_pt(sst['mean'])}** | {sst['p95']} | {sst['max']} | {fmt_pt(sst['stdev'])} | **{sst['le300']} / {sst['n']} ({fmt_pt(pct)}%)** |"
                    )

            lines.extend([
                "",
                "### 3.3. Matriz Simbologia × Distância (Hot Start)",
                "",
                "| Simbologia | Distância | Válidas / Total | Mín (ms) | Mediana (ms) | Média (ms) | P95 (ms) | Máx (ms) | ≤ 300 ms (GS1) |",
                "| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
            ])
            for sym in SYMBOLOGIES:
                for sz in size_order:
                    c_all = [r for r in hot_all if r[2] == sym and r[3] == sz]
                    c_clean = [r[5] for r in hot_clean if r[2] == sym and r[3] == sz]
                    sst = compute_stats(c_clean)
                    if sst:
                        pct = sst["le300"] / sst["n"] * 100
                        dist_lbl = format_distance_label(sz)
                        lines.append(
                            f"| {SYMBOLOGY_LABELS[sym]} | {dist_lbl} | {sst['n']} / {len(c_all)} | {sst['min']} | {fmt_pt(sst['p50'])} | **{fmt_pt(sst['mean'])}** | {sst['p95']} | {sst['max']} | {sst['le300']} / {sst['n']} ({fmt_pt(pct)}%) |"
                        )

    if cold_st:
        lines.extend([
            "",
            "### 3.4. Cold Start (Consolidado)",
            "",
            f"Para o modo **Cold Start**, considerando apenas as **{cold_st['n']} leituras válidas** (`≥ 200 ms`) após o descarte das {len(cold_outliers)} ocorrências em que o sensor permaneceu pré-aquecido pelo intervalo curto entre rodadas:",
            "",
            f"- **Mínima:** `{cold_st['min']} ms`",
            f"- **Mediana (P50):** `{fmt_pt(cold_st['p50'])} ms`",
            f"- **Média:** `{fmt_pt(cold_st['mean'])} ms`",
            f"- **P95:** `{cold_st['p95']} ms`",
            f"- **Máxima:** `{cold_st['max']} ms`",
            f"- **Desvio Padrão:** `{fmt_pt(cold_st['stdev'])} ms`",
            f"- **Conformidade GS1 (≤ 300 ms):** `{cold_st['le300']} / {cold_st['n']} ({fmt_pt(cold_st['le300'] / cold_st['n'] * 100)}%)`",
        ])

    lines.extend(["", "---", "", "## 4. Registro dos Outliers Descartados — Hot Start (> 1000 ms)", ""])
    if hot_outliers:
        for o in hot_outliers:
            sz_tag = f" | {format_distance_label(o[3])}" if o[3] else ""
            lines.append(f"- `#{o[0]}` `{o[2]}`{sz_tag} (`{o[4]}`): **{o[5]} ms**")
    else:
        lines.append("- Nenhuma leitura acima de 1000 ms registrada no Hot Start.")

    lines.extend([
        "",
        "---",
        "",
        "## 5. Legenda de Siglas e Termos",
        "",
        "- **GS1:** Organização global de padrões para códigos de barras e identificação; neste benchmark, adota-se o critério de latência de leitura **≤ 300 ms** para operação ágil em PDV.",
        "- **P50 (Mediana):** Valor central da distribuição ordenada; metade das leituras ficou abaixo e metade acima desse tempo (menos sensível a picos extremos que a média).",
        "- **Média:** Soma das latências válidas dividida pela quantidade de amostras válidas.",
        "- **P95 (Percentil 95):** Limite abaixo do qual estão 95% das leituras válidas; representa o pior caso típico em operação.",
        "- **Desvio Padrão:** Medida de dispersão que indica o quanto os tempos de leitura variam em torno da média (valores menores indicam maior estabilidade).",
        "- **Hot Start:** Modo em que a câmera já está inicializada e em *preview* antes do disparo da medição (`0 ms` de boot de câmera), medindo apenas busca/foco e decodificação.",
        "- **Cold Start:** Modo em que a câmera é inicializada do zero no momento do disparo, medindo o tempo total de boot do sensor, foco e decodificação.",
        "- **HAL (Hardware Abstraction Layer):** Camada de abstração de hardware do Android (`Camera2 HAL`) responsável pelo controle físico do sensor de câmera.",
        "- **CameraX / ML Kit:** Bibliotecas Android utilizadas no Robot Runner Companion para captura de frames (`CameraX`) e decodificação de códigos de barras (`ML Kit Barcode Scanning`).",
        "- **EAN-13 / EAN-8 / ITF-14 / CODE128:** Simbologias de código de barras lineares (1D) suportadas no teste.",
        "- **QR Code:** Simbologia de código de barras matricial (2D) suportada no teste.",
        "",
    ])

    with open(report_path, "w", encoding="utf-8") as rf:
        rf.write("\n".join(lines))
    print(f"=== Report generated: {report_path} ===", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Robot Runner Scanner Validation orchestrator and report generator.")
    parser.add_argument("--device", type=str, default=DEFAULT_DEVICE_ID)
    parser.add_argument("--preset", choices=["hot100_cold100", "hot500", "hot600_sizes"], default=None)
    parser.add_argument("--clear", action="store_true")
    parser.add_argument("--hot", type=int, default=20)
    parser.add_argument("--cold", type=int, default=20)
    parser.add_argument("--hot-start-idx", type=int, default=1)
    parser.add_argument("--cold-start-idx", type=int, default=101)
    parser.add_argument("--log", type=str, default=None)
    parser.add_argument("--report", type=str, default=None)
    parser.add_argument("--report-only", action="store_true")
    args = parser.parse_args()

    sizes_to_run = None
    if args.preset == "hot600_sizes":
        args.hot = 40
        args.cold = 0
        sizes_to_run = SIZE_PRESETS
        default_log = os.path.join(OUTPUT_DIR, "scanner_600_hot_sizes_results.log")
        default_report = os.path.join(OUTPUT_DIR, "o450_scanner_600_hot_sizes_report.md")
    elif args.preset == "hot500":
        args.hot = 100
        args.cold = 0
        default_log = os.path.join(OUTPUT_DIR, "scanner_500_hot_results.log")
        default_report = os.path.join(OUTPUT_DIR, "o450_scanner_500_hot_report.md")
    elif args.preset == "hot100_cold100":
        args.hot = 20
        args.cold = 20
        default_log = os.path.join(OUTPUT_DIR, "scanner_200_results.log")
        default_report = os.path.join(OUTPUT_DIR, "o450_scanner_validation_report.md")
    else:
        default_log = os.path.join(OUTPUT_DIR, "scanner_200_results.log")
        default_report = os.path.join(OUTPUT_DIR, "o450_scanner_validation_report.md")

    log_path = args.log or default_log
    report_path = args.report or default_report
    os.makedirs(os.path.dirname(os.path.abspath(log_path)), exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(report_path)), exist_ok=True)

    if not args.report_only:
        if args.clear:
            if os.path.exists(log_path):
                os.remove(log_path)
            tap_by_text(args.device, "Descartar")
            time.sleep(0.3)
            tap_by_text(args.device, "Limpar", scroll_dir="down")
            time.sleep(0.5)

        desk_focus()
        desk_click(*DESK_ZOOM_BALANCED)
        time.sleep(0.2)

        with open(log_path, "a", encoding="utf-8") as lf:
            if args.hot > 0:
                run_batch(args.device, "HOT", args.hot, start_idx=args.hot_start_idx, log_file=lf, sizes=sizes_to_run)
            if args.cold > 0:
                run_batch(args.device, "COLD", args.cold, start_idx=args.cold_start_idx, log_file=lf)

    generate_report(args.device, log_path, report_path)
