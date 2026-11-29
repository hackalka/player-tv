const FILMAFFINITY_HOSTS = new Set([
    'filmaffinity.com',
    'www.filmaffinity.com',
    'm.filmaffinity.com'
]);
const FILM_PATH = /^\/[a-z]{2}\/film\d+\.html$/i;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const UPSTREAM_HEADERS = {
    Accept: 'text/plain',
    'Accept-Language': 'es-ES,es;q=0.9',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
        'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36'
};

function json(data, status, cacheControl) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Cache-Control': cacheControl || 'no-store',
            'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff'
        }
    });
}

function validFilmPage(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.length > 2048) return null;
    let url;
    try { url = new URL(rawUrl); } catch { return null; }
    if (url.protocol !== 'https:' || !FILMAFFINITY_HOSTS.has(url.hostname)
        || (url.port && url.port !== '443') || url.username || url.password
        || !FILM_PATH.test(url.pathname)) return null;
    return new URL(url.pathname, 'https://www.filmaffinity.com');
}

async function readResponseText(response) {
    const declaredLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
        throw new Error('La respuesta de metadatos es demasiado grande');
    }
    if (!response.body) return '';

    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > MAX_RESPONSE_BYTES) {
            await reader.cancel();
            throw new Error('La respuesta de metadatos es demasiado grande');
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8').decode(bytes);
}

function decodeHtml(value) {
    const named = {
        amp: '&', apos: "'", gt: '>', lt: '<', quot: '"', nbsp: ' ',
        aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ',
        uuml: 'ü', ccedil: 'ç', iquest: '¿', iexcl: '¡', Aacute: 'Á', Eacute: 'É',
        Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú', Ntilde: 'Ñ', Uuml: 'Ü', Ccedil: 'Ç',
        hellip: '…'
    };
    return String(value || '').replace(/&(#x[\da-f]+|#\d+|[a-z][a-z0-9]+);/gi, (entity, code) => {
        if (code[0] !== '#') return named[code] || entity;
        const numeric = code[1].toLowerCase() === 'x'
            ? parseInt(code.slice(2), 16)
            : parseInt(code.slice(1), 10);
        return Number.isInteger(numeric) && numeric >= 0 && numeric <= 0x10ffff
            ? String.fromCodePoint(numeric)
            : entity;
    });
}

function plainText(value) {
    return decodeHtml(String(value || '')
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]*>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
}

function cleanSynopsis(value) {
    return plainText(value).split(/\s+(?:Sobre las pel[ií]culas|Fichas con pocos votos|Te pueden interesar|Similitud|Image\s+\d+|Disponible en:)\b/i)[0].trim();
}

function looseSynopsis(value) {
    return cleanSynopsis(String(value || '')
        .replace(/^\s*(?:Sinopsis|Synopsis)\s*:?\s*/i, '')
        .replace(/^\s*(?:G[eé]nero|G[eé]neros|A[nñ]o|Duraci[oó]n)\s*:?\s*[^.]*[.:-]?\s*/i, ''));
}

function parseFilmAffinityGenres(source) {
    const match = String(source || '').match(/\bG[eé]nero\s*:?\s*([\s\S]*?)(?=\s*(?:\||\n\s*(?:Sinopsis|Direcci[oó]n|Guion|Reparto|Duraci[oó]n|Pa[ií]s|A[nñ]o|Cr[eé]ditos)\b|$))/i);
    if (!match) return '';
    const section = match[1].split('|')[0];
    const linked = [...section.matchAll(/\[([^\]]+)\]\([^)]+\)/g)].map(item => plainText(item[1]));
    const values = linked.length ? linked : plainText(section).split(/[.,;]/).map(value => value.trim());
    return [...new Set(values.map(value => value.replace(/^[-•\s]+|\s+$/g, '')).filter(Boolean))].join(', ');
}

function parseFilmAffinityTrailer(source) {
    const section = String(source || '').match(/\bTr[aá]iler\b[\s\S]{0,1200}/i);
    const links = section && section[0].match(/https?:\/\/[^\s)\]"']+/gi) || [];
    for (const link of links) {
        try {
            const url = new URL(link.replace(/[.,;]+$/, ''));
            if (!/(^|\.)youtube(?:-nocookie)?\.com$/i.test(url.hostname) && !/(^|\.)youtu\.be$/i.test(url.hostname)) continue;
            const id = url.searchParams.get('v') || (url.pathname.match(/\/(?:embed|shorts|live)?\/?([\w-]{11})/i) || [])[1] || '';
            if (/^[\w-]{11}$/.test(id)) return id;
        } catch { }
    }
    return '';
}

