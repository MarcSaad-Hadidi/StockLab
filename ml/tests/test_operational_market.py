from datetime import UTC, date, datetime, timedelta

import pandas as pd


def test_opening_buys_use_each_new_stocks_own_fresh_signal_before_adds_to_holdings():
    from stocklab_ml.operational_market import select_orders

    decisions = pd.DataFrame({
        "symbol": ["OLD", "NEW1", "NEW2", "HOLD1", "WEAK", "EXIT", "NOLOT"],
        "signal": ["BUY", "BUY", "BUY", "HOLD", "BUY", "SELL", "SELL"],
        "confidence": [.96, .72, .81, .99, .64, .80, .91],
    })

    assert select_orders(decisions, {"OLD", "EXIT"}, .65) == ["EXIT", "NEW2", "NEW1", "OLD"]


def test_large_caps_have_priority_only_after_their_own_signal_qualifies():
    from stocklab_ml.operational_market import select_orders

    decisions = pd.DataFrame({"symbol": ["AAPL", "MSFT", "CVX", "NVDA"],
                              "signal": ["HOLD", "BUY", "BUY", "BUY"],
                              "confidence": [1.0, .68, .95, .64]})
    capitals = {"AAPL": 4000, "MSFT": 3400, "CVX": 410, "NVDA": 3000}

    assert select_orders(decisions, set(), .65, capitalizations=capitals) == ["MSFT", "CVX"]


def test_diversified_portfolio_reserves_slots_for_distinct_buy_signals():
    from stocklab_ml.operational_market import select_orders

    fresh = [f"NEW{number:02}" for number in range(26)]
    decisions = pd.DataFrame({
        "symbol": ["EXIT", "CORE", "WEAK", "WAIT", "UNOWNED", *fresh],
        "signal": ["SELL", "BUY", "BUY", "HOLD", "SELL", *(["BUY"] * len(fresh))],
        "confidence": [.85, .90, .64, .99, .99, *([.65] * len(fresh))],
    })
    caps = {"CORE": 2000, "WEAK": 3000, "WAIT": 4000}

    assert select_orders(decisions, {"EXIT", "CORE"}, .65, capitalizations=caps, position_limit=25) == [
        "EXIT", *fresh[:24]]
    assert select_orders(decisions, {"EXIT", "CORE", *fresh[:23]}, .65, position_limit=25) == [
        "EXIT", "NEW23", "CORE", *fresh[:22]]


def test_wider_cycle_requires_time_to_finish_before_an_early_close():
    from stocklab_ml.operational_market import regular_session_open

    now = datetime(2026, 12, 24, 17, 54, tzinfo=UTC)
    assert regular_session_open(now)
    assert not regular_session_open(now, minimum_remaining=timedelta(minutes=10))
    assert regular_session_open(now - timedelta(minutes=5), minimum_remaining=timedelta(minutes=10))


def test_large_portfolio_capacity_is_independent_of_the_daily_quote_budget():
    from stocklab_ml.operational_market import select_orders

    symbols = [f"STOCK{number:04}" for number in range(100)]
    decisions = pd.DataFrame({"symbol": ["WEAK", *symbols], "signal": "BUY", "confidence": [.64] + [.65] * 100})
    assert select_orders(decisions, set(), .65, position_limit=1000, order_limit=50) == symbols[:50]
    held = {f"HELD{number:04}" for number in range(999)}
    assert select_orders(decisions, held, .65, position_limit=1000, order_limit=50) == [symbols[0]]


def test_bulk_marks_preserve_the_source_date_for_a_held_stock_with_no_new_close(tmp_path):
    import hashlib
    import json

    from stocklab_ml.operational_market import _closing_marks

    day = date(2026, 12, 7)
    earlier = tmp_path / "2026-12-04"
    earlier.mkdir()
    old_mark = {"price": 44.5, "as_of_utc": "2026-12-04T21:00:00+00:00"}
    snapshot = json.dumps({"session": "2026-12-04", "marks": {"HELD": old_mark, "OTHER": old_mark}})
    (earlier / "closing-marks.json").write_text(snapshot, encoding="utf-8")
    (earlier / "selection.json").write_text(
        json.dumps({"closing_marks_sha256": hashlib.sha256(snapshot.encode()).hexdigest()}), encoding="utf-8")
    frame = pd.DataFrame({"date": pd.to_datetime([day, date(2026, 12, 8)]),
                          "symbol": ["ACTIVE", "FUTURE"], "close": [75.0, 100.0]})
    result = _closing_marks(frame, tmp_path, day, {"HELD"})["marks"]
    assert result == {"ACTIVE": {"price": 75.0, "as_of_utc": "2026-12-07T21:00:00+00:00"},
                      "HELD": old_mark}


def test_market_inputs_admit_new_tickers_and_skip_stale_funds_and_ambiguous_listings():
    from stocklab_ml.operational_market import market_histories

    session = date(2026, 12, 8)
    days = pd.bdate_range(end=session, periods=35)
    bars = pd.DataFrame({"date": days, "symbol": "NEW", "mic": "XNYS", "open": 101., "high": 103.,
                         "low": 100., "close": 102., "volume": 500})
    data = pd.concat([bars, bars.iloc[:-1].assign(symbol="OLD"), bars.assign(symbol="SPY"),
                      bars.assign(symbol="FUND"), bars.assign(symbol="DUAL")], ignore_index=True)

    def listing(symbol, mic="XNYS", kind="Common Stock"):
        return {"symbol": symbol, "mic_code": mic, "type": kind, "country": "United States",
                "exchange": "NYSE", "currency": "USD"}

    rows = [listing("NEW"), listing("OLD"), listing("SPY"), listing("FUND", kind="ETF"),
            listing("DUAL"), listing("DUAL", "XNAS")]
    histories, coverage = market_histories(data, {"status": "ok", "count": len(rows), "data": rows},
                                           session=session, history_start="2026-01-01")

    assert histories.symbol.unique().tolist() == ["NEW"]
    assert histories.date.max().date() == session
    assert coverage == {"catalogued": 4, "scored": 1}
