'use strict';

const { createHomeClient, APP_ID, CLIENT_VERSION, clientKey, invalidResponse } = require('./kugou-home-client');
const { createHomeLibrary } = require('./kugou-home-library');
const { readKugouProfileDirectory } = require('./kugou-profile-library');
const { homePlaylist, homeTrack, publicPlaylistId } = require('./kugou-home-mappers');

function feedLimit(value, max) {
  return Math.max(1, Math.min(max, Math.trunc(value) || max));
}

/** Desktop KuGou catalog reads. getSession returns the current workspace's { state, cookieHeader }. */
function createKugouHome({ getSession, fetchImpl = fetch }) {
  const client = createHomeClient(getSession, fetchImpl);

  async function getPersonalizedPlaylists({ limit, page = 1, expectedCookie } = {}) {
    const scope = await client.session(expectedCookie);
    const size = feedLimit(limit, 30);
    const time = String(Math.floor(Date.now() / 1000));
    const data = await client.request(scope, '/v2/special_recommend', {
      router: 'specialrec.service.kugou.com', body: {
        appid: APP_ID, clientver: CLIENT_VERSION, mid: scope.mid, platform: 'android', clienttime: time,
        userid: scope.userid || 0, module_id: 1, page, pagesize: size, key: clientKey(time),
        special_recommend: { categoryid: 0, withrecommend: 1, withsong: 0, withtag: 0, sort: 1, ugc: 1, is_selected: 0, area_code: 1 },
        req_multi: 1, retrun_min: 5, return_special_falg: 1,
      },
    });
    if (!Array.isArray(data?.special_list)) throw invalidResponse();
    return data.special_list.map(row => homePlaylist(row, publicPlaylistId(row?.global_collection_id))).filter(Boolean).slice(0, size);
  }

  async function getDailyTracks({ limit, page = 1 } = {}) {
    const scope = await client.session();
    const data = await client.request(scope, '/everyday_song_recommend', {
      router: 'everydayrec.service.kugou.com', query: { platform: 'ios' },
    });
    if (!Array.isArray(data?.song_list)) throw invalidResponse();
    const size = feedLimit(limit, 100);
    // KuGou returns the whole daily list on each request.
    const pageCount = Math.max(1, Math.ceil(data.song_list.length / size));
    const start = ((page - 1) % pageCount) * size;
    return data.song_list.slice(start, start + size).map(homeTrack).filter(Boolean);
  }

  async function getRadioTracks({ limit } = {}) {
    const scope = await client.session();
    const size = feedLimit(limit, 20);
    const tracks = [];
    const seen = new Set();
    // FM returns about five fresh songs per read and has no page/size parameter.
    for (let round = 0; round < 4 && tracks.length < size; round++) {
      const time = Date.now();
      const data = await client.request(scope, '/v2/personal_recommend', {
        router: 'persnfm.service.kugou.com', body: {
          appid: APP_ID, clientver: CLIENT_VERSION, mid: scope.mid, clienttime: time, key: clientKey(time),
          action: 'play', mode: 'normal', platform: 'ios', recommend_source_locked: 0,
          song_pool_id: 0, callerid: 0, m_type: 1, area_code: 1, remain_songcnt: 0, is_overplay: 0,
          ...(scope.userid && { userid: scope.userid, kguid: scope.userid, token: scope.token }),
        },
      });
      if (!Array.isArray(data?.song_list)) throw invalidResponse();
      const previous = tracks.length;
      for (const row of data.song_list) {
        const track = homeTrack(row);
        if (!track || seen.has(track.sourceTrackId)) continue;
        seen.add(track.sourceTrackId);
        tracks.push(track);
        if (tracks.length >= size) break;
      }
      if (tracks.length === previous) break;
    }
    return tracks;
  }

  return { getPersonalizedPlaylists, getDailyTracks, getRadioTracks, ...createHomeLibrary(client, userid => readKugouProfileDirectory(userid, fetchImpl)) };
}

module.exports = { createKugouHome };
