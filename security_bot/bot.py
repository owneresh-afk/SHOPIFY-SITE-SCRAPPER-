import asyncio
import os
import secrets
import sqlite3
import string
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

import httpx
from aiogram import Bot, Dispatcher, F
from aiogram.filters import Command
from aiogram.types import Message
from dotenv import load_dotenv

ADMIN_ID = 8731647972
DB_PATH = Path("security_bot.db")
TARGETS_PATH = Path("targets.txt")
PROXY_TIMEOUT_SECONDS = 8.0

ERROR_SIGNATURES = (
    "sql syntax",
    "mariadb",
    "mysql",
    "postgresql",
    "warning: pg_",
)

DORK_FOOTPRINTS = (
    "cart.php?id=",
    "checkout.php?id=",
    "view_item.php?id=",
)


@dataclass
class ProxyState:
    raw: str
    valid: bool


class LicenseDB:
    def __init__(self, db_path: Path) -> None:
        self.conn = sqlite3.connect(db_path)
        self.conn.row_factory = sqlite3.Row
        self._create_tables()

    def _create_tables(self) -> None:
        self.conn.execute(
            """
            CREATE TABLE IF NOT EXISTS licenses (
                license_key TEXT PRIMARY KEY,
                created_by INTEGER NOT NULL,
                redeemed_by INTEGER,
                redeemed_at TEXT
            )
            """
        )
        self.conn.execute(
            """
            CREATE TABLE IF NOT EXISTS proxies (
                user_id INTEGER NOT NULL,
                proxy_url TEXT NOT NULL,
                is_valid INTEGER NOT NULL,
                UNIQUE(user_id, proxy_url)
            )
            """
        )
        self.conn.commit()

    def create_license(self, created_by: int) -> str:
        alphabet = string.ascii_uppercase + string.digits
        token = "-".join("".join(secrets.choice(alphabet) for _ in range(4)) for _ in range(4))
        self.conn.execute(
            "INSERT INTO licenses (license_key, created_by) VALUES (?, ?)",
            (token, created_by),
        )
        self.conn.commit()
        return token

    def redeem_license(self, key: str, user_id: int) -> bool:
        cur = self.conn.execute(
            """
            UPDATE licenses
            SET redeemed_by = ?, redeemed_at = datetime('now')
            WHERE license_key = ? AND redeemed_by IS NULL
            """,
            (user_id, key),
        )
        self.conn.commit()
        return cur.rowcount > 0

    def license_status(self, user_id: int) -> str:
        row = self.conn.execute(
            "SELECT license_key, redeemed_at FROM licenses WHERE redeemed_by = ?",
            (user_id,),
        ).fetchone()
        if not row:
            return "No active license"
        return f"Active key: {row['license_key']} (redeemed at {row['redeemed_at']} UTC)"

    def save_proxy_results(self, user_id: int, results: Iterable[ProxyState]) -> None:
        for item in results:
            self.conn.execute(
                """
                INSERT INTO proxies (user_id, proxy_url, is_valid)
                VALUES (?, ?, ?)
                ON CONFLICT(user_id, proxy_url) DO UPDATE SET is_valid = excluded.is_valid
                """,
                (user_id, item.raw, int(item.valid)),
            )
        self.conn.commit()

    def get_valid_proxies(self, user_id: int) -> list[str]:
        rows = self.conn.execute(
            "SELECT proxy_url FROM proxies WHERE user_id = ? AND is_valid = 1",
            (user_id,),
        ).fetchall()
        return [r["proxy_url"] for r in rows]


def require_admin(message: Message) -> bool:
    return bool(message.from_user and message.from_user.id == ADMIN_ID)


def progress_bar(done: int, total: int, width: int = 5) -> str:
    total = max(total, 1)
    filled = int((done / total) * width)
    return "[" + "▓" * filled + "░" * (width - filled) + "]"


async def validate_proxy(proxy_url: str) -> bool:
    try:
        async with httpx.AsyncClient(proxy=proxy_url, timeout=PROXY_TIMEOUT_SECONDS, follow_redirects=True) as client:
            resp = await client.get("https://www.google.com")
            return resp.status_code == 200
    except Exception:
        return False


async def keyword_expand(seed: str, proxy_url: str) -> list[str]:
    expanded = set()
    async with httpx.AsyncClient(proxy=proxy_url, timeout=PROXY_TIMEOUT_SECONDS) as client:
        for c in string.ascii_lowercase:
            query = f"{seed} {c}"
            r = await client.get("https://suggestqueries.google.com/complete/search", params={"client": "firefox", "q": query})
            if r.status_code == 200 and isinstance(r.json(), list) and len(r.json()) > 1:
                for term in r.json()[1]:
                    expanded.add(str(term))
    return sorted(expanded)


def map_dorks(keywords: list[str]) -> list[str]:
    return [f'"{k}" "{f}"' for k in keywords for f in DORK_FOOTPRINTS]


async def search_index(dorks: list[str], proxy_url: str) -> set[str]:
    # Safety note: this function is intentionally conservative and only stores discovered URLs.
    urls: set[str] = set()
    async with httpx.AsyncClient(proxy=proxy_url, timeout=PROXY_TIMEOUT_SECONDS, follow_redirects=True) as client:
        for dork in dorks:
            r = await client.get("https://duckduckgo.com/html/", params={"q": dork})
            if r.status_code != 200:
                continue
            for token in r.text.split('href="'):
                if token.startswith("http"):
                    urls.add(token.split('"', 1)[0])
    return urls


