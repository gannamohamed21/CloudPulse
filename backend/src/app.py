import base64
import json
import logging
import os
import time
import urllib.parse
from decimal import Decimal

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from monitor import UnsafeURLError, check_url, validate_public_url
from storage import (
    claim_check,
    close_incident,
    delete_site,
    finish_check,
    get_open_incident,
    get_site,
    list_all_sites,
    list_history,
    list_incidents,
    list_sites,
    new_id,
    open_incident,
    now_iso,
    put_check,
    put_site,
    table_for,
    update_site,
)

table = None
sns = None
MAX_SITES = 20
CHECK_COOLDOWN = 60
CHECK_WINDOW = 360
logger = logging.getLogger(__name__)
logger.setLevel(logging.INFO)


def get_table():
    global table
    if table is None:
        table = table_for()
    return table


def get_sns():
    global sns
    if sns is None:
        sns = boto3.client(
            "sns", config=Config(connect_timeout=2, read_timeout=3,
                                 retries={"mode": "standard", "total_max_attempts": 2})
        )
    return sns


def encode_number(value):
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    raise TypeError(f"Cannot serialize {type(value).__name__}")


def response(status: int, body: dict):
    return {
        "statusCode": status,
        "headers": {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": os.environ.get("FRONTEND_ORIGIN", "http://localhost:8080"),
            "Access-Control-Allow-Headers": "Content-Type,Authorization",
            "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
        "body": "" if status == 204 else json.dumps(body, default=encode_number),
    }


def parse_body(event):
    body = event.get("body")
    if not isinstance(body, str) or not body or len(body) > 16384:
        raise ValueError("A JSON object is required")
    if event.get("isBase64Encoded"):
        body = base64.b64decode(body, validate=True).decode("utf-8")
    try:
        data = json.loads(body)
    except RecursionError as exc:
        raise ValueError("JSON body is too deeply nested") from exc
    if not isinstance(data, dict):
        raise ValueError("JSON body must be an object")
    return data


def is_authorized(event):
    request_context = event.get("requestContext") or {}
    authorizer = request_context.get("authorizer") or {}
    claims = authorizer.get("claims") or (authorizer.get("jwt") or {}).get("claims") or {}
    return bool(claims.get("sub") and claims.get("token_use") == "id")


def calculate_uptime(table, site_id: str) -> Decimal:
    history = list_history(table, site_id, 500)
    if not history:
        return Decimal(0)
    return round(Decimal(sum(bool(item.get("up")) for item in history)) * 100 / len(history), 2)


def send_notification(site: dict, old_status: str, new_status: str, error: str = ""):
    topic_arn = os.environ.get("SNS_TOPIC_ARN")
    if not topic_arn or old_status == new_status or (new_status == "UP" and old_status != "DOWN"):
        return
    subject = f"CloudPulse: {site['name']} is {new_status}"
    message = (
        f"CloudPulse monitoring alert\n\n"
        f"Website: {site['name']}\n"
        f"URL: {site['url']}\n"
        f"Previous status: {old_status}\n"
        f"Current status: {new_status}\n"
        f"Details: {error or 'No error reported'}\n"
    )
    try:
        get_sns().publish(TopicArn=topic_arn, Subject=subject[:100], Message=message)
    except (BotoCoreError, ClientError):
        logger.exception("CloudPulseNotificationFailed site_id=%s status=%s", site.get("site_id"), new_status)


def check_site(db, site):
    site_id = site["site_id"]
    old_status = site.get("status", "UNKNOWN")
    try:
        result = check_url(site["url"])
    except UnsafeURLError as exc:
        result = {"up": False, "status": None, "response_ms": 0, "error": str(exc)}

    status = "UP" if result["up"] else "DOWN"
    put_check(db, site_id, result)
    checked_at = now_iso()
    values = {
        "status": status,
        "last_checked_at": checked_at,
        "last_success_at": checked_at if result["up"] else site.get("last_success_at"),
        "response_ms": result["response_ms"],
        "http_status": result["status"],
        "error": result["error"],
        "uptime_percent": calculate_uptime(db, site_id),
    }
    incident = get_open_incident(db, site_id)
    if status == "DOWN" and not incident:
        open_incident(db, site_id, site["name"], result["error"])
    elif status == "UP" and incident:
        close_incident(db, incident)

    if update_site(db, site_id, values, monitoring=True):
        send_notification(site, old_status, status, result["error"] or "")
        return True
    return False


def utc_at(timestamp):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(timestamp))


def check_pending(site, now):
    return site.get("check_expires_at", 0) > now


