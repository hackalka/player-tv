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

function mergeMetadata(primary, fallback) {
    if (!fallback) return primary;
    const merged = { ...fallback, ...primary };
    for (const field of ['description', 'year', 'rating', 'genres', 'title', 'poster', 'backdrop', 'runtime', 'tmdbId', 'type']) {
        if (!primary[field] && fallback[field]) merged[field] = fallback[field];
    }
    return merged;
}

function titleOnlyMetadata(title, mediaType, existingDescription) {
    const cleanTitle = String(title || '').trim();
    const year = ((cleanTitle.match(/\b(?:19|20)\d{2}\b/) || [])[0] || '');
    return {
        source: 'Catálogo', title: cleanTitle,
        description: String(existingDescription || '').trim().slice(0, 3000)
            || (year ? `Año de estreno: ${year}.` : `Título: ${cleanTitle}.`),
        year, genres: '', type: mediaType || ''
    };
}

function tmdbCredentials(env) {
    const token = String(env && (env.TMDB_TOKEN || env.TMDB_READ_ACCESS_TOKEN) || '').trim();
    const key = String(env && (env.TMDB_KEY || env.TMDB_API_KEY) || '').trim();
    return token || key ? { token, key } : null;
}

function normalizeTmdbTitle(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/\b(?:19|20)\d{2}\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function tmdbTitleScore(query, candidate) {
    const q = normalizeTmdbTitle(query);
    const c = normalizeTmdbTitle(candidate);
    if (!q || !c) return 0;
    if (q === c) return 1;
    if (c.startsWith(q) || q.startsWith(c)) return 0.9;
    const stopWords = new Set(['a', 'an', 'and', 'de', 'del', 'el', 'la', 'las', 'los', 'of', 'the', 'un', 'una', 'y']);
    const qWords = new Set(q.split(' ').filter(word => word.length > 1 && !stopWords.has(word)));
    const cWords = new Set(c.split(' ').filter(word => word.length > 1 && !stopWords.has(word)));
    const overlap = [...qWords].filter(word => cWords.has(word)).length;
    return qWords.size && cWords.size ? overlap / Math.max(qWords.size, cWords.size) : 0;
}

async function findTmdbMetadata(title, env, requestedType) {
    const credentials = tmdbCredentials(env);
    const query = String(title || '').trim()
        .replace(/\[[^\]]*(?:\d{3,4}p|4k|bluray|webrip|latino|castellano)[^\]]*\]/ig, ' ')
        .replace(/\b(?:19|20)\d{2}\b/g, ' ')
        .replace(/\b(?:2160p|1080p|720p|480p|4k|uhd|hdr10?|bluray|brrip|webrip|dvdrip|hdtv|x26[45]|h26[45]|hevc|aac|ac3|dts|latino|castellano|spanish|english|subs?)\b/ig, ' ')
        .replace(/[()[\]{}]+/g, ' ')
        .replace(/\s{2,}/g, ' ').trim().slice(0, 160);
    if (!query) return null;
    if (!credentials) {
        console.warn('[metadata] Falta TMDB_TOKEN/TMDB_KEY en el entorno de Pages.');
        return null;
    }
    const types = requestedType === 'movie' || requestedType === 'tv' ? [requestedType] : ['movie', 'tv'];
    const fetchTmdb = async (path, params) => {
        const url = new URL(`https://api.themoviedb.org/3${path}`);
        Object.entries(params || {}).forEach(([key, value]) => url.searchParams.set(key, value));
        const headers = { accept: 'application/json' };
        if (credentials.token) headers.Authorization = `Bearer ${credentials.token}`;
        else url.searchParams.set('api_key', credentials.key);
        const response = await fetch(url.href, { headers, signal: AbortSignal.timeout(7000) });
        if (!response.ok) throw new Error(`TMDB HTTP ${response.status}`);
        return response.json();
    };
    const searches = await Promise.all(types.flatMap(type => ['es-ES', 'en-US'].map(async language => {
        try {
            const data = await fetchTmdb(`/search/${type}`, {
                language, include_adult: 'false', query
            });
            return (data.results || []).map(result => ({ result, type }));
        } catch (error) {
            console.warn('[metadata] Falló la búsqueda TMDB:', error.message);
            return [];
        }
    })));
    const candidates = searches.flat().map(({ result, type }) => {
        const titleFields = [result.title, result.name, result.original_title, result.original_name];
        const score = Math.max(...titleFields.map(value => tmdbTitleScore(query, value)), 0);
        return { result, type, score };
    }).filter(candidate => candidate.score >= 0.5)
        .sort((a, b) => b.score - a.score || (b.result.popularity || 0) - (a.result.popularity || 0));
    const hit = candidates[0];
    if (!hit) return null;
    let details = {};
    try { details = await fetchTmdb(`/${hit.type}/${hit.result.id}`, { language: 'es-ES' }); }
    catch (error) { console.warn('[metadata] Falló el detalle TMDB en español:', error.message); }
    if (!details.overview) {
        try {
            const english = await fetchTmdb(`/${hit.type}/${hit.result.id}`, { language: 'en-US' });
            details = Object.assign({}, english, details);
            if (!details.overview) details.overview = english.overview || '';
        } catch { }
    }
    const releaseDate = details.release_date || details.first_air_date || hit.result.release_date || hit.result.first_air_date || '';
    const posterPath = details.poster_path || hit.result.poster_path || '';
    const backdropPath = details.backdrop_path || hit.result.backdrop_path || '';
    const overview = details.overview || hit.result.overview || '';
    const genres = (details.genres || []).map(genre => genre.name).filter(Boolean);
    if (!overview && !posterPath && !backdropPath && !releaseDate && !genres.length) return null;
    return {
        source: 'TMDB', title: details.title || details.name || hit.result.title || hit.result.name || query,
        description: overview,
        year: ((String(releaseDate).match(/^(\d{4})/) || [])[1] || ''),
        rating: (details.vote_average || hit.result.vote_average) ? String(Math.round((details.vote_average || hit.result.vote_average) * 10) / 10) : '',
        genres: genres.join(', '),
        poster: posterPath ? `https://image.tmdb.org/t/p/w500${posterPath}` : '',
        backdrop: backdropPath ? `https://image.tmdb.org/t/p/w1280${backdropPath}` : '',
        tmdbId: details.id || hit.result.id, type: hit.type,
        runtime: details.runtime || (details.episode_run_time && details.episode_run_time[0]) || 0
    };
}

