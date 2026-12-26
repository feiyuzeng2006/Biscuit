"""Sign in with ChatGPT for a locally hosted open-source client.

The only authority for an account is its verified subject + issued client ID.
The models file contains an opaque reference, never an OAuth token. The desktop
renderer never receives a token, a callback code or an authorization URL.
https://developers.openai.com/siwc/token-sharing-open-source/sign-in
"""

import base64
import copy
import hashlib
import hmac
import json
import math
import os
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from . import files, keys
from .taskstate import atomic_json
from .verification import _read_safe

ISSUER = "https://auth.openai.com"
API = "https://api.openai.com/v1"
DYNAMIC = "dynamic_agent_client"
SCOPE = "chatgpt.tokens.use.direct"
SCOPES = "openid profile email offline_access resource.invoke " + SCOPE
CALLBACK = "/auth/callback"
MAX_BODY = 4_000_000


class AccountError(RuntimeError):
    """Safe to display. Never stringify an SDK, browser or token exception here."""


class InvalidRefresh(AccountError):
    """Only a terminal OAuth refresh code, never a transient HTTP failure."""


def _grant_error(response):
    try:
        body = json.loads(response.read(65536))
        error = body.get("error")
        return error.get("code") if isinstance(error, dict) else error
    except (AttributeError, ValueError, OSError):
        return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _request(url, *, form=None, token=None, empty=False):
    headers = {"Accept": "application/json", "User-Agent": "Biscuit"}
    if token:
        headers["Authorization"] = "Bearer " + token
    body = urllib.parse.urlencode(form).encode() if form is not None else None
    try:
        req = urllib.request.Request(url, data=body, headers=headers)
        with urllib.request.build_opener(_NoRedirect).open(req, timeout=12) as response:
            if empty and response.status == 200:
                return {}
            raw = response.read(MAX_BODY + 1)
            if len(raw) > MAX_BODY:
                raise ValueError
            data = json.loads(raw)
            if isinstance(data, dict):
                return data
    except urllib.error.HTTPError as exc:
        with exc:
            if exc.code in (400, 401, 403):
                if form and form.get("grant_type") == "refresh_token" and _grant_error(exc) in (
                    "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
                    "refresh_token_invalidated", "refresh_token_reused",
                ):
                    raise InvalidRefresh("ChatGPT 授权已失效，请重新登录。") from None
                if exc.code == 403:
                    raise AccountError("ChatGPT 套餐或工作区不允许此操作，请检查账户权限。") from None
                raise AccountError("ChatGPT 授权未获接受，请检查账户和套餐权限。") from None
            if exc.code == 429:
                raise AccountError("ChatGPT 的使用额度暂时受限，请在「管理用量」中查看。") from None
            raise AccountError(f"ChatGPT 服务暂时不可用（HTTP {exc.code}）。") from None
    except (OSError, ValueError, TimeoutError):
        pass
    raise AccountError("无法读取 ChatGPT 的回复，请检查网络后重试。")


def _directory():
    return Path(keys.STORE).parent / "chatgpt"


def _read():
    try:
        raw, _ = _read_safe(_directory() / "accounts.json", MAX_BODY)
        data = json.loads(raw)
        if not isinstance(data, dict) or not isinstance(data.get("accounts"), dict):
            raise ValueError
        if not isinstance(data.get("host"), str) or uuid.UUID(data["host"]).urn != data["host"]:
            raise ValueError
        for ref, row in data["accounts"].items():
            if not isinstance(row, dict) or uuid.UUID(ref).hex != ref or not all(
                    isinstance(row.get(k), str) and row[k] for k in ("client_id", "subject")):
                raise ValueError
            if not isinstance(row.get("email"), str) or row["client_id"] == DYNAMIC:
                raise ValueError
            if "access_token" in row or "refresh_token" in row:
                if (not all(isinstance(row.get(k), str) and row[k] for k in ("access_token", "refresh_token", "scopes"))
                        or type(row.get("expires_at")) not in (int, float)
                        or not math.isfinite(row["expires_at"])):
                    raise ValueError
        return data
    except FileNotFoundError:
        return {"host": uuid.uuid4().urn, "accounts": {}}
    except (ValueError, OSError, OverflowError):
        pass
    raise AccountError("ChatGPT 账户文件损坏或不可读，已保留原文件。")


@contextmanager
def _update():
    # Keep the lock across refresh *and* replacement. A second desktop or CLI
    # process must re-read the rotated refresh token before issuing any request.
    directory = _directory()
    files.private_dir(directory.parent)
    files.private_dir(directory)
    if os.name == "nt":
        from .windows_storage import Writer
        deadline = time.monotonic() + 18
        while True:
            try:
                lock = Writer(directory)
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise AccountError("另一窗口正在更新 ChatGPT 账户，请稍后再试。") from None
                time.sleep(.05)
    else:
        import fcntl
        lock = os.fdopen(os.open(directory / "writer.lock", os.O_RDWR | os.O_CREAT |
                                 os.O_NOFOLLOW | os.O_NONBLOCK, 0o600), "a+b")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
        except BaseException:
            lock.close()
            raise
    try:
        data = _read()
        previous = copy.deepcopy(data)
        yield data
        if data != previous or not (directory / "accounts.json").exists():
            atomic_json(directory / "accounts.json", data)
    finally:
        lock.close()


