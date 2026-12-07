import os
import time
import socket
import asyncio
import datetime
import ipaddress
from collections import OrderedDict
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse, urljoin

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

# Carrega variáveis do .env na raiz do projeto
BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")

PORT = int(os.getenv("PORT", "3001"))
DEV_RELOAD = os.getenv("DEV_RELOAD", "false").lower() == "true"

APITUBE_KEY = os.getenv("APITUBE_KEY", "")
GNEWS_KEY = os.getenv("GNEWS_KEY", "")
SUPABASE_URL = os.getenv("SUPABASE_URL", "").rstrip("/")
SUPABASE_KEY = os.getenv("SUPABASE_KEY", "")

SSL_CA_BUNDLE = os.getenv("SSL_CA_BUNDLE", "").strip()
SSL_VERIFY_FLAG = os.getenv("SSL_VERIFY", "true").lower() == "true"
HTTPX_VERIFY = SSL_CA_BUNDLE if SSL_CA_BUNDLE else SSL_VERIFY_FLAG

DEFAULT_RSS_DOMAINS = "tecnoblog.net,rss.tecmundo.com.br,olhardigital.com.br,canaltech.com.br"
RSS_ALLOWED_DOMAINS = {
    d.strip().lower()
    for d in os.getenv("RSS_ALLOWED_DOMAINS", DEFAULT_RSS_DOMAINS).split(",")
    if d.strip()
}

CORS_ORIGINS = [
    o.strip()
    for o in os.getenv("CORS_ORIGINS", "*").split(",")
    if o.strip()
]

# Limites e TTLs
CACHE_TTL = 5 * 60          # 5 minutos (notícias / RSS)
IMAGE_CACHE_TTL = 60 * 60   # 1 hora (imagens em memória)
IMAGE_CACHE_MAX_ITEMS = 80
MAX_RSS_BYTES = 2 * 1024 * 1024    # 2 MB
MAX_IMAGE_BYTES = 5 * 1024 * 1024  # 5 MB
MAX_REDIRECTS = 3

TZ_BRASILIA = datetime.timezone(datetime.timedelta(hours=-3))

# Estado global / Caches
http_client: Optional[httpx.AsyncClient] = None
avisos_cache: list = []
api_cache: dict = {
    "noticias": {},
    "gnews": {},
}
rss_cache: OrderedDict = OrderedDict()
image_cache: OrderedDict = OrderedDict()
hora_cache: dict = {"data": None, "fetched_at": 0.0}


def _is_domain_allowed(hostname: str, allowed_domains: set) -> bool:
    host = hostname.lower().rstrip(".")
    for domain in allowed_domains:
        if host == domain or host.endswith("." + domain):
            return True
    return False


