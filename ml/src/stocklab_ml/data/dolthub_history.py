"""Recent US stock histories from the public DoltHub stocks database."""

from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import date, datetime
from hashlib import sha256
import io
import json
from math import isfinite
from pathlib import Path
import re
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import numpy as np
import pandas as pd

from stocklab_ml.boosted_market import common_stock_listings
from stocklab_ml.features.models import MIN_OBSERVATIONS
from stocklab_ml.retraining.state import read_json
from .storage import save_raw
from .validation import COLUMNS


URL = "https://www.dolthub.com/api/v1alpha1/post-no-preference/stocks"
DIRECTORY_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqtraded.txt"
DIRECTORY_EXCHANGES = {
    "Q": "NASDAQ", "N": "NYSE", "A": "NYSE MKT", "P": "NYSE ARCA", "Z": "BATS", "V": "IEX",
}
EXCHANGES = {
    "NASDAQ": {"XNAS", "XNGS", "XNMS", "XNCM"},
    "NYSE": {"XNYS"},
    "NYSE MKT": {"XASE"},
    "NYSE ARCA": {"ARCX"},
    "BATS": {"BATS"},
    "IEX": {"IEXG"},
}
PRICES = ["open", "high", "low", "close"]


def _query(sql: str) -> list[dict]:
    request = Request(f"{URL}?{urlencode({'q': sql})}", headers={"User-Agent": "StockLab Research"})
    limit = 8 * 1024 * 1024
    with urlopen(request, timeout=45) as response:
        body = response.read(limit + 1)
    if len(body) > limit:
        raise ValueError("DoltHub query response exceeded its size limit.")
    payload = json.loads(body)
    if payload["query_execution_status"] != "Success":
        raise ValueError("DoltHub did not complete the query.")
    return payload["rows"]


def _items(row: dict) -> list:
    items = row["items"]
    if isinstance(items, str):
        items = json.loads(items)
    if items is None and int(row["n"]) == 0:
        return []
    if not isinstance(items, list) or len(items) != int(row["n"]):
        raise ValueError("DoltHub returned incomplete aggregate data.")
    return items


def _revision(value: str) -> str:
    if not isinstance(value, str) or re.fullmatch(r"[0-9a-v]{32}", value) is None:
        raise ValueError("Invalid DoltHub revision.")
    return value


def _listing_directory(session: date) -> tuple[list, dict]:
    request = Request(DIRECTORY_URL, headers={"User-Agent": "StockLab Research"})
    limit = 4 * 1024 * 1024
    with urlopen(request, timeout=25) as response:
        body = response.read(limit + 1)
    if len(body) > limit:
        raise ValueError("Nasdaq listing directory exceeded its size limit.")
    rows = list(csv.DictReader(io.StringIO(body.decode("utf-8-sig")), delimiter="|"))
    if not rows or not rows[-1]["Nasdaq Traded"].startswith("File Creation Time: "):
        raise ValueError("Nasdaq listing directory is incomplete.")
    published = datetime.strptime(rows[-1]["Nasdaq Traded"].removeprefix("File Creation Time: "), "%m%d%Y%H:%M")
    if published.date() < session:
        raise ValueError("Nasdaq listing directory predates the required session.")
    listings = [(row["Symbol"], DIRECTORY_EXCHANGES[row["Listing Exchange"]]) for row in rows[:-1]
                if row["Symbol"] and row["ETF"] == "N" and row["Test Issue"] == "N"
                and row["Listing Exchange"] in DIRECTORY_EXCHANGES]
    if not listings:
        raise ValueError("Nasdaq listing directory has no supported listings.")
    return listings, {"published_eastern": published.isoformat(), "sha256": sha256(body).hexdigest()}


def fetch_daily_rows(cache: Path, sessions: tuple[date, ...], revision: str) -> dict:
    """Download each completed session once; keep the revision of every cached day."""
    _revision(revision)
    if any(type(day) is not date for day in sessions):
        raise ValueError("Expected calendar dates for DoltHub sessions.")
    paths = {day: cache / f"{day}.json" for day in sessions}
    missing = [day for day in reversed(sessions) if not paths[day].is_file()]

    def download(days: list[date]) -> None:
        sql_days = ",".join(f"'{day}'" for day in days)
        rows = _query(f"""
            SELECT DATE_FORMAT(date,'%Y-%m-%d') AS session, COUNT(*) AS n,
                   JSON_ARRAYAGG(JSON_ARRAY(act_symbol,open,high,low,close,volume)) AS items
            FROM ohlcv AS OF '{revision}' WHERE date IN ({sql_days}) GROUP BY date
        """)
        received = {date.fromisoformat(row["session"]): _items(row) for row in rows}
        if len(rows) != len(received) or set(received) != set(days) or not all(received.values()):
            raise ValueError("DoltHub is missing one or more requested market sessions.")
        for day, items in received.items():
            save_raw(paths[day], {"revision": revision, "rows": items})

    groups = [missing[index:index + 4] for index in range(0, len(missing), 4)]
    if groups:
        with ThreadPoolExecutor(max_workers=3) as pool:
            downloads = [pool.submit(download, group) for group in groups]
        for result in downloads:
            result.result()
    return {day: read_json(path) for day, path in paths.items()}


