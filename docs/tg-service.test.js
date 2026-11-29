'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

global.window = { telegram: { Api: {} } };
require('./tg-service.js');

test('links a numbered Telegram video to its poster without showing a duplicate card', () => {
    const service = new window.TelegramService({}, { groupId: '-1001' });
    const topic = { id: 2, name: 'Películas', type: 'movie' };
    const items = service._buildTopicItems([
        {
            id: 92,
            message: 'Shutter Island\nhttps://m.filmaffinity.com/es/film173696.html\nSinopsis: Teddy Daniels investiga la desaparición de una paciente en una isla remota.\nurl=091',
            media: { photo: {} }
        },
        {
            id: 451,
            message: '091-SHUTTER ISLAND (2010) 🇪🇸',
            media: { document: {
                id: 'video-451', mimeType: 'video/mp4', size: 1024,
                attributes: [{ className: 'DocumentAttributeFilename', fileName: 'shutter-island.mp4' }],
                thumbs: []
            } }
        }
    ], topic);

    assert.equal(items.length, 1);
    assert.equal(items[0].title, 'Shutter Island');
    assert.equal(items[0].thumbUrl, 'tgthumb/2/92?group=-1001');
    assert.doesNotMatch(items[0].description, /url\s*=\s*091/i);
    assert.equal(items[0].description, 'Teddy Daniels investiga la desaparición de una paciente en una isla remota.');
    assert.equal(items[0].metadataLinks[0].metadataSource.label, 'FilmAffinity');
    assert.equal(items[0].links.some(link => /filmaffinity/i.test(link.url)), false);
    assert.equal(items[0].links[0].streamUrl, 'tgstream/2/451?group=-1001');
});

test('uses Telegram webpage preview photos as catalog thumbnails', async () => {
    const previewPhoto = { id: 'preview-photo' };
    const message = {
        id: 93,
        message: 'Shutter Island\nhttps://m.filmaffinity.com/es/film173696.html',
        media: { webpage: { photo: previewPhoto } }
    };
    let downloadedMedia;
    const thumbnail = new Uint8Array([1, 2, 3]);
    const service = new window.TelegramService({
        async downloadMedia(media) {
            downloadedMedia = media;
            return thumbnail;
        }
    }, { groupId: '-1001' });
    service._msgCache.set(message.id, message);

    const item = service.buildItem(message, { id: 2, name: 'Películas', type: 'movie' });

    assert.equal(item.hasThumb, true);
    assert.equal(item.thumbUrl, 'tgthumb/2/93?group=-1001');
    assert.equal(await service.downloadThumb(null, message.id), thumbnail);
    assert.equal(downloadedMedia, previewPhoto);
});

test('uses the uploaded video filename as its title when the post has no caption', () => {
    const service = new window.TelegramService({}, { groupId: '-1001' });
    const item = service.buildItem({
        id: 777,
        message: '',
        media: { document: {
            id: 'chiara-video', mimeType: 'application/octet-stream', size: 1024,
            attributes: [{ className: 'DocumentAttributeFilename', fileName: 'Chiara Ferragni - De frente.mp4' }],
            thumbs: []
        } }
    }, { id: 2, name: 'PelÃ­culas', type: 'movie' });

    assert.equal(item.title, 'Chiara Ferragni - De frente');
    assert.equal(item.isVideo, true);
});

test('deduplicates equivalent Telegram links and hides linked video cards', async () => {
    const service = new window.TelegramService({}, {
        groupId: '-1003924237464', messagesPerTopic: 20
    });
    const topic = { id: 2, name: 'Películas', type: 'movie' };
    service.getAutoTopics = async () => [topic];
    service.getTopicMessages = async () => [
        {
            id: 92,
            message: 'Shutter Island\nurl=2451\nhttps://t.me/c/3924237464/2/2451'
        },
        {
            id: 2451, message: 'Shutter Island archivo',
            media: { document: {
                id: 'video-2451', mimeType: 'video/mp4', size: 1024,
                attributes: [{ className: 'DocumentAttributeFilename', fileName: 'shutter-island.mp4' }],
                thumbs: []
            } }
        }
    ];

    const catalog = await service.getCatalog();
    assert.equal(catalog.categories[0].items.length, 1);
    assert.equal(catalog.categories[0].items[0].links.length, 1);
    assert.equal(catalog.categories[0].items[0].links[0].streamUrl, 'tgstream/2/2451?group=-1003924237464');
});