async def validate_external_url(url: str, allowed_domains: Optional[set] = None) -> str:
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise HTTPException(status_code=400, detail="Protocolo inválido. Use http ou https.")

    hostname = parsed.hostname
    if not hostname:
        raise HTTPException(status_code=400, detail="URL sem hostname válido.")

    if allowed_domains is not None and not _is_domain_allowed(hostname, allowed_domains):
        raise HTTPException(status_code=403, detail="Domínio não permitido.")

    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    try:
        addr_info = await asyncio.to_thread(socket.getaddrinfo, hostname, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        raise HTTPException(status_code=502, detail="Não foi possível resolver o host informado.")

    if not addr_info:
        raise HTTPException(status_code=502, detail="Host sem endereço IP válido.")

    for entry in addr_info:
        ip_str = entry[4][0]
        ip_obj = ipaddress.ip_address(ip_str)
        if not ip_obj.is_global:
            raise HTTPException(status_code=403, detail="Acesso a endereços privados/locais bloqueado.")

    return url


async def safe_fetch(
    url: str,
    headers: dict,
    max_bytes: int,
    allowed_domains: Optional[set] = None,
    require_image: bool = False,
) -> tuple[bytes, str, int]:
    if http_client is None:
        raise HTTPException(status_code=503, detail="Cliente HTTP não inicializado.")

    current_url = url
    for _ in range(MAX_REDIRECTS + 1):
        await validate_external_url(current_url, allowed_domains=allowed_domains)
        async with http_client.stream("GET", current_url, headers=headers, follow_redirects=False) as resp:
            if resp.status_code in (301, 302, 303, 307, 308):
                location = resp.headers.get("location")
                if not location:
                    raise HTTPException(status_code=502, detail="Redirecionamento inválido.")
                current_url = urljoin(current_url, location)
                continue

            content_type = resp.headers.get("content-type", "").split(";")[0].strip().lower()
            if require_image:
                if not content_type.startswith("image/") or content_type == "image/svg+xml":
                    raise HTTPException(status_code=415, detail="Conteúdo remoto não é uma imagem permitida.")

            content_length = resp.headers.get("content-length")
            if content_length and content_length.isdigit() and int(content_length) > max_bytes:
                raise HTTPException(status_code=413, detail="Conteúdo excede o limite máximo permitido.")

            chunks = []
            total = 0
            async for chunk in resp.aiter_bytes(chunk_size=16384):
                total += len(chunk)
                if total > max_bytes:
                    raise HTTPException(status_code=413, detail="Conteúdo excede o limite máximo permitido.")
                chunks.append(chunk)

            return b"".join(chunks), content_type or "application/octet-stream", resp.status_code

    raise HTTPException(status_code=502, detail="Número máximo de redirecionamentos excedido.")


async def buscar_avisos_supabase():
    global avisos_cache
    if not SUPABASE_URL or not SUPABASE_KEY or http_client is None:
        print("[Supabase] SUPABASE_URL ou SUPABASE_KEY não configurados no .env.")
        return

    url = f"{SUPABASE_URL}/rest/v1/avisos?select=*&ativo=eq.true&order=ordem.asc"
    headers = {
        "apikey": SUPABASE_KEY,
        "Authorization": f"Bearer {SUPABASE_KEY}",
        "Accept": "application/json",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
    }

    try:
        response = await http_client.get(url, headers=headers, timeout=10.0)
        if response.status_code == 200:
            avisos_cache = response.json()
            print(f"[Supabase] Avisos atualizados: {len(avisos_cache)} itens encontrados.", flush=True)
        else:
            print(f"[Supabase] Erro HTTP {response.status_code}: {response.text}", flush=True)
    except Exception as e:
        print(f"[Supabase] Erro na requisição: {e}", flush=True)


async def background_task():
    executed_slots: set[tuple[datetime.date, int]] = set()
    scheduled_hours = (6, 10, 14)

    while True:
        now = datetime.datetime.now(TZ_BRASILIA)
        slot = (now.date(), now.hour)

        # Limpa registros de dias anteriores
        if len(executed_slots) > 10:
            executed_slots = {s for s in executed_slots if s[0] == now.date()}

        if now.hour in scheduled_hours and now.minute < 2 and slot not in executed_slots:
            executed_slots.add(slot)
            print(f"[Agendamento] Atualizando avisos programados para as {now.hour:02d}:00 (BRT)...", flush=True)
            await buscar_avisos_supabase()

        await asyncio.sleep(30)


@asynccontextmanager
async def lifespan(app: FastAPI):
    global http_client
    http_client = httpx.AsyncClient(
        verify=HTTPX_VERIFY,
        timeout=httpx.Timeout(10.0, connect=5.0),
        limits=httpx.Limits(max_keepalive_connections=20, max_connections=50),
    )
    await buscar_avisos_supabase()
    task = asyncio.create_task(background_task())
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        await http_client.aclose()
        http_client = None


app = FastAPI(lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=CORS_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    return response


@app.get("/api/noticias")
async def get_noticias(topic: str = "tecnologia technology tech", lang: str = "pt,en", count: str = "20"):
    if not APITUBE_KEY:
        raise HTTPException(status_code=503, detail="APITUBE_KEY não configurada.")

    now = time.time()
    cache_key = (topic, lang, count)
    cached = api_cache["noticias"].get(cache_key)
    if cached and (now - cached["timestamp"] < CACHE_TTL):
        return JSONResponse(content=cached["data"])

    params = {
        "title": topic,
        "language.code": lang,
        "per_page": count,
        "sort_by": "published_at",
    }
    url = "https://api.apitube.io/v1/news/everything"

    try:
        response = await http_client.get(
            url,
            params=params,
            headers={"X-API-Key": APITUBE_KEY, "Accept": "application/json"},
            timeout=10.0,
        )
        if response.status_code == 200:
            data = response.json()
            if len(api_cache["noticias"]) >= 20:
                api_cache["noticias"].clear()
            api_cache["noticias"][cache_key] = {"data": data, "timestamp": now}
            return JSONResponse(content=data)
        raise HTTPException(status_code=response.status_code, detail="Erro na API APITube.")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Falha ao consultar APITube: {e}")


@app.get("/api/gnews")
async def get_gnews(q: str = "tecnologia", lang: str = "pt", country: str = "br", max_items: str = "15"):
    now = time.time()
    cache_key = (q, lang, country, max_items)
    cached = api_cache["gnews"].get(cache_key)
    if cached and (now - cached["timestamp"] < CACHE_TTL):
        return JSONResponse(content=cached["data"])

    if GNEWS_KEY and http_client is not None:
        params = {
            "q": q,
            "lang": lang,
            "country": country,
            "max": max_items,
            "apikey": GNEWS_KEY,
        }
        url = "https://gnews.io/api/v4/search"

        try:
            response = await http_client.get(
                url,
                params=params,
                headers={"Accept": "application/json", "User-Agent": "PainelSENAI/2.0"},
                timeout=10.0,
            )
            if response.status_code == 200:
                data = response.json()
                if len(api_cache["gnews"]) >= 20:
                    api_cache["gnews"].clear()
                api_cache["gnews"][cache_key] = {"data": data, "timestamp": now}
                return JSONResponse(content=data)
        except Exception:
            pass

    # Fallback local se erro ou chave ausente
    fallback = {
        "articles": [
            {
                "title": "Indústria 4.0: SENAI lidera inovações tecnológicas",
                "description": "Avanços em inteligência artificial e robótica transformam o ensino no país.",
                "image": "",
                "url": "#",
                "publishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "source": {"name": "Portal da Indústria"},
            },
            {
                "title": "Nova plataforma digital conecta alunos e mercado",
                "description": "Ferramentas interativas facilitam o acesso à informação em tempo real nas escolas.",
                "image": "",
                "url": "#",
                "publishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "source": {"name": "Tech News"},
            },
        ]
    }
    return JSONResponse(content=fallback)


@app.get("/api/get-avisos")
async def get_avisos(response: Response):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, proxy-revalidate"
    return {"articles": avisos_cache}


@app.get("/api/rss")
async def get_rss(url: str):
    if not url:
        raise HTTPException(status_code=400, detail="Parâmetro url é obrigatório.")

    now = time.time()
    cached = rss_cache.get(url)
    if cached and (now - cached["timestamp"] < CACHE_TTL):
        rss_cache.move_to_end(url)
        return Response(
            content=cached["content"],
            media_type="application/xml; charset=utf-8",
            headers={"Cache-Control": "public, max-age=180"},
        )

    headers = {
        "User-Agent": "Mozilla/5.0 (compatible; PainelSENAI/2.0)",
        "Accept": "application/rss+xml, application/xml, text/xml, */*",
    }
    try:
        content, _, status_code = await safe_fetch(
            url=url,
            headers=headers,
            max_bytes=MAX_RSS_BYTES,
            allowed_domains=RSS_ALLOWED_DOMAINS,
            require_image=False,
        )
        if status_code == 200:
            rss_cache[url] = {"content": content, "timestamp": now}
            rss_cache.move_to_end(url)
            while len(rss_cache) > 30:
                rss_cache.popitem(last=False)

        return Response(
            content=content,
            media_type="application/xml; charset=utf-8",
            status_code=status_code,
            headers={"Cache-Control": "public, max-age=180"},
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Falha ao buscar RSS: {e}")


@app.get("/api/image-proxy")
async def image_proxy(url: str):
    if not url:
        raise HTTPException(status_code=400, detail="Parâmetro url é obrigatório.")

    now = time.time()
    cached = image_cache.get(url)
    if cached and (now - cached["timestamp"] < IMAGE_CACHE_TTL):
        image_cache.move_to_end(url)
        return Response(
            content=cached["content"],
            media_type=cached["content_type"],
            headers={
                "Cache-Control": "public, max-age=86400",
                "Content-Security-Policy": "sandbox",
            },
        )

    try:
        content, content_type, status_code = await safe_fetch(
            url=url,
            headers={"User-Agent": "Mozilla/5.0 (compatible; PainelSENAI/2.0)"},
            max_bytes=MAX_IMAGE_BYTES,
            allowed_domains=None,
            require_image=True,
        )
        if status_code == 200:
            image_cache[url] = {
                "content": content,
                "content_type": content_type,
                "timestamp": now,
            }
            image_cache.move_to_end(url)
            while len(image_cache) > IMAGE_CACHE_MAX_ITEMS:
                image_cache.popitem(last=False)

        return Response(
            content=content,
            media_type=content_type,
            status_code=status_code,
            headers={
                "Cache-Control": "public, max-age=86400",
                "Content-Security-Policy": "sandbox",
            },
        )
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Falha ao buscar imagem: {e}")


@app.get("/api/hora-brasilia")
async def get_hora_brasilia():
    now_mono = time.time()
    if hora_cache["data"] and (now_mono - hora_cache["fetched_at"] < 30):
        elapsed = int(now_mono - hora_cache["fetched_at"])
        unixtime = hora_cache["data"]["unixtime"] + elapsed
        dt = datetime.datetime.fromtimestamp(unixtime, tz=TZ_BRASILIA)
        return {"datetime": dt.isoformat(), "unixtime": unixtime}

    if http_client is not None:
        try:
            response = await http_client.get(
                "https://worldtimeapi.org/api/timezone/America/Sao_Paulo",
                timeout=5.0,
            )
            if response.status_code == 200:
                data = response.json()
                result = {"datetime": data["datetime"], "unixtime": int(data["unixtime"])}
                hora_cache["data"] = result
                hora_cache["fetched_at"] = now_mono
                return result
        except Exception as e:
            print(f"[Hora Brasília] Erro ao buscar da internet, usando fallback local: {e}", flush=True)

    now_dt = datetime.datetime.now(TZ_BRASILIA)
    return {
        "datetime": now_dt.isoformat(),
        "unixtime": int(now_dt.timestamp()),
    }


# Monta o frontend caso exista
frontend_root = (BASE_DIR / "frontend").resolve()
if frontend_root.exists():
    app.mount("/static", StaticFiles(directory=str(frontend_root)), name="static")

    @app.get("/{full_path:path}")
    async def serve_frontend(full_path: str):
        clean_rel = full_path.lstrip("/\\")
        if clean_rel:
            candidate = (frontend_root / clean_rel).resolve()
            if not candidate.is_relative_to(frontend_root):
                raise HTTPException(status_code=403, detail="Acesso negado.")
            if candidate.exists() and candidate.is_file():
                response = FileResponse(candidate)
                if candidate.suffix.lower() in (".mp3", ".png", ".jpg", ".jpeg", ".webp", ".ico"):
                    response.headers["Cache-Control"] = "public, max-age=86400"
                else:
                    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
                return response

        response = FileResponse(frontend_root / "index.html")
        response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
        return response


if __name__ == "__main__":
    import uvicorn

    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("8.8.8.8", 80))
        local_ip = s.getsockname()[0]
    except Exception:
        local_ip = "127.0.0.1"
    finally:
        s.close()

    print("\n[OK] Proxy SENAI rodando em Python (FastAPI)!")
    print(f"   Local:   http://localhost:{PORT}")
    print(f"   Rede:    http://{local_ip}:{PORT}")
    print(f"   SSL:     {HTTPX_VERIFY}")
    print(f"   Reload:  {DEV_RELOAD}")
    print("\n[ROTAS]:")
    print("   /api/get-avisos    -> Supabase Cache (BRT 06h/10h/14h)")
    print("   /api/rss           -> RSS proxy (Allowlist + Cache 5m)")
    print("   /api/image-proxy   -> Image proxy (Anti-SSRF + Cache 1h)")
    print("   /api/hora-brasilia -> Hora oficial (Cache 30s)\n", flush=True)

    uvicorn.run("main:app", host="0.0.0.0", port=PORT, reload=DEV_RELOAD)
