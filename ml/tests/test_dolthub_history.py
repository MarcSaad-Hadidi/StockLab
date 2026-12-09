from datetime import date, timedelta
from io import BytesIO

import pandas as pd
import pytest

from stocklab_ml.features.models import MIN_OBSERVATIONS


def test_dolthub_keeps_contiguous_current_stocks_and_adjusts_only_past_bars():
    from stocklab_ml.data.dolthub_history import normalize_daily_history

    days = tuple(day.date() for day in pd.bdate_range("2026-10-01", periods=MIN_OBSERVATIONS + 2))
    split_day = days[-2]
    exchange_rows = [
        ["NA", "NASDAQ"], ["CL.A", "NYSE"], ["GAP", "NASDAQ"], ["STALE", "NASDAQ"],
        ["AMBIG", "NASDAQ"], ["WRONG", "NYSE"], ["SPY", "NYSE ARCA"], ["FUND", "NASDAQ"],
    ]
    bars = {}
    for day in days:
        prices = (400, 402, 399, 401, 100) if day < split_day else (100, 103, 99, 102, 400)
        bars[day] = [
            ["NA", *prices], ["CL.A", 50, 51, 49, 50, 200],
            ["AMBIG", 50, 51, 49, 50, 200], ["WRONG", 50, 51, 49, 50, 200],
            ["SPY", 500, 501, 499, 500, 300], ["FUND", 50, 51, 49, 50, 300],
        ]
        if day != days[-3]:
            bars[day].append(["GAP", 82, 83, 81, 82, 500])
        if day != days[-1]:
            bars[day].append(["STALE", 82, 83, 81, 82, 500])
    catalog_rows = [
        {"symbol": symbol, "mic_code": mic, "type": kind, "country": "United States",
         "currency": "USD", "exchange": exchange}
        for symbol, mic, kind, exchange in [
            ("NA", "XNGS", "Common Stock", "NASDAQ"), ("CL.A", "XNYS", "Common Stock", "NYSE"),
            ("STALE", "XNCM", "Common Stock", "NASDAQ"), ("GAP", "XNMS", "Common Stock", "NASDAQ"),
            ("AMBIG", "XNYS", "Common Stock", "NYSE"), ("AMBIG", "XNGS", "Common Stock", "NASDAQ"),
            ("WRONG", "XNMS", "Common Stock", "NASDAQ"), ("SPY", "ARCX", "ETF", "NYSE"),
            ("FUND", "XNGS", "ETF", "NASDAQ"),
        ]
    ]
    catalog = {"status": "ok", "count": len(catalog_rows), "data": catalog_rows}
    splits = [["NA", split_day.isoformat(), 4., 1.],
              ["NA", (days[-1] + timedelta(days=1)).isoformat(), 2., 1.]]

    frame = normalize_daily_history(bars, exchange_rows, splits, catalog, days)

    assert set(frame.symbol) == {"NA", "CL.A"}
    assert frame.groupby("symbol").size().to_dict() == {"CL.A": len(days), "NA": len(days)}
    assert frame.loc[frame.symbol.eq("NA"), ["date", "close", "volume"]].values.tolist()[-3:] == [
        [days[-3], 100.25, 400], [split_day, 102., 400], [days[-1], 102., 400]]


def test_dolthub_rejects_missing_session_and_truncated_download(tmp_path, monkeypatch):
    from stocklab_ml.data import dolthub_history

    day = date(2026, 12, 7)
    revision = "0123456789abcdefghijklmnopqrstuv"
    rows = [["NA", 50, 51, 49, 50, 200]]
    monkeypatch.setattr(dolthub_history, "_query", lambda _: [
        {"session": day.isoformat(), "n": "2", "items": rows}])
    with pytest.raises(ValueError, match="incomplete"):
        dolthub_history.fetch_daily_rows(tmp_path, (day,), revision)
    assert not (tmp_path / (day.isoformat() + ".json")).exists()

    monkeypatch.setattr(dolthub_history, "_query", lambda _: [])
    with pytest.raises(ValueError, match="missing"):
        dolthub_history.fetch_daily_rows(tmp_path, (day,), revision)
    assert not (tmp_path / (day.isoformat() + ".json")).exists()


def test_nasdaq_directory_requires_current_complete_non_etf_listings(monkeypatch):
    from stocklab_ml.data import dolthub_history

    body = (b"Nasdaq Traded|Symbol|Listing Exchange|ETF|Test Issue\n"
            b"Y|NA|Q|N|N\nY|SPY|P|Y|N\nY|TEST|Q|N|Y\nY|OTHER|X|N|N\n"
            b"File Creation Time: 1208202618:03||||\n")
    monkeypatch.setattr(dolthub_history, "urlopen", lambda *_a, **_kw: BytesIO(body))
    rows, metadata = dolthub_history._listing_directory(date(2026, 12, 7))
    assert rows == [("NA", "NASDAQ")]
    assert metadata["published_eastern"] == "2026-12-08T18:03:00"
    with pytest.raises(ValueError, match="predates"):
        dolthub_history._listing_directory(date(2026, 12, 9))