def run_monitoring(context=None):
    db = get_table()
    sites = sorted(list_sites(db), key=lambda site: site.get("last_checked_at") or "")
    checked = 0
    for site in sites:
        if context and context.get_remaining_time_in_millis() < 15000:
            logger.error("CloudPulseMonitorIncomplete checked=%s total=%s", checked, len(sites))
            break
        now = int(time.time())
        if check_pending(site, now) or (
            site.get("check_requested_at")
            and (site.get("last_checked_at") or "") > utc_at(now - CHECK_COOLDOWN)
        ):
            continue
        check_site(db, site)
        checked += 1

    return {"checked": checked}


def enqueue_check(db, site_id):
    now = int(time.time())
    request_id = new_id()
    expires = now + CHECK_WINDOW
    cutoff = now - CHECK_COOLDOWN
    target = os.environ.get("MONITOR_FUNCTION")
    if not target:
        return 503, {"error": "The monitoring function is unavailable. Scheduled checks remain active."}
    if not claim_check(db, site_id, request_id, now, expires, cutoff, utc_at(cutoff)):
        site = get_site(db, site_id)
        if not site:
            return 404, {"error": "Website not found"}
        if not site.get("enabled", True):
            return 409, {"error": "Resume monitoring before requesting a check."}
        if check_pending(site, now):
            return 202, {"checking": True, "expires_at": site["check_expires_at"]}
        return 429, {"error": "This website was checked recently. Wait up to one minute and try again."}

    try:
        client = boto3.client("lambda", config=Config(connect_timeout=2, read_timeout=3,
                                                      retries={"total_max_attempts": 1}))
        payload = {"action": "check_site", "site_id": site_id, "request_id": request_id}
        client.invoke(FunctionName=target, InvocationType="Event", Payload=json.dumps(payload).encode())
    except (BotoCoreError, ClientError):
        logger.exception("Unable to queue monitoring check for %s", site_id)
        error = "Could not start the check. Try again shortly or wait for the scheduled check."
        finish_check(db, site_id, request_id, error)
        return 503, {"error": error}
    return 202, {"checking": True, "expires_at": expires}


def run_requested_check(event):
    db = get_table()
    site_id, request_id = event["site_id"], event["request_id"]
    site = get_site(db, site_id)
    if not site or site.get("check_request_id") != request_id or not check_pending(site, time.time()):
        return
    if not site.get("enabled", True):
        finish_check(db, site_id, request_id, "Monitoring was paused before the check started.")
        return
    error = None
    try:
        # A scheduled check can finish between the request being queued and its execution.
        # DynamoDB returns numeric attributes as Decimal, but gmtime requires an integer.
        requested_at = utc_at(int(site["check_requested_at"]))
        if (site.get("last_checked_at") or "") < requested_at and not check_site(db, site):
            error = "Monitoring was paused or removed while the check was running."
    except Exception:
        logger.exception("Monitoring check failed for %s", site_id)
        finish_check(db, site_id, request_id, "Could not finish the check. Try again shortly.")
        raise
    finish_check(db, site_id, request_id, error)


def public_incidents(db, limit, sites=None):
    sites = list_sites(db) if sites is None else sites
    fields = ("site_id", "name", "started_at", "recovered_at", "duration_seconds", "open")
    return [{key: incident.get(key) for key in fields} for incident in list_incidents(db, limit, sites)]


def public_payload(db):
    sites = list_sites(db)
    data = []
    for site in sites:
        data.append({
            "site_id": site["site_id"],
            "name": site["name"],
            "status": site.get("status", "UNKNOWN"),
            "uptime_percent": float(site["uptime_percent"]) if site.get("uptime_percent") is not None else None,
            "response_ms": site.get("response_ms"),
            "last_checked_at": site.get("last_checked_at"),
        })
    return {"sites": data, "incidents": public_incidents(db, 20, sites)}


def dashboard_payload(db):
    sites = list_all_sites(db)
    enabled = [site for site in sites if site.get("enabled", True)]
    up = sum(1 for site in enabled if site.get("status") == "UP")
    down = sum(1 for site in enabled if site.get("status") == "DOWN")
    response_times = [float(site["response_ms"]) for site in enabled if site.get("response_ms") is not None]
    uptime_values = [float(site["uptime_percent"]) for site in enabled if site.get("uptime_percent") is not None]
    history = []
    for site in enabled:
        for item in list_history(db, site["site_id"], 30):
            history.append({"name": site["name"], **item})
    history.sort(key=lambda item: item.get("checked_at", ""), reverse=True)
    return {
        "capabilities": {"check_now": bool(os.environ.get("MONITOR_FUNCTION"))},
        "summary": {
            "total": len(sites),
            "up": up,
            "down": down,
            "average_response_ms": round(sum(response_times) / len(response_times)) if response_times else None,
            "uptime_percent": round(sum(uptime_values) / len(uptime_values), 2) if uptime_values else None,
        },
        "sites": sites,
        "history": history[:100],
        "incidents": list_incidents(db, 50, sites),
    }