test('builds download offsets with GramJS BigInteger instances', () => {
    class GramJsInteger {
        constructor(value) { this.value = Number(value); }
        subtract(other) { return new GramJsInteger(this.value - other.value); }
        add(value) { return new GramJsInteger(this.value + Number(value)); }
    }
    let downloadOptions;
    const service = new window.TelegramService({
        iterDownload(options) {
            downloadOptions = options;
            return 'download';
        }
    }, {});
    const id = new GramJsInteger(2451);

    assert.equal(service.streamRange({ location: { id }, dcId: 2 }, 5242880, 1024), 'download');
    assert.ok(downloadOptions.offset instanceof GramJsInteger);
    assert.equal(downloadOptions.offset.value, 5242880);
});

test('fast catalog returns a limited catalog without external enrichment', async () => {
    const service = new window.TelegramService({}, {
        groupId: '-1001', messagesPerTopic: 300
    });
    service.getAutoTopics = async () => [{ id: 2, name: 'Películas', type: 'movie' }];
    service.getTopicMessages = async () => [];

    const catalog = await service.getCatalog({ limit: 100 });
    assert.equal(catalog.partial, true);
    assert.equal(catalog.categories.length, 1);
});

test('discovers tvgram:auto folders with the same labels across groups', async () => {
    const config = { autoTags: ['playertv:auto', 'tvplayer:auto', 'tvgram:auto'] };
    const topics = [
        { id: 1, title: 'Películas tvgram:auto' },
        { id: 2, title: 'Series TVGRAM:AUTO' },
        { id: 3, title: 'Solo administración' }
    ];
    const catalogs = await Promise.all(['-100101', '-100202'].map(async groupId => {
        const service = new window.TelegramService({}, { ...config, groupId });
        service.getForumTopics = async () => topics;
        return (await service.getAutoTopics()).map(({ name, type }) => ({ name, type }));
    }));

    assert.deepEqual(catalogs[0], [
        { name: 'Películas', type: 'movie' },
        { name: 'Series', type: 'series' }
    ]);
    assert.deepEqual(catalogs[1], catalogs[0]);
});

test('only lists forum groups that contain a configured auto-tag topic', async () => {
    const originalApi = global.window.telegram.Api;
    global.window.telegram.Api = {
        channels: {
            GetForumTopics: class {
                constructor(params) { this.params = params; }
            }
        }
    };
    const entities = [
        { id: 101, className: 'Channel', title: 'Tagged group', forum: true, megagroup: true },
        { id: 202, className: 'Channel', title: 'Untagged group', forum: true, megagroup: true },
        { id: 303, className: 'Chat', title: 'Legacy group' }
    ];
    const checkedGroups = [];
    const client = {
        async *iterDialogs() {
            for (const entity of entities) yield { entity };
        },
        async getEntity(id) {
            const entity = entities.find(candidate =>
                String(candidate.id) === String(id).replace(/^-100/, '')
            );
            if (!entity) throw new Error('Entity not found');
            return entity;
        },
        async invoke(request) {
            const entityId = Number(request.params.channel.id);
            checkedGroups.push(entityId);
            return {
                count: 1,
                topics: [{
                    id: 1,
                    title: entityId === 101 ? 'Películas tvgram:auto' : 'General'
                }]
            };
        }
    };
    try {
        const service = new window.TelegramService(client, {
            autoTags: ['tvgram:auto']
        });
        const groups = await service.getMisGrupos();
        assert.deepEqual(groups.map(group => group.title), ['Tagged group']);
        assert.deepEqual(checkedGroups.sort(), [101, 202]);
    } finally {
        global.window.telegram.Api = originalApi;
    }
});

test('loads forum topic pages beyond the first 100 folders', async () => {
    const originalApi = global.window.telegram.Api;
    global.window.telegram.Api = {
        channels: {
            GetForumTopics: class {
                constructor(params) { this.params = params; }
            }
        }
    };
    const requests = [];
    const client = {
        invoke: async request => {
            requests.push(request.params);
            if (requests.length === 1) {
                const topics = Array.from({ length: 100 }, (_, index) => ({
                    id: index + 1,
                    title: 'Folder ' + (index + 1),
                    topMessage: index + 1001,
                    date: 50
                }));
                return { count: 101, topics, messages: [{ id: 1100, date: 123 }] };
            }
            return { count: 101, topics: [{ id: 101, title: 'Folder 101', topMessage: 1101 }] };
        }
    };
    try {
        const service = new window.TelegramService(client, { groupId: '-1001' });
        service.resolveGroup = async () => ({});
        const topics = await service.getForumTopics();
        assert.equal(topics.length, 101);
        assert.equal(topics[100].title, 'Folder 101');
        assert.deepEqual(
            [requests[1].offsetDate, requests[1].offsetId, requests[1].offsetTopic],
            [123, 1100, 100]
        );
    } finally {
        global.window.telegram.Api = originalApi;
    }
});
