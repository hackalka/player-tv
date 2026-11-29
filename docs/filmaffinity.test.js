'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let functionModule;
async function loadFunction() {
    if (!functionModule) {
        const file = path.resolve(__dirname, '..', 'functions', 'api', 'metadata', 'filmaffinity.js');
        const source = fs.readFileSync(file, 'utf8');
        const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
        functionModule = await import(moduleUrl);
    }
    return functionModule;
}

test('parses FilmAffinity synopsis, poster and year from Jina Reader text', async () => {
    const { parseFilmAffinityReaderPage } = await loadFunction();
    const metadata = parseFilmAffinityReaderPage(`
Title: Shutter Island  (2010)
URL Source: https://m.filmaffinity.com/es/film173696.html

# Shutter Island
[![Image 24: Shutter Island ](https://pics.filmaffinity.com/shutter_island-982808260-mmed.jpg)](https://pics.filmaffinity.com/shutter_island-982808260-large.jpg "Shutter Island ")
Sinopsis En el verano de 1954, los agentes judiciales Teddy Daniels investigan la desaparición de una peligrosa asesina. (FILMAFFINITY)
    `);

    assert.deepEqual(metadata, {
        source: 'FilmAffinity',
        title: 'Shutter Island (2010)',
        description: 'En el verano de 1954, los agentes judiciales Teddy Daniels investigan la desaparición de una peligrosa asesina.',
        year: '2010',
        poster: 'https://pics.filmaffinity.com/shutter_island-982808260-mmed.jpg'
    });
});

test('proxies only validated FilmAffinity film pages through Jina Reader', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    const requests = [];
    global.fetch = async (url, options) => {
        requests.push({ url: String(url), options });
        return new Response('Title: Película (2024)\nSinopsis Una historia. (FILMAFFINITY)', {
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
    };
    try {
        const target = 'https://m.filmaffinity.com/es/film173696.html';
        const request = new Request(
            'https://player-tv.pages.dev/api/metadata/filmaffinity?url=' + encodeURIComponent(target)
        );
        const response = await onRequest({ request });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'public, max-age=86400, s-maxage=86400');
        assert.equal((await response.json()).description, 'Una historia.');
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, 'https://r.jina.ai/https://www.filmaffinity.com/es/film173696.html');
        assert.equal(requests[0].options.headers.Accept, 'text/plain');
    } finally {
        global.fetch = originalFetch;
    }

    const invalidRequest = new Request(
        'https://player-tv.pages.dev/api/metadata/filmaffinity?url=' +
        encodeURIComponent('https://example.com/es/film173696.html')
    );
    const invalidResponse = await onRequest({ request: invalidRequest });
    assert.equal(invalidResponse.status, 400);
    assert.equal(requests.length, 1);
});

test('finds a FilmAffinity synopsis by title when the catalog has no FilmAffinity URL', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    const requests = [];
    global.fetch = async url => {
        requests.push(String(url));
        if (requests.length === 1) {
            return new Response('[Mosquito Bowl](https://m.filmaffinity.com/es/film123456.html)', {
                headers: { 'Content-Type': 'text/plain; charset=utf-8' }
            });
        }
        return new Response('Title: ¿Quién es quién? (2024)\nSinopsis Una familia intercambia sus vidas. (FILMAFFINITY)', {
            headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
    };
    try {
        const request = new Request('https://player-tv.pages.dev/api/metadata/filmaffinity?title=' + encodeURIComponent('Mosquito Bowl: Un partido en plena guerra [1080p]'));
        const response = await onRequest({ request });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).description, 'Una familia intercambia sus vidas.');
        assert.equal(requests.length, 2);
        assert.equal(requests[1], 'https://r.jina.ai/https://www.filmaffinity.com/es/film123456.html');
    } finally {
        global.fetch = originalFetch;
    }
});

test('uses an unlabeled reader paragraph when FilmAffinity omits the Sinopsis heading', async () => {
    const { parseFilmAffinityReaderPage } = await loadFunction();
    const metadata = parseFilmAffinityReaderPage(`Title: A Film (2024)\nURL Source: https://www.filmaffinity.com/es/film123456.html\n\n# A Film\n\nA sufficiently long plot description without a section label should still be shown to the viewer.`);
    assert.equal(metadata.description, 'A sufficiently long plot description without a section label should still be shown to the viewer.');
});