export function parseFilmAffinityReaderPage(text) {
    const source = String(text || '');
    const synopsisMatch = source.match(/\bSinopsis\s*:?\s*([\s\S]*?)(?=\s*\(FILMAFFINITY\)|\n\s*(?:G[eÃ©]nero|Grupos|Direcci[oÃ³]n|Guion|Reparto|Duraci[oÃ³]n|Pa[iÃ­]s|Cr[eÃ©]ditos|Tr[aÃ¡]iler|Premios)\b|$)/i);
    const synopsis = cleanSynopsis((synopsisMatch && synopsisMatch[1] || '')
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'));
    const titleMatch = source.match(/^Title:\s*(.+)$/mi);
    const year = ((plainText(titleMatch && titleMatch[1]).match(/\b(?:19|20)\d{2}\b/) || [])[0] || '');
    return { source: 'FilmAffinity', description: synopsis, year, genres: parseFilmAffinityGenres(source), trailerKey: parseFilmAffinityTrailer(source) };
}

function parseMicrolinkMetadata(data) {
    const pageText = String(data && (data.page || data.text) || '');
    const sourceText = [pageText, data && data.description].filter(Boolean).join('\n');
    const bodyMatch = sourceText.match(/\bSinopsis\s*:?\s*([\s\S]*?)(?:\s*\(FILMAFFINITY\)|\s+(?:Sobre las pel[ií]culas|Cr[ií]ticas|Reparto|Duraci[oó]n)\b|$)/i);
    let description = cleanSynopsis(bodyMatch && bodyMatch[1]) || looseSynopsis(data && data.description);
    const year = ((plainText(data && data.title).match(/\b(?:19|20)\d{2}\b/) || [])[0] || '');
    return { source: 'FilmAffinity', description, year, genres: parseFilmAffinityGenres(sourceText), trailerKey: parseFilmAffinityTrailer(sourceText) };
}

async function readWithMicrolink(targetUrl) {
    const url = new URL('https://api.microlink.io/');
    url.searchParams.set('url', targetUrl.href);
    url.searchParams.set('data.page.selector', 'body');
    url.searchParams.set('data.page.attr', 'text');
    const response = await fetch(url.href, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Microlink HTTP ${response.status}`);
    const payload = await response.json();
    if (payload.status !== 'success') throw new Error(payload.message || 'Microlink no pudo leer la página');
    return parseMicrolinkMetadata(payload.data || {});
}

async function readWithMarkdownNew(targetUrl) {
    const response = await fetch(`https://markdown.new/${targetUrl.href}`, {
        headers: { Accept: 'text/markdown' }
    });
    if (!response.ok) throw new Error(`markdown.new HTTP ${response.status}`);
    const text = await readResponseText(response);
    return parseFilmAffinityReaderPage(text);
}

export async function onRequest({ request }) {
    if (request.method !== 'GET') {
        return json({ error: 'Método no permitido' }, 405, 'no-store');
    }
    const upstreamUrl = validFilmPage(new URL(request.url).searchParams.get('url'));
    if (!upstreamUrl) {
        return json({ error: 'Se requiere una URL válida de una ficha de FilmAffinity' }, 400, 'no-store');
    }

    let response;
    try {
        response = await fetch(`https://r.jina.ai/${upstreamUrl.href}`, {
            headers: UPSTREAM_HEADERS,
            cf: { cacheTtl: 86400 }
        });
    } catch (error) {
        console.warn('[metadata] Jina Reader no responde; usando Microlink:', error.message);
    }

    if (response && response.ok) {
        try {
            const text = await readResponseText(response);
            const metadata = parseFilmAffinityReaderPage(text);
            if (metadata.description) return json(metadata, 200, 'public, max-age=86400, s-maxage=86400');
        } catch (error) {
            console.warn('[metadata] No se pudo leer Jina Reader; usando Microlink:', error.message);
        }
    } else if (response) {
        console.warn('[metadata] Jina Reader respondió:', response.status, '; usando lectores alternativos');
    }

    try {
        const metadata = await readWithMarkdownNew(upstreamUrl);
        if (metadata.description) return json(metadata, 200, 'public, max-age=86400, s-maxage=86400');
        throw new Error('markdown.new no devolvió una sinopsis');
    } catch (error) {
        console.warn('[metadata] markdown.new no pudo leer FilmAffinity; usando Microlink:', error.message);
    }

    try {
        const metadata = await readWithMicrolink(upstreamUrl);
        if (!metadata.description) throw new Error('Microlink no devolvió una sinopsis');
        return json(metadata, 200, 'public, max-age=86400, s-maxage=86400');
    } catch (error) {
        console.warn('[metadata] Tampoco se pudo leer FilmAffinity con Microlink:', error.message);
        return json({ error: 'No se pudo obtener la sinopsis de FilmAffinity' }, 502, 'no-store');
    }
}
