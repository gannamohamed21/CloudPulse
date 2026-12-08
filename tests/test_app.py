import os
import sys
import unittest
import json
from unittest.mock import Mock, patch

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "backend", "src")))

import app
from boto3.dynamodb.types import TypeDeserializer, TypeSerializer
from botocore.exceptions import ClientError


def request(method, path, **fields):
    return {"httpMethod": method, "path": path, "requestContext": {
        "authorizer": {"claims": {"sub": "administrator", "token_use": "id"}}
    }, **fields}


class AppTests(unittest.TestCase):
    def setUp(self):
        app.table = None
        app.sns = Mock()

    @patch.dict(os.environ, {"MONITOR_FUNCTION": "monitor", "SNS_TOPIC_ARN": ""})
    @patch("app.boto3.client")
    @patch("app.check_url", return_value={"up": True, "status": 200, "response_ms": 137, "error": None})
    @patch("app.get_table")
    def test_check_now_completes_after_dynamodb_numeric_round_trip(self, get_db, probe, client):
        table = get_db.return_value
        site = {"PK": "CONFIG", "SK": "SITE#one", "site_id": "one", "name": "Portal",
                "url": "https://example.com/", "enabled": True, "status": "UNKNOWN"}
        records = []
        serialize = TypeSerializer().serialize
        deserialize = TypeDeserializer().deserialize

        def read_site(**_):
            return {"Item": deserialize(serialize(site))}

        def update(**kwargs):
            values = kwargs["ExpressionAttributeValues"]
            if ":expires" in values:
                site.update(check_request_id=values[":id"], check_expires_at=values[":expires"],
                            check_requested_at=values[":now"])
                site.pop("check_error", None)
            elif ":status" in values:
                site.update({name: values[f":{name}"] for name in kwargs["ExpressionAttributeNames"].values()
                             if f":{name}" in values})
            else:
                self.assertEqual(values[":id"], site["check_request_id"])
                site.update(check_error=values[":error"])
                del site["check_request_id"], site["check_expires_at"]
            return {"Attributes": read_site()["Item"]}

        def query(KeyConditionExpression, **_):
            expression = KeyConditionExpression.get_expression()
            if expression["operator"] == "AND":
                expression = expression["values"][0].get_expression()
            partition = expression["values"][1]
            if partition == "CONFIG":
                return {"Items": [read_site()["Item"]]}
            return {"Items": [deserialize(serialize(item)) for item in records if item["PK"] == partition]}

        table.get_item.side_effect = read_site
        table.update_item.side_effect = update
        table.put_item.side_effect = lambda Item: records.append(Item)
        table.query.side_effect = query
        check_path = "/api/sites/one/check"
        queued = app.lambda_handler(request("POST", check_path), None)
        self.assertEqual(queued["statusCode"], 202)
        pending = app.lambda_handler(request("GET", check_path), None)
        self.assertEqual(json.loads(pending["body"]), {"checking": True, "error": None})

        worker_event = json.loads(client.return_value.invoke.call_args.kwargs["Payload"])
        app.lambda_handler(worker_event, None)
        app.lambda_handler(worker_event, None)
        probe.assert_called_once_with(site["url"])
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["PK"], "HISTORY#one")
        self.assertEqual(records[0]["response_ms"], 137)

        completed = app.lambda_handler(request("GET", check_path), None)
        self.assertEqual(json.loads(completed["body"]), {"checking": False, "error": None})
        dashboard = app.lambda_handler(request("GET", "/api/dashboard"), None)
        result = json.loads(dashboard["body"])
        self.assertEqual(result["sites"][0]["response_ms"], 137)
        self.assertGreaterEqual(result["sites"][0]["last_checked_at"], records[0]["checked_at"])
        history = app.lambda_handler(request("GET", "/api/history/one"), None)
        self.assertEqual(json.loads(history["body"])["history"][0]["response_ms"], 137)

    def test_rejects_unauthorized_api_request(self):
        event = {"httpMethod": "GET", "rawPath": "/api/dashboard",
                 "requestContext": {}}
        with patch("app.get_table", return_value=Mock()):
            result = app.lambda_handler(event, None)
        self.assertEqual(result["statusCode"], 401)

    def test_public_status_does_not_require_auth(self):
        event = {"httpMethod": "GET", "rawPath": "/public/status",
                 "requestContext": {}}
        db = Mock()
        with patch("app.get_table", return_value=db), \
             patch("app.public_payload", return_value={"sites": [], "incidents": []}) as payload:
            result = app.lambda_handler(event, None)
        self.assertEqual(result["statusCode"], 200)
        payload.assert_called_once_with(db)

    def test_monitor_event_runs_checks(self):
        event = {"source": "aws.events", "detail-type": "Scheduled Event"}
        with patch("app.run_monitoring", return_value={"checked": 2}) as monitor:
            result = app.lambda_handler(event, None)
        self.assertEqual(result, {"checked": 2})
        monitor.assert_called_once_with(None)

    @patch("app.get_table")
    def test_invalid_writes_and_history_limits(self, db):
        cases = [
            request("POST", "/api/sites", body="{"),
            request("POST", "/api/sites", body='{"name":null,"url":"https://example.com"}'),
            request("POST", "/api/sites", body='{"name":"site","url":false}'),
            request("POST", "/api/sites", body="@@@", isBase64Encoded=True),
            request("PATCH", "/api/sites/id", body="[]"),
            request("PATCH", "/api/sites/id", body="{}"),
            request("PATCH", "/api/sites/id", body='{"enabled":"false"}'),
            request("PATCH", "/api/sites/id", body='{"name":null}'),
            request("PATCH", "/api/sites/id", body=json.dumps({"name": chr(0xD800)})),
            request("GET", "/api/history/id", queryStringParameters={"limit": "abc"}),
            request("GET", "/api/history/id", queryStringParameters={"limit": "501"}),
        ]
        db.return_value.query.return_value = {"Items": []}
        for event in cases:
            with self.subTest(event=event):
                self.assertEqual(app.lambda_handler(event, None)["statusCode"], 400)
        db.return_value.put_item.assert_not_called()
        db.return_value.update_item.assert_not_called()

    @patch("app.get_table")
    def test_limit_counts_paused_sites_and_skips_network_validation(self, db):
        db.return_value.query.return_value = {"Items": [{"enabled": False}] * app.MAX_SITES}
        event = request("POST", "/api/sites", body='{"name":"Site","url":"https://example.com"}')
        with patch("app.validate_public_url") as validate:
            result = app.lambda_handler(event, None)
        self.assertEqual(result["statusCode"], 409)
        self.assertIn(str(app.MAX_SITES), json.loads(result["body"])["error"])
        validate.assert_not_called()
        db.return_value.put_item.assert_not_called()

    @patch("app.enqueue_check", return_value=(202, {"checking": True, "expires_at": 123}))
    @patch("app.validate_public_url", return_value="https://example.com/")
    @patch("app.get_table")
    def test_add_site_below_limit(self, db, validate, enqueue):
        db.return_value.query.return_value = {"Items": []}
        result = app.lambda_handler(request("POST", "/api/sites", body='{"name":" Site ","url":"https://example.com"}'), None)
        self.assertEqual(result["statusCode"], 201)
        self.assertEqual(json.loads(result["body"])["site"]["name"], "Site")
        self.assertTrue(json.loads(result["body"])["check"]["checking"])
        enqueue.assert_called_once_with(db.return_value, json.loads(result["body"])["site"]["site_id"])
        validate.assert_called_once_with("https://example.com")

    @patch.dict(os.environ, {"MONITOR_FUNCTION": "monitor"})
    @patch("app.boto3.client")
    @patch("app.get_table")
    def test_manual_check_claims_then_invokes_monitor_once(self, db, client):
        table = db.return_value
        event = request("POST", "/api/sites/id/check")
        result = app.lambda_handler(event, None)
        self.assertEqual(result["statusCode"], 202)
        claim = table.update_item.call_args.kwargs
        self.assertIn("check_expires_at <= :now", claim["ConditionExpression"])
        self.assertIn("last_checked_at <= :recent", claim["ConditionExpression"])
        invoke = client.return_value.invoke.call_args.kwargs
        self.assertEqual(invoke["FunctionName"], "monitor")
        self.assertEqual(invoke["InvocationType"], "Event")
        self.assertEqual(json.loads(invoke["Payload"]), {
            "action": "check_site", "site_id": "id", "request_id": claim["ExpressionAttributeValues"][":id"],
        })

        table.update_item.side_effect = ClientError({"Error": {"Code": "ConditionalCheckFailedException"}}, "UpdateItem")
        table.get_item.return_value = {"Item": {"check_expires_at": json.loads(result["body"])["expires_at"]}}
        self.assertEqual(app.lambda_handler(event, None)["statusCode"], 202)
        table.get_item.return_value = {"Item": {"status": "UP"}}
        self.assertEqual(app.lambda_handler(event, None)["statusCode"], 429)
        table.get_item.return_value = {"Item": {"enabled": False}}
        self.assertEqual(app.lambda_handler(event, None)["statusCode"], 409)
        client.return_value.invoke.assert_called_once()

    @patch("app.get_table")
    def test_check_routes_require_authentication(self, db):
        for method in ("POST", "GET"):
            event = {"httpMethod": method, "path": "/api/sites/id/check"}
            self.assertEqual(app.lambda_handler(event, None)["statusCode"], 401)
        db.assert_not_called()

    @patch.dict(os.environ, {"MONITOR_FUNCTION": "monitor"})
    @patch("app.get_table")
    def test_dashboard_advertises_check_now_only_with_a_configured_monitor(self, db):
        db.return_value.query.return_value = {"Items": []}
        event = request("GET", "/api/dashboard")
        enabled = app.lambda_handler(event, None)
        self.assertTrue(json.loads(enabled["body"])["capabilities"]["check_now"])
        with patch.dict(os.environ, {"MONITOR_FUNCTION": ""}):
            disabled = app.lambda_handler(event, None)
        self.assertFalse(json.loads(disabled["body"])["capabilities"]["check_now"])

    @patch("app.time.time", return_value=1000)
    @patch("app.finish_check")
    @patch("app.check_site")
    @patch("app.get_site")
    @patch("app.get_table")
    def test_worker_reuses_check_and_ignores_replayed_or_superseded_events(self, db, site, check, finish, clock):
        event = {"action": "check_site", "site_id": "id", "request_id": "current"}
        site.return_value = {"site_id": "id", "check_request_id": "current",
                             "check_expires_at": 1200, "check_requested_at": 990}
        app.lambda_handler(event, None)
        check.assert_called_once_with(db.return_value, site.return_value)
        finish.assert_called_once_with(db.return_value, "id", "current", None)
        site.return_value["check_request_id"] = "new"
        app.lambda_handler(event, None)
        check.assert_called_once()

    @patch("app.time.time", return_value=1000)
    @patch("app.check_site")
    @patch("app.list_sites")
    @patch("app.get_table")
    def test_scheduled_batch_avoids_duplicate_pending_or_recent_manual_checks(self, db, sites, check, clock):
        due = {"site_id": "due"}
        sites.return_value = [
            {"site_id": "pending", "check_expires_at": 1100},
            {"site_id": "recent", "check_requested_at": 850, "last_checked_at": app.utc_at(990)},
            due,
        ]
        self.assertEqual(app.run_monitoring(), {"checked": 1})
        check.assert_called_once_with(db.return_value, due)

    @patch.dict(os.environ, {"MONITOR_FUNCTION": "monitor"})
    @patch("app.finish_check")
    @patch("app.claim_check", return_value=True)
    @patch("app.boto3.client")
    def test_dispatch_failure_clears_pending_request(self, client, claim, finish):
        client.return_value.invoke.side_effect = ClientError({"Error": {"Code": "AccessDeniedException"}}, "Invoke")
        db = Mock()
        with self.assertLogs("app", level="ERROR"):
            status, body = app.enqueue_check(db, "id")
        self.assertEqual(status, 503)
        finish.assert_called_once_with(db, "id", claim.call_args.args[2], body["error"])

    @patch("app.get_table")
    def test_history_defaults_when_gateway_sends_null_query(self, db):
        db.return_value.get_item.return_value = {"Item": {"site_id": "id"}}
        db.return_value.query.return_value = {"Items": [{"up": True}]}
        event = request("GET", "/api/history/id", queryStringParameters=None)
        result = app.lambda_handler(event, None)
        self.assertEqual(json.loads(result["body"]), {"history": [{"up": True}]})

    @patch("app.get_table")
    def test_site_patch_cannot_recreate_a_deleted_record(self, db):
        table = db.return_value
        event = request("PATCH", "/api/sites/id", body='{"enabled":false}')
        table.update_item.return_value = {"Attributes": {"enabled": False, "site_id": "id"}}
        result = app.lambda_handler(event, None)
        self.assertEqual(result["statusCode"], 200)
        self.assertFalse(json.loads(result["body"])["site"]["enabled"])
        self.assertEqual(table.update_item.call_args.kwargs["ConditionExpression"], "attribute_exists(PK)")
        table.update_item.side_effect = ClientError(
            {"Error": {"Code": "ConditionalCheckFailedException"}}, "UpdateItem"
        )
        self.assertEqual(app.lambda_handler(event, None)["statusCode"], 404)

    @patch("app.get_table")
    def test_removal_keeps_historical_records_and_hides_history_route(self, db):
        table = db.return_value
        table.delete_item.return_value = {"Attributes": {"site_id": "id"}}
        table.get_item.return_value = {}
        result = app.lambda_handler(request("DELETE", "/api/sites/id"), None)
        self.assertEqual(result["statusCode"], 200)
        table.delete_item.assert_called_once_with(Key={"PK": "CONFIG", "SK": "SITE#id"}, ReturnValues="ALL_OLD")
        self.assertEqual(app.lambda_handler(request("GET", "/api/history/id"), None)["statusCode"], 404)
        table.query.assert_not_called()

    def test_public_payload_omits_private_fields_and_reports_unknown_uptime(self):
        sites = [{"site_id": "one", "name": "Portal", "url": "https://private.example", "error": "private"},
                 {"site_id": "two", "name": "Paused", "enabled": False}]
        db = Mock()
        db.query.side_effect = [{"Items": sites}, {"Items": [{"name": "Portal", "error": "private", "PK": "internal"}]}, {"Items": []}]
        result = app.public_payload(db)
        self.assertEqual([site["name"] for site in result["sites"]], ["Portal"])
        self.assertIsNone(result["sites"][0]["uptime_percent"])
        self.assertNotIn("url", result["sites"][0])
        self.assertNotIn("PK", result["incidents"][0])
        self.assertNotIn("error", result["incidents"][0])

    @patch.dict(os.environ, {"FRONTEND_ORIGIN": "https://cloudpulse.example"})
    @patch("app.get_table")
    def test_preflight_uses_configured_origin_without_auth_or_database(self, db):
        result = app.lambda_handler({"httpMethod": "OPTIONS", "path": "/api/sites"}, None)
        self.assertEqual(result["statusCode"], 204)
        self.assertEqual(result["body"], "")
        self.assertEqual(result["headers"]["Access-Control-Allow-Origin"], "https://cloudpulse.example")
        db.assert_not_called()

    @patch("app.get_table")
    def test_gateway_access_token_cannot_authorize_admin_routes(self, db):
        event = request("GET", "/api/dashboard", requestContext={
            "authorizer": {"claims": {"sub": "administrator", "token_use": "access"}}
        })
        self.assertEqual(app.lambda_handler(event, None)["statusCode"], 401)
        db.assert_not_called()

    @patch.dict(os.environ, {"SNS_TOPIC_ARN": "example-topic"})
    def test_monitor_tracks_downtime_recovery_and_continues_after_alert_failure(self):
        db = Mock()
        down = {"up": False, "status": 503, "response_ms": 10, "error": "HTTP 503"}
        up = {"up": True, "status": 200, "response_ms": 5, "error": None}
        sites = [{"site_id": "one", "name": "Portal", "url": "https://example.com"},
                 {"site_id": "two", "name": "Other", "url": "https://example.org"}]
        histories = {site["site_id"]: [] for site in sites}
        opened = {}

        def record_check(table, site_id, result):
            histories[site_id].insert(0, result)

        def update(table, site_id, values, monitoring):
            site = next(site for site in sites if site["site_id"] == site_id)
            site.update(values)
            return site

        def record_incident(table, site_id, name, error):
            opened[site_id] = {"site_id": site_id, "name": name, "error": error}

        def recover(table, incident):
            self.assertEqual(incident, opened.pop(incident["site_id"]))

        app.sns.publish.side_effect = [ClientError({"Error": {"Code": "AuthorizationError"}}, "Publish"), {}]
        with patch.multiple(app, get_table=Mock(return_value=db), list_sites=Mock(return_value=sites),
                            check_url=Mock(side_effect=[down, up, down, up, up, up, up, up]),
                            put_check=Mock(side_effect=record_check), update_site=Mock(side_effect=update),
                            list_history=Mock(side_effect=lambda table, site_id, limit: histories[site_id]),
                            get_open_incident=Mock(side_effect=lambda table, site_id: opened.get(site_id)),
                            open_incident=Mock(side_effect=record_incident),
                            close_incident=Mock(side_effect=recover)):
            with self.assertLogs("app", level="ERROR") as logs:
                self.assertEqual(app.run_monitoring(), {"checked": 2})
            self.assertIn("CloudPulseNotificationFailed", logs.output[0])
            self.assertEqual(sites[1]["status"], "UP")
            self.assertEqual(sites[0]["uptime_percent"], 0)
            app.run_monitoring()
            app.run_monitoring()
            app.run_monitoring()
            app.open_incident.assert_called_once()
            app.close_incident.assert_called_once()

        self.assertEqual(sites[0]["status"], "UP")
        self.assertEqual(sites[0]["uptime_percent"], 50)
        self.assertTrue(sites[0]["last_success_at"])
        self.assertFalse(opened)
        self.assertEqual([call.kwargs["Subject"] for call in app.sns.publish.call_args_list],
                         ["CloudPulse: Portal is DOWN", "CloudPulse: Portal is UP"])

    def test_successful_check_closes_incident_left_by_partial_write(self):
        table = Mock()
        site = {"site_id": "one", "name": "Portal", "url": "https://example.com", "status": "UP"}
        incident = {"site_id": "one", "open": True}
        result = {"up": True, "status": 200, "response_ms": 5, "error": None}
        with patch.multiple(app, get_table=Mock(return_value=table), list_sites=Mock(return_value=[site]),
                            check_url=Mock(return_value=result), put_check=Mock(), update_site=Mock(),
                            list_history=Mock(return_value=[result]), get_open_incident=Mock(return_value=incident),
                            close_incident=Mock()):
            self.assertEqual(app.run_monitoring(), {"checked": 1})
            app.close_incident.assert_called_once_with(table, incident)
        app.sns.publish.assert_not_called()


if __name__ == "__main__":
    unittest.main()
