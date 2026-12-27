/**
 * Lume-API — Cloudflare Worker (estilo PokéAPI)
 *
 * Rotas:
 *   /                         -> lista de coleções
 *   /campus/                  -> listagem paginada (?limit=20&offset=0)
 *   /campus/gragoata/         -> item por slug
 *   /campus/Y21wZ3JhZ29hdGE   -> item por id Base64 (ou nome do arquivo)
 *   /institute/...            -> idem
 *
 * Os dados são lidos do GitHub Pages e cacheados na borda da Cloudflare.
 */

// ====== CONFIGURAÇÃO ======
const ORIGIN = "https://lumeuff.github.io/Lume-Profile-API"; // base do GitHub Pages (sem barra final)
const DATA_PATH = "data";

// rota pública -> pasta dentro de /data (aliases no plural também funcionam)
const COLLECTIONS = {
  campus: "campus",
  institute: "institute",
};
const ALIASES = { campuses: "campus", institutes: "institute" };

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const EDGE_TTL = 3600; // segundos de cache na borda
const BROWSER_TTL = 300; // segundos de cache no navegador

// ====== UTILITÁRIOS ======
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS,
      ...extra,
    },
  });
}

const notFound = (message = "Not found") => json({ error: "not_found", message }, 404);

// minúsculas, sem acentos, só letras/números (chave de comparação)
const norm = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

// slug legível com hífens: "Santo Antônio de Pádua" -> "santo-antonio-de-padua"
const slugify = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

function b64urlDecode(str) {
  try {
    let s = str.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    return atob(s);
  } catch {
    return "";
  }
}

const basename = (p) => String(p ?? "").split("/").pop().replace(/\.json$/i, "");

// remove prefixo semântico (cmp, inst, prt, blcexc, blc) do texto decodificado
const stripPrefix = (s) => s.replace(/^(blcexc|blc|cmp|inst|prt)/, "");

async function fetchOrigin(path) {
  const res = await fetch(`${ORIGIN}/${DATA_PATH}/${path}`, {
    cf: { cacheTtl: EDGE_TTL, cacheEverything: true },
  });
  return res;
}

// ====== ÍNDICES ======
async function loadIndex(folder) {
  const res = await fetchOrigin(`${folder}/index.json`);
  if (!res.ok) throw new Error(`index ${folder} indisponível (${res.status})`);
  const idx = await res.json();
  const results = Array.isArray(idx) ? idx : idx.results || [];

  return results.map((r) => {
    const file = basename(r.file || r.id);
    const id = r.id || file;
    const decoded = stripPrefix(b64urlDecode(file));
    const slug = r.path || slugify(decoded) || file;
    return {
      id,
      name: r.name,
      file: `${file}.json`,
      slug,
      keys: new Set([norm(r.path), norm(r.name), norm(decoded), norm(id), norm(file)].filter(Boolean)),
    };
  });
}

function findEntry(entries, param) {
  const raw = decodeURIComponent(param).replace(/\.json$/i, "");
  // 1) id/arquivo exato (Base64 é case-sensitive)
  let hit = entries.find((e) => e.id === raw || basename(e.file) === raw);
  if (hit) return hit;
  // 2) slug / nome / texto decodificado, ignorando acentos e hífens
  const n = norm(raw);
  return entries.find((e) => e.keys.has(n));
}

// ====== HANDLERS ======
function parsePagination(url) {
  let limit = parseInt(url.searchParams.get("limit"), 10);
  let offset = parseInt(url.searchParams.get("offset"), 10);
  if (!Number.isFinite(limit) || limit < 1) limit = DEFAULT_LIMIT;
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  return { limit: Math.min(limit, MAX_LIMIT), offset };
}

async function handleList(url, route, folder) {
  const entries = await loadIndex(folder);
  const { limit, offset } = parsePagination(url);
  const base = `${url.origin}/${route}/`;
  const page = entries.slice(offset, offset + limit);

  const link = (o) => `${base}?limit=${limit}&offset=${o}`;
  return json({
    count: entries.length,
    next: offset + limit < entries.length ? link(offset + limit) : null,
    previous: offset > 0 ? link(Math.max(0, offset - limit)) : null,
    results: page.map((e) => ({ name: e.name, url: `${base}${e.slug}/` })),
  });
}

// Carrega o campus apontado por um instituto. Ids "prt..." são unidades isoladas
// de Niterói e ficam em campus/partial/; os demais ficam em campus/.
async function loadCampus(id) {
  if (!/^[\w-]+$/.test(id)) return null;
  const dir = b64urlDecode(id).startsWith("prt") ? "campus/partial" : "campus";
  const res = await fetchOrigin(`${dir}/${id}.json`);
  if (res.status === 404) return null;
  // Falha temporária vira 502 (sem cache), em vez de uma resposta incompleta cacheada.
  if (!res.ok) throw new Error(`campus ${id} indisponível (${res.status})`);
  return res.json();
}

