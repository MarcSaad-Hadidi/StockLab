"""Select paper orders from fresh, individually scored common-stock histories."""

from collections import Counter
from datetime import UTC, date, datetime, time, timedelta
import hashlib
from math import isfinite
from pathlib import Path
import re
from uuid import uuid4
from zoneinfo import ZoneInfo

import pandas as pd

from stocklab_ml.boosted_market import common_stock_listings
from stocklab_ml.data.cleaning import clean_historical_dataset
from stocklab_ml.data.storage import save_processed, save_raw
from stocklab_ml.data.validation import COLUMNS, SYMBOL_PATTERN, calendar_date
from stocklab_ml.decision_pipeline import score_closed_session
from stocklab_ml.features.models import MIN_OBSERVATIONS
from stocklab_ml.operational_data import HOLIDAYS, _fingerprint, _publish_snapshot, _validated_snapshot, latest_closed_session
from stocklab_ml.retraining.state import read_json, retraining_lock, sync_directory


class MarketDataPending(Exception):
    """A complete feed for the required session has not been published yet."""


def market_close(day: date) -> datetime:
    # NYSE scheduled early closes within the supported operational calendar.
    early = {"2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"}
    close = time(13) if day.isoformat() in early else time(16)
    return datetime.combine(day, close, tzinfo=ZoneInfo("America/New_York"))


def regular_session_open(now: datetime, *, minimum_remaining: timedelta = timedelta(0)) -> bool:
    local = now.astimezone(ZoneInfo("America/New_York"))
    day = local.date()
    return (local.weekday() < 5 and day.isoformat() not in HOLIDAYS and local.time() >= time(9, 30)
            and local + minimum_remaining < market_close(day))


def market_histories(bars, payload, *, session: date, history_start: str):
    listings = common_stock_listings(payload)
    listing_counts = Counter(item.symbol for item in listings)
    symbols = pd.DataFrame([(item.symbol, item.mic) for item in listings if listing_counts[item.symbol] == 1],
                           columns=["symbol", "mic"])
    frame = bars.merge(symbols, on=["symbol", "mic"], how="inner", validate="many_to_one")[COLUMNS].copy()
    frame["date"] = pd.to_datetime(frame.date, format="%Y-%m-%d").astype("datetime64[ns]")
    first, last = pd.Timestamp(calendar_date(history_start)), pd.Timestamp(session)
    frame = frame.loc[frame.date.between(first, last)]
    available = set(frame.loc[frame.date.eq(last) & frame.volume.gt(0), "symbol"])
    counts = frame.groupby("symbol").size()
    eligible = available & set(counts[counts.ge(MIN_OBSERVATIONS)].index)
    frame = frame.loc[frame.symbol.isin(eligible)]
    coverage = {"catalogued": len(listings), "scored": len(eligible)}
    if frame.empty:
        return frame, coverage
    clean = clean_historical_dataset(frame, as_of_date=session)
    if clean.report.rows_removed:
        raise ValueError("Market histories must use valid, unique daily observations.")
    return clean.dataframe, coverage


def select_orders(decisions, held, minimum_confidence: float, *, capitalizations=None,
                  position_limit: int | None = None, order_limit: int | None = None) -> list[str]:
    eligible = decisions.loc[decisions.confidence.ge(minimum_confidence)].copy()
    eligible["owned"] = eligible.symbol.isin(held)
    exits = eligible.loc[eligible.signal.eq("SELL") & eligible.owned]
    exits = exits.sort_values(["confidence", "symbol"], ascending=[False, True])
    buys = eligible.loc[eligible.signal.eq("BUY")].copy()
    buys["market_cap_usd"] = buys.symbol.map(capitalizations or {}).fillna(0.)
    buys = buys.sort_values(["owned", "market_cap_usd", "confidence", "symbol"], ascending=[True, False, False, True])
    if position_limit is not None:
        available = max(0, position_limit - len(held) + len(exits))
        buys = pd.concat([buys.loc[~buys.owned].head(available), buys.loc[buys.owned]], ignore_index=True)
    limit = order_limit if order_limit is not None else position_limit or 10
    return pd.concat([exits, buys], ignore_index=True).symbol.head(limit).tolist()


def _market_hash(path: Path) -> str:
    if path.is_symlink():
        raise ValueError("A published market file must be regular.")
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _closing_marks(frame, root: Path, session: date, held: set[str]) -> dict:
    stamp = market_close(session).astimezone(UTC).isoformat()
    latest = frame.loc[frame.date.eq(pd.Timestamp(session))]
    marks = {row.symbol: {"price": float(row.close), "as_of_utc": stamp}
             for row in latest.itertuples(index=False)}
    missing = held - marks.keys()
    if missing:
        earlier = sorted((path for path in root.glob("????-??-??/closing-marks.json")
                          if path.parent.name < session.isoformat()), reverse=True)
        if earlier:
            last = earlier[0]
            selection = read_json(last.parent / "selection.json", limit=65536)
            if selection["closing_marks_sha256"] != _market_hash(last):
                raise ValueError("The previous closing marks were modified.")
            previous = read_json(last, limit=2 * 1024 * 1024)["marks"]
            marks.update({symbol: previous[symbol] for symbol in missing & previous.keys()})
    return {"session": session.isoformat(), "marks": marks}


