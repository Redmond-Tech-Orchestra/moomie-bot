export const EVENTBRITE_KERNELS_PY = String.raw`
from __future__ import annotations

import json
import os
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from fractions import Fraction
from pathlib import Path


DATA_DIR = Path(os.environ["EVENTBRITE_DATA_DIR"])


def archive_root(data_dir=None):
    return Path(data_dir or DATA_DIR)


def event_dir(event_id, data_dir=None):
    return archive_root(data_dir) / "events" / str(event_id)


_JSON_CACHE = {}


def load_json(path, default=None):
    """Read JSON once per process (keyed by path and mtime); callers must not mutate results."""
    path = Path(path)
    try:
        key = (str(path), path.stat().st_mtime_ns)
    except FileNotFoundError:
        return default
    if key not in _JSON_CACHE:
        _JSON_CACHE[key] = json.loads(path.read_text(encoding="utf-8"))
    return _JSON_CACHE[key]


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


def now_utc():
    """Current time; EVENTBRITE_NOW (ISO timestamp) overrides it for deterministic tests."""
    override = os.environ.get("EVENTBRITE_NOW")
    return utc(override) if override else datetime.now(timezone.utc)


def resolve_as_of(event_id, as_of=None, data_dir=None):
    """Point in time for an analysis, never later than the archive snapshot."""
    snap = snapshot_time(event_id, data_dir)
    as_of_dt = utc(as_of) if as_of else (snap or now_utc())
    if snap and as_of_dt > snap:
        as_of_dt = snap
    return as_of_dt


def has_ended(event_id, as_of=None, data_dir=None):
    """Whether the date is over at as_of (default: now).

    Uses the clock, not the snapshot: a date's last snapshot can predate its end
    (ended events are not re-synced automatically), and it is still over.
    """
    end = event_end(event_id, data_dir)
    return bool(end and end <= (utc(as_of) if as_of else now_utc()))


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


def first_scan(row):
    scans = [utc(b.get("changed")) for b in row.get("barcodes") or [] if b.get("status") == "used" and b.get("changed")]
    return min(scans) if scans else None


def checked_in_by(row, as_of=None):
    """Whether the ticket had been scanned by as_of (checked_in is today's status, not history)."""
    if not row.get("checked_in"):
        return False
    if as_of is None:
        return True
    scan = first_scan(row)
    return bool(scan and scan <= utc(as_of))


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
        if checked_in_by(row, cutoff):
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
    ended = has_ended(event_id, as_of, data_dir)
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
    as_of_dt = utc(as_of) if as_of else now_utc()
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
            "ended": has_ended(eid, as_of, data_dir),
            "tminus_days": round(tminus_days(eid, as_of_dt, data_dir), 1) if event_start(eid, data_dir) else None,
            "sells": _sell_profile(set(b for b, v in buckets.items() if v["registrations"])),
            "registered": len(active),
            "checked_in": sum(1 for r in active if checked_in_by(r, as_of_dt)),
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
            ids = series_children(spec, data_dir)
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


def _date_units(groups, data_dir=None):
    """One unit per concert date. Multi-date runs are split so each date is measured from its own start."""
    units = []
    for c in groups:
        if len(c["event_ids"]) == 1:
            units.append(dict(c, series_key=c["key"], date_index=0, date=None))
            continue
        base = c["label"].split(" (")[0]
        for i, e in enumerate(c["event_ids"]):
            date = event_label(e, data_dir).rsplit(" ", 1)[0]
            units.append({"key": f"{c['key']}:{e}", "series_key": c["key"], "date_index": i, "date": date,
                          "label": f"{base} ({date})", "event_ids": [e], "start": event_start(e, data_dir)})
    return units


def _leads(c, as_of_dt, bucket, data_dir=None, class_ids=None):
    """Days between each active ticket's purchase and its own date's start (negative = door sale)."""
    out = []
    for row, rb, tc, start in _concert_rows(c, as_of_dt, data_dir):
        created = utc(row.get("created"))
        if created and start and _bucket_matches(bucket, rb) and (
            class_ids is None or (tc and str(tc["id"]) in class_ids)
        ):
            out.append((start - created).total_seconds() / 86400)
    return out


def _pace_units(units, bucket="all", days=60, as_of=None, data_dir=None, class_ids=None):
    result = []
    for c in units:
        as_of_dt = _concert_as_of(c, as_of, data_dir)
        leads = _leads(c, as_of_dt, bucket, data_dir, class_ids)
        ended = _concert_ended(c, as_of, data_dir)
        now_tminus = max(0.0, (c["start"] - as_of_dt).total_seconds() / 86400)
        curve = []
        for d in range(days, -1, -1):
            if d < now_tminus and not ended:
                break
            # Day 0 of an ended date includes door sales after the start, so it matches the final count.
            curve.append((d, len(leads) if d == 0 and ended else sum(1 for x in leads if x >= d)))
        if not ended:
            curve.append((round(now_tminus, 2), len(leads)))
        result.append({
            "label": c["label"],
            "event_ids": c["event_ids"],
            "date": c.get("date"),
            "date_index": c.get("date_index", 0),
            "ended": ended,
            "tminus_now": None if ended else round(now_tminus, 1),
            "current": len(leads),
            "final": len(leads) if ended else None,
            "curve": curve,
            "_leads": leads,
            "_now": None if ended else now_tminus,
        })
    live = [c["_now"] for c in result if not c["ended"]]
    # Compare at the latest t-minus every live date has already reached.
    ref = max(live) if live else None
    for c in result:
        if ref is not None:
            known = c["ended"] or c["_now"] <= ref + 1e-9
            c["at_reference"] = sum(1 for x in c["_leads"] if x >= ref) if known else None
            c["velocity_7d_at_reference"] = round(sum(1 for x in c["_leads"] if ref <= x < ref + 7) / 7, 1) if known else None
        del c["_leads"], c["_now"]
    return {"bucket": bucket, "days": days, "reference_tminus": round(ref, 1) if ref is not None else None,
            "live_dates": len(live), "concerts": result}


def sales_pace(concerts, bucket="all", days=60, as_of=None, data_dir=None):
    """Cumulative registrations by days before each concert date, on one shared axis.

    concerts: event ids or name fragments ('origins', 'shakespeare', ...). Each date of
    a multi-date run is its own line, measured from that date's start, labelled e.g.
    "All the World's a Song (Thu Jul 16)".
    bucket: 'all' (every active ticket), 'free', 'paid', 'paid_or_reserved', or an
    exact bucket. Live dates stop at their snapshot (or as_of).

    Returns {"reference_tminus", "concerts": [...]}, where each line has its curve
    [(days_before, cumulative)], current/final counts, and the count and trailing
    7-day velocity at reference_tminus (the latest t-minus every live date has
    reached), i.e. the same-point-in-time comparison.
    """
    return _pace_units(_date_units(_resolve_concerts(concerts, data_dir), data_dir), bucket, days, as_of, data_dir)


BUCKET_TITLES = {
    "all": "All active tickets",
    "free": "Free tickets (incl. free ADA)",
    "paid": "Paid tickets (incl. paid ADA and comps)",
    "paid_or_reserved": "Paid + reserved tickets",
    "reserved": "Reserved / holds",
    "donation": "Donation tickets",
}

BUCKET_ORDER = ("free", "ada_free", "paid", "ada_paid", "reserved", "donation")
DATE_LINESTYLES = ("-", "-.", ":")
BUCKET_COLORS = {
    "free": "#4c9f70", "ada_free": "#a3d4b5",
    "paid": "#3b6fb6", "ada_paid": "#9dbbe3",
    "reserved": "#8c8c8c", "donation": "#9467bd",
}


def concert_color(event_id, data_dir=None):
    """Stable color for a concert: by recency rank among all archived concerts."""
    import matplotlib.pyplot as plt
    keys = []
    for eid in sorted(event_ids(data_dir), key=lambda e: event_start(e, data_dir) or datetime.min.replace(tzinfo=timezone.utc), reverse=True):
        key = event(eid, data_dir).get("series_id") or eid
        if key not in keys:
            keys.append(key)
    key = event(event_id, data_dir).get("series_id") or str(event_id)
    i = keys.index(key) if key in keys else 0
    colors = plt.get_cmap("tab20").colors
    return colors[((i % 10) * 2 + (i // 10) % 2) % len(colors)]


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
    color_of = {c["label"]: concert_color(c["event_ids"][0], data_dir) for c in first["concerts"]}

    fig, axes = plt.subplots(len(buckets), 1, figsize=(10, 4.2 * len(buckets)), sharex=True, squeeze=False)
    for ax, b in zip(axes[:, 0], buckets):
        data = panels[b]
        ref = data["reference_tminus"]
        for c in data["concerts"]:
            if c.get("date") and not c["current"]:
                continue
            xs = [p[0] for p in c["curve"]]
            ys = [p[1] for p in c["curve"]]
            if ref is not None:
                tag = f"{c['at_reference']:,} at T-{ref:g}" if c.get("at_reference") is not None else f"T-{ref:g} not reached yet"
            else:
                tag = f"{c['final']:,} final"
            if not c["ended"]:
                tag += " (live)"
            ax.plot(xs, ys, color=color_of.get(c["label"]), linewidth=2.4 if not c["ended"] else 1.6,
                    linestyle=DATE_LINESTYLES[c.get("date_index", 0) % len(DATE_LINESTYLES)],
                    alpha=1.0 if not c["ended"] else 0.85, label=f"{c['label']}: {tag}")
            if not c["ended"] and xs:
                ax.plot([xs[-1]], [ys[-1]], "o", color=color_of.get(c["label"]))
        if ref is not None:
            ax.axvline(ref, color="0.4", linestyle="--", linewidth=1)
            note = f"today: T-{ref:g}" if data.get("live_dates", 1) == 1 else f"compared at T-{ref:g}"
            ax.annotate(note, (ref, 1), xycoords=("data", "axes fraction"),
                        xytext=(4, -12), textcoords="offset points", fontsize=8, color="0.3")
        ax.set_title(BUCKET_TITLES.get(b, b), fontsize=11, loc="left")
        ax.set_ylabel("Cumulative registrations")
        ax.grid(True, alpha=0.3)
        ax.legend(fontsize=8, loc="upper left")
        ax.set_xlim(days, 0)
        ax.set_ylim(bottom=0)
    axes[-1, 0].set_xlabel("Days before concert")
    as_of_text = to_local(max(resolve_as_of(e, as_of, data_dir) for c in first["concerts"] for e in c["event_ids"])).strftime("%b %d, %Y %I:%M %p %Z")
    if not filename:
        filename = f"sales-pace-{_join_slugs(c['label'] for c in first['concerts'])}.png"
    _finish_figure(fig, "Ticket sales pace by days before concert",
                   f"Active registrations (refunds/cancellations excluded). Data as of {as_of_text}. Each date of a multi-date run is its own line, measured from that date's start.",
                   filename)
    return {"file": filename, "panels": panels}


def _slug(label):
    import re
    base = label.split(" (")[0].lower().replace("'", "")
    return re.sub(r"[^a-z0-9]+", "-", base).strip("-")[:24].rstrip("-")


def _join_slugs(labels, limit=72):
    return "-vs-".join(_slug(x) for x in labels)[:limit].rstrip("-")


def _finish_figure(fig, title, subtitle, filename, left=0.08, wspace=None):
    import textwrap
    import matplotlib.pyplot as plt
    height = fig.get_figheight()
    lines = textwrap.wrap(subtitle, width=int(fig.get_figwidth() * 16)) or [""]
    fig.suptitle(title, fontsize=13, x=0.01, y=1 - 0.08 / height, ha="left", va="top")
    fig.text(0.01, 1 - 0.38 / height, "\n".join(lines), fontsize=8, color="0.35", ha="left", va="top")
    top = 1 - (0.95 + 0.14 * (len(lines) - 1)) / height
    fig.subplots_adjust(left=left, right=0.985, bottom=0.6 / height, top=top, hspace=0.25, wspace=wspace)
    fig.savefig(filename, dpi=150, metadata={"Software": None})
    plt.close(fig)
    return filename


# ─── Shared concert helpers ──────────────────────────────────────────────────

def concert(spec, data_dir=None):
    """Resolve one concert (all dates of a series). Raises if spec matches several concerts."""
    found = _resolve_concerts([spec], data_dir)
    if len(found) != 1:
        raise ValueError(f"{spec!r} matches {len(found)} concerts: " + "; ".join(c["label"] for c in found))
    return found[0]


def _concert_as_of(c, as_of=None, data_dir=None):
    # Newest snapshot across the dates: an earlier date's snapshot stops updating once
    # it ends, and must not freeze the later dates. Each date's rows still stop at its own snapshot.
    return max(resolve_as_of(e, as_of, data_dir) for e in c["event_ids"])


def _concert_ended(c, as_of=None, data_dir=None):
    """All dates over at as_of (default: now). Pass the caller's as_of, not a snapshot-clamped time."""
    return all(has_ended(e, as_of, data_dir) for e in c["event_ids"])


def _concert_rows(c, as_of_dt, data_dir=None):
    """(row, bucket, ticket_class, event_start) for active rows created up to as_of_dt."""
    out = []
    for e in c["event_ids"]:
        classes = ticket_classes(e, data_dir)
        start = event_start(e, data_dir)
        snap = snapshot_time(e, data_dir)
        limit = min(as_of_dt, snap) if snap else as_of_dt
        for row in active_attendees(e, data_dir):
            created = utc(row.get("created"))
            if created and created > limit:
                continue
            tc = classes.get(str(row.get("ticket_class_id")))
            out.append((row, ticket_bucket(row, tc), tc, start))
    return out


def _all_concerts(data_dir=None):
    return _resolve_concerts(event_ids(data_dir), data_dir) if event_ids(data_dir) else []


def default_comparables(spec, n=3, min_registrations=500, data_dir=None):
    """The n most recent ended concerts before this one with at least min_registrations."""
    target = concert(spec, data_dir)
    picks = []
    for c in sorted(_all_concerts(data_dir), key=lambda c: c["start"], reverse=True):
        if c["key"] == target["key"] or c["start"] >= target["start"]:
            continue
        as_of_dt = _concert_as_of(c, None, data_dir)
        if not _concert_ended(c, None, data_dir):
            continue
        if len(_concert_rows(c, as_of_dt, data_dir)) >= min_registrations:
            picks.append(c["event_ids"][0])
        if len(picks) == n:
            break
    return picks


def _offered_classes(event_id, data_dir=None):
    sold = {str(r.get("ticket_class_id")) for r in active_attendees(event_id, data_dir)}
    return {i: tc for i, tc in ticket_classes(event_id, data_dir).items() if not tc.get("hidden") or i in sold}


def _class_bucket(tc):
    return ticket_bucket({"ticket_class_name": tc.get("name")}, tc)


def _capacity_for_ids(event_ids, bucket, data_dir=None):
    return sum(int(tc.get("quantity_total") or 0)
               for e in event_ids for tc in _offered_classes(e, data_dir).values()
               if _bucket_matches(bucket, _class_bucket(tc))) or None


def bucket_capacity(spec, bucket, data_dir=None):
    """Seats offered in a bucket across all dates, ignoring hidden zero-sale placeholders."""
    return _capacity_for_ids(concert(spec, data_dir)["event_ids"], bucket, data_dir)


# ─── Projection ──────────────────────────────────────────────────────────────

def _class_price(tc):
    if tc.get("free"):
        return Decimal(0)
    major_value = (tc.get("cost") or {}).get("major_value")
    try:
        price = Decimal(str(major_value))
        return price if price.is_finite() else None
    except InvalidOperation:
        return None


def _class_signature(tc):
    name = " ".join((tc.get("name") or "").casefold().split())
    return name, _class_bucket(tc), _class_price(tc), (tc.get("cost") or {}).get("currency")


def _projection_groups(unit, buckets, by_ticket_class, data_dir):
    if not by_ticket_class:
        for b in buckets:
            yield b, b, _capacity_for_ids(unit["event_ids"], b, data_dir), None
        return
    for tc_id, tc in _offered_classes(unit["event_ids"][0], data_dir).items():
        b = _class_bucket(tc)
        if b != "donation" and any(_bucket_matches(bucket, b) for bucket in buckets):
            yield tc_id, b, int(tc.get("quantity_total") or 0) or None, tc


def _comparable_class_leads(comparable, tc, data_dir):
    signature = _class_signature(tc)
    if not signature[0] or signature[2] is None:
        return []
    leads = []
    for unit in _date_units([comparable], data_dir):
        candidates = [i for i, other in _offered_classes(unit["event_ids"][0], data_dir).items()
                      if _class_signature(other) == signature]
        # IDs are local to an event. Never pool indistinguishable classes on a comparable date.
        if len(candidates) > 1:
            return None
        if candidates:
            leads.extend(_leads(unit, _concert_as_of(unit, None, data_dir), "all", data_dir, candidates))
    return leads


def sales_projection(spec, comparables=None, buckets=None, as_of=None, data_dir=None, *, by_ticket_class=False):
    """Project final sales with the ramp-percentage method, per date and bucket.

    For each comparable (default: 3 most recent ended concerts with 500+ tickets),
    take its count at today's t-minus as a share of its count on each later day
    (ending at its final). Scale today's count by those ratios. The band is the
    min..max across comparables, the middle is the median, and everything is
    capped at the bucket's capacity (non-placeholder classes).

    Every ticket is measured from its own date's start, for the target and the
    comparables. A multi-date run is projected per date, keyed like
    "Thu Jul 16 free", skipping buckets a date doesn't sell; a single date keeps
    plain bucket keys ("free", "paid"). In ticket-class mode, entries use class
    IDs per date, and historical classes must match name, bucket, price and currency.
    """
    import statistics
    if buckets is None:
        buckets = ("all",) if by_ticket_class else ("free", "paid")
    c = concert(spec, data_dir)
    as_of_dt = _concert_as_of(c, as_of, data_dir)
    if _concert_ended(c, as_of, data_dir):
        return {"label": c["label"], "ended": True, "buckets": {}}
    comps = {x["key"]: x for x in (
        concert(specifier, data_dir) for specifier in (
            comparables or default_comparables(c["event_ids"][0], data_dir=data_dir)
        )
    )}
    comps = [x for x in comps.values() if x["key"] != c["key"] and _concert_ended(x, as_of, data_dir)]
    units = [u for u in _date_units([c], data_dir) if not _concert_ended(u, as_of, data_dir)]
    multi = len(c["event_ids"]) > 1
    unit_as_of = {u["key"]: _concert_as_of(u, as_of, data_dir) for u in units}
    tminus_of = {u["key"]: max(0.0, (u["start"] - unit_as_of[u["key"]]).total_seconds() / 86400) for u in units}
    out = {"label": c["label"], "ended": False, "as_of": as_of_dt.isoformat(),
           "tminus": round(min(tminus_of.values()), 1),
           "comparables": [x["label"] for x in comps], "buckets": {}}
    comp_leads = {}
    for u in units:
        tminus = tminus_of[u["key"]]
        future_days = [d for d in range(int(tminus), -1, -1) if d < tminus] or [0]
        for key, b, capacity, tc in _projection_groups(u, buckets, by_ticket_class, data_dir):
            current = len(_leads(u, unit_as_of[u["key"]], b, data_dir, [key] if tc is not None else None))
            if tc is None and multi and not current and not capacity:
                continue
            per_comp, curves = [], []
            for x in comps:
                selector = _class_signature(tc) if tc is not None else b
                if (x["key"], selector) not in comp_leads:
                    comp_leads[(x["key"], selector)] = (
                        _comparable_class_leads(x, tc, data_dir) if tc is not None
                        else _leads(x, _concert_as_of(x, None, data_dir), b, data_dir)
                    )
                leads = comp_leads[(x["key"], selector)]
                if tc is not None and not leads:
                    reason = "ambiguous matching ticket classes" if leads is None else "no sales for a matching ticket class"
                    per_comp.append({"label": x["label"], "pct_at_tminus": None, "projected_final": None, "skipped": reason})
                    continue
                at_t = sum(1 for v in leads if v >= tminus)
                final = len(leads)
                if not at_t or not final:
                    per_comp.append({"label": x["label"], "pct_at_tminus": None, "projected_final": None, "skipped": "no sales at this t-minus"})
                    continue
                # Day 0 uses the final count so door sales after the start are included.
                curves.append([current * (final if d == 0 else sum(1 for v in leads if v >= d)) / at_t for d in future_days])
                per_comp.append({"label": x["label"], "pct_at_tminus": round(at_t / final * 100, 1), "projected_final": round(current * final / at_t)})
            entry = {"bucket": b, "date": u.get("date"), "event_ids": u["event_ids"], "tminus": round(tminus, 1),
                     "current": current, "capacity": capacity, "by_comparable": per_comp}
            if tc is not None:
                price = _class_price(tc)
                entry.update(ticket_class_id=key, ticket_class_name=tc.get("name") or key,
                             price=float(price) if price is not None else None,
                             currency=(tc.get("cost") or {}).get("currency"))
            if curves:
                cap = (lambda v: min(v, capacity)) if capacity else (lambda v: v)
                points = []
                for i, d in enumerate(future_days):
                    vals = [cv[i] for cv in curves]
                    points.append((d, round(cap(min(vals))), round(cap(statistics.median(vals))), round(cap(max(vals)))))
                entry.update({
                    "low": points[-1][1], "mid": points[-1][2], "high": points[-1][3],
                    "uncapped_mid": round(statistics.median(cv[-1] for cv in curves)),
                    "curve": [(round(tminus, 2), current, current, current)] + points,
                    "sells_out_by": next((p[0] for p in points if capacity and p[2] >= capacity), None),
                })
            out["buckets"][f"{u['date']} {key}" if multi else key] = entry
    return out


def chart_sales_projection(spec, comparables=None, buckets=None, days=60, as_of=None, filename=None, data_dir=None, *, by_ticket_class=False):
    """Standard projection chart: actual so far, median projection, min..max band, capacity line.

    One panel per projected (date, bucket); multi-date runs get a panel per date.
    """
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    if isinstance(buckets, str):
        buckets = (buckets,)
    proj = sales_projection(spec, comparables, buckets, as_of, data_dir, by_ticket_class=by_ticket_class)
    if not proj["buckets"]:
        raise ValueError("No active sales projection to chart.")
    c = concert(spec, data_dir)
    color = concert_color(c["event_ids"][0], data_dir)
    panels = list(proj["buckets"].values())
    units = {u["event_ids"][0]: u for u in _date_units([c], data_dir)}
    fig, axes = plt.subplots(len(panels), 1, figsize=(10, 4.2 * len(panels)), sharex=True, squeeze=False)
    for ax, e in zip(axes[:, 0], panels):
        b = e["bucket"]
        unit = units[e["event_ids"][0]]
        tc_id = e.get("ticket_class_id")
        actual = _pace_units([unit], b, days, as_of, data_dir, [tc_id] if tc_id else None)["concerts"][0]["curve"]
        ax.plot([p[0] for p in actual], [p[1] for p in actual], color=color, linewidth=2.4, label=f"Actual: {e.get('current', 0):,} today")
        if e.get("curve"):
            xs = [p[0] for p in e["curve"]]
            ax.fill_between(xs, [p[1] for p in e["curve"]], [p[3] for p in e["curve"]], color=color, alpha=0.18, linewidth=0,
                            label=f"Range across comparables: {e['low']:,} to {e['high']:,}")
            ax.plot(xs, [p[2] for p in e["curve"]], color=color, linestyle="--", linewidth=1.8, label=f"Projected final (median): {e['mid']:,}")
        if e.get("capacity"):
            ax.axhline(e["capacity"], color="0.3", linestyle=":", linewidth=1.2, label=f"Capacity: {e['capacity']:,}")
        if e.get("tminus") is not None:
            ax.axvline(e["tminus"], color="0.4", linestyle="--", linewidth=1)
        title = BUCKET_TITLES.get(b, b)
        if tc_id:
            price = f"{e['price']:g} {e['currency'] or ''}".strip() if e["price"] is not None else "price unknown"
            title = f"{e['ticket_class_name']} ({price}, ID {tc_id})"
        ax.set_title(f"{e['date']}: {title}" if e.get("date") else title, fontsize=11, loc="left")
        ax.set_ylabel("Cumulative registrations")
        ax.grid(True, alpha=0.3)
        ax.legend(fontsize=8, loc="upper left")
        ax.set_xlim(days, 0)
        ax.set_ylim(bottom=0)
    axes[-1, 0].set_xlabel("Days before concert")
    when = to_local(_concert_as_of(c, as_of, data_dir)).strftime("%b %d, %Y %I:%M %p %Z")
    sub = (f"Ramp-percentage method vs {', '.join(proj.get('comparables') or []) or 'no comparables'}. "
           f"Band = min..max across comparables, capped at capacity. Data as of {when}.")
    filename = filename or f"sales-projection-{_slug(c['label'])}.png"
    _finish_figure(fig, f"Projected ticket sales: {c['label']}", sub, filename)
    return {"file": filename, "projection": proj}


# ─── Daily sales ─────────────────────────────────────────────────────────────

def daily_sales(spec, days=30, as_of=None, data_dir=None):
    """Registrations per local day by bucket, for the days leading up to as_of (or the concert)."""
    return _daily_sales(concert(spec, data_dir), days, as_of, data_dir)


def _daily_sales(c, days, as_of, data_dir):
    as_of_dt = _concert_as_of(c, as_of, data_dir)
    end_day = to_local(min(as_of_dt, max(event_start(e, data_dir) for e in c["event_ids"])), c["event_ids"][0], data_dir).date()
    first_day = end_day - timedelta(days=days - 1)
    table = {first_day + timedelta(days=i): Counter() for i in range(days)}
    for row, bucket, _, _ in _concert_rows(c, as_of_dt, data_dir):
        created = to_local(row.get("created"), c["event_ids"][0], data_dir)
        if created and created.date() in table:
            table[created.date()][bucket] += 1
    present = [b for b in BUCKET_ORDER if any(t.get(b) for t in table.values())]
    return {
        "label": c["label"],
        "buckets": present,
        "days": [{"date": d.isoformat(), "total": sum(t.values()), **{b: t.get(b, 0) for b in present}} for d, t in sorted(table.items())],
    }


def chart_daily_sales(spec, days=30, as_of=None, filename=None, data_dir=None):
    """Standard daily sales chart: stacked bars per local day, fixed bucket colors."""
    return _chart_daily_sales(concert(spec, data_dir), days, as_of, filename, data_dir)


def _chart_daily_sales(c, days, as_of, filename, data_dir):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    data = _daily_sales(c, days, as_of, data_dir)
    fig, ax = plt.subplots(1, 1, figsize=(10, 4.2))
    xs = list(range(len(data["days"])))
    bottom = [0] * len(xs)
    for b in data["buckets"]:
        vals = [d[b] for d in data["days"]]
        ax.bar(xs, vals, bottom=bottom, color=BUCKET_COLORS.get(b), label=f"{b} ({sum(vals):,})", width=0.8)
        bottom = [x + y for x, y in zip(bottom, vals)]
    step = max(1, len(xs) // 10)
    ax.set_xticks(xs[::step])
    ax.set_xticklabels([datetime.fromisoformat(d["date"]).strftime("%a %b %d") for d in data["days"]][::step], fontsize=8)
    ax.set_ylabel("Registrations per day")
    ax.grid(True, axis="y", alpha=0.3)
    ax.legend(fontsize=8, loc="upper left")
    when = to_local(_concert_as_of(c, as_of, data_dir)).strftime("%b %d, %Y %I:%M %p %Z")
    filename = filename or f"daily-sales-{_slug(c['label'])}.png"
    _finish_figure(fig, f"Daily ticket sales: {c['label']}",
                   f"Active registrations by Pacific-time day, last {days} days. Data as of {when}.", filename)
    return {"file": filename, "daily": data}


def sales_card(ids, label, final, data_dir=None):
    """Rolling registration counts and the same projection and daily chart as sales_report."""
    c = {"label": label, "event_ids": ids}
    as_of = _concert_as_of(c, None, data_dir)
    pace_end = min(as_of, max(utc(event(e, data_dir)["end"]["utc"]) for e in ids)) if final else as_of
    created = [dt for row, _, _, _ in _concert_rows(c, as_of, data_dir)
               if (dt := utc(row.get("created"))) and dt <= pace_end]
    last_day = sum(dt > pace_end - timedelta(days=1) for dt in created)
    last_week = sum(dt > pace_end - timedelta(days=7) for dt in created)
    prior_week = sum(pace_end - timedelta(days=8) < dt <= pace_end - timedelta(days=1) for dt in created)

    projections = []
    if not final:
        for eid in dict((series_id_for(e, data_dir), e) for e in ids).values():
            comps = default_comparables(eid, data_dir=data_dir)
            for entry in sales_projection(eid, comps, data_dir=data_dir)["buckets"].values():
                if entry["event_ids"][0] in ids and entry.get("mid") is not None:
                    projections.append({k: entry[k] for k in ("event_ids", "bucket", "mid", "low", "high")})
    gross = {
        e: round(sum(b["gross"] for b in ticket_bucket_summary(e, cutoff=resolve_as_of(e, None, data_dir), data_dir=data_dir).values()), 2)
        for e in ids
    }
    _chart_daily_sales(c, 30, None, "sales-pace.png", data_dir)
    return {"last_day": last_day, "last_week": last_week, "prior_week": prior_week,
            "gross": gross, "projections": projections, "as_of": as_of.isoformat()}


# ─── Sources / affiliates ────────────────────────────────────────────────────

def source_breakdown(spec, top=10, window_days=7, as_of=None, data_dir=None):
    """Registrations by affiliate code (ticket 'aff' tag), by bucket, plus recent vs prior window."""
    c = concert(spec, data_dir)
    as_of_dt = _concert_as_of(c, as_of, data_dir)
    recent_start = as_of_dt - timedelta(days=window_days)
    prior_start = recent_start - timedelta(days=window_days)
    stats = defaultdict(lambda: {"total": 0, "recent": 0, "prior": 0, "by_bucket": Counter()})
    for row, bucket, _, _ in _concert_rows(c, as_of_dt, data_dir):
        code = (row.get("affiliate") or "(none)").strip() or "(none)"
        s = stats[code]
        s["total"] += 1
        s["by_bucket"][bucket] += 1
        created = utc(row.get("created"))
        if created and created > recent_start:
            s["recent"] += 1
        elif created and created > prior_start:
            s["prior"] += 1
    ranked = sorted(stats.items(), key=lambda kv: (-kv[1]["total"], kv[0]))
    head, tail = ranked[:top], ranked[top:]
    rows = [{"source": k, "total": v["total"], "recent": v["recent"], "prior": v["prior"], "by_bucket": dict(v["by_bucket"])} for k, v in head]
    if tail:
        other = {"source": f"other ({len(tail)} codes)", "total": 0, "recent": 0, "prior": 0, "by_bucket": Counter()}
        for _, v in tail:
            for k in ("total", "recent", "prior"):
                other[k] += v[k]
            other["by_bucket"].update(v["by_bucket"])
        other["by_bucket"] = dict(other["by_bucket"])
        rows.append(other)
    categories = Counter()
    for e in c["event_ids"]:
        for cat in ((traffic_conversion(e, data_dir).get("event_report") or {}).get("totals") or {}).get("by_affiliate_category") or []:
            categories[cat.get("affiliate_category") or "(unknown)"] += int(cat.get("attendee_quantity") or 0)
    return {"label": c["label"], "window_days": window_days, "sources": rows, "categories": dict(categories.most_common())}


def chart_sources(spec, top=10, window_days=7, as_of=None, filename=None, data_dir=None):
    """Standard source chart: totals by affiliate code (stacked by bucket) and recent vs prior window."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    data = source_breakdown(spec, top, window_days, as_of, data_dir)
    c = concert(spec, data_dir)
    rows = list(reversed(data["sources"]))
    labels = [r["source"] for r in rows]
    ys = list(range(len(rows)))
    fig, (left, right) = plt.subplots(1, 2, figsize=(12, 0.42 * len(rows) + 2.4), sharey=True)
    lefts = [0] * len(rows)
    for b in BUCKET_ORDER:
        vals = [r["by_bucket"].get(b, 0) for r in rows]
        if any(vals):
            left.barh(ys, vals, left=lefts, color=BUCKET_COLORS[b], label=b, height=0.7)
            lefts = [x + y for x, y in zip(lefts, vals)]
    for y, r in zip(ys, rows):
        left.text(r["total"], y, f" {r['total']:,}", va="center", fontsize=8)
    left.set_yticks(ys)
    left.set_yticklabels(labels, fontsize=8)
    left.set_title("All registrations by source", fontsize=11, loc="left")
    left.legend(fontsize=8, loc="lower right")
    left.grid(True, axis="x", alpha=0.3)
    right.barh([y + 0.2 for y in ys], [r["recent"] for r in rows], height=0.4, color="#3b6fb6", label=f"Last {window_days} days")
    right.barh([y - 0.2 for y in ys], [r["prior"] for r in rows], height=0.4, color="#b0b0b0", label=f"Previous {window_days} days")
    right.set_title(f"Last {window_days} days vs previous {window_days}", fontsize=11, loc="left")
    right.legend(fontsize=8, loc="lower right")
    right.grid(True, axis="x", alpha=0.3)
    when = to_local(_concert_as_of(c, as_of, data_dir)).strftime("%b %d, %Y %I:%M %p %Z")
    filename = filename or f"sources-{_slug(c['label'])}.png"
    _finish_figure(fig, f"Ticket sources: {c['label']}",
                   f"Active registrations by Eventbrite affiliate code ('aff' link tag; '(none)' = untagged). Top {top}. Data as of {when}.",
                   filename, left=0.2, wspace=0.08)
    return {"file": filename, "sources": data}


# ─── Check-in timing ─────────────────────────────────────────────────────────

CHECKIN_EARLY_MIN = -15
CHECKIN_LATE_MIN = 5


ATTENDANCE_BUCKETS = {
    "ga": ("free",),
    "premium": ("paid",),
    "free": ("free", "ada_free"),
    "paid": ("paid", "ada_paid"),
    "ada_free": ("ada_free",),
    "ada_paid": ("ada_paid",),
}


def _attendance_counts(checkins, registered):
    no_shows = registered - checkins
    return {"checked_in": checkins, "registered": registered, "no_shows": no_shows,
            "checkin_pct": round(100 * checkins / registered, 2) if registered else None,
            "no_show_pct": round(100 * no_shows / registered, 2) if registered else None}


def attendance_rates(concerts=None, data_dir=None):
    """Pool registered tickets from frozen, ended dates, excluding non-seat donations and holds."""
    groups = _resolve_concerts(concerts, data_dir) if concerts else _all_concerts(data_dir)
    totals, scans = Counter(), Counter()
    dates, excluded = [], []
    for unit in _date_units(groups, data_dir):
        e = unit["event_ids"][0]
        info = {"event_id": e, "label": unit["label"], "date": event_label(e, data_dir)}
        if (not has_ended(e, data_dir=data_dir) or not meta(e, data_dir).get("frozen")
                or event(e, data_dir).get("status") in ("canceled", "draft")):
            if concerts:
                excluded.append(info)
            continue
        summary = ticket_bucket_summary(e, data_dir=data_dir)
        counts = {}
        for tier, buckets in ATTENDANCE_BUCKETS.items():
            registered = sum(summary.get(b, {}).get("registrations", 0) for b in buckets)
            checked_in = sum(summary.get(b, {}).get("checked_in", 0) for b in buckets)
            if registered:
                totals[tier] += registered
                scans[tier] += checked_in
                counts[tier] = _attendance_counts(checked_in, registered)
        if counts:
            dates.append(dict(info, tiers=counts))
    return {
        "tiers": {tier: _attendance_counts(scans[tier], totals[tier]) for tier in ATTENDANCE_BUCKETS},
        "dates": dates, "excluded_unsettled_or_cancelled": excluded,
        "method": "Pooled Eventbrite door scans / active registrations from frozen, ended concert dates. "
                  "Refunds, cancellations, donations, and reserved holds are excluded. "
                  "GA and premium are non-ADA free and paid classes respectively; free and paid include ADA, "
                  "and zero-price comps on paid classes stay paid. An unscanned ticket counts as a no-show.",
    }


def oversell_recommendation(seat_capacity, target_fill_pct, tier="ga", concerts=None, data_dir=None):
    """Return a total registration target based on expected check-ins, not a guarantee of turnout."""
    if type(seat_capacity) is not int or seat_capacity < 1:
        raise ValueError("Seat capacity must be a positive whole number.")
    if type(target_fill_pct) not in (int, float) or not 0 < target_fill_pct <= 100:
        raise ValueError("Target fill must be a percentage greater than 0 and at most 100.")
    if tier not in ATTENDANCE_BUCKETS:
        raise ValueError("Choose a supported attendance tier.")
    from math import ceil

    history = attendance_rates(concerts, data_dir)
    counts = history["tiers"][tier]
    target_seats = ceil(seat_capacity * Fraction(str(target_fill_pct)) / 100)
    result = {
        "seat_capacity": seat_capacity, "target_fill_pct": target_fill_pct, "target_seats": target_seats,
        "tier": tier, "historical_attendance": counts,
        "dates": [dict(event_id=d["event_id"], label=d["label"], date=d["date"], **d["tiers"][tier])
                  for d in history["dates"] if tier in d["tiers"]],
        "excluded_unsettled_or_cancelled": history["excluded_unsettled_or_cancelled"],
        "method": history["method"],
        "assumption": "Future check-in rate equals the pooled historical rate. "
                      "This is an expected turnout, not a guarantee or authorization to exceed venue limits.",
        "tickets_to_sell": None,
    }
    if not counts["checked_in"]:
        result["unavailable"] = ("No historical registrations for this tier." if not counts["registered"]
                                 else "Historical check-in rate is 0%; no finite ticket target.")
        return result
    rate = Fraction(counts["checked_in"], counts["registered"])
    tickets = ceil(target_seats / rate)
    result.update(tickets_to_sell=tickets, tickets_above_seat_capacity=max(0, tickets - seat_capacity),
                  expected_checkins=round(float(tickets * rate), 2))
    return result


def checkin_timing(concerts, data_dir=None):
    """Door-scan timing relative to each date's start, per concert.

    Buckets: early = more than 15 min before start, on time = 15 min before to 5 min
    after, late = more than 5 min after. p25..p100 = minutes when that share had checked in.
    """
    out = []
    for c in _resolve_concerts(concerts, data_dir):
        minutes = []
        for e in c["event_ids"]:
            start = event_start(e, data_dir)
            for row in active_attendees(e, data_dir):
                scan = first_scan(row) if row.get("checked_in") else None
                if scan and start:
                    minutes.append((scan - start).total_seconds() / 60)
        minutes.sort()
        n = len(minutes)
        pct = lambda q: round(minutes[min(n - 1, max(0, int(round(q * n)) - 1))], 1) if n else None
        out.append({
            "label": c["label"],
            "checked_in": n,
            "early": sum(1 for m in minutes if m < CHECKIN_EARLY_MIN),
            "on_time": sum(1 for m in minutes if CHECKIN_EARLY_MIN <= m <= CHECKIN_LATE_MIN),
            "late": sum(1 for m in minutes if m > CHECKIN_LATE_MIN),
            "p25": pct(0.25), "p50": pct(0.5), "p75": pct(0.75), "p100": pct(1.0),
            "_minutes": minutes,
            "_key": c["event_ids"][0],
        })
    return out


def chart_checkin_timing(concerts, window=(-120, 90), filename=None, data_dir=None):
    """Standard check-in chart: cumulative % checked in vs minutes from start, one line per concert."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    data = checkin_timing(concerts, data_dir)
    fig, ax = plt.subplots(1, 1, figsize=(10, 4.6))
    for c in data:
        m = c.pop("_minutes")
        key = c.pop("_key")
        if not m:
            continue
        xs = [x for x in m if window[0] <= x <= window[1]]
        before = sum(1 for x in m if x < window[0])
        ys = [(before + i + 1) / len(m) * 100 for i in range(len(xs))]
        ax.step(xs, ys, where="post", color=concert_color(key, data_dir), linewidth=2,
                label=f"{c['label']}: {c['checked_in']:,} scans, median {c['p50']:+.0f} min, late {c['late'] / c['checked_in']:.0%}")
    ax.axvline(0, color="0.3", linestyle="--", linewidth=1)
    ax.axvspan(CHECKIN_EARLY_MIN, CHECKIN_LATE_MIN, color="0.85", alpha=0.5, linewidth=0)
    ax.set_xlim(*window)
    ax.set_ylim(0, 100)
    ax.set_xlabel("Minutes relative to concert start (first scan per ticket)")
    ax.set_ylabel("% of check-ins")
    ax.grid(True, alpha=0.3)
    ax.legend(fontsize=8, loc="upper left")
    filename = filename or f"checkin-timing-{_join_slugs(c['label'] for c in data)}.png"
    _finish_figure(fig, "Check-in timing",
                   f"Cumulative share of checked-in tickets. Shaded = on time ({-CHECKIN_EARLY_MIN} min before to {CHECKIN_LATE_MIN} min after start).", filename)
    return {"file": filename, "timing": data}


# ─── Repeat customers ────────────────────────────────────────────────────────

def _person_key(row):
    profile = row.get("profile") or {}
    email = (profile.get("email") or "").strip().lower()
    if email:
        return email
    name = (profile.get("name") or "").strip().lower()
    return f"name:{name}" if name else None


def repeat_customers(concerts=None, checked_in_only=True, data_dir=None):
    """How many people came to 1, 2, 3... concerts (dates of a series count once).

    People are matched by email (falling back to name). checked_in_only counts door
    scans; otherwise any active ticket counts. Returns counts only, no PII.
    """
    groups = _resolve_concerts(concerts, data_dir) if concerts else _all_concerts(data_dir)
    seen = defaultdict(set)
    for c in groups:
        for e in c["event_ids"]:
            for row in active_attendees(e, data_dir):
                if checked_in_only and not row.get("checked_in"):
                    continue
                key = _person_key(row)
                if key:
                    seen[key].add(c["key"])
    dist = Counter(len(v) for v in seen.values())
    people = len(seen)
    return {
        "concerts": len(groups),
        "checked_in_only": checked_in_only,
        "people": people,
        "repeat_people": people - dist.get(1, 0),
        "distribution": {k: dist[k] for k in sorted(dist)},
    }


def chart_repeat_customers(concerts=None, filename=None, data_dir=None):
    """Standard repeat-customer chart: people by number of concerts, checked in vs ticket holders."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    came = repeat_customers(concerts, True, data_dir)
    held = repeat_customers(concerts, False, data_dir)
    ks = sorted(set(came["distribution"]) | set(held["distribution"]))
    fig, ax = plt.subplots(1, 1, figsize=(10, 4.2))
    for off, data, color, name in ((-0.2, came, "#3b6fb6", "Checked in"), (0.2, held, "#b0b0b0", "Had a ticket")):
        vals = [data["distribution"].get(k, 0) for k in ks]
        bars = ax.bar([k + off for k in ks], vals, width=0.4, color=color,
                      label=f"{name}: {data['people']:,} people, {data['repeat_people']:,} repeat ({data['repeat_people'] / max(1, data['people']):.0%})")
        for bar, v in zip(bars, vals):
            ax.text(bar.get_x() + bar.get_width() / 2, v, f"{v:,}", ha="center", va="bottom", fontsize=7)
    ax.set_xticks(ks)
    ax.set_xlabel("Number of concerts")
    ax.set_ylabel("People")
    ax.set_yscale("log")
    ax.grid(True, axis="y", alpha=0.3)
    ax.legend(fontsize=8, loc="upper right")
    filename = filename or "repeat-customers.png"
    _finish_figure(fig, "Repeat audience",
                   f"People matched by email across {came['concerts']} concerts (multi-date runs count once). Log scale.", filename)
    return {"file": filename, "checked_in": came, "ticket_holders": held}


# ─── Fixed report ────────────────────────────────────────────────────────────

def default_report_concert(data_dir=None):
    """Soonest concert that hasn't ended yet, else the most recent one."""
    groups = _all_concerts(data_dir)
    live = [c for c in groups if not _concert_ended(c, None, data_dir)]
    if live:
        return sorted(live, key=lambda c: c["start"])[0]["event_ids"][0]
    return sorted(groups, key=lambda c: c["start"])[-1]["event_ids"][0]


def sales_report(spec=None, as_of=None, data_dir=None):
    """Fixed sales report: the same charts and summary every time, no free-form choices.

    Live concert: pace vs comparables, projection, daily sales, sources.
    Ended concert: pace vs comparables, daily sales, sources, check-in timing.
    Returns {"label", "files", "summary"} where summary is ready-to-post Markdown.
    """
    eid = concert(spec, data_dir)["event_ids"][0] if spec else default_report_concert(data_dir)
    c = concert(eid, data_dir)
    as_of_dt = _concert_as_of(c, as_of, data_dir)
    ended = _concert_ended(c, as_of, data_dir)
    comps = default_comparables(eid, data_dir=data_dir)
    comp_labels = [concert(x, data_dir)["label"] for x in comps]
    files = []
    pace = chart_sales_pace([eid] + comps, ("all", "paid"), as_of=as_of, data_dir=data_dir)
    files.append(pace["file"])
    proj = None
    if not ended:
        proj = chart_sales_projection(eid, comps, ("free", "paid"), as_of=as_of, data_dir=data_dir)
        files.append(proj["file"])
    files.append(chart_daily_sales(eid, 30, as_of, data_dir=data_dir)["file"])
    src = chart_sources(eid, 10, 7, as_of, data_dir=data_dir)
    files.append(src["file"])
    if ended:
        files.append(chart_checkin_timing([eid] + comps, data_dir=data_dir)["file"])

    ov = series_overview(eid, as_of=as_of, data_dir=data_dir)
    when = to_local(as_of_dt, eid, data_dir).strftime("%a %b %d, %I:%M %p %Z")
    lines = [f"**Sales report: {c['label']}** (data as of {when})"]
    for d in ov["dates"]:
        lines.append(f"- {d['label']}: {d['registered']:,} registered ({d['sells']}), {d['checked_in']:,} checked in")
    all_panel = pace["panels"]["all"]
    ref = all_panel["reference_tminus"]
    mine = [x for x in all_panel["concerts"] if x["event_ids"][0] in c["event_ids"]]
    others = [x for x in all_panel["concerts"] if x["event_ids"][0] not in c["event_ids"]]
    show = lambda x, k, suffix="": "n/a" if x.get(k) is None else f"{x[k]:,}{suffix}"
    if ref is not None:
        lines.append(f"- Same point (T-{ref:g} days before each date): " + ", ".join(f"{x['label']} {show(x, 'at_reference')}" for x in mine + others))
        lines.append("- Last 7 days before that point: " + ", ".join(f"{x['label']} {show(x, 'velocity_7d_at_reference', '/day')}" for x in mine + others))
    elif others or len(mine) > 1:
        lines.append("- Final registrations: " + ", ".join(f"{x['label']} {show(x, 'final')}" for x in mine + others))
    if proj:
        for b, e in proj["projection"]["buckets"].items():
            if e.get("mid") is not None:
                cap = f", capacity {e['capacity']:,}" if e.get("capacity") else ""
                sell = f", sells out ~T-{e['sells_out_by']}" if e.get("sells_out_by") is not None else ""
                lines.append(f"- Projected final {b}: {e['mid']:,} (range {e['low']:,} to {e['high']:,}{cap}{sell})")
    top = [r for r in sorted(src["sources"]["sources"], key=lambda r: -r["recent"]) if r["recent"] and not r["source"].startswith("other (")][:3]
    if top:
        lines.append("- Top sources last 7 days: " + ", ".join(f"{r['source']} {r['recent']:,}" for r in top))
    if comp_labels:
        lines.append(f"Compared with: {', '.join(comp_labels)}.")
    return {"label": c["label"], "files": files, "summary": "\n".join(lines)}
`;

