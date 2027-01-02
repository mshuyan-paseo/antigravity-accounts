#!/usr/bin/env python3
"""Linux credential helper for the antigravity-accounts Paseo plugin.

Mirrors ``runtime/WinCredHelper.cs`` byte-for-byte in its input validation, JSON
assembly rules, 2560-byte blob limit and the ``read`` / ``write <accountJsonPath>
<accountId>`` / ``agy-pids`` single-line JSON output protocol.

Storage matches the verified Ubuntu ``agy`` 1.5.21 behaviour:
  * Desktop (unlocked GNOME Keyring): ``org.freedesktop.secrets`` item with the
    exact attributes ``{"service":"gemini","username":"antigravity",
    "xdg:schema":"org.freedesktop.Secret.Generic"}``, label
    ``"Password for 'antigravity' on 'gemini'"``, ``content_type="text/plain"``.
  * Headless / locked / unavailable keyring: fallback file
    ``~/.gemini/antigravity-cli/antigravity-oauth-token`` (mode 0600).

v0.7.13 storage contract (aligned with agy's composite_token_storage):
  * agy ONLY reads the ``aliases/default`` collection. The plugin therefore resolves
    the default alias exclusively and NEVER falls back to ``Collections[0]`` or any
    other collection: a D-Bus-activated headless gnome-keyring may expose only a
    volatile ``session`` collection that agy cannot read. No default alias (``/``),
    a locked collection, or an absent service all mean "keyring unavailable" and
    route reads/writes to the fallback file, exactly like agy.
  * The plugin never triggers D-Bus activation of ``org.freedesktop.secrets``
    (``name_has_owner`` guard): activation by the plugin could spawn a keyring
    without a default collection.
  * The fallback file is NEVER deleted. agy reads the keyring first and the file
    when the keyring is unreadable, so a verified keyring write is mirrored to the
    file; both stores always carry the same credential.

Only ``python3`` + ``python3-dbus`` are required; ``dbus`` is imported lazily so
the pure-logic helpers stay importable (and unit-testable) on any platform.
"""

import base64
import binascii
import json
import os
import re
import stat
import sys
from datetime import datetime, timezone

TARGET_SERVICE = "gemini"
TARGET_USERNAME = "antigravity"
KEYRING_SCHEMA = "org.freedesktop.Secret.Generic"
KEYRING_LABEL = "Password for 'antigravity' on 'gemini'"
KEYRING_CONTENT_TYPE = "text/plain"
MAX_BLOB = 2560
MAX_ACCOUNT_FILE_BYTES = 2 * 1024 * 1024
INT64_MIN = -(2 ** 63)
INT64_MAX = 2 ** 63 - 1