// Troca os ponteiros do instituto pelo conteúdo: campus -> "name" do campus e
// occupancy -> "value" do bloco. Os blocos são procurados somente nos campi
// referenciados pelo próprio instituto; ponteiros inexistentes são omitidos.
async function resolveInstitute(data) {
  const campuses = (await Promise.all((data.campus || []).map(loadCampus))).filter(Boolean);
  const values = (data.occupancy || []).flatMap((id) =>
    campuses.map((c) => c.blocks?.[id]?.value).filter(Boolean)
  );
  return {
    ...data,
    campus: campuses.map((c) => c.name),
    occupancy: [...new Set(values)],
  };
}

async function handleItem(param, folder) {
  const entries = await loadIndex(folder);
  const entry = findEntry(entries, param);
  if (!entry) return notFound(`Item "${param}" não encontrado.`);

  // Niterói é um índice de unidades isoladas, não um campus navegável.
  if (folder === "campus" && entry.slug === "niteroi") {
    return notFound(`Item "${param}" não encontrado.`);
  }

  const res = await fetchOrigin(`${folder}/${entry.file}`);
  if (!res.ok) return notFound(`Arquivo de dados de "${param}" não encontrado.`);
  const data = await res.json();
  return json(folder === "institute" ? await resolveInstitute(data) : data);
}

// Normaliza o mapa/lista de partials do índice de Niterói em entradas comparáveis.
function partialEntries(raw) {
  const list = Array.isArray(raw)
    ? raw.map((item) => [item?.id || basename(item?.file), item])
    : Object.entries(raw);
  return list
    .filter(([id]) => id)
    .map(([id, item]) => {
      // "file" aponta para o JSON (ex.: ./partial/<id>.json); "path" é só o slug público.
      const file = basename(item?.file || id);
      const decoded = stripPrefix(b64urlDecode(file));
      return {
        id,
        file,
        keys: new Set(
          [norm(id), norm(file), norm(item?.path), norm(item?.name), norm(decoded)].filter(Boolean)
        ),
      };
    });
}

// /campus/niteroi/<partial> -> cada partial se comporta como um mini campus.
// O arquivo do partial é servido como está; o "location" fica na raiz do próprio
// partial (partials são blocos únicos), sem nenhum tratamento por bloco.
async function handlePartial(campusParam, partialParam, folder) {
  if (folder !== "campus") return notFound();

  const campuses = await loadIndex(folder);
  const campus = findEntry(campuses, campusParam);
  if (!campus || campus.slug !== "niteroi") return notFound();

  const campusRes = await fetchOrigin(`${folder}/${campus.file}`);
  if (!campusRes.ok) return notFound(`Índice do campus "${campusParam}" não encontrado.`);
  const campusData = await campusRes.json();
  const partials = campusData.partial;
  if (!partials || typeof partials !== "object") return notFound();

  const raw = decodeURIComponent(partialParam).replace(/\.json$/i, "");
  const n = norm(raw);
  const entries = partialEntries(partials);
  const entry = entries.find((e) => e.id === raw || e.file === raw) || entries.find((e) => e.keys.has(n));
  if (!entry) return notFound(`Unidade "${partialParam}" não encontrada.`);

  // O caminho vem do índice, mas só aceitamos arquivos dentro de partial/.
  const res = await fetchOrigin(`${folder}/partial/${entry.file}.json`);
  if (!res.ok) return notFound(`Arquivo da unidade "${partialParam}" não encontrado.`);
  return json(await res.json());
}

async function route(request) {
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);

  if (parts.length === 0) {
    const root = {};
    for (const key of Object.keys(COLLECTIONS)) root[key] = `${url.origin}/${key}/`;
    return json(root);
  }

  const key = ALIASES[parts[0]] || parts[0];
  const folder = COLLECTIONS[key];
  if (!folder) return notFound(`Coleção "${parts[0]}" não existe.`);

  if (parts.length === 1) return handleList(url, key, folder);
  if (parts.length === 2) return handleItem(parts[1], folder);
  if (parts.length === 3) return handlePartial(parts[1], parts[2], folder);
  return notFound();
}

// ====== ENTRADA ======
export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ error: "method_not_allowed" }, 405);
    }

    // cache da borda (chave = URL completa, inclui limit/offset)
    const cache = caches.default;
    const cacheKey = new Request(request.url, { method: "GET" });
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    let response;
    try {
      response = await route(request);
    } catch (err) {
      return json({ error: "upstream_error", message: String(err.message || err) }, 502);
    }

    if (response.status === 200) {
      response = new Response(response.body, response);
      response.headers.set(
        "Cache-Control",
        `public, max-age=${BROWSER_TTL}, s-maxage=${EDGE_TTL}`
      );
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
    }
    return response;
  },
};