export const EVENTBRITE_CALCULATION_PY = `
import json, os
from eventbrite_kernels import (
    attendance_rates, oversell_recommendation, sales_pace, sales_projection,
    chart_sales_pace, chart_sales_projection,
)

args = json.loads(os.environ["EVENTBRITE_CALCULATION"])
calculation = args["calculation"]
try:
    if calculation == "projection":
        calculate = chart_sales_projection if args.get("chart") else sales_projection
        result = calculate(args["concert"], comparables=args.get("comparables"),
                           by_ticket_class=args.get("by_ticket_class", False))
    elif calculation == "sales_pace":
        bucket, days = args.get("bucket", "all"), args.get("days", 60)
        if args.get("chart"):
            result = chart_sales_pace(args["concerts"], buckets=(bucket,), days=days)
        else:
            result = sales_pace(args["concerts"], bucket, days)
    elif calculation == "attendance_rates":
        result = attendance_rates(args.get("concerts"))
    elif calculation == "oversell":
        result = oversell_recommendation(args["seat_capacity"], args["target_fill_pct"], args["tier"], args.get("concerts"))
    else:
        raise ValueError("Unknown Eventbrite calculation.")
except ValueError as err:
    result = {"error": str(err)}
print(json.dumps(result, allow_nan=False))
`.trim();

export function eventbriteKernelPrelude(): string {
  return [
    'import sys, types',
    `_eventbrite_kernel_source = ${JSON.stringify(EVENTBRITE_KERNELS_PY)}`,
    '_eventbrite_kernels = types.ModuleType("eventbrite_kernels")',
    'exec(_eventbrite_kernel_source, _eventbrite_kernels.__dict__)',
    'sys.modules["eventbrite_kernels"] = _eventbrite_kernels',
  ].join('\n');
}