EMAIL_RE = re.compile(r"^[A-Za-z0-9.!#$%&'*+=?^_~-]+@[A-Za-z0-9.-]+\.[A-Za-z0-9-]+$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
JWT_SEGMENT_RE = re.compile(r"^[A-Za-z0-9_-]{1,8192}$")
BG_UPDATER_RE = re.compile(r"(?:^|\s)--bg-updater(?:\s|$)", re.IGNORECASE)
ACP_RE = re.compile(r"(?:^|\s)acp(?:\s|$)", re.IGNORECASE)


class KeyringUnavailable(Exception):
    """Raised when the Secret Service keyring cannot be used (missing/locked/headless)."""


# --------------------------------------------------------------------------- #
# Pure helpers (identical semantics to WinCredHelper.cs)
# --------------------------------------------------------------------------- #

def _decode_strict(data):
    # Python's utf-8 decoder is strict by default, matching UTF8Encoding(false, true).
    return data.decode("utf-8")


def _load_object(raw):
    def hook(pairs):
        obj = {}
        for key, value in pairs:
            if key in obj:
                raise ValueError("duplicate key")
            obj[key] = value
        return obj

    try:
        value = json.loads(raw, object_pairs_hook=hook)
    except Exception:
        return None
    return value if isinstance(value, dict) else None


def _as_string(obj, key):
    value = obj.get(key)
    return value if isinstance(value, str) else None


def _as_dict(obj, key):
    value = obj.get(key)
    return value if isinstance(value, dict) else None


def _as_bool(obj, key):
    return obj.get(key) is True


def _try_as_long(obj, key):
    value = obj.get(key)
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if INT64_MIN <= value <= INT64_MAX else None
    if isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return None
        if value == int(value) and INT64_MIN <= value <= INT64_MAX:
            return int(value)
    return None


def _is_valid_email(value):
    return isinstance(value, str) and 0 < len(value) <= 254 and EMAIL_RE.match(value) is not None


def extract_native_email(data):
    """Port of WinCredHelper.ExtractNativeEmail: returns a lowercase email or None."""
    try:
        root = _load_object(_decode_strict(data).lstrip("\ufeff"))
        if root is None:
            return None
        if _as_string(root, "auth_method") != "consumer":
            return None
        token = _as_dict(root, "token")
        if token is None or not _as_string(token, "refresh_token"):
            return None

        id_token_email = _as_string(root, "id_token_email")
        if id_token_email:
            return id_token_email.lower() if _is_valid_email(id_token_email) else None

        id_token = _as_string(root, "id_token")
        if not id_token:
            return None
        parts = id_token.split(".")
        if len(parts) != 3 or not JWT_SEGMENT_RE.match(parts[1]):
            return None
        padded = parts[1].replace("-", "+").replace("_", "/")
        padded += "=" * ((4 - len(padded) % 4) % 4)
        try:
            claim_bytes = base64.b64decode(padded, validate=True)
        except (binascii.Error, ValueError):
            return None
        claims = _load_object(_decode_strict(claim_bytes))
        if claims is None:
            return None
        email = _as_string(claims, "email")
        iss = _as_string(claims, "iss")
        email_verified = claims.get("email_verified") is True
        if (_is_valid_email(email) and email_verified
                and iss in ("https://accounts.google.com", "accounts.google.com")):
            return email.lower()
        return None
    except Exception:
        return None


def format_account_bytes(raw_json, expected_id):
    """Port of WinCredHelper.FormatAccountBytes: returns payload bytes or None."""
    try:
        account = _load_object(raw_json.lstrip("\ufeff"))
        if account is None:
            return None
        if _as_string(account, "id") != expected_id:
            return None
        email = _as_string(account, "email")
        if not _is_valid_email(email):
            return None
        if _as_bool(account, "disabled") or _as_bool(account, "banned") or _as_bool(account, "validation_blocked"):
            return None

        token = _as_dict(account, "token")
        if token is None:
            return None
        token_email = _as_string(token, "email")
        if token_email and token_email.lower() != email.lower():
            return None
        access_token = _as_string(token, "access_token")
        refresh_token = _as_string(token, "refresh_token")
        if not access_token or not refresh_token:
            return None

        seconds = _try_as_long(token, "expiry_timestamp")
        if seconds is None:
            return None
        if seconds > 10000000000:
            seconds //= 1000
        if seconds <= 0:
            return None
        try:
            expiry = datetime.fromtimestamp(seconds, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        except (OverflowError, OSError, ValueError):
            return None

        token_out = {
            "access_token": access_token,
            "token_type": "Bearer",
            "refresh_token": refresh_token,
            "expiry": expiry,
            "expires_in": 3599,
        }
        payload = {
            "token": token_out,
            "auth_method": "consumer",
            "id_token_email": email,
        }
        if "id_token" in token and token["id_token"] is not None:
            id_token = _as_string(token, "id_token")
            if id_token is None:
                return None
            payload["id_token"] = id_token

        serialized = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        return serialized.encode("utf-8")
    except Exception:
        return None


def is_safe_account_file(file_path):
    """Port of WinCredHelper.IsSafeAccountFile: reject symlinks/non-regular files and
    any symlinked (or non-directory) ancestor, walking up to the filesystem root."""
    try:
        info = os.lstat(file_path)
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
            return False
        directory = os.path.dirname(os.path.abspath(file_path))
        while True:
            dir_info = os.lstat(directory)
            if stat.S_ISLNK(dir_info.st_mode) or not stat.S_ISDIR(dir_info.st_mode):
                return False
            parent = os.path.dirname(directory)
            if parent == directory:
                break
            directory = parent
        return True
    except OSError:
        return False


def _is_ignorable_background_updater(command_line):
    return (bool(command_line) and bool(command_line.strip())
            and BG_UPDATER_RE.search(command_line) is not None
            and ACP_RE.search(command_line) is None)


def _is_isolated_api_provider_args(args):
    last_value = None
    i = 0
    count = len(args)
    while i < count:
        arg = args[i]
        lower = arg.lower()
        if lower in ("--app-data-dir", "--app_data_dir"):
            if i + 1 < count:
                last_value = args[i + 1]
                i += 2
            else:
                last_value = None
                i += 1
            continue
        if lower.startswith("--app-data-dir=") or lower.startswith("--app_data_dir="):
            last_value = arg[15:]
        i += 1
    return last_value is not None and last_value.lower() == "antigravity-api"


def _status_uid_matches(status_text, uid):
    for line in status_text.splitlines():
        if line.startswith("Uid:"):
            fields = line.split()[1:]
            if not fields:
                return False
            try:
                return all(int(field) == uid for field in fields)
            except ValueError:
                return False
    return False


def scan_agy_pids(proc_root="/proc", uid=None):
    """Linux port of HandleAgyPids: scan /proc for current-UID processes whose
    argv[0] basename is ``agy``, excluding ``--bg-updater`` workers without ``acp``
    and isolated ``antigravity-api`` provider processes whose final
    ``--app-data-dir`` / ``--app_data_dir`` value equals ``antigravity-api``."""
    if uid is None:
        uid = os.getuid()
    pids = []
    try:
        entries = os.listdir(proc_root)
    except OSError:
        return []
    for name in entries:
        if not name.isdigit():
            continue
        pid_dir = os.path.join(proc_root, name)
        try:
            with open(os.path.join(pid_dir, "status"), "r", encoding="utf-8", errors="replace") as handle:
                status_text = handle.read()
        except OSError:
            continue
        if not _status_uid_matches(status_text, uid):
            continue
        try:
            with open(os.path.join(pid_dir, "cmdline"), "rb") as handle:
                raw = handle.read()
        except OSError:
            continue
        if not raw:
            continue
        parts = raw.split(b"\x00")
        if parts and parts[-1] == b"":
            parts = parts[:-1]
        if not parts:
            continue
        argv0 = parts[0].decode("utf-8", errors="surrogateescape")
        if os.path.basename(argv0) != "agy":
            continue
        arg_list = [part.decode("utf-8", errors="replace") for part in parts[1:]]
        command_line = " ".join(part.decode("utf-8", errors="replace") for part in parts)
        if _is_ignorable_background_updater(command_line) or _is_isolated_api_provider_args(arg_list):
            continue
        pids.append(int(name))
    pids.sort()
    return pids


# --------------------------------------------------------------------------- #
# Keyring / fallback storage
# --------------------------------------------------------------------------- #

def fallback_token_path():
    return os.path.join(os.path.expanduser("~"), ".gemini", "antigravity-cli", "antigravity-oauth-token")


def _import_dbus():
    try:
        import dbus  # noqa: PLC0415 - lazy so pure logic stays importable without python3-dbus
        return dbus
    except Exception as exc:
        raise KeyringUnavailable("python3-dbus is not available") from exc


def _ensure_dbus_address():
    # The Paseo Linux daemon may run without DBUS_SESSION_BUS_ADDRESS; derive it
    # from the per-user runtime bus when present.
    if not os.environ.get("DBUS_SESSION_BUS_ADDRESS"):
        bus_path = "/run/user/{}/bus".format(os.getuid())
        if os.path.exists(bus_path):
            os.environ["DBUS_SESSION_BUS_ADDRESS"] = "unix:path={}".format(bus_path)


def _open_keyring():
    """Return (dbus, bus, service_iface, collection, session_path) for an unlocked
    DEFAULT collection (``aliases/default``), or raise KeyringUnavailable.

    Never uses non-default collections and never D-Bus-activates the secret service:
    agy only reads ``aliases/default`` and falls back to the token file otherwise, so
    the plugin must resolve the same authoritative source (v0.7.13)."""
    dbus = _import_dbus()
    _ensure_dbus_address()
    try:
        bus = dbus.SessionBus()
        # Do not auto-activate org.freedesktop.secrets: a D-Bus-activated
        # gnome-keyring can start without a default collection (headless hosts).
        # Only an already-running service is used; otherwise the file fallback
        # applies, exactly like agy's own fallback.
        if not bus.name_has_owner("org.freedesktop.secrets"):
            raise KeyringUnavailable("secret service is not running")
        service = bus.get_object("org.freedesktop.secrets", "/org/freedesktop/secrets")
        service_iface = dbus.Interface(service, "org.freedesktop.Secret.Service")

        try:
            collection_path = service_iface.ReadAlias("default")
        except Exception as exc:
            raise KeyringUnavailable("cannot read default collection alias") from exc
        if not collection_path or collection_path == "/":
            raise KeyringUnavailable("no default collection alias")

        collection = bus.get_object("org.freedesktop.secrets", collection_path)
        collection_props = dbus.Interface(collection, "org.freedesktop.DBus.Properties")
        if collection_props.Get("org.freedesktop.Secret.Collection", "Locked"):
            raise KeyringUnavailable("keyring is locked")

        _output, session_path = service_iface.OpenSession("plain", "")
        return dbus, bus, service_iface, collection, session_path
    except KeyringUnavailable:
        raise
    except Exception as exc:
        raise KeyringUnavailable(str(exc)) from exc


def _search_attributes(dbus):
    return dbus.Dictionary(
        {"service": TARGET_SERVICE, "username": TARGET_USERNAME}, signature="ss"
    )


def _close_session(dbus, bus, session_path):
    """Best-effort close of a Secret Service session so sessions never leak."""
    try:
        session = bus.get_object("org.freedesktop.secrets", session_path)
        dbus.Interface(session, "org.freedesktop.Secret.Session").Close()
    except Exception:
        pass


def read_keyring():
    """Return credential bytes from the unlocked keyring, or None when absent.
    Raises KeyringUnavailable when the keyring cannot be used."""
    dbus, bus, _service_iface, collection, session_path = _open_keyring()
    try:
        collection_iface = dbus.Interface(collection, "org.freedesktop.Secret.Collection")
        # Exact attributes only: an empty-dictionary search can trip D-Bus errors
        # on malformed entries, so it is deliberately avoided.
        found = collection_iface.SearchItems(_search_attributes(dbus))
        items = found[0] if isinstance(found, tuple) else found
        if not items:
            return None
        item = bus.get_object("org.freedesktop.secrets", items[0])
        item_iface = dbus.Interface(item, "org.freedesktop.Secret.Item")
        secret = item_iface.GetSecret(session_path)
        value = bytes(secret[2])
        if len(value) == 0 or len(value) > MAX_BLOB:
            return b""
        return value
    except Exception as exc:
        raise KeyringUnavailable(str(exc)) from exc
    finally:
        _close_session(dbus, bus, session_path)


def write_keyring(payload):
    """CreateItem(replace=True) + byte-level readback. Returns True on verified write.
    Raises KeyringUnavailable when the keyring cannot be used. Never touches the
    fallback file: keeping it in sync is write_credential's job (v0.7.13)."""
    dbus, bus, _service_iface, collection, session_path = _open_keyring()
    try:
        collection_iface = dbus.Interface(collection, "org.freedesktop.Secret.Collection")
        attributes = dbus.Dictionary(
            {
                "service": TARGET_SERVICE,
                "username": TARGET_USERNAME,
                "xdg:schema": KEYRING_SCHEMA,
            },
            signature="ss",
        )
        properties = dbus.Dictionary(
            {
                "org.freedesktop.Secret.Item.Label": KEYRING_LABEL,
                "org.freedesktop.Secret.Item.Attributes": attributes,
            },
            signature="sv",
        )
        secret = dbus.Struct(
            (
                dbus.ObjectPath(session_path),
                dbus.ByteArray(b""),
                dbus.ByteArray(payload),
                KEYRING_CONTENT_TYPE,
            ),
            signature="oayays",
        )
        # Close the write session before any readback (which opens its own session).
        try:
            created = collection_iface.CreateItem(properties, secret, True)
        finally:
            _close_session(dbus, bus, session_path)
        # CreateItem returns (item_path, prompt_path). A non-"/" prompt means the
        # item was NOT created (it needs interactive unlocking); reject without
        # touching the fallback file or attempting readback.
        if not (isinstance(created, (tuple, list)) and len(created) == 2):
            return False
        item_path, prompt_path = str(created[0]), str(created[1])
        if prompt_path != "/" or not item_path or item_path == "/":
            return False
        if read_keyring() != payload:
            return False
        return True
    except Exception:
        return False


def read_fallback():
    """Return fallback file bytes (b"" for empty/oversize). Raises FileNotFoundError
    when absent, OSError when present but unsafe/unreadable."""
    path = fallback_token_path()
    info = os.lstat(path)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise OSError("unsafe fallback token path")
    with open(path, "rb") as handle:
        data = handle.read()
    if len(data) == 0 or len(data) > MAX_BLOB:
        return b""
    return data


def write_fallback(payload):
    """Atomic 0600 write + byte-level readback of the fallback token file."""
    path = fallback_token_path()
    directory = os.path.dirname(path)
    try:
        if os.path.islink(path) or os.path.islink(directory):
            return False
        os.makedirs(directory, exist_ok=True)
        tmp = "{}.{}.tmp".format(path, os.getpid())
        try:
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(fd, payload)
            finally:
                os.close(fd)
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
            with open(path, "rb") as handle:
                readback = handle.read()
            return readback == payload
        finally:
            try:
                if os.path.lexists(tmp):
                    os.unlink(tmp)
            except OSError:
                pass
    except OSError:
        return False


def read_credential():
    """Keyring first (when unlocked), then the fallback file. Returns bytes, or None
    when no credential exists anywhere. OSError propagates as 'unavailable'.

    Resolution mirrors agy exactly (v0.7.13): only the unlocked ``aliases/default``
    collection counts as the keyring source; anything else falls back to the file,
    so the plugin's "current account" is the account agy actually logs in with."""
    try:
        data = read_keyring()
        if data is not None:
            return data
    except KeyringUnavailable:
        pass
    try:
        return read_fallback()
    except FileNotFoundError:
        return None


def write_credential(payload):
    """Write to the keyring when available/unlocked (verified), otherwise atomically
    to the fallback file. Returns True only on a verified write to agy's
    authoritative source.

    v0.7.13 dual-write contract: a verified keyring write is mirrored to the fallback
    file (best-effort) and the file is NEVER deleted — agy reads the keyring first and
    the file when the keyring is unreadable, so both stores must carry the same
    credential. When the keyring is available but the write fails, no file fallback is
    attempted: agy would still read the stale keyring item and shadow the fresh file."""
    if not payload or len(payload) > MAX_BLOB:
        return False
    try:
        if not write_keyring(payload):
            return False
    except KeyringUnavailable:
        return write_fallback(payload)
    # Keyring verified: mirror the same bytes so agy's file fallback never serves a
    # stale credential if the keyring later becomes unreadable. Best-effort — the
    # keyring is authoritative and agy reads it first.
    if not write_fallback(payload):
        print("credential-helper fallback mirror write failed", file=sys.stderr)
    return True


# --------------------------------------------------------------------------- #
# CLI protocol (identical to WinCredHelper.cs)
# --------------------------------------------------------------------------- #

def reply(status, email=None, pids=None):
    result = {"status": status}
    if email is not None:
        result["email"] = email
    if pids is not None:
        result["pids"] = pids
    sys.stdout.write(json.dumps(result, ensure_ascii=False, separators=(",", ":")) + "\n")


def handle_read():
    data = read_credential()
    if data is None:
        reply("not-found")
        return
    email = extract_native_email(data)
    if email is not None:
        reply("ok", email=email)
    else:
        reply("unknown-format")


def handle_write(account_json_path, account_id, state):
    if not UUID_RE.match(account_id) or not account_json_path or not os.path.isabs(account_json_path):
        reply("invalid-input")
        return

    previous = read_credential()
    if previous is not None and extract_native_email(previous) is None:
        reply("unknown-format")
        return

    if not is_safe_account_file(account_json_path):
        reply("incompatible-account")
        return

    size = os.path.getsize(account_json_path)
    if size < 1 or size > MAX_ACCOUNT_FILE_BYTES:
        reply("incompatible-account")
        return

    with open(account_json_path, "r", encoding="utf-8") as handle:
        raw = handle.read()

    payload = format_account_bytes(raw, account_id)
    if payload is None:
        reply("incompatible-account")
        return
    if len(payload) > MAX_BLOB or extract_native_email(payload) is None:
        reply("incompatible-account")
        return

    state["write_attempted"] = True
    reply("verified" if write_credential(payload) else "unknown-result")


def handle_agy_pids():
    reply("ok", pids=scan_agy_pids())


def main(argv):
    state = {"write_attempted": False}
    try:
        if len(argv) == 1 and argv[0] == "read":
            handle_read()
        elif len(argv) == 3 and argv[0] == "write":
            handle_write(argv[1], argv[2], state)
        elif len(argv) == 1 and argv[0] == "agy-pids":
            handle_agy_pids()
        else:
            reply("invalid-input")
    except Exception as exc:
        errno = exc.errno if isinstance(exc, OSError) and exc.errno is not None else "none"
        print(f"credential-helper python {type(exc).__name__} errno={errno}", file=sys.stderr)
        reply("unknown-result" if state["write_attempted"] else "unavailable")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
