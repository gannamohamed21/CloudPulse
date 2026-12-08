import calendar
import os
import time
import uuid
from itertools import islice
from typing import Optional

import boto3
from boto3.dynamodb.conditions import Key
from botocore.exceptions import ClientError


def table_for():
    return boto3.resource("dynamodb").Table(os.environ["DYNAMODB_TABLE"])


def now_iso() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def new_id() -> str:
    return str(uuid.uuid4())


def list_sites(table) -> list:
    return [item for item in list_all_sites(table) if item.get("enabled", True)]


def list_all_sites(table) -> list:
    return list(read_pages(table.query,
                           KeyConditionExpression=Key("PK").eq("CONFIG") & Key("SK").begins_with("SITE#"),
                           ConsistentRead=True))


def read_pages(operation, **parameters):
    while True:
        response = operation(**parameters)
        yield from response.get("Items", [])
        if not response.get("LastEvaluatedKey"):
            return
        parameters["ExclusiveStartKey"] = response["LastEvaluatedKey"]


def put_site(table, name: str, url: str) -> dict:
    site_id = new_id()
    item = {
        "PK": "CONFIG",
        "SK": f"SITE#{site_id}",
        "site_id": site_id,
        "name": name.strip()[:100],
        "url": url,
        "enabled": True,
        "status": "UNKNOWN",
        "created_at": now_iso(),
        "updated_at": now_iso(),
    }
    table.put_item(Item=item)
    return item


def get_site(table, site_id: str) -> Optional[dict]:
    response = table.get_item(Key={"PK": "CONFIG", "SK": f"SITE#{site_id}"}, ConsistentRead=True)
    return response.get("Item")


def claim_check(table, site_id, request_id, now, expires, cutoff, recent_check):
    try:
        table.update_item(
            Key={"PK": "CONFIG", "SK": f"SITE#{site_id}"},
            UpdateExpression="SET check_request_id = :id, check_expires_at = :expires, check_requested_at = :now REMOVE check_error",
            ConditionExpression=(
                "attribute_exists(PK) AND (attribute_not_exists(#enabled) OR #enabled = :active)"
                " AND (attribute_not_exists(check_expires_at) OR check_expires_at <= :now)"
                " AND (attribute_not_exists(check_requested_at) OR check_requested_at <= :cutoff)"
                " AND (attribute_not_exists(last_checked_at) OR last_checked_at <= :recent)"
            ),
            ExpressionAttributeNames={"#enabled": "enabled"},
            ExpressionAttributeValues={":id": request_id, ":expires": expires, ":now": now,
                                       ":active": True, ":cutoff": cutoff, ":recent": recent_check},
        )
        return True
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return False
        raise


def finish_check(table, site_id, request_id, error=None):
    try:
        table.update_item(
            Key={"PK": "CONFIG", "SK": f"SITE#{site_id}"},
            UpdateExpression="SET check_error = :error REMOVE check_request_id, check_expires_at",
            ConditionExpression="check_request_id = :id",
            ExpressionAttributeValues={":id": request_id, ":error": error},
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] != "ConditionalCheckFailedException":
            raise


def update_site(table, site_id: str, values: dict, monitoring=False) -> Optional[dict]:
    expressions = []
    names = {}
    values_map = {}
    allowed = {"enabled", "name", "status", "last_checked_at", "last_success_at",
               "response_ms", "http_status", "error", "uptime_percent"}
    for key, value in values.items():
        if key not in allowed:
            continue
        token = f"#{key}"
        placeholder = f":{key}"
        names[token] = key
        values_map[placeholder] = value
        expressions.append(f"{token} = {placeholder}")
    expressions.append("#updated_at = :updated_at")
    names["#updated_at"] = "updated_at"
    values_map[":updated_at"] = now_iso()
    condition = "attribute_exists(PK)"
    if monitoring:
        condition += " AND (attribute_not_exists(#enabled) OR #enabled = :active)"
        names["#enabled"] = "enabled"
        values_map[":active"] = True
    try:
        result = table.update_item(
            Key={"PK": "CONFIG", "SK": f"SITE#{site_id}"},
            UpdateExpression="SET " + ", ".join(expressions),
            ConditionExpression=condition,
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values_map,
            ReturnValues="ALL_NEW",
        )
    except ClientError as exc:
        if exc.response["Error"]["Code"] == "ConditionalCheckFailedException":
            return None
        raise
    return result["Attributes"]


def delete_site(table, site_id: str) -> bool:
    response = table.delete_item(
        Key={"PK": "CONFIG", "SK": f"SITE#{site_id}"},
        ReturnValues="ALL_OLD",
    )
    return "Attributes" in response


def put_check(table, site_id: str, result: dict) -> dict:
    timestamp = now_iso()
    item = {
        "PK": f"HISTORY#{site_id}",
        "SK": f"{timestamp}#{new_id()}",
        "site_id": site_id,
        "checked_at": timestamp,
        "up": bool(result["up"]),
        "status": result["status"],
        "response_ms": result["response_ms"],
        "error": result["error"],
    }
    table.put_item(Item=item)
    return item


def list_history(table, site_id: str, limit: int = 100) -> list:
    limit = max(1, min(limit, 500))
    pages = read_pages(
        table.query,
        KeyConditionExpression=Key("PK").eq(f"HISTORY#{site_id}"),
        ConsistentRead=True,
        ScanIndexForward=False,
        Limit=limit,
    )
    return list(islice(pages, limit))


def open_incident(table, site_id: str, name: str, error: str) -> dict:
    timestamp = now_iso()
    item = {
        "PK": f"INCIDENT#{site_id}",
        "SK": f"OPEN#{timestamp}#{new_id()}",
        "site_id": site_id,
        "name": name,
        "started_at": timestamp,
        "recovered_at": None,
        "duration_seconds": None,
        "error": error or "Website unavailable",
        "open": True,
    }
    table.put_item(Item=item)
    return item


def close_incident(table, incident: dict) -> None:
    now = now_iso()
    started = time.strptime(incident["started_at"], "%Y-%m-%dT%H:%M:%SZ")
    duration = max(0, int(time.time() - calendar.timegm(started)))
    table.update_item(
        Key={"PK": incident["PK"], "SK": incident["SK"]},
        UpdateExpression="SET recovered_at = :now, duration_seconds = :duration, #open = :closed",
        ConditionExpression="attribute_exists(PK)",
        ExpressionAttributeNames={"#open": "open"},
        ExpressionAttributeValues={":now": now, ":duration": duration, ":closed": False},
    )


def get_open_incident(table, site_id: str) -> Optional[dict]:
    response = table.query(
        KeyConditionExpression=Key("PK").eq(f"INCIDENT#{site_id}") & Key("SK").begins_with("OPEN#"),
        ConsistentRead=True,
        ScanIndexForward=False,
        Limit=1,
    )
    # The serialized monitor opens another incident only after the latest closes.
    latest = next(iter(response.get("Items", [])), None)
    return latest if latest and latest.get("open") else None


def list_incidents(table, limit: int = 100, sites=None) -> list:
    limit = max(1, min(limit, 500))
    sites = list_all_sites(table) if sites is None else sites
    items = []
    for site in sites:
        for prefix in ("OPEN#", "CLOSED#"):
            records = read_pages(
                table.query,
                KeyConditionExpression=Key("PK").eq(f"INCIDENT#{site['site_id']}") & Key("SK").begins_with(prefix),
                ScanIndexForward=False,
                Limit=limit,
            )
            items.extend(islice(records, limit))
    items.sort(key=lambda x: x.get("started_at", ""), reverse=True)
    return items[:limit]
