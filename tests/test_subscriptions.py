"""Exercise the public account and inference paths entirely on loopback."""
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext, redirect_stdout
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import ProxyHandler, build_opener

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from feiyu import chatgpt, keys, providers, serve, session, subscriptions
from feiyu.agent import Feiyu
from feiyu.responses import ChatGPTBackend, _input
from feiyu.sdk_worker import WorkerError


class AccountTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(cls.private.public_key()))
        cls.public.update(kid="test", use="sig")

    def setUp(self):
        self.request_impl = chatgpt._request
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.workspace = self.root / "code"
        self.workspace.mkdir()
        for mod, name, path in ((keys, "STORE", "config/models.json"),
                                (keys, "STATE", "config/state.json"), (session, "DIR", "sessions")):
            p = patch.object(mod, name, str(self.root / path))
            p.start()
            self.addCleanup(p.stop)
        self.pending = {}
        self.requests = []
        self.subject = "test-sub"
        self.client = "oaiapp_test"
        self.grant = chatgpt.SCOPES
        mock = patch.object(chatgpt, "_request", side_effect=self.request)
        mock.start()
        self.addCleanup(mock.stop)

    def request(self, url, *, form=None, token=None, empty=False):
        self.requests.append((url, form))
        if url.endswith("/jwks.json"):
            return {"keys": [self.public]}
        if url.endswith("/models"):
            return {"models": [dict(slug="hidden", visibility="hide"),
                               dict(slug="test-model", display_name="Test", visibility="list",
                                    input_modalities=["text", "image"], context_window=234567)]}
        if url.endswith("/revoke"):
            self.assertTrue(empty)
            return {}
        self.assertEqual(url, chatgpt.ISSUER + "/api/accounts/oauth/token")
        self.assertEqual(form["client_id"], self.client)
        self.assertEqual(form["resource"], chatgpt.API)
        reply = dict(access_token="fixture-access", refresh_token="fixture-rotate",
                     token_type="Bearer", expires_in=3600, scope=self.grant)
        if form["grant_type"] == "refresh_token":
            self.assertNotIn("scope", form)
            self.assertEqual(form["refresh_token"], "fixture-rotate")
            reply.update(access_token="next-access", refresh_token="next-rotate")
            reply.pop("scope")
            return reply
        fields = self.pending
        self.assertEqual(form["redirect_uri"], fields["redirect_uri"])
        digest = hashlib.sha256(form["code_verifier"].encode()).digest()
        self.assertEqual(base64.urlsafe_b64encode(digest).rstrip(b"=").decode(), fields["code_challenge"])
        claims = dict(iss=chatgpt.ISSUER, sub=self.subject, email="fixture@example.invalid",
                      nonce=fields["nonce"], aud=self.client, exp=int(time.time()) + 90)
        reply["id_token"] = jwt.encode(claims, self.private, algorithm="RS256", headers={"kid": "test"})
        return reply

    def browser(self, url):
        self.assertTrue(url.startswith(chatgpt.ISSUER + "/api/accounts/authorize?"))
        self.pending = p = {k: v[0] for k, v in parse_qs(urlsplit(url).query).items()}
        self.assertEqual(p["scope"], chatgpt.SCOPES)
        self.assertEqual(p["code_challenge_method"], "S256")
        self.assertTrue(p["redirect_uri"].startswith("http://127.0.0.1:"))
        self.assertTrue(p["redirect_uri"].endswith("/auth/callback"))
        def complete():
            for state in ("wrong", p["state"]):
                query = dict(state=state, code="fixture-code")
                if p["client_id"] == chatgpt.DYNAMIC:
                    query["client_id"] = self.client
                try:
                    with build_opener(ProxyHandler({})).open(p["redirect_uri"] + "?" + urlencode(query), timeout=3) as resp:
                        self.assertEqual(resp.status, 200)
                except HTTPError as exc:
                    self.assertEqual((state, exc.code), ("wrong", 400))
        thread = threading.Thread(target=complete, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 3)
        return True

    def login(self, ref=""):
        return chatgpt.sign_in(ref, open_browser=self.browser, timeout=4)

    def test_pkce_registration_and_multiple_accounts(self):
        ref = self.login()
        self.assertEqual(self.pending["client_id"], chatgpt.DYNAMIC)
        self.assertEqual(self.pending["agent_name_hint"], "Biscuit")
        first = self.pending
        self.assertEqual(self.login(ref), ref)
        self.assertEqual(self.pending["client_id"], self.client)
        self.assertNotIn("agent_name_hint", self.pending)
        self.assertNotEqual(first["nonce"], self.pending["nonce"])
        self.assertNotEqual(first["state"], self.pending["state"])
        self.assertEqual(first["ext_agent_host_id"], self.pending["ext_agent_host_id"])
        self.subject = "somebody-else"
        with self.assertRaises(chatgpt.AccountError):
            self.login(ref)
        self.client = "oaiapp_second"
        second = self.login()
        self.assertNotEqual(ref, second)
        self.assertEqual(len(chatgpt.accounts()), 2)
        self.assertNotIn("fixture-access", str(chatgpt.accounts()))
        self.assertTrue(chatgpt.sign_out(ref))
        self.assertEqual(chatgpt.access_token(second), "fixture-access")
        with self.assertRaises(chatgpt.AccountError):
            chatgpt.access_token(ref)
        self.assertEqual(self.requests[-1][1]["token"], "fixture-rotate")
        self.assertNotIn("refresh_token", chatgpt._read()["accounts"][ref])
        if os.name != "nt":
            self.assertEqual((chatgpt._directory() / "accounts.json").stat().st_mode & 0o777, 0o600)

    def test_declined_plan_keeps_identity_but_has_no_access_or_secret(self):
        self.grant = "openid email"
        with self.assertRaises(chatgpt.AccountError):
            self.login()
        row, = chatgpt.accounts()
        self.assertFalse(row["connected"])
        self.assertTrue(row["consent"])
        ref = row["id"]
        self.assertNotIn("access_token", chatgpt._read()["accounts"][ref])
        self.assertNotIn("id_token", chatgpt._read()["accounts"][ref])
        with self.assertRaises(chatgpt.AccountError):
            chatgpt.catalog(ref)
        self.assertFalse(any(url.endswith("/models") for url, _ in self.requests))
        self.grant = chatgpt.SCOPES
        self.assertEqual(self.login(ref), ref)
        self.assertEqual(self.pending["prompt"], "consent")
        self.assertEqual(self.pending["client_id"], self.client)
        self.assertTrue(chatgpt.accounts()[0]["connected"])
        self.login(ref)
        self.assertNotIn("prompt", self.pending)

    def test_unverified_identity_not_saved(self):
        claims = dict(iss=chatgpt.ISSUER, sub="sub", aud=self.client, nonce="good", exp=time.time()+60)
        for change in (dict(iss="elsewhere"), dict(aud="wrong"), dict(nonce="wrong"), dict(exp=0)):
            token = jwt.encode({**claims, **change}, self.private, algorithm="RS256", headers={"kid":"test"})
            with self.assertRaises(chatgpt.AccountError):
                chatgpt._identity(token, self.client, "good")

    def test_cancel_before_exchange(self):
        cancel = threading.Event()
        cancel.set()
        with self.assertRaises(chatgpt.AccountError):
            chatgpt.sign_in(cancel=cancel, open_browser=lambda url: self.fail("browser opened"))
        self.assertFalse(self.requests)

    def test_refresh_only_forgets_secrets_after_terminal_oauth_response(self):
        ref = self.login()
        with chatgpt._update() as data:
            data["accounts"][ref]["expires_at"] = 0
        for code, error, connected in ((503, "invalid_grant", True), (401, "network", True),
                                        (400, "invalid_client", True), (400, "invalid_grant", False)):
            content = io.BytesIO(json.dumps({"error": error, "message": "secret-data"}).encode())
            exc = HTTPError("https://invalid.invalid", code, "", {}, content)
            with patch.object(chatgpt, "_request", self.request_impl), patch(
                "urllib.request.build_opener") as opener:
                opener.return_value.open.side_effect = exc
                with self.assertRaises(chatgpt.AccountError) as raised:
                    chatgpt.access_token(ref)
            self.assertNotIn("secret-data", str(raised.exception))
            self.assertEqual(chatgpt.accounts()[0]["connected"], connected)
            self.assertEqual("refresh_token" in chatgpt._read()["accounts"][ref], connected)
        self.assertEqual(self.login(ref), ref)
        self.assertEqual(self.pending["client_id"], self.client)

    def test_bad_account_file_does_not_get_overwritten(self):
        self.login()
        file = chatgpt._directory() / "accounts.json"
        payload = chatgpt._read()
        payload["accounts"]["invalid"] = {"email": "missing identity"}
        before = json.dumps(payload)
        file.write_text(before)
        with self.assertRaises(chatgpt.AccountError):
            self.login()
        self.assertEqual(file.read_text(), before)

    def test_rotation_once_even_with_parallel_requests(self):
        ref = self.login()
        with chatgpt._update() as data:
            data["accounts"][ref]["expires_at"] = 0
        with ThreadPoolExecutor(max_workers=6) as pool:
            tokens = list(pool.map(chatgpt.access_token, [ref]*12))
        self.assertEqual(tokens, ["next-access"] * 12)
        self.assertEqual(sum(1 for _, form in self.requests if form and form.get("grant_type") == "refresh_token"), 1)
        self.assertEqual(chatgpt._read()["accounts"][ref]["refresh_token"], "next-rotate")

    def test_chatgpt_models_are_scoped_and_never_export_a_key(self):
        ref = self.login()
        stream = io.StringIO()
        agent = Feiyu(self.workspace)
        server = serve.Server(agent, self.workspace, None, serve.Protocol(stream), trusted=True)
        connections = server.connections
        connections.handle(dict(action="catalog", account=ref, ticket=2))
        self.assertTrue(connections.network.acquire(timeout=3))
        connections.network.release()
        self.assertEqual(list(connections.choices[ref]), ["test-model"])
        data = dict(action="activate", model="test-model", account=ref)
        connections.activate({**data, "model": "hidden"})
        self.assertFalse(agent.ready)
        connections.activate(data)
        self.assertTrue(agent.ready)
        self.assertEqual(agent.context_limit, 234567)
        self.assertEqual(server.status()["subscription"], "chatgpt")
        self.assertIsInstance(agent.backend, ChatGPTBackend)
        self.assertEqual(keys.load()[agent.name]["key"], "")
        server.key_write(dict(name=agent.name, model="replacement", key="x"))
        self.assertEqual(keys.load()[agent.name]["kind"], "chatgpt")
        self.assertNotIn("fixture-access", stream.getvalue()+Path(keys.STORE).read_text())
        self.assertNotIn("fixture-rotate", stream.getvalue()+Path(keys.STORE).read_text())
        self.assertNotIn(self.client, stream.getvalue()+Path(keys.STORE).read_text())

    def test_untrusted_server_cannot_use_login_or_subscriptions(self):
        stream = io.StringIO()
        server = serve.Server(Feiyu(self.workspace), self.workspace, None, serve.Protocol(stream))
        for action in ("list", "login", "catalog", "activate", "save", "logout"):
            server._dispatch_in(json.dumps(dict(op="subscription", action=action, key="fixture-key")))
        self.assertEqual(len(stream.getvalue().splitlines()), 6)
        self.assertTrue(server.inbox.empty())
        self.assertFalse(chatgpt.accounts())
        self.assertFalse(self.requests)
        self.assertNotIn("fixture-key", stream.getvalue())

    def test_plan_origin_locked_no_key_reuse_or_billing_fallback(self):
        for plan, entry in subscriptions.PLANS.items():
            key = "tp-test-only" if plan.startswith("mimo-") else "sk-sp-test-only"
            name = subscriptions.save_plan(plan, entry["examples"][0], key)
            row = keys.load()[name]
            self.assertEqual(row["base_url"], entry["base_url"])
            row["base_url"] = "https://elsewhere.invalid"
            backend = providers.build_backend(row, system="", tools=[])
            self.assertEqual(str(backend.client.base_url).rstrip("/"), entry["base_url"])
            self.assertIsNone(backend.rates)
            backend.client.close()
        with self.assertRaises(chatgpt.AccountError):
            subscriptions.save_plan("bailian", "fake", "ordinary-key")
        with self.assertRaises(chatgpt.AccountError):
            subscriptions.save_plan("made-up", "fake", "fixture")
        with self.assertRaises(chatgpt.AccountError):
            subscriptions.save_plan("mimo-cn", "fake", "sk-ordinary")
        self.assertFalse(self.requests)

    def test_removing_active_plan_does_not_auto_select_an_api_key_after_restart(self):
        keys.add("metered", model="fixture", key="different", base_url=None)
        name = subscriptions.save_plan("bailian", "qwen3.7-plus", "sk-sp-fake")
        stream = io.StringIO()
        agent = Feiyu(self.workspace, model="metered")
        server = serve.Server(agent, self.workspace, None, serve.Protocol(stream), trusted=True)
        server.connections.activate(dict(action="select", name=name))
        self.assertEqual(agent.name, name)
        agent.set_helper(name)
        server.key_drop(name)
        self.assertIn(name, keys.load())
        agent.backend.add_user_message("persist")
        server.connections.activate(dict(action="remove", name=name))
        self.assertIn(name, keys.load())
        self.assertTrue(agent.ready)
        agent.reset()
        server.connections.activate(dict(action="remove", name=name))
        self.assertFalse(agent.ready)
        self.assertEqual(keys.pick_default(), "")
        self.assertEqual(agent.helper, "")
        self.assertIn("metered", keys.load())
        self.assertNotIn("sk-sp-fake", stream.getvalue())
        self.assertTrue(agent.use_model("metered"))
        self.assertEqual(keys.pick_default(), "metered")

    def test_gateway_catalog_quota_activation_and_inference(self):
        token = "biscuit-fixture-subscription"
        model = "anthropic/claude-sonnet-4.6"
        calls = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                calls.append((self.path, self.headers.get("Authorization")))
                if self.path == "/v1/models":
                    result = {"data": [dict(id=model, name="Claude", vision=True, tools=True,
                                            context_length=200000, max_completion_tokens=4000)]}
                elif self.path == "/v1/quota":
                    result = dict(plan="测试", status="active", remaining_usd=2.5, limit_usd=3,
                                  used_usd=0.5, expires_at="2035-01-01T00:00:00Z")
                elif self.path == "/redirect/v1/quota":
                    self.send_response(302)
                    self.send_header("Location", "/v1/quota")
                    self.end_headers()
                    return
                else:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append((self.path, self.headers.get("Authorization"), request["model"]))
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                chunk = dict(id="fixture", object="chat.completion.chunk", created=0, model=model,
                             choices=[dict(index=0, delta=dict(content="gateway works"), finish_reason="stop")])
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode())

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
            worker = threading.Thread(target=http.serve_forever, daemon=True)
            worker.start()
            try:
                base = f"http://127.0.0.1:{http.server_port}"
                proto = io.StringIO()
                agent = Feiyu(self.workspace)
                server = serve.Server(agent, self.workspace, None, serve.Protocol(proto), trusted=True)
                connection = server.connections
                credentials = dict(base_url=base, key=token)
                with self.assertRaises(chatgpt.AccountError):
                    subscriptions.gateway_quota(base + "/redirect/v1", token)
                self.assertEqual([call[0] for call in calls], ["/redirect/v1/quota"])
                connection.network.acquire()
                connection.fetch(dict(action="gateway_models", **credentials))
                self.assertEqual(json.loads(proto.getvalue().splitlines()[-1])["quota"]["remaining_usd"], 2.5)
                connection.activate(dict(action="gateway_activate", model=model, **dict(credentials, key="wrong")))
                self.assertFalse(agent.ready)
                connection.activate(dict(action="gateway_activate", model=model, **credentials))
                self.assertTrue(agent.ready)
                self.assertEqual(keys.load()[agent.name]["plan"], subscriptions.GATEWAY)
                self.assertEqual(agent.backend.max_tokens, 4000)
                self.assertTrue(agent.backend.vision)
                self.assertNotIn(token, proto.getvalue())
                self.assertEqual(subscriptions.gateway_credentials({"source": agent.name}), (base + "/v1", token))
                agent.backend.add_user_message("ping")
                self.assertEqual(agent.backend.run_turn(lambda _: None).text, "gateway works")
                self.assertEqual(calls[-1], ("/v1/chat/completions", "Bearer " + token, model))
                self.assertEqual([call[1] for call in calls], ["Bearer " + token] * len(calls))
                agent.backend.client.close()
            finally:
                http.shutdown()
                worker.join()

    def test_gateway_requires_https_except_explicit_loopback(self):
        self.assertEqual(subscriptions.gateway_url("https://API.Example.com/v1/"), "https://api.example.com/v1")
        self.assertEqual(subscriptions.gateway_url("http://[::1]:8787"), "http://[::1]:8787/v1")
        for value in ("http://example.com/v1", "http://localhost.example.com", "https://user@host/v1",
                      "https://host/v1?token=test", "https://host/v1#token", "https://host/v1\\x",
                      "//host/v1", "https://host:wrong", "https://host/../v1"):
            with self.subTest(value=value), self.assertRaises(chatgpt.AccountError):
                subscriptions.gateway_url(value)

    def test_gateway_checkout_protocol_and_automatic_activation(self):
        token = "biscuit_" + "a" * 64
        secret = "b" * 64
        order_id = "2fd6d13a-2033-4431-9030-46b9af4cb464"
        expires = "2099-01-01T00:00:00Z"
        plan = dict(plan_key="pro", plan_name="主力档 · Pro", cny=49, limit_usd=5.3, days=30)
        plans = [
            dict(plan, plan_key="starter", plan_name="Starter", cny=19, limit_usd=2),
            plan,
            dict(plan, plan_key="max", plan_name="Max", cny=99, limit_usd=11),
        ]
        claims = iter([
            {"status": "pending"},
            dict(status="claimed", token=token, plan_key="pro", plan=plan["plan_name"],
                 limit_usd=5.3, expires_at=expires),
            {"status": "claimed", "token": None},
            {"status": "claimed", "token": "biscuit_" + "c" * 64},
        ])
        calls = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def respond(self, result):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())

            def do_GET(self):
                calls.append((self.path, self.headers.get("Authorization"), None))
                if self.path == "/v1/plans":
                    self.respond(dict(plans=plans, checkout_enabled=True, provider="afdian"))
                elif self.path == "/v1/quota":
                    self.respond(dict(plan=plan["plan_name"], status="active", limit_usd=5.3,
                                      used_usd=0, remaining_usd=5.3, expires_at=expires))
                elif self.path == "/v1/models":
                    self.respond({"data": [{"id": "deepseek/first"}, {"id": "deepseek/second"}]})
                else:
                    self.send_error(404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append((self.path, self.headers.get("Authorization"), body))
                if self.path == "/v1/orders":
                    self.respond(dict(plan, order_id=order_id, claim_secret=secret, provider="afdian",
                                      checkout_url="https://afdian.com/order/create?remark=" + order_id,
                                      expires_at=expires))
                elif self.path == "/v1/orders/claim":
                    self.respond(next(claims))
                elif self.path == "/redirect/v1/orders/claim":
                    self.send_response(307)
                    self.send_header("Location", "/v1/orders/claim")
                    self.end_headers()
                elif self.path == "/large/v1/orders":
                    self.respond({"diagnostic": secret * 600})
                else:
                    self.send_error(404)

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
            worker = threading.Thread(target=http.serve_forever, daemon=True)
            worker.start()
            self.addCleanup(worker.join, 5)
            try:
                base = f"http://127.0.0.1:{http.server_port}"
                for endpoint, args in [
                    (subscriptions.gateway_order_claim, (base + "/redirect", order_id, secret)),
                    (subscriptions.gateway_order_create, (base + "/large", "pro")),
                    (subscriptions.gateway_order_claim, (base + "/" + secret, order_id, secret)),
                    (subscriptions.gateway_plans, ("http://example.invalid/v1",)),
                ]:
                    with self.assertRaises(chatgpt.AccountError) as failure:
                        endpoint(*args)
                    self.assertNotIn(secret, str(failure.exception))
                self.assertEqual([path for path, _, _ in calls], ["/redirect/v1/orders/claim", "/large/v1/orders"])
                calls.clear()

                proto = io.StringIO()
                agent = Feiyu(self.workspace)
                server = serve.Server(agent, self.workspace, None, serve.Protocol(proto), trusted=True)
                connection = server.connections
                def checkout(action, **fields):
                    if action != "gateway_plans":
                        connection.checkout.acquire()
                    connection.fetch_checkout(dict(action=action, base_url=base, **fields))
                    if not server.inbox.empty():
                        op, args = server.inbox.get_nowait()
                        self.assertEqual(op, "subscription_claim")
                        connection.activate_claim(*json.loads(args))
                    return json.loads(proto.getvalue().splitlines()[-1])

                self.assertTrue(checkout("gateway_plans")["checkout_enabled"])
                order = checkout("gateway_order_create", plan_key="pro")
                self.assertEqual(order["claim_secret"], secret)
                self.assertNotIn(secret, order["checkout_url"])
                credentials = dict(order_id=order_id, claim_secret=secret)
                self.assertEqual(checkout("gateway_order_claim", **credentials)["status"], "pending")
                claimed = checkout("gateway_order_claim", **credentials)
                self.assertEqual(claimed["active"], agent.name)
                self.assertEqual(claimed["token"], token)
                self.assertEqual(claimed["quota"]["limit_usd"], 5.3)
                self.assertEqual([row["id"] for row in claimed["models"]], ["deepseek/first", "deepseek/second"])
                self.assertEqual(keys.load()[agent.name]["key"], token)
                self.assertEqual(agent.backend.model, "deepseek/first")
                self.assertIsNone(checkout("gateway_order_claim", **credentials)["token"])
                self.assertTrue(all(secret not in path and token not in path for path, _, _ in calls))
                self.assertEqual([auth for _, auth, _ in calls],
                                 [None, None, None, None, f"Bearer {token}", f"Bearer {token}", None])
                self.assertEqual(calls[1][2], {"plan_key": "pro"})
                self.assertEqual(calls[2][2], credentials)
                with patch.object(subscriptions, "atomic_json", side_effect=PermissionError):
                    unsaved = checkout("gateway_order_claim", **credentials)
                self.assertEqual(unsaved["status"], "claimed")
                self.assertEqual(unsaved["token"], "biscuit_" + "c" * 64)
                self.assertIn("复制备份兑换码", unsaved["activation_error"])
                self.assertNotIn("active", unsaved)
                agent.backend.client.close()
            finally:
                http.shutdown()

    def test_go_catalog_accepts_only_chat_models_with_tools_and_no_credentials(self):
        payload = {"data": [
            dict(id="missing-tools", type="chat"),
            dict(id="embed", type="embedding", capabilities={"tools": {"supported": True}}),
            dict(id="example", type="chat", capabilities={"tools": {"supported": True}},
                 modalities={"input": ["text","image"]}, limit={"context": 128000}),
        ]}
        with patch("urllib.request.build_opener") as opener:
            opener.return_value.open.return_value = nullcontext(io.BytesIO(json.dumps(payload).encode()))
            result = subscriptions.plan_models("opencode-go")
            request = opener.return_value.open.call_args.args[0]
            self.assertEqual(request.full_url, "https://opencode.ai/inference/go/v1/models")
            self.assertFalse(request.has_header("Authorization"))
            self.assertEqual(result, [dict(id="example", vision=True, limit=128000)])
            with self.assertRaises(chatgpt.AccountError):
                subscriptions.plan_models("custom")
            self.assertEqual(opener.return_value.open.call_count, 1)

    def test_logout_failure_is_local_and_scoped(self):
        ref = self.login()
        with patch.object(chatgpt, "_request", side_effect=chatgpt.AccountError("offline")) as revoke, \
             patch.object(chatgpt.time, "sleep"):
            self.assertFalse(chatgpt.sign_out(ref))
        self.assertEqual(revoke.call_count, 2)
        self.assertFalse(chatgpt.accounts()[0]["connected"])
        self.assertEqual(chatgpt._read()["accounts"][ref]["client_id"], self.client)
        with self.assertRaises(chatgpt.AccountError):
            chatgpt.access_token(ref)


def completed(output):
    return dict(type="response.completed", response=dict(id="resp_test", object="response",
                model="test-model", status="completed", output=output,
                usage=dict(input_tokens=20, output_tokens=7, input_tokens_details=dict(cached_tokens=4))))


@contextmanager
def responses_server():
    requests = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            requests.append((self.path, self.headers["Authorization"],
                             json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            if len(requests) == 1:
                events = [completed([dict(type="function_call", call_id="call_1", id="fc_1",
                                          name="read_file", namespace="biscuit", status="completed",
                                          arguments=json.dumps(dict(path="readme.txt")))])]
            else:
                events = [dict(type="response.output_text.delta", delta="ok"),
                          completed([dict(type="message", role="assistant", content=[
                              dict(type="output_text", text="ok")])])]
            for event in events:
                self.wfile.write(("event: "+event["type"]+"\ndata: "+json.dumps(event)+"\n\n").encode())
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{http.server_port}/v1", requests
        finally:
            http.shutdown()
            thread.join()


class ResponseTests(unittest.TestCase):
    def test_stateless_replay_preserves_phases_and_order_only_for_same_account(self):
        backend = ChatGPTBackend(system="instructions", tools=[], model="fixture", account="one")
        def wording(text, phase):
            return dict(type="message", phase=phase, role="assistant",
                        content=[dict(type="output_text", text=text)])
        output = [
            wording("开始🐾", "commentary"),
            dict(type="reasoning", id="rs", encrypted_content="opaque"),
            dict(type="function_call", namespace="biscuit", name="read_file", call_id="ref", arguments="{}"),
            wording("完成", "final_answer"),
        ]
        with patch.object(backend, "_stream", return_value=nullcontext([completed(output)])):
            backend.run_turn(lambda _: None)
        history = json.loads(json.dumps(backend.messages))
        replay = _input(history, "one")
        self.assertEqual([r.get("phase", r.get("type")) for r in replay],
                         ["commentary", "reasoning", "function_call", "final_answer"])
        self.assertEqual((replay[0]["content"], replay[3]["content"]), ("开始🐾", "完成"))
        self.assertEqual(replay[2]["call_id"], "ref")
        self.assertNotIn("opaque", json.dumps(_input(history, "two")))
        history[-1]["content"] = "shortened"
        self.assertEqual(len(_input(history, "one")), 2)
        self.assertNotIn("opaque", json.dumps(_input(history, "one")))

    def test_plan_denials_are_actionable_redacted_and_never_retried(self):
        calls = []
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                status, error, _ = examples[len(calls)]
                calls.append(error)
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("x-should-retry", "true")
                self.end_headers()
                self.wfile.write(json.dumps({"error": {"code": error, "message": "sensitive-body"}}).encode())

        examples = [
            (403, "subscription_sharing_user_not_eligible", "工作区"),
            (403, "subscription_sharing_route_not_supported", "请求路径"),
            (400, "subscription_sharing_unsupported_capability", "推理设置"),
            (429, "subscription_sharing_usage_limit_exceeded", "管理用量"),
            (401, "sensitive-code", "无法验证"),
        ]
        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
            thread = threading.Thread(target=http.serve_forever, daemon=True)
            thread.start()
            try:
                with patch.dict(os.environ, NO_PROXY="127.0.0.1", no_proxy="127.0.0.1"), \
                        patch.object(chatgpt, "API", f"http://127.0.0.1:{http.server_port}/v1"), \
                        patch.object(chatgpt, "access_token", return_value="fixture"):
                    backend = ChatGPTBackend(system="", tools=[], model="sample", account="one")
                    for index, (_, _, hint) in enumerate(examples, 1):
                        with self.assertRaisesRegex(chatgpt.AccountError, hint) as exc:
                            backend.ask("test")
                        self.assertNotIn("sensitive", str(exc.exception))
                        self.assertEqual(len(calls), index)
            finally:
                http.shutdown()
                thread.join()

    def test_go_sdk_request_is_isolated_and_keeps_session_across_calls(self):
        calls = []
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                calls.append((self.path, self.headers, json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                if len(calls) == 3:
                    self.send_response(307)
                    self.send_header("Location", "/billing")
                    self.end_headers()
                    return
                result = {"id": "cmpl", "created": 42, "object": "chat.completion", "model": "fixture",
                          "choices": [{"message": {"role": "assistant", "content": "ok"},
                                       "finish_reason": "stop", "index": 0}],
                          "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6}}
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as http:
            thread = threading.Thread(target=http.serve_forever, daemon=True)
            thread.start()
            try:
                origin = f"http://127.0.0.1:{http.server_port}/go/openai/v1"
                with patch.dict(os.environ, NO_PROXY="127.0.0.1", no_proxy="127.0.0.1",
                                OPENAI_PROJECT_ID="wrong-project", OPENAI_ORG_ID="wrong-org",
                                OPENAI_API_KEY="wrong-key"), patch.dict(
                                    subscriptions.PLANS["opencode-go"], base_url=origin):
                    config = dict(key="fixture-go", model="fixture", plan="opencode-go")
                    backend = providers.build_backend(config, system="", tools=[])
                    self.addCleanup(backend.client.close)
                    self.assertEqual(backend.ask("one"), "ok")
                    self.assertEqual(backend.ask("two"), "ok")
                    second = providers.build_backend(config, system="", tools=[])
                    self.addCleanup(second.client.close)
                    with self.assertRaises(WorkerError):
                        second.ask("third")
            finally:
                http.shutdown()
                thread.join()
        self.assertEqual(len(calls), 3)
        for path, headers, body in calls:
            self.assertEqual(path, "/go/openai/v1/chat/completions")
            self.assertEqual(headers.get("Authorization"), "Bearer fixture-go")
            self.assertTrue(headers.get("User-Agent").startswith("Biscuit/"))
            self.assertIsNone(headers.get("OpenAI-Organization"))
            self.assertIsNone(headers.get("OpenAI-Project"))
            self.assertEqual(body["model"], "fixture")
        ids = [headers.get("x-opencode-session") for _, headers, _ in calls]
        self.assertTrue(ids[0].startswith("ses_"))
        self.assertEqual(ids[0], ids[1])
        self.assertNotEqual(ids[0], ids[2])

    def test_real_agent_loop_sdk_stream_and_session(self):
        with tempfile.TemporaryDirectory() as tmp, responses_server() as (url, requests):
            root = Path(tmp).resolve()
            (root / "readme.txt").write_text("proof from disk")
            with patch.dict(os.environ, NO_PROXY="127.0.0.1", no_proxy="127.0.0.1"), \
                    patch.object(chatgpt, "API", url), patch.object(chatgpt, "access_token", return_value="fixture"), \
                    patch.object(session, "DIR", str(root/"sessions")), \
                    patch.object(keys, "STORE", str(root/"config/models.json")), \
                    patch.object(keys, "STATE", str(root/"config/state.json")), redirect_stdout(io.StringIO()):
                keys.add("GPT", kind="chatgpt", model="test-model", base_url=None, key="", account="one")
                agent = Feiyu(root, model="GPT")
                try:
                    self.assertEqual(agent.send("read readme"), "ok")
                    self.assertEqual(agent.backend.tokens_total, 54)
                    self.assertEqual(agent.backend.tokens_hit, 8)
                    self.assertEqual(agent.task_state.budget["attempts"], 2)
                    self.assertEqual(agent.backend.ask("summary"), "ok")
                    self.assertEqual(len(requests), 3)
                    path, header, body = requests[0]
                    self.assertEqual((path, header), ("/v1/responses", "Bearer fixture"))
                    self.assertIs(body["store"], False)
                    self.assertIs(body["stream"], True)
                    self.assertEqual(body["tools"][0]["type"], "namespace")
                    self.assertNotIn("max_output_tokens", body)
                    self.assertNotIn("previous_response_id", requests[1][2])
                    self.assertNotIn("tools", requests[2][2])
                    self.assertEqual(requests[1][2]["input"][-2]["namespace"], "biscuit")
                    last = requests[1][2]["input"][-1]
                    self.assertEqual(last["type"], "function_call_output")
                    self.assertIn("proof from disk", last["output"])
                    self.assertNotIn("fixture", json.dumps(session.load(root, agent.session_id)))
                finally:
                    if agent._task_store:
                        agent._task_store.close()

    def test_no_incomplete_or_duplicate_commands(self):
        backend = ChatGPTBackend(system="instructions", tools=[], model="fixture", account="one")
        command = dict(type="function_call", call_id="x", name="bash", arguments='{"command":"bad"}')
        for events in ([], [dict(type="response.output_item.added", item=command, output_index=0)],
                       [dict(type="response.incomplete")], [completed([command, command])],
                       [completed([dict(command, status="incomplete")])]):
            with patch.object(backend, "_stream", return_value=nullcontext(events)):
                with self.assertRaises(chatgpt.AccountError):
                    backend.run_turn(lambda s: None)
        self.assertEqual(len(backend.messages), 1)
        with patch.object(backend, "_stream", return_value=nullcontext([completed([dict(command, arguments="[1]")])])):
            self.assertTrue(backend.run_turn(lambda s: None).tool_calls[0].error)

    def test_history_images_and_account_isolation(self):
        messages = [dict(role="system", content="rules"), dict(role="user", content=[
            dict(type="image_url", image_url={"url":"data:image/png;base64,eA=="})]),
            dict(role="assistant", content="ok", account="A", encrypted_reasoning=[{"id": "rs"}])]
        self.assertEqual(_input(messages, "A")[1]["id"], "rs")
        self.assertEqual(len(_input(messages, "B")), 2)
        self.assertEqual(_input(messages, "B")[0]["content"][0]["type"], "input_image")