def prepare_market_orders(root: Path, feed: Path, *, active, loaded, history_start: str, today: date,
                          held: set[str], minimum_confidence: float, prefer_large_caps: bool = False,
                          position_limit: int | None = None, order_limit: int | None = None,
                          use_closing_marks: bool = False) -> dict:
    session = latest_closed_session(today)
    day = session.isoformat()
    directory = root / day
    root.mkdir(parents=True, exist_ok=True)
    identity = {"model_name": active.model_name, "model_version": active.model_version,
                "decision_date": day, "history_start": history_start, "minimum_confidence": minimum_confidence,
                "prefer_large_caps": prefer_large_caps}
    limit = order_limit if order_limit is not None else position_limit or 10
    if position_limit is not None:
        identity["position_limit"] = position_limit
    if use_closing_marks:
        identity["order_limit"] = limit
        identity["use_closing_marks"] = True
    if calendar_date(active.split_date) > session:
        raise ValueError("The model is newer than the decision session.")
    with retraining_lock(root / "operational-market.json"):
        if not directory.exists():
            source = feed / day
            bars_file, catalog_file = source / "bars.csv", source / "catalog.json"
            capitalization_file = source / "capitalizations.json"
            inputs = (bars_file, catalog_file, capitalization_file) if prefer_large_caps else (bars_file, catalog_file)
            if any(not path.is_file() for path in inputs):
                raise MarketDataPending
            input_hashes = {p.name: _market_hash(p) for p in inputs}
            catalog = read_json(catalog_file, limit=32 * 1024 * 1024)
            bars = pd.read_csv(bars_file, usecols=[*COLUMNS, "mic"], keep_default_na=False,
                               dtype={"symbol": "string", "mic": "string"})
            frame, coverage = market_histories(bars, catalog, session=session, history_start=history_start)
            if frame.empty:
                raise MarketDataPending
            capitalizations = None
            if prefer_large_caps:
                cap_snapshot = read_json(capitalization_file, limit=2 * 1024 * 1024)
                observed = datetime.fromisoformat(cap_snapshot["observed_at_utc"])
                capitalizations = cap_snapshot["usd"]
                if (observed.utcoffset() != timedelta(0) or not session <= observed.date() <= today
                        or not isinstance(capitalizations, dict) or not capitalizations
                        or any(re.fullmatch(SYMBOL_PATTERN, symbol) is None
                               or type(value) not in {int, float} or not isfinite(value) or value <= 0
                               for symbol, value in capitalizations.items())):
                    raise ValueError("The capitalization snapshot is invalid or outside the current session.")
            decisions = score_closed_session(frame, loaded, active.model_name, session)
            coverage["eligible_buys"] = int((decisions.signal.eq("BUY")
                                             & decisions.confidence.ge(minimum_confidence)).sum())
            if capitalizations is not None:
                coverage["capitalizations"] = int(decisions.symbol.isin(capitalizations).sum())
                if not coverage["capitalizations"]:
                    raise MarketDataPending
            picked = select_orders(decisions, held, minimum_confidence, capitalizations=capitalizations,
                                   position_limit=position_limit, order_limit=limit)
            if input_hashes != {p.name: _market_hash(p) for p in inputs}:
                raise ValueError("The market feed changed while it was being read.")
            partial = root / (".partial-market-" + uuid4().hex)
            partial.mkdir()
            selection = {"identity": identity, "selected": picked, "coverage": coverage,
                         "source_sha256": input_hashes, "counts": {s: int(decisions.signal.eq(s).sum())
                                                                    for s in ("BUY", "SELL", "HOLD")}}
            names = ["selection.json", "cleaned.csv"]
            if use_closing_marks:
                stamps = partial / "closing-marks.json"
                save_raw(stamps, _closing_marks(frame, root, session, held))
                selection["closing_marks_sha256"] = _market_hash(stamps)
                names.append(stamps.name)
            save_raw(partial / "selection.json", selection)
            if picked:
                save_processed(partial / "cleaned.csv", frame.loc[frame.symbol.isin(picked)].reset_index(drop=True))
                pinned = {name: _fingerprint(partial / name) for name in names}
                save_raw(partial / "manifest.json", {"schema_version": 1, "decision_date": day, "symbols": sorted(picked),
                    "history_start": history_start, "sha256": pinned["cleaned.csv"], "files": pinned})
            _publish_snapshot(partial, directory)
            sync_directory(root)

        selection = read_json(directory / "selection.json", limit=65536)
        picked = selection["selected"]
        if (selection["identity"] != identity or not isinstance(picked, list) or len(picked) > limit
                or len(set(picked)) != len(picked) or any(re.fullmatch(SYMBOL_PATTERN, s) is None for s in picked)):
            raise ValueError("The frozen market selection does not match the cycle.")
        snapshot = {"decision_date": day, "symbols": picked, "coverage": selection["coverage"], "counts": selection["counts"]}
        if picked:
            snapshot.update(_validated_snapshot(directory, session=session, symbols=tuple(sorted(picked)),
                                                history_start=history_start, today=today))
        if use_closing_marks:
            closing_marks = directory / "closing-marks.json"
            digest = _market_hash(closing_marks)
            if digest != selection["closing_marks_sha256"]:
                raise ValueError("The frozen closing marks do not match the cycle.")
            snapshot.update(closing_marks_path=closing_marks, closing_marks_sha256=digest)
        return snapshot
