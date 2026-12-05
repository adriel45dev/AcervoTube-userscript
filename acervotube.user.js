// ==UserScript==
// @name         AcervoTube — salvar vídeos do YouTube
// @namespace    https://github.com/adriel45dev/AcervoTube-userscript
// @version      0.1.0
// @description  Salva vídeos e áudios do YouTube gravando os dados que o próprio player recebe. Sem serviços externos.
// @author       adriel45dev
// @homepageURL  https://github.com/adriel45dev/AcervoTube-userscript
// @downloadURL  https://raw.githubusercontent.com/adriel45dev/AcervoTube-userscript/main/acervotube.user.js
// @updateURL    https://raw.githubusercontent.com/adriel45dev/AcervoTube-userscript/main/acervotube.user.js
// @match        https://www.youtube.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

/*
 * Como funciona
 *
 * O player oficial do YouTube recebe vídeo e áudio em pedaços e os entrega ao
 * navegador por SourceBuffer.appendBuffer (Media Source Extensions). Este script
 * intercepta essa chamada e guarda os pedaços. Ao pedir "Salvar", o vídeo é
 * recarregado do início, tocado a 16x sem som, e os pedaços são reorganizados
 * por tempo e juntos num único MP4, tudo dentro do navegador.
 *
 * Para dar para juntar sem FFmpeg, o script esconde do player os codecs que não
 * cabem em MP4 (VP9 e Opus). Assim vídeo e áudio chegam como MP4 fragmentado.
 */

// ===========================================================================
// Núcleo: reparo e junção de MP4/WebM fragmentados (sem DOM, testável no Node)
// ===========================================================================