test('falls back to FilmAffinity page metadata when all reader services fail', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    const requests = [];
    global.fetch = async url => {
        const requestedUrl = String(url);
        requests.push(requestedUrl);
        if (requestedUrl.startsWith('https://www.filmaffinity.com/es/film')) {
            return new Response('<meta property="og:title" content="A Film (2024)"><meta property="og:description" content="A film synopsis from FilmAffinity page metadata."><meta property="og:image" content="https://pics.filmaffinity.com/a_film.jpg">', {
                headers: { 'Content-Type': 'text/html; charset=utf-8' }
            });
        }
        if (requestedUrl.startsWith('https://api.microlink.io/')) {
            return Response.json({ status: 'success', data: {} });
        }
        return new Response('reader unavailable', { status: 503 });
    };
    try {
        const target = 'https://www.filmaffinity.com/es/film123456.html';
        const request = new Request('https://player-tv.pages.dev/api/metadata/filmaffinity?url=' + encodeURIComponent(target));
        const response = await onRequest({ request });
        const metadata = await response.json();
        assert.equal(response.status, 200);
        assert.equal(metadata.description, 'A film synopsis from FilmAffinity page metadata.');
        assert.equal(metadata.poster, 'https://pics.filmaffinity.com/a_film.jpg');
        assert.equal(requests.length, 4);
    } finally {
        global.fetch = originalFetch;
    }
});

test('enriches a title-only video with TMDB metadata using the server-side bearer token', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    const requests = [];
    global.fetch = async (url, options) => {
        const requestedUrl = new URL(String(url));
        requests.push({ url: requestedUrl, headers: options.headers });
        if (requestedUrl.pathname === '/3/search/movie' && requestedUrl.searchParams.get('language') === 'es-ES') {
            return Response.json({ results: [{ id: 812, title: 'Chiara Ferragni: De frente', poster_path: '/chiara.jpg', backdrop_path: '/chiara-bg.jpg', overview: 'Resumen corto.', vote_average: 6.2, release_date: '2025-01-01' }] });
        }
        if (requestedUrl.pathname === '/3/movie/812') {
            return Response.json({ id: 812, title: 'Chiara Ferragni: De frente', overview: 'Sinopsis completa de TMDB.', poster_path: '/chiara.jpg', backdrop_path: '/chiara-bg.jpg', vote_average: 6.2, release_date: '2025-01-01', genres: [{ name: 'Documental' }] });
        }
        return Response.json({ results: [] });
    };
    try {
        const request = new Request('https://player-tv.pages.dev/api/metadata/filmaffinity?title=' + encodeURIComponent('Chiara Ferragni: De frente') + '&type=movie');
        const response = await onRequest({ request, env: { TMDB_TOKEN: 'test-read-token' } });
        const metadata = await response.json();
        assert.equal(response.status, 200);
        assert.equal(metadata.source, 'TMDB');
        assert.equal(metadata.description, 'Sinopsis completa de TMDB.');
        assert.equal(metadata.poster, 'https://image.tmdb.org/t/p/w500/chiara.jpg');
        assert.equal(metadata.backdrop, 'https://image.tmdb.org/t/p/w1280/chiara-bg.jpg');
        assert.equal(metadata.year, '2025');
        assert.equal(metadata.rating, '6.2');
        assert.equal(metadata.genres, 'Documental');
        assert.ok(requests.every(call => call.headers.Authorization === 'Bearer test-read-token'));
        assert.equal(requests.length, 3);
    } finally {
        global.fetch = originalFetch;
    }
});