def accounts():
    """Public view only. No tokens, issued client IDs or subject claims."""
    if not (_directory() / "accounts.json").exists():
        return []
    # An atomic snapshot suffices for the model picker. Never hold the desktop
    # interrupt reader up while a different process is rotating its token.
    try:
        data = _read()
    except AccountError:
        data = _read()  # replacement during the safe read
    return [{"id": ref, "label": row.get("email") or "ChatGPT",
             "connected": bool(row.get("access_token") and SCOPE in row["scopes"].split()),
             "consent": bool(row.get("consent_required"))}
            for ref, row in data["accounts"].items() if isinstance(row, dict)]


def _account(data, ref):
    if not isinstance(ref, str) or ref not in data["accounts"]:
        raise AccountError("找不到这个 ChatGPT 账户，请重新连接。")
    return data["accounts"][ref]


def _token(fields):
    return _request(ISSUER + "/api/accounts/oauth/token", form={**fields, "resource": API})


def _session(reply, previous=None):
    scopes = reply.get("scope")
    if scopes is None and previous:
        scopes = previous["scopes"]
    if not isinstance(scopes, str) or SCOPE not in scopes.split():
        raise AccountError("未获准使用 ChatGPT 套餐，请重新登录并允许使用套餐。")
    if (not all(isinstance(reply.get(k), str) and reply[k] for k in ("access_token", "refresh_token"))
            or str(reply.get("token_type", "")).lower() != "bearer"
            or type(reply.get("expires_in")) is not int or reply["expires_in"] <= 0):
        raise AccountError("未收到完整的 ChatGPT 授权，请重新连接。")
    return dict(access_token=reply["access_token"], refresh_token=reply["refresh_token"],
                expires_at=time.time() + reply["expires_in"], scopes=scopes)


def _identity(raw, client, nonce):
    import jwt
    try:
        header = jwt.get_unverified_header(raw)
        if header.get("alg") != "RS256" or not header.get("kid"):
            raise ValueError
        jwks = _request(ISSUER + "/.well-known/jwks.json")
        key = next(k for k in jwks["keys"] if k.get("kid") == header["kid"]
                   and k.get("kty") == "RSA" and k.get("use", "sig") == "sig")
        claims = jwt.decode(raw, jwt.PyJWK.from_dict(key, algorithm="RS256").key,
                            algorithms=["RS256"], issuer=ISSUER, audience=client,
                            options={"require": ["sub", "exp", "nonce", "iss", "aud"]})
        if (not hmac.compare_digest(claims["nonce"], nonce) or not claims["sub"]
                or claims.get("azp", client) != client):
            raise ValueError
        return claims
    except (jwt.exceptions.PyJWTError, StopIteration, KeyError, TypeError, ValueError, AttributeError):
        raise AccountError("无法验证 ChatGPT 账户身份，未更改现有连接。") from None