const AcervoCore = (() => {
  const u32 = (b, o) => b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
  const u64 = (b, o) => u32(b, o) * 0x100000000 + u32(b, o + 4);
  const w32 = (b, o, v) => {
    b[o] = (v >>> 24) & 255;
    b[o + 1] = (v >>> 16) & 255;
    b[o + 2] = (v >>> 8) & 255;
    b[o + 3] = v & 255;
  };
  const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }

  // ---- MP4 ---------------------------------------------------------------

  function boxes(b, start, end) {
    const out = [];
    let o = start;
    while (o + 8 <= end) {
      let size = u32(b, o);
      const type = fourcc(b, o + 4);
      let header = 8;
      if (size === 1) {
        size = u64(b, o + 8);
        header = 16;
      } else if (size === 0) size = end - o;
      if (size < header || o + size > end) throw new Error(`caixa MP4 inválida em ${o}`);
      out.push({ type, start: o, end: o + size, header });
      o += size;
    }
    return out;
  }
  const kids = (b, box) => boxes(b, box.start + box.header, box.end);
  const child = (b, box, type) => kids(b, box).find((k) => k.type === type);
  const path = (b, box, ...types) => types.reduce((cur, t) => cur && child(b, cur, t), box);

  function makeBox(type, parts) {
    const body = concat(parts);
    const head = new Uint8Array(8);
    w32(head, 0, body.length + 8);
    for (let i = 0; i < 4; i++) head[4 + i] = type.charCodeAt(i);
    return concat([head, body]);
  }

  /** Separa um MP4 fragmentado em cabeçalho e fragmentos (ordenados por tempo, sem duplicados). */
  function parseMp4(b) {
    const top = boxes(b, 0, b.length);
    let ftyp = null;
    let moov = null;
    const frags = new Map();
    for (let i = 0; i < top.length; i++) {
      const box = top[i];
      if (box.type === 'ftyp' && !ftyp) ftyp = b.subarray(box.start, box.end);
      else if (box.type === 'moov' && !moov) moov = b.subarray(box.start, box.end);
      else if (box.type === 'moof') {
        const mdat = top[i + 1];
        if (!mdat || mdat.type !== 'mdat') continue;
        const tfdt = path(b, box, 'traf', 'tfdt');
        if (!tfdt) throw new Error('fragmento sem tfdt');
        const t = b[tfdt.start + 8] === 1 ? u64(b, tfdt.start + 12) : u32(b, tfdt.start + 12);
        if (!frags.has(t)) frags.set(t, b.subarray(box.start, mdat.end));
        i++;
      }
    }
    if (!moov || !frags.size) throw new Error('MP4 sem cabeçalho ou fragmentos');
    const sorted = [...frags.entries()].sort((x, y) => x[0] - y[0]).map(([t, bytes]) => ({ t, bytes }));
    return { ftyp, moov, frags: sorted };
  }

  function repairMp4(b) {
    const { ftyp, moov, frags } = parseMp4(b);
    return concat([...(ftyp ? [ftyp] : []), moov, ...frags.map((f) => f.bytes)]);
  }

  function timescaleOf(moov, trak) {
    const mdhd = path(moov, trak, 'mdia', 'mdhd');
    return u32(moov, mdhd.start + (moov[mdhd.start + 8] === 1 ? 28 : 20));
  }

  /**
   * Junta um MP4 fragmentado de vídeo e um de áudio num só arquivo:
   * cabeçalho com duas faixas e fragmentos intercalados por tempo.
   */
  function muxMp4(videoBytes, audioBytes) {
    const v = parseMp4(videoBytes);
    const a = parseMp4(audioBytes);
    const vm = v.moov;
    const am = a.moov;
    const vRoot = { start: 0, end: vm.length, header: 8 };
    const aRoot = { start: 0, end: am.length, header: 8 };
    const vKids = kids(vm, vRoot);
    const aKids = kids(am, aRoot);

    const vTrak = vKids.find((k) => k.type === 'trak');
    const aTrakBox = aKids.find((k) => k.type === 'trak');
    if (!vTrak || !aTrakBox) throw new Error('faixa não encontrada');

    // Faixa de áudio vira a faixa 2.
    const aTrak = am.slice(aTrakBox.start, aTrakBox.end);
    const tkhd = child(aTrak, { start: 0, end: aTrak.length, header: 8 }, 'tkhd');
    w32(aTrak, tkhd.start + 8 + 4 + (aTrak[tkhd.start + 8] === 1 ? 16 : 8), 2);

    const vMvex = vKids.find((k) => k.type === 'mvex');
    const aMvex = aKids.find((k) => k.type === 'mvex');
    const aTrexBox = aMvex && child(am, aMvex, 'trex');
    if (!vMvex || !aTrexBox) throw new Error('mvex/trex não encontrado');
    const aTrex = am.slice(aTrexBox.start, aTrexBox.end);
    w32(aTrex, 12, 2);
    const mvex = makeBox('mvex', [vm.subarray(vMvex.start + vMvex.header, vMvex.end), aTrex]);

    const mvhdBox = vKids.find((k) => k.type === 'mvhd');
    const mvhd = vm.slice(mvhdBox.start, mvhdBox.end);
    w32(mvhd, mvhd.length - 4, 3); // next_track_ID

    const others = vKids
      .filter((k) => !['mvhd', 'trak', 'mvex'].includes(k.type))
      .map((k) => vm.subarray(k.start, k.end));
    const moov = makeBox('moov', [mvhd, vm.subarray(vTrak.start, vTrak.end), aTrak, mvex, ...others]);

    const vScale = timescaleOf(vm, vTrak);
    const aScale = timescaleOf(am, aTrakBox);

    const checkOffsets = (bytes) => {
      const tfhd = path(bytes, { start: 0, end: bytes.length, header: 8 }, 'traf', 'tfhd');
      const flags = (bytes[tfhd.start + 9] << 16) | (bytes[tfhd.start + 10] << 8) | bytes[tfhd.start + 11];
      if (flags & 0x000001) throw new Error('fragmento com base-data-offset absoluto (não suportado)');
      return tfhd;
    };

    const list = [
      ...v.frags.map((f) => {
        checkOffsets(f.bytes);
        return { s: f.t / vScale, bytes: f.bytes, track: 1 };
      }),
      ...a.frags.map((f) => {
        const bytes = f.bytes.slice();
        const tfhd = checkOffsets(bytes);
        w32(bytes, tfhd.start + 12, 2); // track_ID
        return { s: f.t / aScale, bytes, track: 2 };
      }),
    ].sort((x, y) => x.s - y.s || x.track - y.track);

    list.forEach((f, i) => {
      if (f.track === 1) f.bytes = f.bytes.slice();
      const mfhd = child(f.bytes, { start: 0, end: f.bytes.length, header: 8 }, 'mfhd');
      w32(f.bytes, mfhd.start + 12, i + 1); // sequence_number
    });

    return concat([...(v.ftyp ? [v.ftyp] : []), moov, ...list.map((f) => f.bytes)]);
  }

  // ---- WebM (EBML) -------------------------------------------------------

  const ID = { EBML: 0x1a45dfa3, SEGMENT: 0x18538067, CLUSTER: 0x1f43b675, TIMECODE: 0xe7, SEEKHEAD: 0x114d9b74, CUES: 0x1c53bb6b, VOID: 0xec, TRACKS: 0x1654ae6b };

  function readVint(b, o, keepMarker) {
    const first = b[o];
    let len = 1;
    while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
    if (len > 8) throw new Error(`vint inválido em ${o}`);
    let value = keepMarker ? first : first & (0xff >> len);
    let allOnes = (first & (0xff >> len)) === 0xff >> len;
    for (let i = 1; i < len; i++) {
      value = value * 256 + b[o + i];
      if (b[o + i] !== 0xff) allOnes = false;
    }
    return { value, len, unknown: !keepMarker && allOnes };
  }

  function element(b, o) {
    const id = readVint(b, o, true);
    const size = readVint(b, o + id.len, false);
    const dataStart = o + id.len + size.len;
    return { id: id.value, start: o, dataStart, end: size.unknown ? null : dataStart + size.value };
  }

  function repairWebm(b) {
    const head = element(b, 0);
    if (head.id !== ID.EBML || head.end === null) throw new Error('WebM sem cabeçalho EBML');
    const init = [];
    const clusters = new Map();
    let sawTracks = false;
    let o = head.end;
    while (o < b.length) {
      const el = element(b, o);
      if (el.id === ID.SEGMENT) {
        o = el.dataStart;
        continue;
      }
      if (el.id === ID.EBML) {
        if (el.end === null) throw new Error('cabeçalho EBML repetido sem tamanho');
        o = el.end;
        continue;
      }
      if (el.end === null) throw new Error('elemento WebM sem tamanho');
      if (el.end > b.length) break;
      if (el.id === ID.CLUSTER) {
        let t = null;
        for (let p = el.dataStart; p < el.end; ) {
          const c = element(b, p);
          if (c.end === null) break;
          if (c.id === ID.TIMECODE) {
            t = 0;
            for (let i = c.dataStart; i < c.end; i++) t = t * 256 + b[i];
            break;
          }
          p = c.end;
        }
        if (t === null) throw new Error('cluster sem Timecode');
        if (!clusters.has(t)) clusters.set(t, b.subarray(el.start, el.end));
      } else {
        if (!sawTracks && el.id !== ID.SEEKHEAD && el.id !== ID.CUES && el.id !== ID.VOID) init.push(b.subarray(el.start, el.end));
        if (el.id === ID.TRACKS) sawTracks = true;
      }
      o = el.end;
    }
    if (!sawTracks || !clusters.size) throw new Error('WebM sem Tracks ou clusters');
    const segment = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const sorted = [...clusters.entries()].sort((x, y) => x[0] - y[0]).map(([, c]) => c);
    return concat([b.subarray(0, head.end), segment, ...init, ...sorted]);
  }

  // ---- utilitários --------------------------------------------------------

  const isMp4 = (b) => b.length >= 8 && fourcc(b, 4) === 'ftyp';
  const isWebm = (b) => b.length >= 4 && u32(b, 0) === ID.EBML;

  function repair(b) {
    if (isMp4(b)) return repairMp4(b);
    if (isWebm(b)) return repairWebm(b);
    throw new Error('formato de mídia desconhecido');
  }

  return { concat, repair, repairMp4, repairWebm, muxMp4, isMp4, isWebm };
})();