test('uses FilmAffinity for the synopsis when TMDB only provides artwork', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    const requested = [];
    global.fetch = async (url, options) => {
        const value = String(url);
        requested.push(value);
        if (value.startsWith('https://api.themoviedb.org/3/search/movie')) {
            return Response.json({ results: [{ id: 812, title: 'Chiara Ferragni: De frente', poster_path: '/chiara.jpg', overview: '' }] });
        }
        if (value.startsWith('https://api.themoviedb.org/3/search/tv')) return Response.json({ results: [] });
        if (value.startsWith('https://api.themoviedb.org/3/movie/812')) {
            return Response.json({ id: 812, title: 'Chiara Ferragni: De frente', poster_path: '/chiara.jpg', overview: '' });
        }
        if (value.includes('filmaffinity.com/es/search.php')) {
            return new Response('[Chiara Ferragni: De frente](https://www.filmaffinity.com/es/film123456.html)');
        }
        if (value.includes('filmaffinity.com/es/film123456.html')) {
            return new Response('Title: Chiara Ferragni: De frente\nSinopsis La vida de Chiara Ferragni contada desde dentro. (FILMAFFINITY)');
        }
        return new Response('reader unavailable', { status: 503 });
    };
    try {
        const request = new Request('https://player-tv.pages.dev/api/metadata/filmaffinity?title=' + encodeURIComponent('Chiara Ferragni: De frente') + '&type=movie');
        const response = await onRequest({ request, env: { TMDB_TOKEN: 'test-read-token' } });
        const metadata = await response.json();
        assert.equal(response.status, 200);
        assert.equal(metadata.description, 'La vida de Chiara Ferragni contada desde dentro.');
        assert.equal(metadata.poster, 'https://image.tmdb.org/t/p/w500/chiara.jpg');
        assert.equal(metadata.source, 'FilmAffinity');
        assert.ok(requested.findIndex(url => url.startsWith('https://api.themoviedb.org/3/search/movie')) < requested.findIndex(url => url.includes('filmaffinity.com/es/search.php')));
    } finally {
        global.fetch = originalFetch;
    }
});

test('keeps TMDB year and genres when FilmAffinity supplies the missing synopsis', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    let normalizedQuery = '';
    global.fetch = async url => {
        const requestedUrl = new URL(String(url));
        if (requestedUrl.pathname === '/3/search/movie' && requestedUrl.searchParams.get('language') === 'es-ES') {
            normalizedQuery = requestedUrl.searchParams.get('query');
            return Response.json({ results: [{ id: 1980, title: 'El diario de Ana Frank', release_date: '1980-01-01' }] });
        }
        if (requestedUrl.pathname === '/3/search/movie') return Response.json({ results: [] });
        if (requestedUrl.pathname === '/3/movie/1980') {
            return Response.json({ id: 1980, title: 'El diario de Ana Frank', release_date: '1980-01-01', genres: [{ name: 'Drama' }] });
        }
        if (requestedUrl.hostname === 'r.jina.ai' && requestedUrl.href.includes('/search.php')) {
            return new Response('[El diario de Ana Frank](https://www.filmaffinity.com/es/film123456.html)');
        }
        if (requestedUrl.hostname === 'r.jina.ai' && requestedUrl.href.includes('/film123456.html')) {
            return new Response('Title: El diario de Ana Frank (1980)\nSinopsis La historia de Ana Frank durante la Segunda Guerra Mundial. (FILMAFFINITY)');
        }
        return new Response('Not found', { status: 404 });
    };
    try {
        const request = new Request('https://player-tv.pages.dev/api/metadata/filmaffinity?title=' + encodeURIComponent('El diario de Ana Frank (1980)') + '&type=movie');
        const response = await onRequest({ request, env: { TMDB_TOKEN: 'test-read-token' } });
        const metadata = await response.json();
        assert.equal(response.status, 200);
        assert.equal(normalizedQuery, 'El diario de Ana Frank');
        assert.equal(metadata.description, 'La historia de Ana Frank durante la Segunda Guerra Mundial.');
        assert.equal(metadata.year, '1980');
        assert.equal(metadata.genres, 'Drama');
    } finally {
        global.fetch = originalFetch;
    }
});

test('manual metadata refresh disables the endpoint cache', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    global.fetch = async url => {
        const requestedUrl = new URL(String(url));
        if (requestedUrl.pathname === '/3/search/movie') {
            return Response.json({ results: [{ id: 812, title: 'Chiara Ferragni: De frente', overview: 'Sinopsis nueva.', poster_path: '/chiara.jpg' }] });
        }
        if (requestedUrl.pathname === '/3/movie/812') {
            return Response.json({ id: 812, title: 'Chiara Ferragni: De frente', overview: 'Sinopsis nueva.', poster_path: '/chiara.jpg' });
        }
        return Response.json({ results: [] });
    };
    try {
        const request = new Request('https://player-tv.pages.dev/api/metadata/filmaffinity?title=' + encodeURIComponent('Chiara Ferragni: De frente') + '&type=movie&refresh=1');
        const response = await onRequest({ request, env: { TMDB_TOKEN: 'test-read-token' } });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal((await response.json()).description, 'Sinopsis nueva.');
    } finally {
        global.fetch = originalFetch;
    }
});