def normalize_daily_history(bars, exchange_rows, split_rows, catalog, sessions: tuple[date, ...]) -> pd.DataFrame:
    """Bind venue identities and retain each stock's continuous history through the cutoff."""
    candidates = defaultdict(list)
    for item in common_stock_listings(catalog):
        candidates[item.symbol].append(item)
    resolved = {}
    for raw, venue, *_ in exchange_rows:
        symbol = raw if raw in candidates else raw.replace("/", ".").replace("-", ".")
        listings = candidates.get(symbol, ())
        if len(listings) == 1 and listings[0].mic in EXCHANGES.get(venue, ()):
            resolved[raw] = symbol, listings[0].mic
    matches = Counter(symbol for symbol, _ in resolved.values())
    listings = {raw: identity for raw, identity in resolved.items() if matches[identity[0]] == 1}

    frame = pd.DataFrame.from_records(
        ((day, *listings[raw], *values) for day in sessions for raw, *values in bars[day] if raw in listings),
        columns=["date", "symbol", "mic", *PRICES, "volume"],
    )
    for column in [*PRICES, "volume"]:
        frame[column] = pd.to_numeric(frame[column], errors="coerce").astype("float64")
    valid = (np.isfinite(frame[[*PRICES, "volume"]]).all(axis=1) & frame[PRICES].gt(0).all(axis=1)
             & frame.high.ge(frame[["open", "close", "low"]].max(axis=1))
             & frame.low.le(frame[["open", "close", "high"]].min(axis=1))
             & frame.volume.between(1, 2**63 - 2048) & frame.volume.eq(frame.volume.round()))
    frame = frame.loc[valid & ~frame.duplicated(["date", "symbol"], keep=False)].copy()

    # The source provides raw prices. Express older bars in cutoff-session shares.
    for raw, split_date, to_shares, from_shares in split_rows:
        ex_date = date.fromisoformat(split_date)
        if raw not in listings or not sessions[0] < ex_date <= sessions[-1]:
            continue
        symbol, _ = listings[raw]
        before = frame.symbol.eq(symbol) & frame.date.lt(ex_date)
        if not all(type(factor) in {float, int} and isfinite(factor) and factor > 0
                   for factor in (to_shares, from_shares)):
            frame = frame.loc[~before].copy()
            continue
        frame.loc[before, PRICES] *= from_shares / to_shares
        frame.loc[before, "volume"] *= to_shares / from_shares

    frame["volume"] = frame.volume.round()
    valid_adjusted = (np.isfinite(frame[PRICES]).all(axis=1) & frame[PRICES].gt(0).all(axis=1)
                      & frame.volume.between(1, 2**63 - 2048))
    frame = frame.loc[valid_adjusted].sort_values(["symbol", "date"])
    expected = {day: index for index, day in enumerate(sessions)}
    distance = frame.groupby("symbol").cumcount(ascending=False)
    frame = frame.loc[frame.date.map(expected).eq(len(sessions) - 1 - distance)].copy()
    count = frame.groupby("symbol").symbol.transform("size")
    frame["volume"] = frame.volume.astype("int64")
    return frame.loc[count.ge(MIN_OBSERVATIONS), [*COLUMNS, "mic"]].reset_index(drop=True)


def fetch_market_history(cache: Path, sessions: tuple[date, ...], catalog: dict) -> tuple[pd.DataFrame, dict]:
    """Get a fresh session, then reuse older completed sessions from the local cache."""
    if len(sessions) < MIN_OBSERVATIONS or tuple(sorted(set(sessions))) != sessions:
        raise ValueError("Expected ordered market sessions with enough observations.")
    first, last = sessions[0], sessions[-1]
    [row] = _query("SELECT DOLT_HASHOF('HEAD') AS commit_hash")
    revision = _revision(row["commit_hash"])
    fetch_daily_rows(cache, (last,), revision)
    try:
        daily = fetch_daily_rows(cache, sessions, revision)
    except (OSError, ValueError):
        # Keep the continuous recent window even if a request for older bars failed.
        missing = max((index for index, day in enumerate(sessions) if not (cache / f"{day}.json").is_file()),
                      default=len(sessions))
        sessions = sessions[missing + 1:]
        if len(sessions) < MIN_OBSERVATIONS:
            raise
        daily = fetch_daily_rows(cache, sessions, revision)
        first = sessions[0]
    listings, directory = _listing_directory(last)
    [split_row] = _query(f"""
        SELECT COUNT(*) AS n,
               JSON_ARRAYAGG(JSON_ARRAY(act_symbol,DATE_FORMAT(ex_date,'%Y-%m-%d'),to_factor,for_factor)) AS items
        FROM split AS OF '{revision}' WHERE ex_date > '{first}' AND ex_date <= '{last}'
    """)
    frame = normalize_daily_history({day: snapshot["rows"] for day, snapshot in daily.items()},
                                    listings, _items(split_row), catalog, sessions)
    return frame, {"source": "post-no-preference/stocks", "revision": revision,
                   "sessions": len(sessions),
                   "listing_directory": directory,
                   "daily_revisions": {day.isoformat(): _revision(snapshot["revision"])
                                       for day, snapshot in daily.items()},
                   "histories": int(frame.symbol.nunique())}