if (typeof window === 'undefined') {
  // Node (testes): exporta só o núcleo.
  module.exports = AcervoCore;
} else {
  acervoTubeMain(AcervoCore);
}

// ===========================================================================
// Página do YouTube
// ===========================================================================

function acervoTubeMain(Core) {
  'use strict';
  if (window.__acervoTube) return;
  window.__acervoTube = true;

  const MODE_KEY = 'acervotube:mode';
  const MODES = {
    h264: { label: 'MP4 · H.264 + AAC (até 1080p, toca em tudo)', block: ['av01', 'vp09', 'vp9', 'opus'] },
    av1: { label: 'MP4 · AV1 + AAC (até 4K)', block: ['vp09', 'vp9', 'opus'] },
    off: { label: 'Padrão do YouTube (vídeo e áudio em arquivos separados)', block: [] },
  };
  const mode = MODES[localStorage.getItem(MODE_KEY)] ? localStorage.getItem(MODE_KEY) : 'h264';
  const QUALITY_NAMES = {
    highres: '4320p', hd2880: '2880p', hd2160: '2160p', hd1440: '1440p', hd1080: '1080p', hd720: '720p',
    large: '480p', medium: '360p', small: '240p', tiny: '144p',
  };
  const STALL_MS = 45000;
  const MAX_RESTARTS = 3;

  // -------------------------------------------------------------------------
  // 1) Codecs: esconde do player o que não cabe no modo escolhido.

  const blocked = (t) => MODES[mode].block.some((b) => String(t || '').toLowerCase().includes(b));
  for (const MS of [window.MediaSource, window.ManagedMediaSource].filter(Boolean)) {
    const its = MS.isTypeSupported.bind(MS);
    MS.isTypeSupported = (t) => (blocked(t) ? false : its(t));
  }
  const canPlay = HTMLMediaElement.prototype.canPlayType;
  HTMLMediaElement.prototype.canPlayType = function (t) {
    return blocked(t) ? '' : canPlay.call(this, t);
  };
  if (navigator.mediaCapabilities) {
    const di = navigator.mediaCapabilities.decodingInfo.bind(navigator.mediaCapabilities);
    navigator.mediaCapabilities.decodingInfo = (c) => {
      const t = (c && ((c.video && c.video.contentType) || (c.audio && c.audio.contentType))) || '';
      return blocked(t) ? Promise.resolve({ supported: false, smooth: false, powerEfficient: false }) : di(c);
    };
  }

  // -------------------------------------------------------------------------
  // 2) Interceptação dos buffers de mídia.

  const sbInfo = new WeakMap();
  const msGen = new WeakMap();
  let genCounter = 0;
  let rec = null; // gravação em andamento

  const isAd = () => !!document.querySelector('.ad-showing, .ad-interrupting');
  const kindOf = (mime) => (mime.startsWith('audio/') ? 'audio' : mime.startsWith('video/') ? 'video' : null);

  for (const MS of [window.MediaSource, window.ManagedMediaSource].filter(Boolean)) {
    const add = MS.prototype.addSourceBuffer;
    MS.prototype.addSourceBuffer = function (mime) {
      const sb = add.call(this, mime);
      if (!msGen.has(this)) msGen.set(this, ++genCounter);
      const info = { gen: msGen.get(this), mime, kind: kindOf(mime), ad: isAd() };
      sbInfo.set(sb, info);
      if (rec && !rec.done) onSourceBuffer(info);
      return sb;
    };
  }

  const append = SourceBuffer.prototype.appendBuffer;
  SourceBuffer.prototype.appendBuffer = function (data) {
    const info = sbInfo.get(this);
    if (rec && !rec.done && info && !info.ad && !isAd()) {
      try {
        onAppend(info, data);
      } catch (e) {
        fail(e);
      }
    }
    return append.call(this, data);
  };

  function onSourceBuffer(info) {
    if (info.ad || !info.kind || (info.kind === 'video' && !rec.needVideo)) return;
    if (rec.gen === null) rec.gen = info.gen;
    else if (info.gen !== rec.gen) {
      // Nova sessão de mídia (troca de qualidade, fim de anúncio): recomeça do zero.
      rec.gen = info.gen;
      restart('seek');
    }
    if (!rec.tracks[info.kind]) rec.tracks[info.kind] = { mime: info.mime, chunks: [], bytes: 0, init: null };
    rec.tracks[info.kind].mime = info.mime;
  }

  function onAppend(info, data) {
    if (info.gen !== rec.gen || !info.kind) return;
    const track = rec.tracks[info.kind];
    if (!track) return;
    const view = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const bytes = view.slice(); // cópia: o player pode reaproveitar o buffer
    // Um novo cabeçalho diferente no mesmo buffer = o player trocou de qualidade.
    if (Core.isMp4(bytes) || Core.isWebm(bytes)) {
      if (track.init && !sameBytes(track.init, bytes.subarray(0, track.init.length))) {
        restart('reload');
        return;
      }
      if (!track.init) track.init = bytes.slice(0, Math.min(bytes.length, 4096));
    }
    track.chunks.push(bytes);
    track.bytes += bytes.length;
    rec.bytes += bytes.length;
  }

  function sameBytes(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  // -------------------------------------------------------------------------
  // 3) Captura: recarrega do início, toca a 16x e monta os arquivos.

  const player = () => document.querySelector('#movie_player');

  /** Título original: getVideoData() passa a devolver a tradução automática depois de recarregar. */
  function originalTitle(p) {
    try {
      const r = p.getPlayerResponse && p.getPlayerResponse();
      if (r && r.videoDetails && r.videoDetails.title) return r.videoDetails.title;
    } catch (e) {
      /* ignora */
    }
    const d = p.getVideoData && p.getVideoData();
    return (d && d.title) || 'video';
  }
  const video = () => document.querySelector('#movie_player video.html5-main-video') || document.querySelector('#movie_player video');

  function restart(how) {
    if (++rec.restarts > MAX_RESTARTS) {
      fail(new Error('O player trocou de qualidade vezes demais. Tente outra qualidade.'));
      return;
    }
    for (const t of Object.values(rec.tracks)) {
      t.chunks = [];
      t.bytes = 0;
      t.init = null;
    }
    rec.bytes = 0;
    setTimeout(() => {
      const p = player();
      if (!p || !rec || rec.done) return;
      if (how === 'reload') p.loadVideoById({ videoId: rec.videoId, startSeconds: 0 });
      else p.seekTo(0, true);
    }, 0);
  }

  function fail(err) {
    if (!rec || rec.done) return;
    rec.done = true;
    rec.error = err;
    rec.resolve();
  }

  function sanitize(name) {
    return String(name || 'video').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 150) || 'video';
  }

  function saveBlob(bytes, mime, filename) {
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  const extFor = (mime, kind) => (/webm/.test(mime) ? 'webm' : kind === 'audio' ? 'm4a' : 'mp4');

  async function capture({ needVideo, quality, onProgress }) {
    const p = player();
    const v = video();
    if (!p || !v || !p.getVideoData) throw new Error('Player não encontrado. Abra um vídeo.');
    const data = p.getVideoData();
    if (!data || !data.video_id) throw new Error('Vídeo não identificado.');
    if (p.getVideoData().isLive) throw new Error('Transmissões ao vivo não são suportadas.');

    const wasMuted = p.isMuted();
    const wasRate = v.playbackRate;
    let resolveDone;
    const done = new Promise((r) => (resolveDone = r));
    rec = {
      videoId: data.video_id,
      title: originalTitle(p),
      needVideo,
      gen: null,
      tracks: {},
      bytes: 0,
      restarts: 0,
      done: false,
      error: null,
      resolve: () => resolveDone(),
    };

    const q = needVideo ? quality : 'tiny';
    try {
      p.setPlaybackQualityRange(q, q);
    } catch (e) {
      /* API ausente */
    }
    p.mute();
    // Recarregar garante que o player busque tudo de novo, desde o segundo zero.
    p.loadVideoById({ videoId: data.video_id, startSeconds: 0 });

    let lastT = -1;
    let lastMove = Date.now();
    const timer = setInterval(() => {
      if (!rec || rec.done) return;
      const vv = video();
      const pp = player();
      if (!vv || !pp) return;
      try {
        pp.setPlaybackQualityRange(q, q);
      } catch (e) {
        /* ignora */
      }
      if (isAd()) {
        const skip = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern');
        if (skip) skip.click();
        lastMove = Date.now();
        return;
      }
      vv.muted = true;
      if (vv.paused && !vv.ended) vv.play().catch(() => {});
      if (vv.playbackRate !== 16) vv.playbackRate = 16;
      const d = Number.isFinite(vv.duration) ? vv.duration : 0;
      if (vv.currentTime > lastT + 0.01) {
        lastT = vv.currentTime;
        lastMove = Date.now();
      } else if (Date.now() - lastMove > STALL_MS) {
        fail(new Error('A reprodução travou durante a captura.'));
        return;
      }
      onProgress(d ? Math.min(1, vv.currentTime / d) : 0, rec.bytes, pp.getPlaybackQuality && pp.getPlaybackQuality());
      if (vv.ended || (d && vv.currentTime >= d - 0.25)) {
        // Espera os últimos pedaços chegarem antes de fechar.
        setTimeout(() => {
          if (rec && !rec.done) {
            rec.done = true;
            rec.resolve();
          }
        }, 800);
        clearInterval(timer);
      }
    }, 500);

    rec.cancel = () => fail(Object.assign(new Error('Cancelado.'), { canceled: true }));
    try {
      await done;
    } finally {
      clearInterval(timer);
      const vv = video();
      const pp = player();
      if (vv) {
        vv.playbackRate = wasRate || 1;
        vv.pause();
      }
      if (pp && !wasMuted) pp.unMute();
    }
    const r = rec;
    rec = null;
    if (r.error) throw r.error;
    return r;
  }

  async function save(kind, quality, ui) {
    const needVideo = kind === 'video';
    const r = await capture({ needVideo, quality, onProgress: ui.progress });
    ui.status('Montando o arquivo…');
    await new Promise((res) => setTimeout(res, 50)); // deixa a interface atualizar
    const base = sanitize(r.title);
    const audio = r.tracks.audio;
    if (!audio || !audio.bytes) throw new Error('Nenhum áudio foi capturado.');
    const audioBytes = Core.repair(Core.concat(audio.chunks));

    if (!needVideo) {
      saveBlob(audioBytes, audio.mime.split(';')[0], `${base}.${extFor(audio.mime, 'audio')}`);
      return `${base}.${extFor(audio.mime, 'audio')}`;
    }
    const vt = r.tracks.video;
    if (!vt || !vt.bytes) throw new Error('Nenhum vídeo foi capturado.');
    const videoBytes = Core.repair(Core.concat(vt.chunks));
    if (Core.isMp4(videoBytes) && Core.isMp4(audioBytes)) {
      saveBlob(Core.muxMp4(videoBytes, audioBytes), 'video/mp4', `${base}.mp4`);
      return `${base}.mp4`;
    }
    // Codecs que não cabem juntos em MP4 sem FFmpeg: dois arquivos.
    const vName = `${base} (vídeo).${extFor(vt.mime, 'video')}`;
    const aName = `${base} (áudio).${extFor(audio.mime, 'audio')}`;
    saveBlob(videoBytes, vt.mime.split(';')[0], vName);
    saveBlob(audioBytes, audio.mime.split(';')[0], aName);
    return `${vName} + ${aName}`;
  }

  // -------------------------------------------------------------------------
  // 4) Interface (Shadow DOM: isolada do CSS do YouTube; só APIs de DOM, sem innerHTML).

  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') node.className = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null && c !== false) node.append(c);
    return node;
  }

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: "Roboto", "Segoe UI", system-ui, sans-serif; }
    .fab { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000; display: flex; align-items: center; gap: 8px;
      background: #ff4d4d; color: #fff; border: 0; border-radius: 999px; padding: 10px 16px; font-size: 14px; font-weight: 600;
      cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,.35); }
    .fab:hover { background: #ff6b6b; }
    .fab svg { width: 18px; height: 18px; fill: currentColor; }
    .panel { position: fixed; right: 20px; bottom: 74px; z-index: 2147483000; width: 340px; background: #16181e; color: #e8e9ed;
      border: 1px solid #2a2e38; border-radius: 14px; padding: 16px; box-shadow: 0 16px 40px rgba(0,0,0,.5); font-size: 13px; }
    .hidden { display: none !important; }
    h3 { margin: 0 0 2px; font-size: 15px; } h3 b { color: #ff4d4d; }
    .title { color: #8b90a0; margin: 0 0 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    label { display: block; color: #8b90a0; font-size: 12px; margin: 10px 0 4px; }
    select { width: 100%; background: #1d2028; color: #e8e9ed; border: 1px solid #2a2e38; border-radius: 8px; padding: 7px 8px; font-size: 13px; }
    .row { display: flex; gap: 8px; margin-top: 14px; }
    button.act { flex: 1; border: 0; border-radius: 9px; padding: 9px 10px; font-size: 13px; font-weight: 600; cursor: pointer; color: #fff; background: #ff4d4d; }
    button.act.sec { background: #2a2e38; }
    button.act:disabled { opacity: .5; cursor: default; }
    .bar { height: 5px; background: #2a2e38; border-radius: 4px; overflow: hidden; margin-top: 14px; }
    .bar i { display: block; height: 100%; width: 0; background: #ff4d4d; transition: width .3s; }
    .status { margin: 8px 0 0; color: #8b90a0; min-height: 18px; white-space: pre-wrap; }
    .status.err { color: #ff6b6b; } .status.ok { color: #3ecf8e; }
    .note { color: #6b7080; font-size: 11px; margin: 10px 0 0; line-height: 1.4; }
  `;

  let ui = null;

  function buildUi() {
    const host = h('div', { id: 'acervotube-root' });
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;

    const fab = h(
      'button',
      { class: 'fab', title: 'AcervoTube: salvar este vídeo' },
      svgDownload(),
      'Salvar'
    );
    const modeSel = h('select', {}, ...Object.entries(MODES).map(([k, m]) => h('option', { value: k, selected: k === mode }, m.label)));
    const qualitySel = h('select');
    const btnVideo = h('button', { class: 'act' }, 'Salvar vídeo');
    const btnAudio = h('button', { class: 'act sec' }, 'Só o áudio');
    const btnCancel = h('button', { class: 'act sec hidden' }, 'Cancelar');
    const barFill = h('i');
    const status = h('p', { class: 'status' });
    const title = h('p', { class: 'title' });
    const panel = h(
      'div',
      { class: 'panel hidden' },
      h('h3', {}, 'Acervo', h('b', {}, 'Tube')),
      title,
      h('label', {}, 'Formato'),
      modeSel,
      h('label', {}, 'Qualidade'),
      qualitySel,
      h('div', { class: 'row' }, btnVideo, btnAudio, btnCancel),
      h('div', { class: 'bar' }, barFill),
      status,
      h('p', { class: 'note' }, 'O vídeo toca do início a 16x, sem som, enquanto é gravado. Mantenha esta aba aberta até terminar.')
    );
    root.append(style, panel, fab);
    document.documentElement.appendChild(host);

    let busy = false;
    const setStatus = (text, cls = '') => {
      status.textContent = text;
      status.className = `status ${cls}`;
    };
    const setBusy = (b) => {
      busy = b;
      btnVideo.disabled = b;
      btnAudio.disabled = b;
      modeSel.disabled = b;
      qualitySel.disabled = b;
      btnCancel.classList.toggle('hidden', !b);
    };

    const refresh = () => {
      const p = player();
      title.textContent = p ? originalTitle(p) : '—';
      if (busy) return;
      const levels = (p && p.getAvailableQualityLevels && p.getAvailableQualityLevels()) || [];
      const current = qualitySel.value;
      const opts = levels.filter((l) => QUALITY_NAMES[l]);
      qualitySel.replaceChildren(...opts.map((l) => h('option', { value: l }, QUALITY_NAMES[l])));
      if (opts.includes(current)) qualitySel.value = current;
      else if (opts.length) qualitySel.value = opts[0];
    };

    fab.addEventListener('click', () => {
      panel.classList.toggle('hidden');
      if (!panel.classList.contains('hidden')) refresh();
    });
    modeSel.addEventListener('change', () => {
      localStorage.setItem(MODE_KEY, modeSel.value);
      setStatus('Recarregando a página para aplicar o formato…');
      location.reload();
    });

    const run = async (kind) => {
      if (!qualitySel.value && kind === 'video') refresh();
      setBusy(true);
      barFill.style.width = '0%';
      setStatus('Recarregando o vídeo do início…');
      try {
        const name = await save(kind, qualitySel.value || 'hd1080', {
          progress: (ratio, bytes, q) => {
            barFill.style.width = `${Math.round(ratio * 100)}%`;
            setStatus(`Gravando ${Math.round(ratio * 100)}% · ${(bytes / 1048576).toFixed(1)} MB${q && kind === 'video' ? ` · ${QUALITY_NAMES[q] || q}` : ''}`);
          },
          status: (t) => setStatus(t),
        });
        barFill.style.width = '100%';
        setStatus(`Pronto: ${name}`, 'ok');
      } catch (e) {
        setStatus(e.canceled ? 'Cancelado.' : `Erro: ${e.message}`, e.canceled ? '' : 'err');
      } finally {
        setBusy(false);
      }
    };
    btnVideo.addEventListener('click', () => run('video'));
    btnAudio.addEventListener('click', () => run('audio'));
    btnCancel.addEventListener('click', () => rec && rec.cancel && rec.cancel());

    const visible = () => /^\/(watch|shorts\/)/.test(location.pathname);
    const sync = () => {
      const on = visible();
      host.style.display = on ? '' : 'none';
      if (on && !panel.classList.contains('hidden')) refresh();
    };
    window.addEventListener('yt-navigate-finish', sync);
    setInterval(sync, 2000);
    sync();
    return { refresh };
  }

  function svgDownload() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', 'M11 4h2v8.6l3.3-3.3 1.4 1.4L12 16.4l-5.7-5.7 1.4-1.4 3.3 3.3V4zM5 18h14v2H5z');
    svg.appendChild(p);
    return svg;
  }

  const start = () => {
    if (!ui && document.body) ui = buildUi();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}