test('returns catalog information instead of provider configuration errors', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    global.fetch = async () => new Response('not found', { status: 404 });
    try {
        const request = new Request('https://player-tv.pages.dev/api/metadata/filmaffinity?title=' + encodeURIComponent('Una película inexistente'));
        const response = await onRequest({ request, env: {} });
        const body = await response.json();
        assert.equal(response.status, 200);
        assert.equal(body.source, 'Catálogo');
        assert.equal(body.year, '');
        assert.match(body.description, /inexistente/);
        assert.doesNotMatch(JSON.stringify(body), /TMDB_TOKEN|TMDB_KEY/);
    } finally {
        global.fetch = originalFetch;
    }
});

test('uses Wikipedia and Wikidata when TMDB and FilmAffinity have no metadata', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    global.fetch = async url => {
        const requestedUrl = new URL(String(url));
        if (requestedUrl.hostname === 'api.themoviedb.org' && requestedUrl.pathname.startsWith('/3/search/')) {
            return Response.json({ results: [] });
        }
        if (requestedUrl.hostname === 'www.filmaffinity.com' || requestedUrl.hostname === 'r.jina.ai') {
            return new Response('not found', { status: 404 });
        }
        if (requestedUrl.hostname === 'es.wikipedia.org' && requestedUrl.searchParams.get('list') === 'search') {
            return Response.json({ query: { search: [{ title: 'El diario de Ana Frank (película de 1980)' }] } });
        }
        if (requestedUrl.hostname === 'es.wikipedia.org' && requestedUrl.searchParams.get('prop')) {
            return Response.json({ query: { pages: { 42: {
                title: 'El diario de Ana Frank (película de 1980)',
                extract: 'Película dramática estrenada en 1980 sobre la vida de Ana Frank.',
                pageprops: { wikibase_item: 'Q4242' },
                thumbnail: { source: 'https://upload.wikimedia.org/ana-frank.jpg' }
            } } } });
        }
        if (requestedUrl.hostname === 'www.wikidata.org' && requestedUrl.searchParams.get('props') === 'claims') {
            return Response.json({ entities: { Q4242: { claims: {
                P577: [{ mainsnak: { datavalue: { value: { time: '+1980-01-01T00:00:00Z' } } } }],
                P136: [{ mainsnak: { datavalue: { value: { id: 'Q11399' } } } }]
            } } } });
        }
        if (requestedUrl.hostname === 'www.wikidata.org' && requestedUrl.searchParams.get('props') === 'labels') {
            return Response.json({ entities: { Q11399: { labels: { es: { value: 'Drama' } } } } });
        }
        return new Response('not found', { status: 404 });
    };
    try {
        const request = new Request('https://player-tv.pages.dev/api/metadata/filmaffinity?title=' + encodeURIComponent('El diario de Ana Frank (1980)') + '&type=movie');
        const response = await onRequest({ request, env: { TMDB_TOKEN: 'test-read-token' } });
        const body = await response.json();
        assert.equal(response.status, 200);
        assert.equal(body.source, 'Wikipedia');
        assert.match(body.description, /vida de Ana Frank/);
        assert.equal(body.year, '1980');
        assert.equal(body.genres, 'Drama');
        assert.equal(body.poster, 'https://upload.wikimedia.org/ana-frank.jpg');
    } finally {
        global.fetch = originalFetch;
    }
});

test('rejects reader responses without a synopsis instead of caching empty metadata', async () => {
    const { onRequest } = await loadFunction();
    const originalFetch = global.fetch;
    global.fetch = async () => new Response('No readable synopsis', {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
    try {
        const target = 'https://www.filmaffinity.com/es/film173696.html';
        const request = new Request(
            'https://player-tv.pages.dev/api/metadata/filmaffinity?url=' + encodeURIComponent(target)
        );
        const response = await onRequest({ request });
        assert.equal(response.status, 502);
        assert.equal(response.headers.get('cache-control'), 'no-store');
    } finally {
        global.fetch = originalFetch;
    }
});

test('rejects non-GET metadata requests', async () => {
    const { onRequest } = await loadFunction();
    const response = await onRequest({
        request: new Request('https://player-tv.pages.dev/api/metadata/filmaffinity', { method: 'POST' })
    });
    assert.equal(response.status, 405);
});