async function findFilmAffinityPage(title) {
    const query = String(title || '').trim().replace(/\[[^\]]*(?:\d{3,4}p|4k|bluray|webrip|latino|castellano)[^\]]*\]/ig, ' ')
        .replace(/\b(?:2160p|1080p|720p|480p|4k|uhd|bluray|brrip|webrip|dvdrip|hdtv|x26[45]|h26[45]|hevc|latino|castellano|spanish|english|subs?)\b/ig, ' ')
        .replace(/\s{2,}/g, ' ').trim().slice(0, 160);
    if (!query) return null;
    const searchUrl = new URL('https://www.filmaffinity.com/es/search.php');
    searchUrl.searchParams.set('stext', query);
    searchUrl.searchParams.set('stype', 'title');
    const texts = [];
    for (const read of [
        async () => {
            const response = await fetch(`https://r.jina.ai/${searchUrl.href}`, { headers: UPSTREAM_HEADERS });
            if (!response.ok) throw new Error(`Jina search HTTP ${response.status}`);
            return readResponseText(response);
        },
        async () => {
            const response = await fetch(searchUrl.href, { headers: UPSTREAM_HEADERS });
            if (!response.ok) throw new Error(`FilmAffinity search HTTP ${response.status}`);
            return readResponseText(response);
        }
    ]) {
        try {
            const text = await read();
            texts.push(text);
            if (/filmaffinity\.com\/[a-z]{2}\/film\d+\.html/i.test(text)) break;
        } catch (error) {
            console.warn('[metadata] Falló una búsqueda de FilmAffinity:', error.message);
        }
    }
    const found = [];
    const addCandidate = (titleText, rawUrl) => {
        let url;
        try { url = validFilmPage(new URL(decodeHtml(rawUrl), searchUrl.href).href); } catch { }
        if (url && !found.some(result => result.url.href === url.href)) {
            found.push({ title: plainText(titleText), url });
        }
    };
    for (const text of texts) {
        for (const match of text.matchAll(/\[([^\]]+)\]\((https?:\/\/(?:www\.|m\.)?filmaffinity\.com\/[a-z]{2}\/film\d+\.html[^)]*)\)/gi)) {
            addCandidate(match[1], match[2]);
        }
        for (const match of text.matchAll(/\[([^\]]+)\]\((\/[a-z]{2}\/film\d+\.html[^)]*)\)/gi)) {
            addCandidate(match[1], match[2]);
        }
        for (const match of text.matchAll(/<a\b[^>]*href\s*=\s*(["'])(https?:\/\/(?:www\.|m\.)?filmaffinity\.com\/[a-z]{2}\/film\d+\.html[^"']*)\1[^>]*>([\s\S]*?)<\/a>/gi)) {
            addCandidate(match[3], match[2]);
        }
        for (const match of text.matchAll(/<a\b[^>]*href\s*=\s*(["'])(\/[a-z]{2}\/film\d+\.html[^"']*)\1[^>]*>([\s\S]*?)<\/a>/gi)) {
            addCandidate(match[3], match[2]);
        }
        for (const match of text.matchAll(/https?:\/\/(?:www\.|m\.)?filmaffinity\.com\/[a-z]{2}\/film\d+\.html[^\s)\]"']*/gi)) {
            addCandidate('', match[0]);
        }
    }
    const normalize = value => plainText(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase().replace(/\b(?:19|20)\d{2}\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const wanted = normalize(query);
    const matchesTitle = value => {
        const candidate = normalize(value);
        if (!candidate) return false;
        if (candidate === wanted || candidate.startsWith(wanted) || wanted.startsWith(candidate)) return true;
        const wantedWords = new Set(wanted.split(' ').filter(word => word.length > 2));
        const candidateWords = new Set(candidate.split(' ').filter(word => word.length > 2));
        const overlap = [...candidateWords].filter(word => wantedWords.has(word)).length;
        return Math.min(wantedWords.size, candidateWords.size) >= 2 && overlap >= Math.min(wantedWords.size, candidateWords.size) - 1;
    };
    const chosen = found.find(result => result.title && normalize(result.title) === wanted)
        || found.find(result => result.title && matchesTitle(result.title))
        || (found.length === 1 ? found[0] : null);
    return chosen ? chosen.url : null;
}

async function findWikipediaMetadata(title, mediaType) {
    const query = String(title || '').trim()
        .replace(/\[[^\]]*(?:\d{3,4}p|4k|bluray|webrip|latino|castellano)[^\]]*\]/ig, ' ')
        .replace(/\b(?:2160p|1080p|720p|480p|4k|uhd|bluray|brrip|webrip|dvdrip|hdtv|x26[45]|h26[45]|hevc|latino|castellano|spanish|english|subs?)\b/ig, ' ')
        .replace(/[()[\]{}]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 160);
    if (!query) return null;
    const requestedYear = ((String(title).match(/\b(?:19|20)\d{2}\b/) || [])[0] || '');
    const headers = { Accept: 'application/json', 'User-Agent': 'TvPlayerMetadata/1.0 (film information lookup)' };
    const fetchJson = async url => {
        const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`Wikipedia HTTP ${response.status}`);
        return response.json();
    };

    for (const language of ['es', 'en']) {
        try {
            const searchQuery = query + (mediaType === 'movie' ? ' película' : mediaType === 'tv' ? ' serie de televisión' : '');
            const searchUrl = new URL(`https://${language}.wikipedia.org/w/api.php`);
            searchUrl.search = new URLSearchParams({
                action: 'query', list: 'search', srsearch: searchQuery, srlimit: '5',
                format: 'json', utf8: '1'
            });
            const search = await fetchJson(searchUrl.href);
            const results = (search.query && search.query.search) || [];
            const candidate = results.map(result => {
                const score = tmdbTitleScore(query, result.title);
                const yearMatch = requestedYear && String(result.title).includes(requestedYear);
                return { result, score: score + (yearMatch ? 0.15 : 0) };
            }).sort((a, b) => b.score - a.score)[0];
            if (!candidate || candidate.score < 0.85) continue;

            const pageUrl = new URL(`https://${language}.wikipedia.org/w/api.php`);
            pageUrl.search = new URLSearchParams({
                action: 'query', prop: 'extracts|pageimages|pageprops', exintro: '1',
                explaintext: '1', piprop: 'thumbnail', pithumbsize: '500', redirects: '1',
                titles: candidate.result.title, format: 'json', utf8: '1'
            });
            const pageData = await fetchJson(pageUrl.href);
            const page = Object.values((pageData.query && pageData.query.pages) || {})[0];
            if (!page || page.missing !== undefined) continue;
            const description = plainText(page.extract || '').slice(0, 3000);
            let year = ((String(candidate.result.title + ' ' + description).match(/\b(?:19|20)\d{2}\b/) || [])[0] || '');
            const genres = [];
            const entityId = page.pageprops && page.pageprops.wikibase_item;
            if (entityId) {
                try {
                    const entityUrl = new URL('https://www.wikidata.org/w/api.php');
                    entityUrl.search = new URLSearchParams({ action: 'wbgetentities', ids: entityId, props: 'claims', format: 'json' });
                    const entityData = await fetchJson(entityUrl.href);
                    const claims = entityData.entities && entityData.entities[entityId] && entityData.entities[entityId].claims || {};
                    const release = (claims.P577 || []).find(claim => claim.mainsnak && claim.mainsnak.datavalue);
                    const releaseTime = release && release.mainsnak.datavalue.value && release.mainsnak.datavalue.value.time;
                    if (releaseTime) year = (String(releaseTime).match(/\b(?:19|20)\d{2}\b/) || [])[0] || year;
                    const genreIds = [...new Set((claims.P136 || []).map(claim => claim.mainsnak && claim.mainsnak.datavalue && claim.mainsnak.datavalue.value && claim.mainsnak.datavalue.value.id).filter(Boolean))].slice(0, 6);
                    if (genreIds.length) {
                        const labelsUrl = new URL('https://www.wikidata.org/w/api.php');
                        labelsUrl.search = new URLSearchParams({ action: 'wbgetentities', ids: genreIds.join('|'), props: 'labels', languages: 'es|en', format: 'json' });
                        const labelsData = await fetchJson(labelsUrl.href);
                        for (const id of genreIds) {
                            const labels = labelsData.entities && labelsData.entities[id] && labelsData.entities[id].labels || {};
                            const label = (labels.es && labels.es.value) || (labels.en && labels.en.value);
                            if (label) genres.push(label);
                        }
                    }
                } catch (error) {
                    console.warn('[metadata] Wikidata no devolvió todos los campos:', error.message);
                }
            }
            if (!description && !year && !genres.length) continue;
            return {
                source: 'Wikipedia', title: candidate.result.title,
                description, year, genres: [...new Set(genres)].join(', '),
                poster: page.thumbnail && page.thumbnail.source || ''
            };
        } catch (error) {
            console.warn(`[metadata] Wikipedia ${language} no disponible:`, error.message);
        }
    }
    return null;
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
    let synopsis = cleanSynopsis((synopsisMatch && synopsisMatch[1] || '')
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'));
    if (!synopsis) {
        const explicitDescription = source.match(/^(?:Meta\s+)?Description\s*:\s*(.+)$/mi);
        if (explicitDescription) synopsis = cleanSynopsis(explicitDescription[1]);
    }
    if (!synopsis) {
        const body = source.split(/^Markdown Content:\s*$/mi).pop() || source;
        const paragraphs = body.split(/\n\s*\n/).map(value => value
            .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/^\s*#+\s*/gm, '')
            .replace(/\s+/g, ' ').trim())
            .filter(value => value && !/^(?:Title|URL Source|G[eé]neros?|A[nñ]o|Duración|Dirección|Reparto|Pa[ií]s|Rating|Puntuación)\s*:/i.test(value));
        const candidate = paragraphs.find(value => value.length >= 50);
        if (candidate) synopsis = cleanSynopsis(candidate);
    }
    const titleMatch = source.match(/^Title:\s*(.+)$/mi);
    const title = plainText(titleMatch && titleMatch[1]);
    const year = ((title.match(/\b(?:19|20)\d{2}\b/) || [])[0] || '');
    const posterMatch = source.match(/!\[[^\]]*\]\((https?:\/\/[^)]+)\)/i);
    const posterUrl = posterMatch && posterMatch[1];
    let poster = '';
    try {
        const imageUrl = new URL(posterUrl);
        if (imageUrl.protocol === 'https:' && /(^|\.)filmaffinity\.com$/i.test(imageUrl.hostname)) poster = imageUrl.href;
    } catch { }
    const metadata = { source: 'FilmAffinity', title, description: synopsis, year };
    if (poster) metadata.poster = poster;
    const genres = parseFilmAffinityGenres(source);
    const trailerKey = parseFilmAffinityTrailer(source);
    if (genres) metadata.genres = genres;
    if (trailerKey) metadata.trailerKey = trailerKey;
    return metadata;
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

async function readWithFilmAffinityHtml(targetUrl) {
    const response = await fetch(targetUrl.href, { headers: UPSTREAM_HEADERS });
    if (!response.ok) throw new Error(`FilmAffinity HTTP ${response.status}`);
    const html = await readResponseText(response);
    const tags = html.match(/<meta\b[^>]*>/gi) || [];
    const readAttribute = (tag, name) => {
        const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(["'])(.*?)\\1`, 'i'));
        return match ? match[2] : '';
    };
    const metaValue = (...keys) => {
        for (const tag of tags) {
            const key = (readAttribute(tag, 'property') || readAttribute(tag, 'name')).toLowerCase();
            if (keys.includes(key)) return readAttribute(tag, 'content');
        }
        return '';
    };
    const description = plainText(metaValue('og:description', 'description', 'twitter:description'));
    if (!description) throw new Error('La ficha no incluyó una sinopsis en sus metadatos');
    const title = plainText(metaValue('og:title', 'twitter:title'));
    let poster = '';
    try {
        const imageUrl = new URL(metaValue('og:image', 'twitter:image'));
        if (imageUrl.protocol === 'https:' && /(^|\.)filmaffinity\.com$/i.test(imageUrl.hostname)) poster = imageUrl.href;
    } catch { }
    return {
        source: 'FilmAffinity', description, title,
        year: ((title.match(/\b(?:19|20)\d{2}\b/) || [])[0] || ''),
        poster, genres: '', trailerKey: ''
    };
}

export async function onRequest({ request, env }) {
    if (request.method !== 'GET') {
        return json({ error: 'Método no permitido' }, 405, 'no-store');
    }
    const params = new URL(request.url).searchParams;
    const rawUrl = params.get('url');
    const title = String(params.get('title') || '').trim();
    const existingDescription = String(params.get('description') || '').trim();
    const mediaType = params.get('type');
    const forceRefresh = params.get('refresh') === '1';
    const successResponse = metadata => json(metadata, 200, forceRefresh || !String(metadata && metadata.description || '').trim() || metadata.source === 'Catálogo'
        ? 'no-store' : 'public, max-age=86400, s-maxage=86400');
    let upstreamUrl = validFilmPage(rawUrl);
    let tmdbFallback = null;
    if (rawUrl && !upstreamUrl) {
        return json({ error: 'Se requiere una URL válida de una ficha de FilmAffinity' }, 400, 'no-store');
    }
    if (title) {
        try {
            const metadata = await findTmdbMetadata(title, env, mediaType);
            if (metadata && metadata.description) return successResponse(metadata);
            tmdbFallback = metadata;
        } catch (error) {
            console.warn('[metadata] TMDB title lookup failed:', error.message);
        }
    }
    if (!upstreamUrl && title) {
        try { upstreamUrl = await findFilmAffinityPage(title); }
        catch (error) { console.warn('[metadata] FilmAffinity title lookup failed:', error.message); }
    }
    if (!upstreamUrl) {
        if (title) {
            try {
                const metadata = await findWikipediaMetadata(title, mediaType);
                if (metadata) return successResponse(mergeMetadata(metadata, tmdbFallback));
            } catch (error) {
                console.warn('[metadata] Wikipedia title lookup failed:', error.message);
            }
        }
        if (tmdbFallback) return successResponse(mergeMetadata(titleOnlyMetadata(title, mediaType, existingDescription), tmdbFallback));
        if (title) return successResponse(titleOnlyMetadata(title, mediaType, existingDescription));
        return json({ error: 'No se encontró una ficha de FilmAffinity para este título' }, 404, 'no-store');
    }    let response;
    try {
        response = await fetch(`https://r.jina.ai/${upstreamUrl.href}`, forceRefresh ? {
            headers: { ...UPSTREAM_HEADERS, 'Cache-Control': 'no-cache' }
        } : {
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
            if (metadata.description) return successResponse(mergeMetadata(metadata, tmdbFallback));
        } catch (error) {
            console.warn('[metadata] No se pudo leer Jina Reader; usando Microlink:', error.message);
        }
    } else if (response) {
        console.warn('[metadata] Jina Reader respondió:', response.status, '; usando lectores alternativos');
    }

    try {
        const metadata = await readWithMarkdownNew(upstreamUrl);
        if (metadata.description) return successResponse(mergeMetadata(metadata, tmdbFallback));
        throw new Error('markdown.new no devolvió una sinopsis');
    } catch (error) {
        console.warn('[metadata] markdown.new no pudo leer FilmAffinity; usando Microlink:', error.message);
    }

    try {
        const metadata = await readWithMicrolink(upstreamUrl);
        if (!metadata.description) throw new Error('Microlink no devolvió una sinopsis');
        return successResponse(mergeMetadata(metadata, tmdbFallback));
    } catch (error) {
        console.warn('[metadata] Tampoco se pudo leer FilmAffinity con Microlink:', error.message);
    }

    try {
        const metadata = await readWithFilmAffinityHtml(upstreamUrl);
        return successResponse(mergeMetadata(metadata, tmdbFallback));
    } catch (error) {
        console.warn('[metadata] No se pudo leer la ficha de FilmAffinity:', error.message);
    }
    if (title) {
        try {
            const metadata = await findWikipediaMetadata(title, mediaType);
            if (metadata) return successResponse(mergeMetadata(metadata, tmdbFallback));
        } catch (error) {
            console.warn('[metadata] Wikipedia fallback failed:', error.message);
        }
    }
    if (tmdbFallback) return successResponse(mergeMetadata(titleOnlyMetadata(title, mediaType, existingDescription), tmdbFallback));
    if (title) return successResponse(titleOnlyMetadata(title, mediaType, existingDescription));
    return json({ error: 'No se pudo obtener la sinopsis de la película' }, 502, 'no-store');
}