def fuzz_url(url: str) -> str:
    parsed = urlparse(url)
    params = parse_qsl(parsed.query, keep_blank_values=True)
    fuzzed = [(k, v + "'") for k, v in params]
    return urlunparse(parsed._replace(query=urlencode(fuzzed)))


async def check_error_signatures(urls: list[str], proxy_url: str, progress_cb) -> list[tuple[str, str]]:
    findings: list[tuple[str, str]] = []
    total = len(urls)
    async with httpx.AsyncClient(proxy=proxy_url, timeout=PROXY_TIMEOUT_SECONDS) as client:
        for i, url in enumerate(urls, start=1):
            test_url = fuzz_url(url)
            try:
                resp = await client.get(test_url)
                body = resp.text.lower()
                for sig in ERROR_SIGNATURES:
                    if sig in body:
                        findings.append((url, sig))
                        break
            except Exception:
                pass
            await progress_cb(i, total)
    return findings


async def main() -> None:
    load_dotenv()
    token = os.getenv("BOT_TOKEN")
    if not token:
        raise RuntimeError("BOT_TOKEN missing in .env")

    db = LicenseDB(DB_PATH)
    bot = Bot(token=token)
    dp = Dispatcher()

    @dp.message(Command("start"))
    async def start(message: Message) -> None:
        if not require_admin(message):
            await message.answer("Access denied.")
            return
        await message.answer("Bug Bounty Intelligence Dashboard bot is online.")

    @dp.message(Command("gen"))
    async def gen(message: Message) -> None:
        if not require_admin(message):
            return
        key = db.create_license(message.from_user.id)
        await message.answer(f"New key: `{key}`", parse_mode="Markdown")

    @dp.message(Command("redeem"))
    async def redeem(message: Message) -> None:
        if not message.from_user:
            return
        parts = (message.text or "").split(maxsplit=1)
        if len(parts) < 2:
            await message.answer("Usage: /redeem <license-key>")
            return
        if db.redeem_license(parts[1].strip(), message.from_user.id):
            await message.answer("License activated.")
        else:
            await message.answer("Invalid or already redeemed key.")

    @dp.message(Command("status"))
    async def status(message: Message) -> None:
        if not message.from_user:
            return
        await message.answer(db.license_status(message.from_user.id))

    @dp.message(Command("proxytest"))
    async def proxytest(message: Message) -> None:
        if not message.from_user:
            return
        blob = (message.text or "").split(maxsplit=1)
        if len(blob) < 2:
            await message.answer("Usage: /proxytest <proxy1,proxy2,...>")
            return
        proxies = [p.strip() for p in blob[1].split(",") if p.strip()]
        results = [ProxyState(raw=p, valid=await validate_proxy(p)) for p in proxies]
        db.save_proxy_results(message.from_user.id, results)
        ok = sum(1 for r in results if r.valid)
        await message.answer(f"Valid proxies: {ok}/{len(results)}")

    @dp.message(Command("recon"))
    async def recon(message: Message) -> None:
        if not message.from_user:
            return
        proxies = db.get_valid_proxies(message.from_user.id)
        if not proxies:
            await message.answer("No active validated proxies. Run /proxytest first.")
            return
        parts = (message.text or "").split(maxsplit=1)
        if len(parts) < 2:
            await message.answer("Usage: /recon <seed keyword>")
            return
        seed = parts[1].strip()
        proxy = proxies[0]
        keywords = await keyword_expand(seed, proxy)
        dorks = map_dorks(keywords)
        urls = await search_index(dorks, proxy)
        TARGETS_PATH.write_text("\n".join(sorted(urls)) + "\n", encoding="utf-8")
        await message.answer(f"Recon completed. {len(urls)} unique URLs saved to targets.txt")

    @dp.message(Command("analyze"))
    async def analyze(message: Message) -> None:
        if not message.from_user:
            return
        proxies = db.get_valid_proxies(message.from_user.id)
        if not proxies:
            await message.answer("No active validated proxies. Run /proxytest first.")
            return
        parts = (message.text or "").split(maxsplit=1)
        if len(parts) < 2:
            await message.answer("Usage: /analyze <url1,url2,...>")
            return
        urls = [u.strip() for u in parts[1].split(",") if u.strip()]
        msg = await message.answer("Starting analyzer...")

        async def update(done: int, total: int) -> None:
            await msg.edit_text(f"Scanning {done}/{total} {progress_bar(done, total)}")

        findings = await check_error_signatures(urls, proxies[0], update)
        lines = ["*Vulnerability Report*", f"Scanned: {len(urls)}", f"Findings: {len(findings)}", ""]
        for url, sig in findings:
            lines.append(f"- `{url}` => `{sig}`")
        await bot.send_message(chat_id=ADMIN_ID, text="\n".join(lines), parse_mode="Markdown")
        await message.answer("Report sent to admin.")

    await dp.start_polling(bot)


if __name__ == "__main__":
    asyncio.run(main())