def lambda_handler(event, context):
    if event.get("source") == "aws.events" or event.get("detail-type") == "Scheduled Event":
        return run_monitoring(context)
    if event.get("action") == "check_site" and "requestContext" not in event:
        return run_requested_check(event)

    try:
        return handle_api(event)
    except (BotoCoreError, ClientError):
        logger.exception("CloudPulseApiFailed")
        return response(503, {"error": "CloudPulse data is temporarily unavailable"})


def site_name(value):
    if not isinstance(value, str) or not 1 <= len(value.strip()) <= 100 or any(
        ord(c) < 32 or 127 <= ord(c) <= 159 or 0xD800 <= ord(c) <= 0xDFFF for c in value
    ):
        raise ValueError("Name must be between 1 and 100 characters without control characters")
    return value.strip()


def handle_api(event):
    request_context = event.get("requestContext") or {}
    method = event.get("httpMethod") or (request_context.get("http") or {}).get("method")
    path = event.get("rawPath") or event.get("path") or ""
    if method == "OPTIONS":
        return response(204, {})

    if path == "/public/status" and method == "GET":
        return response(200, public_payload(get_table()))
    if path == "/public/incidents" and method == "GET":
        return response(200, {"incidents": public_incidents(get_table(), 50)})

    if not is_authorized(event):
        return response(401, {"error": "Authentication required"})

    db = get_table()
    if path == "/api/dashboard" and method == "GET":
        return response(200, dashboard_payload(db))
    if path == "/api/sites" and method == "GET":
        return response(200, {"sites": list_all_sites(db)})
    if path == "/api/sites" and method == "POST":
        try:
            data = parse_body(event)
            if set(data) != {"name", "url"}:
                raise ValueError("Provide a name and URL")
            name = site_name(data["name"])
            if len(list_all_sites(db)) >= MAX_SITES:
                return response(409, {"error": f"Monitoring limit reached ({MAX_SITES} sites). Remove a site before adding another."})
            url = data["url"].strip() if isinstance(data["url"], str) else data["url"]
            validated = validate_public_url(url)
            site = put_site(db, name, validated)
        except ValueError as exc:
            return response(400, {"error": str(exc)})
        try:
            _, check = enqueue_check(db, site["site_id"])
        except (BotoCoreError, ClientError):
            logger.exception("Website saved but its first check could not be queued")
            check = {"error": "Could not start the first check. Scheduled checks remain active."}
        return response(201, {"site": site, "check": check})
    if path.startswith("/api/sites/") and path.endswith("/check") and method in ("GET", "POST"):
        site_id = urllib.parse.unquote(path.split("/")[-2])
        if method == "POST":
            status, payload = enqueue_check(db, site_id)
            return response(status, payload)
        site = get_site(db, site_id)
        if not site:
            return response(404, {"error": "Website not found"})
        now = time.time()
        return response(200, {
            "checking": check_pending(site, now),
            "error": site.get("check_error") or (
                "The check timed out. Try again or wait for the scheduled check."
                if site.get("check_expires_at", now + 1) <= now else None
            ),
        })
    if path.startswith("/api/sites/") and method in ("PATCH", "DELETE"):
        site_id = urllib.parse.unquote(path.rsplit("/", 1)[-1])
        if method == "DELETE":
            deleted = delete_site(db, site_id)
            return response(200, {"deleted": True}) if deleted else response(404, {"error": "Website not found"})
        try:
            data = parse_body(event)
            if not data or set(data).difference({"enabled", "name"}):
                raise ValueError("Provide enabled or name fields to update")
            if "enabled" in data and not isinstance(data["enabled"], bool):
                raise ValueError("enabled must be a boolean")
            if "name" in data:
                data["name"] = site_name(data["name"])
        except ValueError as exc:
            return response(400, {"error": str(exc)})
        site = update_site(db, site_id, data)
        if not site:
            return response(404, {"error": "Website not found"})
        return response(200, {"site": site})
    if path.startswith("/api/history/") and method == "GET":
        site_id = urllib.parse.unquote(path.rsplit("/", 1)[-1])
        try:
            query = event.get("queryStringParameters") or {}
            limit = int(query.get("limit", "100"))
            if not 1 <= limit <= 500:
                raise ValueError
        except (TypeError, ValueError):
            return response(400, {"error": "limit must be an integer between 1 and 500"})
        if not get_site(db, site_id):
            return response(404, {"error": "Website not found"})
        return response(200, {"history": list_history(db, site_id, limit)})
    if path == "/api/incidents" and method == "GET":
        return response(200, {"incidents": list_incidents(db, 50)})

    return response(404, {"error": "Endpoint not found"})