def _callback(server, state):
    class Callback(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass  # Never log callback query strings.

        def do_GET(self):
            try:
                parts = urllib.parse.urlsplit(self.path)
                values = urllib.parse.parse_qs(parts.query, keep_blank_values=True, max_num_fields=16)
                valid = (parts.path == CALLBACK and not parts.netloc
                         and self.headers.get("Host") == f"127.0.0.1:{server.server_port}"
                         and all(len(v) == 1 for v in values.values())
                         and hmac.compare_digest(values.get("state", [""])[0], state))
            except (ValueError, TypeError):
                valid = False
            if not valid:
                self.send_error(400)
                return
            server.result = {k: v[0] for k, v in values.items()}
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", "default-src 'none'")
            self.end_headers()
            self.wfile.write("请返回 Biscuit 查看登录结果。可以关闭此页面。".encode())

        def setup(self):
            self.request.settimeout(2)
            super().setup()
    return Callback


def sign_in(ref="", *, cancel=None, open_browser=None, timeout=600):
    def ensure_active():
        if cancel and cancel.is_set():
            raise AccountError("已取消登录。")

    ensure_active()
    try:
        from jwt.algorithms import RSAAlgorithm  # noqa: F401
    except ImportError:
        raise AccountError("请安装 feiyu-agent[openai] 以使用 ChatGPT 登录。") from None
    if open_browser is None:
        import webbrowser
        open_browser = webbrowser.open_new_tab
    with _update() as data:
        saved = _account(data, ref) if ref else {}
        host = data["host"]
    state, nonce, verifier = (secrets.token_urlsafe(48) for _ in range(3))
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    with HTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler) as server:
        server.RequestHandlerClass = _callback(server, state)
        server.timeout = .2
        server.result = None
        uri = f"http://127.0.0.1:{server.server_port}{CALLBACK}"
        fields = dict(client_id=saved.get("client_id", DYNAMIC), ext_agent_host_id=host,
                      redirect_uri=uri, response_type="code", scope=SCOPES, resource=API,
                      state=state, nonce=nonce, code_challenge=challenge, code_challenge_method="S256")
        if not ref:
            fields["agent_name_hint"] = "Biscuit"
        elif saved.get("consent_required"):
            fields["prompt"] = "consent"
        # No ID-token hint in browser command lines. Reauthorization still binds
        # the same issued client, subject, and host, with a fresh PKCE challenge.
        deadline = time.monotonic() + timeout
        ensure_active()
        if not open_browser(ISSUER + "/api/accounts/authorize?" + urllib.parse.urlencode(fields)):
            raise AccountError("无法打开系统浏览器，请设置默认浏览器后重试。")
        while server.result is None:
            ensure_active()
            if time.monotonic() >= deadline:
                raise AccountError("登录超时，请重新开始。")
            server.handle_request()
        result = server.result
    ensure_active()
    client = result.get("client_id", saved.get("client_id"))
    if (not client or client == DYNAMIC or (ref and client != saved["client_id"])
            or result.get("iss", ISSUER) != ISSUER or "error" in result or not result.get("code")):
        raise AccountError("ChatGPT 未完成授权，原来的账户保持不变。")
    reply = _token(dict(client_id=client, grant_type="authorization_code", code=result["code"],
                        code_verifier=verifier, redirect_uri=uri))
    ensure_active()
    identity = _identity(reply.get("id_token"), client, nonce)
    if ref and identity["sub"] != saved["subject"]:
        raise AccountError("登录的账户与所选账户不一致。")
    # Identity and consent to use the plan are separate. Remember the verified
    # registration after a declined grant without keeping unusable secrets.
    permission = reply.get("scope")
    enabled = isinstance(permission, str) and SCOPE in permission.split()
    session = _session(reply) if enabled else {"consent_required": True}
    with _update() as data:
        ensure_active()
        if host != data["host"] or (ref and _account(data, ref) != saved):
            raise AccountError("账户已在另一窗口更改，请重新登录。")
        for existing, row in data["accounts"].items():
            if row["client_id"] == client:
                if row["subject"] != identity["sub"]:
                    raise AccountError("ChatGPT 账户身份不匹配。")
                ref = existing
        ref = ref or uuid.uuid4().hex
        data["accounts"][ref] = dict(subject=identity["sub"], client_id=client,
                                     email=str(identity.get("email") or "")[:254], **session)
    if not enabled:
        raise AccountError("已登录 ChatGPT，尚未允许使用套餐。请选择「启用套餐」或另选模型。")
    return ref


def _registration(row):
    return {k: row[k] for k in ("subject", "client_id", "email")}


def access_token(ref):
    with _update() as data:
        row = _account(data, ref)
        if row.get("consent_required") or (row.get("access_token") and SCOPE not in row["scopes"].split()):
            raise AccountError("请在「模型与订阅」中启用 ChatGPT 套餐。")
        if not row.get("refresh_token") or not row.get("access_token"):
            raise AccountError("ChatGPT 已退出，请在「模型与订阅」重新登录。")
        if row["expires_at"] <= time.time() + 60:
            try:
                reply = _token(dict(client_id=row["client_id"], grant_type="refresh_token",
                                    refresh_token=row["refresh_token"]))
            except InvalidRefresh:
                data["accounts"][ref] = _registration(row)
            else:
                scopes = reply.get("scope", row["scopes"])
                if not isinstance(scopes, str) or SCOPE not in scopes.split():
                    data["accounts"][ref] = dict(_registration(row), consent_required=True)
                else:
                    row.update(_session(reply, row))
        if data["accounts"][ref] is row:
            return row["access_token"]
    # Finish the atomic write before reporting an unusable grant.
    raise AccountError("ChatGPT 套餐授权已失效，请在「模型与订阅」重新授权。")


def sign_out(ref):
    confirmed = False
    with _update() as data:
        row = _account(data, ref)
        if not row.get("refresh_token"):
            return True
        form = dict(token=row["refresh_token"], token_type_hint="refresh_token",
                    client_id=row["client_id"])
        for attempt in range(2):
            try:
                _request(ISSUER + "/api/accounts/oauth/revoke", form=form, empty=True)
                confirmed = True
                break
            except AccountError:
                if not attempt:
                    time.sleep(.4)
        data["accounts"][ref] = _registration(row)
    return confirmed


def catalog(ref):
    data = _request(API + "/models", token=access_token(ref))
    rows = []
    for item in data.get("models") or []:
        if not isinstance(item, dict) or item.get("visibility") != "list":
            continue
        slug = item.get("slug")
        if not isinstance(slug, str) or not slug or len(slug) > 128 or not all(
                c.isascii() and (c.isalnum() or c in "-_.:") for c in slug):
            continue
        limit = item.get("context_window")
        rows.append(dict(id=slug, label=str(item.get("display_name") or slug)[:120],
                         vision="image" in (item.get("input_modalities") or []),
                         limit=limit if type(limit) is int and limit > 0 else None))
    if not rows:
        raise AccountError("此账户暂时没有可选模型，请检查 ChatGPT 套餐授权。")
    return rows
