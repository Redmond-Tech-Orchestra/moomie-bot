export const EVENTBRITE_KERNELS_PY = String.raw`
from __future__ import annotations

import json
import os
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path


DATA_DIR = Path(os.environ["EVENTBRITE_DATA_DIR"])


def archive_root(data_dir=None):
    return Path(data_dir or DATA_DIR)


def event_dir(event_id, data_dir=None):
    return archive_root(data_dir) / "events" / str(event_id)


def load_json(path, default=None):
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return default


def event_ids(data_dir=None):
    root = archive_root(data_dir) / "events"
    if not root.exists():
        return []
    return sorted(p.name for p in root.iterdir() if (p / "_meta.json").exists())


def meta(event_id, data_dir=None):
    return load_json(event_dir(event_id, data_dir) / "_meta.json", {}) or {}


def event(event_id, data_dir=None):
    return load_json(event_dir(event_id, data_dir) / "event.json", {}) or {}


def attendees(event_id, data_dir=None):
    return (load_json(event_dir(event_id, data_dir) / "attendees.json", {}) or {}).get("items", [])


def orders(event_id, data_dir=None):
    return (load_json(event_dir(event_id, data_dir) / "orders.json", {}) or {}).get("items", [])


def report(event_id, name, data_dir=None):
    return load_json(event_dir(event_id, data_dir) / "reports" / name, {}) or {}


def parse_dt(value):
    if not value:
        return None
    if isinstance(value, datetime):
        return value
    text = str(value)
    for fmt in (None, "%m/%d/%y %I:%M %p", "%Y-%m-%d %H:%M:%S"):
        try:
            if fmt is None:
                return datetime.fromisoformat(text.replace("Z", "+00:00"))
            return datetime.strptime(text, fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            pass
    return None


def money(obj):
    if not isinstance(obj, dict):
        return Decimal("0")
    try:
        return Decimal(str(obj.get("major_value") or "0"))
    except Exception:
        return Decimal("0")


DEFAULT_TIMEZONE = "America/Los_Angeles"


def utc(value):
    dt = parse_dt(value)
    if dt is not None and dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def event_start(event_id, data_dir=None):
    blob = event(event_id, data_dir)
    return utc((blob.get("start") or {}).get("utc"))


def event_end(event_id, data_dir=None):
    blob = event(event_id, data_dir)
    return utc((blob.get("end") or {}).get("utc")) or event_start(event_id, data_dir)


def event_timezone(event_id=None, data_dir=None):
    if event_id is None:
        return DEFAULT_TIMEZONE
    return (event(event_id, data_dir).get("start") or {}).get("timezone") or DEFAULT_TIMEZONE


def _event_utc_offset(event_id, data_dir=None):
    start = event(event_id, data_dir).get("start") or {}
    local, start_utc = start.get("local"), utc(start.get("utc"))
    if not local or not start_utc:
        return None
    try:
        return datetime.fromisoformat(local) - start_utc.replace(tzinfo=None)
    except ValueError:
        return None


def to_local(value, event_id=None, data_dir=None):
    """Convert a UTC timestamp to the event's local timezone (Pacific by default)."""
    dt = utc(value)
    if dt is None:
        return None
    try:
        from zoneinfo import ZoneInfo
        return dt.astimezone(ZoneInfo(event_timezone(event_id, data_dir)))
    except Exception:
        # No tz database: fall back to the event's own local/UTC offset, else PST.
        offset = _event_utc_offset(event_id, data_dir) if event_id is not None else None
        return dt.astimezone(timezone(offset if offset is not None else timedelta(hours=-8)))


def local_start(event_id, data_dir=None):
    return to_local(event_start(event_id, data_dir), event_id, data_dir)


def _clock(dt):
    return f"{dt.hour % 12 or 12}:{dt.minute:02d}{'am' if dt.hour < 12 else 'pm'}"


def event_label(event_id, data_dir=None):
    """Human label that disambiguates same-named dates, e.g. 'Thu Jul 16 7:00pm'."""
    start = local_start(event_id, data_dir)
    if start is None:
        return str(event_id)
    return f"{start:%a %b} {start.day} {_clock(start)}"


def snapshot_time(event_id, data_dir=None):
    """When the attendee data was pulled; nothing after this moment is in the archive."""
    blob = load_json(event_dir(event_id, data_dir) / "attendees.json", {}) or {}
    return utc(blob.get("retrieved_at")) or utc(meta(event_id, data_dir).get("synced_at"))


def resolve_as_of(event_id, as_of=None, data_dir=None):
    """Point in time for an analysis, never later than the archive snapshot."""
    snap = snapshot_time(event_id, data_dir)
    as_of_dt = utc(as_of) if as_of else (snap or datetime.now(timezone.utc))
    if snap and as_of_dt > snap:
        as_of_dt = snap
    return as_of_dt


def has_ended(event_id, as_of=None, data_dir=None):
    end = event_end(event_id, data_dir)
    return bool(end and end <= resolve_as_of(event_id, as_of, data_dir))


def ticket_classes(event_id, data_dir=None):
    blob = load_json(event_dir(event_id, data_dir) / "ticket_classes.json", None)
    if isinstance(blob, dict):
        items = blob.get("ticket_classes") or blob.get("items") or []
    elif isinstance(blob, list):
        items = blob
    else:
        items = event(event_id, data_dir).get("ticket_classes") or []
    return {str(tc.get("id")): tc for tc in items if tc.get("id") is not None}


def ticket_bucket(attendee, ticket_class=None):
    """Bucket by ticket class definition (free/donation flags), not by what was paid.

    Comps on a paid class stay 'paid'; use is_comp() to separate them. Without a
    ticket_class, falls back to the attendee's face value (base_price).
    """
    name = (attendee.get("ticket_class_name") or (ticket_class or {}).get("name") or "").lower()
    if "reserved" in name:
        return "reserved"
    if (ticket_class or {}).get("donation") or "donation" in name:
        return "donation"
    if ticket_class is not None:
        paid = not ticket_class.get("free", False)
    else:
        costs = attendee.get("costs") or {}
        paid = money(costs.get("base_price")) > 0 or money(costs.get("gross")) > 0
    if "ada" in name:
        return "ada_paid" if paid else "ada_free"
    return "paid" if paid else "free"


def is_comp(attendee, ticket_class=None):
    """A $0 ticket on a paid class (complimentary/promo)."""
    if ticket_bucket(attendee, ticket_class) not in ("paid", "ada_paid"):
        return False
    costs = attendee.get("costs") or {}
    return money(costs.get("base_price")) == 0 and money(costs.get("gross")) == 0


def active_attendees(event_id, data_dir=None):
    return [
        row for row in attendees(event_id, data_dir)
        if row.get("status") in ("Attending", "Checked In")
        and not row.get("refunded")
        and not row.get("cancelled")
    ]


def not_attending(event_id, data_dir=None):
    active_ids = {row.get("id") for row in active_attendees(event_id, data_dir)}
    return [row for row in attendees(event_id, data_dir) if row.get("id") not in active_ids]


def _bucket_matches(bucket, row_bucket):
    if bucket in (None, "all"):
        return True
    if bucket == "free":
        return row_bucket in ("free", "ada_free")
    if bucket == "paid":
        return row_bucket in ("paid", "ada_paid")
    if bucket == "paid_or_reserved":
        return row_bucket in ("paid", "ada_paid", "reserved")
    return bucket == row_bucket


def rows_for_bucket(event_id, bucket, cutoff=None, data_dir=None):
    """Active rows in a bucket ('free', 'paid', 'paid_or_reserved', 'all', or an exact bucket)."""
    classes = ticket_classes(event_id, data_dir)
    cutoff = utc(cutoff)
    rows = []
    for row in active_attendees(event_id, data_dir):
        created = utc(row.get("created"))
        if cutoff and created and created > cutoff:
            continue
        if _bucket_matches(bucket, ticket_bucket(row, classes.get(str(row.get("ticket_class_id"))))):
            rows.append(row)
    return rows


def ticket_bucket_summary(event_id, cutoff=None, data_dir=None):
    """Per-bucket registrations, check-ins, comps, and money.

    face_value is the ticket price (base_price); fees = gross - face_value
    (Eventbrite + payment fees + tax). gross is what buyers paid in total.
    """
    classes = ticket_classes(event_id, data_dir)
    cutoff = utc(cutoff)
    counts = Counter()
    comps = Counter()
    checked_in = Counter()
    gross = defaultdict(Decimal)
    face = defaultdict(Decimal)
    for row in active_attendees(event_id, data_dir):
        created = utc(row.get("created"))
        if cutoff and created and created > cutoff:
            continue
        tc = classes.get(str(row.get("ticket_class_id")))
        bucket = ticket_bucket(row, tc)
        costs = row.get("costs") or {}
        counts[bucket] += 1
        gross[bucket] += money(costs.get("gross"))
        face[bucket] += money(costs.get("base_price"))
        if is_comp(row, tc):
            comps[bucket] += 1
        if row.get("checked_in"):
            checked_in[bucket] += 1
    return {
        bucket: {
            "registrations": count,
            "checked_in": checked_in[bucket],
            "comps": comps[bucket],
            "face_value": float(face[bucket]),
            "fees": float(gross[bucket] - face[bucket]),
            "gross": float(gross[bucket]),
        }
        for bucket, count in counts.items()
    }


def registration_curve(event_id, bucket="free", marks=(60,45,30,28,21,14,10,7,5,3,1,0), as_of=None, data_dir=None):
    """Registrations at each t-minus mark, as known at as_of (default: archive snapshot).

    Marks after as_of are returned with count=None and future=True. 'final' is
    only set once the event has ended; for a live event use 'current'.
    """
    start = event_start(event_id, data_dir)
    as_of_dt = resolve_as_of(event_id, as_of, data_dir)
    ended = has_ended(event_id, as_of_dt, data_dir)
    rows = rows_for_bucket(event_id, bucket, cutoff=as_of_dt, data_dir=data_dir)
    total = len(rows)
    created = [utc(row.get("created")) for row in rows]
    created = [dt for dt in created if dt]
    out = {
        "as_of": as_of_dt.isoformat() if as_of_dt else None,
        "ended": ended,
        "current": total,
        "final": total if ended else None,
        "tminus_days_at_as_of": round((start - as_of_dt).total_seconds() / 86400, 1) if start and as_of_dt else None,
    }
    for mark in marks:
        cutoff = start - timedelta(days=mark) if start else None
        if cutoff is None or (as_of_dt and cutoff > as_of_dt):
            out[f"d{mark}"] = {"count": None, "pct_final": None, "future": True}
            continue
        count = sum(1 for dt in created if dt <= cutoff)
        out[f"d{mark}"] = {"count": count, "pct_final": round(count / total * 100, 1) if ended and total else None}
    if ended and start and created:
        leads = sorted((start - dt).total_seconds() / 86400 for dt in created)
        out["median_days_before"] = round(leads[len(leads)//2], 1)
    return out


def registrations_by_period(event_id, bucket="all", days=7, periods=8, as_of=None, data_dir=None):
    """New registrations in consecutive windows ending at as_of, newest last.

    Use this for pace ("+N per week") instead of eyeballing a cumulative curve.
    Counts rows that are still active; later cancellations are not included.
    """
    as_of_dt = resolve_as_of(event_id, as_of, data_dir)
    created = [utc(row.get("created")) for row in rows_for_bucket(event_id, bucket, cutoff=as_of_dt, data_dir=data_dir)]
    created = [dt for dt in created if dt]
    out = []
    for i in range(periods, 0, -1):
        end = as_of_dt - timedelta(days=days * (i - 1))
        begin = end - timedelta(days=days)
        out.append({
            "start_local": to_local(begin, event_id, data_dir).isoformat(timespec="minutes"),
            "end_local": to_local(end, event_id, data_dir).isoformat(timespec="minutes"),
            "count": sum(1 for dt in created if begin < dt <= end),
        })
    return out


def traffic_conversion(event_id, data_dir=None):
    return report(event_id, "traffic_conversion.json", data_dir)


def traffic_totals(event_id, prefer_series=True, data_dir=None):
    blob = traffic_conversion(event_id, data_dir)
    event_report = blob.get("event_report") or {}
    series_report = blob.get("series_report") or {}
    reach_report = series_report if prefer_series and series_report else event_report
    reach = (reach_report.get("totals") or {})
    conversion = (event_report.get("totals") or {})
    pageviews = int(reach.get("traffic_pageviews") or 0)
    orders_sold = int(conversion.get("orders_sold") or 0)
    attendee_quantity = int(conversion.get("attendee_quantity") or 0)
    return {
        "event_id": str(event_id),
        "series_id": blob.get("series_id"),
        "pageviews": pageviews,
        "orders_sold": orders_sold,
        "attendee_quantity": attendee_quantity,
        "order_conversion_pct": round(orders_sold / pageviews * 100, 2) if pageviews else None,
        "ticket_conversion_pct": round(attendee_quantity / pageviews * 100, 2) if pageviews else None,
        "reach_report_event_id": reach_report.get("report_event_id"),
        "conversion_report_event_id": event_report.get("report_event_id"),
    }


def series_id_for(event_id, data_dir=None):
    blob = event(event_id, data_dir)
    return blob.get("series_id") or str(event_id)


def series_children(event_id, data_dir=None):
    series_id = series_id_for(event_id, data_dir)
    children = []
    for candidate in event_ids(data_dir):
        blob = event(candidate, data_dir)
        if blob.get("series_id") == series_id or candidate == series_id:
            children.append(candidate)
    return sorted(set(children)) or [str(event_id)]


def series_traffic_totals(event_id, data_dir=None):
    """Series reach counted once (newest series_report), conversion summed across dates.

    Every child's traffic file carries its own copy of the parent series_report,
    pulled at different times, so never add those page views together.
    """
    children = series_children(event_id, data_dir)
    series_id = series_id_for(event_id, data_dir)
    pageviews = 0
    reach_report_event_id = None
    orders_sold = 0
    attendee_quantity = 0
    newest_series = None

    for child in children:
        blob = traffic_conversion(child, data_dir)
        event_report = blob.get("event_report") or {}
        series_report = blob.get("series_report") or {}
        if series_report:
            retrieved = utc(blob.get("retrieved_at")) or datetime.min.replace(tzinfo=timezone.utc)
            if newest_series is None or retrieved > newest_series[0]:
                newest_series = (retrieved, series_report)
        if event_report:
            conversion = event_report.get("totals") or {}
            orders_sold += int(conversion.get("orders_sold") or 0)
            attendee_quantity += int(conversion.get("attendee_quantity") or 0)
        else:
            attendee_quantity += len(active_attendees(child, data_dir))
            orders_sold += sum(1 for order in orders(child, data_dir) if order.get("status") == "placed")

    if newest_series:
        pageviews = int((newest_series[1].get("totals") or {}).get("traffic_pageviews") or 0)
        reach_report_event_id = newest_series[1].get("report_event_id")

    if not pageviews:
        for child in children:
            totals = traffic_totals(child, prefer_series=False, data_dir=data_dir)
            pageviews += int(totals.get("pageviews") or 0)
            reach_report_event_id = reach_report_event_id or totals.get("reach_report_event_id")

    return {
        "series_id": series_id,
        "children": children,
        "pageviews": pageviews,
        "orders_sold": orders_sold,
        "attendee_quantity": attendee_quantity,
        "order_conversion_pct": round(orders_sold / pageviews * 100, 2) if pageviews else None,
        "ticket_conversion_pct": round(attendee_quantity / pageviews * 100, 2) if pageviews else None,
        "reach_report_event_id": reach_report_event_id,
    }


def tminus_days(event_id, as_of=None, data_dir=None):
    start = event_start(event_id, data_dir)
    if not start:
        return None
    as_of_dt = utc(as_of) if as_of else datetime.now(timezone.utc)
    return (start - as_of_dt).total_seconds() / 86400


def cutoff_at_tminus(event_id, days_before, data_dir=None):
    start = event_start(event_id, data_dir)
    return start - timedelta(days=days_before) if start else None


def events_matching(text, data_dir=None):
    """Archived events whose name contains text, each with a date label. Sorted by start."""
    needle = (text or "").lower()
    out = []
    for eid in event_ids(data_dir):
        name = ((event(eid, data_dir).get("name") or {}).get("text")) or meta(eid, data_dir).get("event_name") or ""
        if needle in name.lower():
            start = local_start(eid, data_dir)
            out.append({
                "event_id": eid,
                "name": name,
                "label": event_label(eid, data_dir),
                "start_local": start.isoformat(timespec="minutes") if start else None,
                "series_id": event(eid, data_dir).get("series_id"),
                "frozen": bool(meta(eid, data_dir).get("frozen")),
            })
    return sorted(out, key=lambda e: e["start_local"] or "")


def _sell_profile(buckets):
    free = any(b in buckets for b in ("free", "ada_free"))
    paid = any(b in buckets for b in ("paid", "ada_paid"))
    if free and paid:
        return "free and paid"
    if paid:
        return "paid"
    if free:
        return "free"
    return "reserved/donation only" if buckets else "no sales"


def series_overview(event_or_series_id, as_of=None, data_dir=None):
    """One entry per date of a multi-date run, so numbers are never merged or mixed up.

    Accepts a child event id or the series id. Each date has a local label
    (e.g. 'Thu Jul 16 7:00pm'), the ticket tiers it actually sold (hidden
    zero-sale placeholder classes are listed separately), registrations as of
    as_of, and its bucket summary. Series page views are counted once.
    """
    key = str(event_or_series_id)
    if (event_dir(key, data_dir) / "_meta.json").exists():
        series_id = series_id_for(key, data_dir)
        children = series_children(key, data_dir)
    else:
        series_id = key
        children = [eid for eid in event_ids(data_dir) if event(eid, data_dir).get("series_id") == key] or [key]
    children = sorted(children, key=lambda eid: event_start(eid, data_dir) or datetime.max.replace(tzinfo=timezone.utc))
    names = Counter(((event(eid, data_dir).get("name") or {}).get("text")) for eid in children)

    dates = []
    for eid in children:
        as_of_dt = resolve_as_of(eid, as_of, data_dir)
        classes = ticket_classes(eid, data_dir)
        active = [r for r in active_attendees(eid, data_dir) if not (utc(r.get("created")) and utc(r.get("created")) > as_of_dt)]
        sold = Counter(str(r.get("ticket_class_id")) for r in active)
        tiers, placeholders = [], []
        for tc_id, tc in classes.items():
            entry = {
                "ticket_class_id": tc_id,
                "name": tc.get("name"),
                "price": (tc.get("cost") or {}).get("display") or ("donation" if tc.get("donation") else "free" if tc.get("free") else None),
                "bucket": ticket_bucket({"ticket_class_name": tc.get("name")}, tc),
                "sold": sold.get(tc_id, 0),
                "capacity": tc.get("quantity_total"),
                "hidden": bool(tc.get("hidden")),
            }
            if entry["sold"] or not entry["hidden"]:
                tiers.append(entry)
            else:
                placeholders.append(entry["name"])
        buckets = ticket_bucket_summary(eid, cutoff=as_of_dt, data_dir=data_dir)
        start = local_start(eid, data_dir)
        dates.append({
            "event_id": eid,
            "label": event_label(eid, data_dir),
            "start_local": start.isoformat(timespec="minutes") if start else None,
            "as_of": as_of_dt.isoformat() if as_of_dt else None,
            "ended": has_ended(eid, as_of_dt, data_dir),
            "tminus_days": round(tminus_days(eid, as_of_dt, data_dir), 1) if event_start(eid, data_dir) else None,
            "sells": _sell_profile(set(b for b, v in buckets.items() if v["registrations"])),
            "registered": len(active),
            "checked_in": sum(1 for r in active if r.get("checked_in")),
            "not_attending": sum(1 for r in not_attending(eid, data_dir) if not (utc(r.get("created")) and utc(r.get("created")) > as_of_dt)),
            "tiers": sorted(tiers, key=lambda t: -t["sold"]),
            "ignored_placeholder_classes": placeholders,
            "buckets": buckets,
        })

    traffic = series_traffic_totals(children[0], data_dir) if len(children) > 1 or series_id != children[0] else None
    return {
        "series_id": series_id,
        "shared_name": any(count > 1 for count in names.values()),
        "parent_archived": (event_dir(series_id, data_dir) / "_meta.json").exists(),
        "dates": dates,
        "registered_total": sum(d["registered"] for d in dates),
        "series_pageviews": traffic["pageviews"] if traffic else None,
        "note": "Report numbers per date using each date's label; never present one date as the whole run.",
    }


def _resolve_concerts(concerts, data_dir=None):
    """Map ids / name fragments to concerts; dates of one series become one concert."""
    groups = {}
    for spec in concerts:
        spec = str(spec)
        if (event_dir(spec, data_dir) / "_meta.json").exists():
            ids = [spec]
        else:
            ids = [m["event_id"] for m in events_matching(spec, data_dir)]
            if not ids:
                raise ValueError(f"No archived event matches {spec!r}")
        for eid in ids:
            key = event(eid, data_dir).get("series_id") or eid
            groups.setdefault(key, set()).add(eid)
    out = []
    for key, ids in groups.items():
        children = sorted(ids, key=lambda e: event_start(e, data_dir))
        name = ((event(children[0], data_dir).get("name") or {}).get("text")) or children[0]
        label = name.split(":")[0].strip()
        if len(children) > 1:
            label += " (" + " + ".join(event_label(e, data_dir).rsplit(" ", 1)[0] for e in children) + ")"
        out.append({"key": key, "label": label, "event_ids": children, "start": event_start(children[0], data_dir)})
    return sorted(out, key=lambda c: c["start"])


def sales_pace(concerts, bucket="all", days=60, as_of=None, data_dir=None):
    """Cumulative registrations by days before each concert, on one shared axis.

    concerts: event ids or name fragments ('origins', 'shakespeare', ...). All dates
    of a series are combined into one concert, measured from its first date.
    bucket: 'all' (every active ticket), 'free', 'paid', 'paid_or_reserved', or an
    exact bucket. Live concerts stop at their snapshot (or as_of).

    Returns {"reference_tminus", "concerts": [...]}, where each concert has its
    curve [(days_before, cumulative)], current/final counts, and the count and
    trailing 7-day velocity at reference_tminus (the newest live concert's
    current t-minus), i.e. the same-point-in-time comparison.
    """
    result = []
    for c in _resolve_concerts(concerts, data_dir):
        start = c["start"]
        as_of_dt = min(resolve_as_of(e, as_of, data_dir) for e in c["event_ids"])
        created = []
        for e in c["event_ids"]:
            created += [utc(r.get("created")) for r in rows_for_bucket(e, bucket, cutoff=as_of_dt, data_dir=data_dir)]
        created = sorted(dt for dt in created if dt)
        ended = all(has_ended(e, as_of_dt, data_dir) for e in c["event_ids"])
        now_tminus = max(0.0, (start - as_of_dt).total_seconds() / 86400)
        curve = []
        for d in range(days, -1, -1):
            if d < now_tminus and not ended:
                break
            cutoff = start - timedelta(days=d)
            curve.append((d, sum(1 for dt in created if dt <= cutoff)))
        if not ended:
            curve.append((round(now_tminus, 2), len(created)))
        result.append({
            "label": c["label"],
            "event_ids": c["event_ids"],
            "ended": ended,
            "tminus_now": None if ended else round(now_tminus, 1),
            "current": len(created),
            "final": len(created) if ended else None,
            "curve": curve,
            "_created": created,
            "_start": start,
        })
    live = [c for c in result if not c["ended"]]
    ref = min((c["tminus_now"] for c in live), default=None)
    for c in result:
        if ref is not None:
            at = c["_start"] - timedelta(days=ref)
            c["at_reference"] = sum(1 for dt in c["_created"] if dt <= at)
            c["velocity_7d_at_reference"] = round(sum(1 for dt in c["_created"] if at - timedelta(days=7) < dt <= at) / 7, 1)
        del c["_created"], c["_start"]
    return {"bucket": bucket, "days": days, "reference_tminus": ref, "concerts": result}


BUCKET_TITLES = {
    "all": "All active tickets",
    "free": "Free tickets (incl. free ADA)",
    "paid": "Paid tickets (incl. paid ADA and comps)",
    "paid_or_reserved": "Paid + reserved tickets",
    "reserved": "Reserved / holds",
    "donation": "Donation tickets",
}


def chart_sales_pace(concerts, buckets=("all",), days=60, as_of=None, filename=None, data_dir=None):
    """Standard ticket-pace comparison chart. Use this instead of hand-written matplotlib.

    One panel per bucket, x = days before concert (60 -> 0, time flows right), y =
    cumulative active registrations. Each concert keeps the same color everywhere.
    Live concerts are solid lines ending at a dot at today's t-minus; a dashed
    vertical line marks that point and the legend shows each concert's count there.
    Saves a PNG in cwd and returns {"file", "panels": {bucket: sales_pace(...)}}.
    """
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    if isinstance(buckets, str):
        buckets = (buckets,)
    panels = {b: sales_pace(concerts, b, days, as_of, data_dir) for b in buckets}
    first = panels[buckets[0]]
    # Color by recency rank among all archived concerts, so a concert keeps its color across
    # charts and recent concerts get the strongest colors.
    all_keys = []
    for eid in sorted(event_ids(data_dir), key=lambda e: event_start(e, data_dir) or datetime.min.replace(tzinfo=timezone.utc), reverse=True):
        key = event(eid, data_dir).get("series_id") or eid
        if key not in all_keys:
            all_keys.append(key)
    colors = plt.get_cmap("tab20").colors
    color_of = {}
    for c in first["concerts"]:
        key = event(c["event_ids"][0], data_dir).get("series_id") or c["event_ids"][0]
        i = all_keys.index(key)
        color_of[c["label"]] = colors[((i % 10) * 2 + (i // 10) % 2) % len(colors)]

    fig, axes = plt.subplots(len(buckets), 1, figsize=(10, 4.2 * len(buckets)), sharex=True, squeeze=False)
    for ax, b in zip(axes[:, 0], buckets):
        data = panels[b]
        ref = data["reference_tminus"]
        for c in data["concerts"]:
            xs = [p[0] for p in c["curve"]]
            ys = [p[1] for p in c["curve"]]
            if ref is not None:
                tag = f"{c['at_reference']:,} at T-{ref:g}"
            else:
                tag = f"{c['final']:,} final"
            if not c["ended"]:
                tag += " (live)"
            ax.plot(xs, ys, color=color_of.get(c["label"]), linewidth=2.4 if not c["ended"] else 1.6,
                    alpha=1.0 if not c["ended"] else 0.85, label=f"{c['label']}: {tag}")
            if not c["ended"] and xs:
                ax.plot([xs[-1]], [ys[-1]], "o", color=color_of.get(c["label"]))
        if ref is not None:
            ax.axvline(ref, color="0.4", linestyle="--", linewidth=1)
            ax.annotate(f"today: T-{ref:g}", (ref, 1), xycoords=("data", "axes fraction"),
                        xytext=(4, -12), textcoords="offset points", fontsize=8, color="0.3")
        ax.set_title(BUCKET_TITLES.get(b, b), fontsize=11, loc="left")
        ax.set_ylabel("Cumulative registrations")
        ax.grid(True, alpha=0.3)
        ax.legend(fontsize=8, loc="upper left")
        ax.set_xlim(days, 0)
        ax.set_ylim(bottom=0)
    axes[-1, 0].set_xlabel("Days before concert")
    as_of_text = to_local(max(resolve_as_of(e, as_of, data_dir) for c in first["concerts"] for e in c["event_ids"])).strftime("%b %d, %Y %I:%M %p %Z")
    height = fig.get_figheight()
    fig.suptitle("Ticket sales pace by days before concert", fontsize=13, x=0.01, y=1 - 0.08 / height, ha="left", va="top")
    fig.text(0.01, 1 - 0.38 / height, f"Active registrations (refunds/cancellations excluded). Data as of {as_of_text}. Multi-date runs are combined from their first date.",
             fontsize=8, color="0.35", ha="left", va="top")
    fig.subplots_adjust(left=0.08, right=0.985, bottom=0.6 / height, top=1 - 0.95 / height, hspace=0.25)
    if not filename:
        slug = "-vs-".join(c["label"].split(" (")[0].lower().replace(" ", "-").replace("'", "")[:24] for c in first["concerts"])
        filename = f"sales-pace-{slug}.png"
    fig.savefig(filename, dpi=150, metadata={"Software": None})
    plt.close(fig)
    return {"file": filename, "panels": panels}
`;

export function eventbriteKernelPrelude(): string {
  return [
    'import sys, types',
    `_eventbrite_kernel_source = ${JSON.stringify(EVENTBRITE_KERNELS_PY)}`,
    '_eventbrite_kernels = types.ModuleType("eventbrite_kernels")',
    'exec(_eventbrite_kernel_source, _eventbrite_kernels.__dict__)',
    'sys.modules["eventbrite_kernels"] = _eventbrite_kernels',
  ].join('\n');
}