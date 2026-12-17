// ==UserScript==
// @name         AcervoTube — salvar vídeos do YouTube
// @namespace    https://github.com/adriel45dev/AcervoTube-userscript
// @version      0.4.0
// @description  Salva vídeos e áudios do YouTube gravando os dados que o próprio player recebe. Sem serviços externos.
// @author       adriel45dev
// @homepageURL  https://github.com/adriel45dev/AcervoTube-userscript
// @downloadURL  https://raw.githubusercontent.com/adriel45dev/AcervoTube-userscript/main/acervotube.user.js
// @updateURL    https://raw.githubusercontent.com/adriel45dev/AcervoTube-userscript/main/acervotube.user.js
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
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
 * No celular (m.youtube.com) a interface é outra, feita para toque, e o arquivo
 * pronto aparece como um botão "Baixar": o Firefox para Android não inicia
 * downloads sem um toque do usuário.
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

  // ---- MP4 fragmentado → MP4 progressivo ---------------------------------
  //
  // O MP4 fragmentado (como o player recebe) não tem índice de amostras nem
  // duração no cabeçalho. Muitos players e editores tratam esse formato mal:
  // travam, não deixam avançar ou mostram a duração errada. Aqui as amostras
  // de todos os fragmentos viram um MP4 comum: tabelas stbl completas, moov no
  // início (abre rápido) e um único mdat. Nada é recodificado.

  const u16b = (v) => new Uint8Array([(v >>> 8) & 255, v & 255]);
  const u32arr = (vs) => {
    const out = new Uint8Array(vs.length * 4);
    for (let i = 0; i < vs.length; i++) w32(out, i * 4, vs[i] >>> 0);
    return out;
  };
  const u32b = (...vs) => u32arr(vs);
  const u64b = (v) => u32b(Math.floor(v / 0x100000000), v % 0x100000000);
  const fullBox = (type, version, flags, parts) => makeBox(type, [u32b(((version & 255) << 24) | flags), ...parts]);
  const i32 = (b, o) => u32(b, o) | 0;

  /** Lê as amostras de um MP4 fragmentado: { trackId: { samples, chunks } }. */
  function readSamples(b, top, trex) {
    const tracks = {};
    for (let i = 0; i < top.length; i++) {
      const moof = top[i];
      if (moof.type !== 'moof') continue;
      for (const traf of kids(b, moof).filter((k) => k.type === 'traf')) {
        const tfhd = child(b, traf, 'tfhd');
        const fl = (b[tfhd.start + 9] << 16) | (b[tfhd.start + 10] << 8) | b[tfhd.start + 11];
        const id = u32(b, tfhd.start + 12);
        const d = trex[id] || { dur: 0, size: 0, flags: 0 };
        let p = tfhd.start + 16;
        let base = moof.start;
        if (fl & 0x1) { base = u64(b, p); p += 8; }
        if (fl & 0x2) p += 4;
        let defDur = d.dur;
        let defSize = d.size;
        let defFlags = d.flags;
        if (fl & 0x8) { defDur = u32(b, p); p += 4; }
        if (fl & 0x10) { defSize = u32(b, p); p += 4; }
        if (fl & 0x20) defFlags = u32(b, p);

        const tfdt = child(b, traf, 'tfdt');
        const t = (tracks[id] ||= { samples: [], chunks: [], next: null });
        let dts = tfdt ? (b[tfdt.start + 8] === 1 ? u64(b, tfdt.start + 12) : u32(b, tfdt.start + 12)) : t.next || 0;

        let dataPos = base;
        for (const trun of kids(b, traf).filter((k) => k.type === 'trun')) {
          const ver = b[trun.start + 8];
          const tf = (b[trun.start + 9] << 16) | (b[trun.start + 10] << 8) | b[trun.start + 11];
          const n = u32(b, trun.start + 12);
          let q = trun.start + 16;
          if (tf & 0x1) { dataPos = base + i32(b, q); q += 4; }
          let firstFlags = null;
          if (tf & 0x4) { firstFlags = u32(b, q); q += 4; }
          const chunk = { first: t.samples.length, count: 0 };
          for (let s = 0; s < n; s++) {
            let dur = defDur;
            let size = defSize;
            let flags = s === 0 && firstFlags !== null ? firstFlags : defFlags;
            let cts = 0;
            if (tf & 0x100) { dur = u32(b, q); q += 4; }
            if (tf & 0x200) { size = u32(b, q); q += 4; }
            if (tf & 0x400) { flags = u32(b, q); q += 4; }
            if (tf & 0x800) { cts = ver ? i32(b, q) : u32(b, q); q += 4; }
            if (dataPos + size > b.length) throw new Error('amostra fora do arquivo');
            t.samples.push({ off: dataPos, size, dts, dur, cts, sync: !(flags & 0x10000) });
            dataPos += size;
            dts += dur;
            chunk.count++;
          }
          if (chunk.count) t.chunks.push(chunk);
        }
        t.next = dts;
      }
    }
    return tracks;
  }

  /** Comprime uma lista em pares [quantidade, valor]. */
  function runs(values) {
    const out = [];
    for (const v of values) {
      const last = out[out.length - 1];
      if (last && last[1] === v) last[0]++;
      else out.push([1, v]);
    }
    return out;
  }

  function buildStbl(stsd, samples, chunks, chunkOffsets, wide) {
    // Tempo de decodificação: diferença até a próxima amostra (absorve buracos).
    const deltas = samples.map((s, i) => {
      const next = samples[i + 1];
      return next ? Math.max(0, next.dts - s.dts) : s.dur;
    });
    const stts = runs(deltas);
    const parts = [stsd, fullBox('stts', 0, 0, [u32b(stts.length), u32arr(stts.flat())])];

    if (samples.some((s) => s.cts !== 0)) {
      const ctts = runs(samples.map((s) => s.cts));
      const neg = samples.some((s) => s.cts < 0);
      parts.push(fullBox('ctts', neg ? 1 : 0, 0, [u32b(ctts.length), u32arr(ctts.flat())]));
    }
    if (samples.some((s) => !s.sync)) {
      const sync = [];
      samples.forEach((s, i) => s.sync && sync.push(i + 1));
      parts.push(fullBox('stss', 0, 0, [u32b(sync.length), u32arr(sync)]));
    }

    const stsc = [];
    chunks.forEach((c, i) => {
      const last = stsc[stsc.length - 1];
      if (!last || last[1] !== c.count) stsc.push([i + 1, c.count]);
    });
    parts.push(fullBox('stsc', 0, 0, [u32b(stsc.length), u32arr(stsc.flatMap(([f, c]) => [f, c, 1]))]));

    const size0 = samples[0].size;
    const uniform = samples.every((s) => s.size === size0);
    parts.push(fullBox('stsz', 0, 0, [u32b(uniform ? size0 : 0, samples.length), ...(uniform ? [] : [u32arr(samples.map((s) => s.size))])]));

    parts.push(
      wide
        ? fullBox('co64', 0, 0, [u32b(chunkOffsets.length), u32arr(chunkOffsets.flatMap((v) => [Math.floor(v / 0x100000000), v % 0x100000000]))])
        : fullBox('stco', 0, 0, [u32b(chunkOffsets.length), u32arr(chunkOffsets)]),
    );
    return makeBox('stbl', parts);
  }

  /** Reescreve um campo de duração (32 ou 64 bits, conforme a versão da caixa). */
  function setDuration(box, v1Offset, v0Offset, value) {
    const b = box.slice();
    if (b[8] === 1) {
      w32(b, v1Offset, Math.floor(value / 0x100000000));
      w32(b, v1Offset + 4, value % 0x100000000);
    } else w32(b, v0Offset, Math.min(value, 0xffffffff));
    return b;
  }

  /**
   * Converte um MP4 fragmentado (uma ou mais faixas) num MP4 progressivo.
   * Se o arquivo não for fragmentado, devolve como está.
   */
  function flatten(b) {
    const top = boxes(b, 0, b.length);
    const moovBox = top.find((x) => x.type === 'moov');
    if (!moovBox || !top.some((x) => x.type === 'moof')) return b;
    const kidsOf = (box) => kids(b, box);
    const moovKids = kidsOf(moovBox);

    const mvhdBox = moovKids.find((k) => k.type === 'mvhd');
    const movieScale = u32(b, mvhdBox.start + (b[mvhdBox.start + 8] === 1 ? 28 : 20));

    const trex = {};
    const mvex = moovKids.find((k) => k.type === 'mvex');
    if (mvex) {
      for (const t of kidsOf(mvex).filter((k) => k.type === 'trex')) {
        trex[u32(b, t.start + 12)] = { dur: u32(b, t.start + 20), size: u32(b, t.start + 24), flags: u32(b, t.start + 28) };
      }
    }
    const tracks = readSamples(b, top, trex);

    // Ordem dos pedaços no mdat: intercalados por tempo, para tocar sem saltos no disco.
    const traks = moovKids
      .filter((k) => k.type === 'trak')
      .map((trak) => {
        const tkhd = child(b, trak, 'tkhd');
        const id = u32(b, tkhd.start + 8 + 4 + (b[tkhd.start + 8] === 1 ? 16 : 8));
        const mdhd = path(b, trak, 'mdia', 'mdhd');
        const scale = u32(b, mdhd.start + (b[mdhd.start + 8] === 1 ? 28 : 20));
        return { trak, id, scale, data: tracks[id] };
      })
      .filter((t) => t.data && t.data.samples.length);
    if (!traks.length) throw new Error('MP4 sem amostras');

    const order = [];
    for (const t of traks) {
      t.offsets = new Array(t.data.chunks.length).fill(0);
      t.data.chunks.forEach((c, ci) => order.push({ t, ci, time: t.data.samples[c.first].dts / t.scale }));
    }
    order.sort((x, y) => x.time - y.time || x.t.id - y.t.id);

    let payload = 0;
    for (const o of order) {
      const c = o.t.data.chunks[o.ci];
      o.pos = payload;
      for (let s = c.first; s < c.first + c.count; s++) payload += o.t.data.samples[s].size;
    }

    const ftyp = makeBox('ftyp', [
      new Uint8Array([105, 115, 111, 109]), // isom
      u32b(512),
      ...['isom', 'iso2', 'avc1', 'mp41'].map((s) => new Uint8Array([...s].map((ch) => ch.charCodeAt(0)))),
    ]);

    const buildMoov = (wide) => {
      let movieDur = 0;
      const trakBoxes = traks.map((t) => {
        const { samples, chunks } = t.data;
        const first = samples[0].dts;
        const last = samples[samples.length - 1];
        const mediaDur = last.dts + last.dur - first;
        let minPts = Infinity;
        for (const s of samples) minPts = Math.min(minPts, s.dts - first + s.cts);
        const shown = mediaDur - Math.max(0, minPts);
        const toMovie = (v) => Math.round((v * movieScale) / t.scale);
        const emptyStart = toMovie(first);
        const trackDur = emptyStart + toMovie(shown);
        movieDur = Math.max(movieDur, trackDur);

        // Lista de edição: atraso inicial da faixa e o deslocamento dos B-frames.
        const edits = [];
        if (emptyStart > 0) edits.push([emptyStart, -1]);
        if (minPts !== 0 || edits.length) edits.push([toMovie(shown), Math.max(0, minPts)]);
        const edts = edits.length
          ? makeBox('edts', [fullBox('elst', 0, 0, [u32b(edits.length), ...edits.map(([d, m]) => concat([u32b(d, m), u16b(1), u16b(0)]))])])
          : null;

        const stblOld = path(b, t.trak, 'mdia', 'minf', 'stbl');
        const stsd = b.subarray(child(b, stblOld, 'stsd').start, child(b, stblOld, 'stsd').end);
        const stbl = buildStbl(stsd, samples, chunks, t.offsets, wide);

        // map(caixa) → undefined: mantém; [] : remove; [..]: substitui.
        const rebuild = (box, map) =>
          makeBox(box.type, kidsOf(box).flatMap((k) => map(k) || [b.subarray(k.start, k.end)]));
        return rebuild(t.trak, (k) => {
          if (k.type === 'tkhd') return [setDuration(b.subarray(k.start, k.end), 36, 28, trackDur), ...(edts ? [edts] : [])];
          if (k.type === 'edts') return [];
          if (k.type !== 'mdia') return undefined;
          return [
            rebuild(k, (m) => {
              if (m.type === 'mdhd') return [setDuration(b.subarray(m.start, m.end), 32, 24, mediaDur)];
              if (m.type !== 'minf') return undefined;
              return [rebuild(m, (x) => (x.type === 'stbl' ? [stbl] : undefined))];
            }),
          ];
        });
      });
      const mvhd = setDuration(b.subarray(mvhdBox.start, mvhdBox.end), 32, 24, movieDur);
      const others = moovKids
        .filter((k) => !['mvhd', 'trak', 'mvex'].includes(k.type))
        .map((k) => b.subarray(k.start, k.end));
      return makeBox('moov', [mvhd, ...trakBoxes, ...others]);
    };

    // O tamanho do moov não depende dos valores dos offsets, só do tipo (stco/co64).
    let wide = false;
    let moov = buildMoov(false);
    let mdatHeader = 8;
    if (ftyp.length + moov.length + 16 + payload > 0xffffffff) {
      wide = true;
      mdatHeader = 16;
      moov = buildMoov(true);
    }
    if (payload + 8 > 0xffffffff) mdatHeader = 16;
    const dataStart = ftyp.length + moov.length + mdatHeader;
    for (const o of order) o.t.offsets[o.ci] = dataStart + o.pos;
    moov = buildMoov(wide);

    const out = new Uint8Array(dataStart + payload);
    out.set(ftyp, 0);
    out.set(moov, ftyp.length);
    let h = ftyp.length + moov.length;
    if (mdatHeader === 16) {
      w32(out, h, 1);
      out.set([109, 100, 97, 116], h + 4);
      out.set(u64b(payload + 16), h + 8);
    } else {
      w32(out, h, payload + 8);
      out.set([109, 100, 97, 116], h + 4);
    }
    h = dataStart;
    for (const o of order) {
      const c = o.t.data.chunks[o.ci];
      for (let s = c.first; s < c.first + c.count; s++) {
        const smp = o.t.data.samples[s];
        out.set(b.subarray(smp.off, smp.off + smp.size), h);
        h += smp.size;
      }
    }
    return out;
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

  return { concat, repair, repairMp4, repairWebm, muxMp4, flatten, isMp4, isWebm };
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
  const MOBILE = location.hostname === 'm.youtube.com';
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

  /**
   * Player do vídeo em tela. Nos Shorts o YouTube usa outro player
   * (#shorts-player, um por Short carregado); o #movie_player fica escondido e
   * vazio, sem título nem qualidades.
   */
  const player = () => {
    if (/^\/shorts\//.test(location.pathname)) {
      const s =
        document.querySelector('ytd-reel-video-renderer[is-active] #shorts-player') ||
        document.querySelector('#shorts-player');
      if (s && s.getVideoData) return s;
    }
    return document.querySelector('#movie_player');
  };
  const currentId = () => {
    const p = player();
    const d = p && p.getVideoData && p.getVideoData();
    return (d && d.video_id) || null;
  };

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
  const video = () => {
    const p = player();
    return p && (p.querySelector('video.html5-main-video') || p.querySelector('video'));
  };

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

  /**
   * Arquivos da última gravação. No computador o download começa sozinho; no
   * celular (e quando o navegador bloqueia o automático) a interface mostra um
   * botão para tocar. Os Blobs só são liberados na gravação seguinte.
   */
  let savedFiles = [];

  function saveBlob(bytes, mime, filename) {
    const f = { blob: new Blob([bytes], { type: mime }), mime, filename, url: null };
    savedFiles.push(f);
    if (!MOBILE) {
      const a = document.createElement('a');
      a.href = blobUrl(f);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }

  /** URL marcada como binária, para o navegador baixar em vez de abrir o player. */
  function blobUrl(f) {
    if (!f.url) f.url = URL.createObjectURL(new Blob([f.blob], { type: 'application/octet-stream' }));
    return f.url;
  }

  function clearSaved() {
    for (const f of savedFiles) if (f.url) URL.revokeObjectURL(f.url);
    savedFiles = [];
  }

  const extFor = (mime, kind) => (/webm/.test(mime) ? 'webm' : kind === 'audio' ? 'm4a' : 'mp4');

  /** Título do vídeo `id`, se o player já estiver com ele carregado. */
  function titleFor(p, id) {
    try {
      const r = p.getPlayerResponse && p.getPlayerResponse();
      if (r && r.videoDetails && r.videoDetails.videoId === id && r.videoDetails.title) return r.videoDetails.title;
    } catch (e) {
      /* ignora */
    }
    const d = p.getVideoData && p.getVideoData();
    return d && d.video_id === id && d.title ? d.title : null;
  }

  /**
   * Grava um vídeo. Sem `videoId`, o vídeo em tela; com `videoId` (playlist),
   * carrega esse vídeo no mesmo player antes de gravar.
   */
  async function capture({ needVideo, quality, onProgress, videoId }) {
    const p = player();
    const v = video();
    if (!p || !v || !p.getVideoData) throw new Error('Player não encontrado. Abra um vídeo.');
    const data = p.getVideoData();
    const targetId = videoId || (data && data.video_id);
    if (!targetId) throw new Error('Vídeo não identificado.');
    if (!videoId && data.isLive) throw new Error('Transmissões ao vivo não são suportadas.');

    const wasMuted = p.isMuted();
    const wasRate = v.playbackRate;
    const wasLoop = v.loop; // Shorts tocam em loop: sem desligar, a gravação nunca chega ao fim
    let resolveDone;
    const done = new Promise((r) => (resolveDone = r));
    rec = {
      videoId: targetId,
      title: videoId ? null : originalTitle(p),
      started: false,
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
    p.loadVideoById({ videoId: targetId, startSeconds: 0 });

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
      // Até o player trocar para o vídeo pedido, o elemento <video> ainda mostra o anterior.
      const nowId = pp.getVideoData && pp.getVideoData().video_id;
      if (nowId !== rec.videoId) {
        if (Date.now() - lastMove > STALL_MS) fail(new Error('O vídeo não carregou (privado ou indisponível?).'));
        return;
      }
      if (!rec.title) rec.title = titleFor(pp, rec.videoId);
      vv.muted = true;
      vv.loop = false;
      if (vv.paused && !vv.ended) vv.play().catch(() => {});
      if (vv.playbackRate !== 16) vv.playbackRate = 16;
      const d = Number.isFinite(vv.duration) ? vv.duration : 0;
      if (!rec.started) {
        // Só conta o fim depois que o vídeo pedido começou: o player abriu a mídia
        // nova (rec.gen) ou o vídeo aparece tocando antes do fim. Sem isso, o fim
        // do vídeo anterior encerraria a gravação na hora.
        if (rec.gen === null && (vv.ended || !d || vv.currentTime > d - 1)) return;
        rec.started = true;
      }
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
        vv.loop = wasLoop;
        vv.pause();
      }
      if (pp && !wasMuted) pp.unMute();
    }
    const r = rec;
    rec = null;
    if (r.error) throw r.error;
    if (!r.title) {
      const pl = player();
      r.title = (pl && titleFor(pl, r.videoId)) || r.videoId;
    }
    return r;
  }

  async function save(kind, quality, ui, videoId) {
    const needVideo = kind === 'video';
    const r = await capture({ needVideo, quality, onProgress: ui.progress, videoId });
    ui.status('Montando o arquivo…');
    await new Promise((res) => setTimeout(res, 50)); // deixa a interface atualizar
    const base = sanitize(r.title);
    const audio = r.tracks.audio;
    if (!audio || !audio.bytes) throw new Error('Nenhum áudio foi capturado.');
    const audioBytes = Core.repair(Core.concat(audio.chunks));

    if (!needVideo) {
      const out = Core.isMp4(audioBytes) ? Core.flatten(audioBytes) : audioBytes;
      saveBlob(out, audio.mime.split(';')[0], `${base}.${extFor(audio.mime, 'audio')}`);
      return `${base}.${extFor(audio.mime, 'audio')}`;
    }
    const vt = r.tracks.video;
    if (!vt || !vt.bytes) throw new Error('Nenhum vídeo foi capturado.');
    const videoBytes = Core.repair(Core.concat(vt.chunks));
    if (Core.isMp4(videoBytes) && Core.isMp4(audioBytes)) {
      saveBlob(Core.flatten(Core.muxMp4(videoBytes, audioBytes)), 'video/mp4', `${base}.mp4`);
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
  // Playlist: grava os vídeos um a um no mesmo player.

  /** IDs dos vídeos da playlist aberta (URL com ?list=), na ordem da lista. */
  function playlistIds() {
    if (!new URLSearchParams(location.search).get('list')) return [];
    const p = player();
    let ids = [];
    try {
      ids = (p && p.getPlaylist && p.getPlaylist()) || [];
    } catch (e) {
      /* API ausente */
    }
    if (!ids.length) {
      // Reserva: os links do painel da playlist ao lado do vídeo.
      ids = [...document.querySelectorAll('ytd-playlist-panel-video-renderer a[href*="watch"], ytm-playlist-panel-video-renderer a[href*="watch"]')].map((a) => {
        try {
          return new URL(a.href, location.href).searchParams.get('v');
        } catch (e) {
          return null;
        }
      });
    }
    return [...new Set(ids.filter(Boolean))];
  }

  // Cancelamento que vale também entre um vídeo e outro da playlist.
  let stopRequested = false;
  let waiter = null; // espera pelo toque em "Baixar e continuar" (celular)
  const canceledError = () => Object.assign(new Error('Cancelado.'), { canceled: true });
  function cancelAll() {
    stopRequested = true;
    if (rec && rec.cancel) rec.cancel();
    if (waiter) waiter.reject(canceledError());
  }

  /** Libera da memória os arquivos já entregues ao navegador. */
  function releaseSaved() {
    const old = savedFiles;
    savedFiles = [];
    setTimeout(() => old.forEach((f) => f.url && URL.revokeObjectURL(f.url)), 60000);
  }

  /**
   * Grava a playlist. hooks: progress(i, n, ratio, bytes, q), status(texto),
   * afterItem(i, n) → Promise (entrega os arquivos antes do próximo vídeo).
   */
  async function savePlaylist(kind, quality, ids, hooks) {
    stopRequested = false;
    const ok = [];
    const failed = [];
    for (let i = 0; i < ids.length; i++) {
      if (stopRequested) throw canceledError();
      clearSaved();
      try {
        const name = await save(kind, quality, { progress: (r, b, q) => hooks.progress(i, ids.length, r, b, q), status: hooks.status }, ids[i]);
        ok.push(name);
      } catch (e) {
        if (e.canceled || stopRequested) throw canceledError();
        failed.push({ id: ids[i], error: e.message });
        continue;
      }
      await hooks.afterItem(i, ids.length);
    }
    return { ok, failed };
  }

  const playlistSummary = ({ ok, failed }, n) =>
    `Playlist concluída: ${ok.length} de ${n} salvos.` +
    (failed.length ? `\nFalharam ${failed.length}: ${failed.map((f) => f.id).join(', ')} (${failed[0].error})` : '');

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
    /* Aba recolhida na borda direita: fica fora dos controles do player e das informações do vídeo. */
    .fab { position: fixed; right: 0; top: 50%; transform: translateY(-50%); z-index: 2147483000; display: flex; align-items: center;
      background: #ff4d4d; color: #fff; border: 0; border-radius: 12px 0 0 12px; padding: 10px 9px 10px 11px; font-size: 14px;
      font-weight: 600; cursor: pointer; box-shadow: 0 6px 20px rgba(0,0,0,.35); opacity: .8; transition: opacity .15s, background .15s; }
    .fab:hover, .fab.open, .fab.busy { opacity: 1; }
    .fab:hover { background: #ff6b6b; }
    .fab svg { width: 18px; height: 18px; fill: currentColor; flex: none; }
    .fab .lbl { max-width: 0; overflow: hidden; white-space: nowrap; transition: max-width .2s, margin .2s; }
    .fab:hover .lbl, .fab.busy .lbl { max-width: 90px; margin-left: 8px; }
    .panel { position: fixed; right: 52px; top: 50%; transform: translateY(-50%); z-index: 2147483001; width: 340px;
      max-height: calc(100vh - 32px); overflow-y: auto; background: #16181e; color: #e8e9ed;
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
    .files { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
    .files a { display: block; text-align: center; text-decoration: none; border-radius: 9px; padding: 9px 10px; font-size: 13px;
      font-weight: 600; color: #fff; background: #1f7a52; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .files button.act { flex: none; width: 100%; }
    .note { color: #6b7080; font-size: 11px; margin: 10px 0 0; line-height: 1.4; }
  `;

  let ui = null;

  function buildUi() {
    const host = h('div', { id: 'acervotube-root' });
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;

    const fabLabel = h('span', { class: 'lbl' }, 'Salvar');
    const fab = h('button', { class: 'fab', title: 'AcervoTube: salvar este vídeo' }, svgDownload(), fabLabel);
    const modeSel = h('select', {}, ...Object.entries(MODES).map(([k, m]) => h('option', { value: k, selected: k === mode }, m.label)));
    const qualitySel = h('select');
    const btnVideo = h('button', { class: 'act' }, 'Salvar vídeo');
    const btnAudio = h('button', { class: 'act sec' }, 'Só o áudio');
    const btnCancel = h('button', { class: 'act sec hidden' }, 'Cancelar');
    const plInfo = h('span');
    const btnPlVideo = h('button', { class: 'act' }, 'Salvar playlist');
    const btnPlAudio = h('button', { class: 'act sec' }, 'Playlist só áudio');
    const plBox = h('div', { class: 'hidden' }, h('label', {}, 'Playlist: ', plInfo), h('div', { class: 'row pl' }, btnPlVideo, btnPlAudio));
    const barFill = h('i');
    const status = h('p', { class: 'status' });
    const files = h('div', { class: 'files hidden' });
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
      plBox,
      h('div', { class: 'bar' }, barFill),
      status,
      files,
      h('p', { class: 'note' }, 'O vídeo toca do início a 16x, sem som, enquanto é gravado. Mantenha esta aba aberta até terminar.')
    );
    root.append(style, panel, fab);
    document.documentElement.appendChild(host);

    let busy = false;
    const setStatus = (text, cls = '') => {
      status.textContent = text;
      status.className = `status ${cls}`;
    };
    // Durante a gravação a aba fica aberta mostrando a porcentagem.
    const setFabProgress = (pct) => {
      fabLabel.textContent = busy ? `${pct}%` : 'Salvar';
      fab.classList.toggle('busy', busy);
    };
    const setBusy = (b) => {
      busy = b;
      btnVideo.disabled = b;
      btnAudio.disabled = b;
      btnPlVideo.disabled = b;
      btnPlAudio.disabled = b;
      modeSel.disabled = b;
      qualitySel.disabled = b;
      btnCancel.classList.toggle('hidden', !b);
      setFabProgress(0);
    };


    // Resultado (status, barra, botões) pertence ao vídeo gravado: some ao trocar de vídeo.
    let resultId = null;
    const clearResult = () => {
      resultId = null;
      clearSaved();
      files.replaceChildren();
      files.classList.add('hidden');
      barFill.style.width = '0%';
      setStatus('');
    };
    const clearIfOtherVideo = () => {
      if (!busy && resultId && currentId() !== resultId) clearResult();
    };

    const refresh = () => {
      const p = player();
      title.textContent = p ? originalTitle(p) : '—';
      if (busy) return;
      const ids = playlistIds();
      plInfo.textContent = `${ids.length} vídeos`;
      plBox.classList.toggle('hidden', ids.length < 2);
      const levels = (p && p.getAvailableQualityLevels && p.getAvailableQualityLevels()) || [];
      const current = qualitySel.value;
      const opts = levels.filter((l) => QUALITY_NAMES[l]);
      qualitySel.replaceChildren(...opts.map((l) => h('option', { value: l }, QUALITY_NAMES[l])));
      if (opts.includes(current)) qualitySel.value = current;
      else if (opts.length) qualitySel.value = opts[0];
    };

    fab.addEventListener('click', () => {
      panel.classList.toggle('hidden');
      fab.classList.toggle('open', !panel.classList.contains('hidden'));
      if (!panel.classList.contains('hidden')) refresh();
    });
    modeSel.addEventListener('change', () => {
      localStorage.setItem(MODE_KEY, modeSel.value);
      setStatus('Recarregando a página para aplicar o formato…');
      location.reload();
    });

    const run = async (kind) => {
      if (!qualitySel.value && kind === 'video') refresh();
      clearResult();
      resultId = currentId();
      setBusy(true);
      setStatus('Recarregando o vídeo do início…');
      try {
        const name = await save(kind, qualitySel.value || 'hd1080', {
          progress: (ratio, bytes, q) => {
            barFill.style.width = `${Math.round(ratio * 100)}%`;
            setFabProgress(Math.round(ratio * 100));
            setStatus(`Gravando ${Math.round(ratio * 100)}% · ${(bytes / 1048576).toFixed(1)} MB${q && kind === 'video' ? ` · ${QUALITY_NAMES[q] || q}` : ''}`);
          },
          status: (t) => setStatus(t),
        });
        barFill.style.width = '100%';
        setStatus(`Pronto: ${name}
Se o download não começou, use os botões abaixo.`, 'ok');
        files.replaceChildren(...savedFiles.flatMap(fileActions));
        files.classList.toggle('hidden', !savedFiles.length);
      } catch (e) {
        setStatus(e.canceled ? 'Cancelado.' : `Erro: ${e.message}`, e.canceled ? '' : 'err');
      } finally {
        setBusy(false);
      }
    };
    /**
     * Botões de um arquivo pronto. O link abre em outra aba: se o navegador
     * mostrar o arquivo em vez de baixar, esta página continua aqui.
     */
    function fileActions(f) {
      const out = [h('a', { href: blobUrl(f), download: f.filename, target: '_blank', rel: 'noopener' }, `Baixar ${f.filename}`)];
      let file = null;
      try {
        file = new File([f.blob], f.filename, { type: f.mime });
      } catch (e) {
        /* File indisponível */
      }
      if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
        out.push(
          h(
            'button',
            {
              class: 'act sec',
              onclick: () =>
                navigator.share({ files: [file], title: f.filename }).catch((e) => {
                  if (e && e.name !== 'AbortError') setStatus(`Erro ao compartilhar: ${e.message}`, 'err');
                }),
            },
            'Compartilhar / salvar no aparelho'
          )
        );
      }
      return out;
    }

    const runPlaylist = async (kind) => {
      const ids = playlistIds();
      if (ids.length < 2) return;
      if (!qualitySel.value && kind === 'video') refresh();
      clearResult();
      resultId = currentId();
      setBusy(true);
      try {
        const res = await savePlaylist(kind, qualitySel.value || 'hd1080', ids, {
          progress: (i, n, ratio, bytes, q) => {
            const pct = Math.round(((i + ratio) / n) * 100);
            barFill.style.width = `${pct}%`;
            setFabProgress(pct);
            setStatus(`Vídeo ${i + 1} de ${n} · gravando ${Math.round(ratio * 100)}% · ${(bytes / 1048576).toFixed(1)} MB${q && kind === 'video' ? ` · ${QUALITY_NAMES[q] || q}` : ''}`);
          },
          status: (t) => setStatus(t),
          // O download de cada vídeo já começou sozinho; libera a memória antes do próximo.
          afterItem: async () => releaseSaved(),
        });
        barFill.style.width = '100%';
        setStatus(`${playlistSummary(res, ids.length)}\nSe o navegador pedir, permita downloads múltiplos para este site.`, res.failed.length ? 'err' : 'ok');
      } catch (e) {
        setStatus(e.canceled ? 'Playlist cancelada.' : `Erro: ${e.message}`, e.canceled ? '' : 'err');
      } finally {
        resultId = null; // o resumo da playlist não pertence a um vídeo: fica até a próxima gravação
        setBusy(false);
      }
    };

    btnVideo.addEventListener('click', () => run('video'));
    btnAudio.addEventListener('click', () => run('audio'));
    btnPlVideo.addEventListener('click', () => runPlaylist('video'));
    btnPlAudio.addEventListener('click', () => runPlaylist('audio'));
    btnCancel.addEventListener('click', cancelAll);

    // Em tela cheia a aba some, para não cobrir o vídeo.
    const visible = () => /^\/(watch|shorts\/)/.test(location.pathname) && !document.fullscreenElement;
    const sync = () => {
      const on = visible();
      host.style.display = on ? '' : 'none';
      clearIfOtherVideo();
      if (on && !panel.classList.contains('hidden')) refresh();
    };
    window.addEventListener('yt-navigate-finish', sync);
    document.addEventListener('fullscreenchange', sync);
    setInterval(sync, 2000);
    sync();
    return { refresh };
  }

  // -------------------------------------------------------------------------
  // 5) Interface para celular (m.youtube.com): painel que sobe da base, botões
  // grandes e um botão "Baixar" por arquivo pronto.

  const CSS_MOBILE = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: "Roboto", system-ui, sans-serif; -webkit-tap-highlight-color: transparent; }
    .hidden { display: none !important; }
    .fab { position: fixed; right: 16px; bottom: calc(72px + env(safe-area-inset-bottom, 0px)); z-index: 2147483000;
      min-width: 56px; height: 56px; padding: 0 16px; border: 0; border-radius: 28px; background: #ff4d4d; color: #fff;
      display: flex; align-items: center; justify-content: center; gap: 6px; font-size: 15px; font-weight: 700;
      box-shadow: 0 6px 20px rgba(0,0,0,.4); touch-action: manipulation; }
    .fab svg { width: 26px; height: 26px; fill: #fff; flex: none; }
    .fab:active { transform: scale(.96); }
    .backdrop { position: fixed; inset: 0; z-index: 2147483001; background: rgba(0,0,0,.55); }
    .panel { position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483002; max-height: 88vh; overflow-y: auto;
      overscroll-behavior: contain; background: #14161c; color: #e8e9ed; border-radius: 20px 20px 0 0;
      padding: 6px 16px calc(18px + env(safe-area-inset-bottom, 0px)); font-size: 15px; box-shadow: 0 -10px 30px rgba(0,0,0,.5); }
    @media (min-width: 640px) {
      .panel { left: auto; right: 16px; bottom: 16px; width: 400px; border-radius: 18px; }
    }
    .grip { width: 40px; height: 4px; border-radius: 2px; background: #3a3f4b; margin: 6px auto 8px; }
    .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    h3 { margin: 0; font-size: 18px; } h3 b { color: #ff4d4d; }
    .close { flex: none; width: 44px; height: 44px; border: 0; border-radius: 22px; background: transparent; color: #8b90a0;
      font-size: 26px; line-height: 1; }
    .title { color: #b6bac6; margin: 4px 0 6px; line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2;
      -webkit-box-orient: vertical; overflow: hidden; }
    label { display: block; color: #8b90a0; font-size: 13px; margin: 14px 0 6px; }
    select { width: 100%; min-height: 48px; background: #1d2028; color: #e8e9ed; border: 1px solid #2a2e38;
      border-radius: 12px; padding: 0 12px; font-size: 15px; }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 18px; }
    .row .wide { grid-column: 1 / -1; }
    button.act, .files a { display: flex; align-items: center; justify-content: center; min-height: 50px; border: 0;
      border-radius: 14px; padding: 0 14px; font-size: 15px; font-weight: 700; color: #fff; background: #ff4d4d;
      text-decoration: none; text-align: center; touch-action: manipulation; overflow-wrap: anywhere; }
    .files a { padding: 12px 14px; line-height: 1.3; }
    button.act.sec { background: #2a2e38; }
    button.act.ok, .files a.ok { background: #1f7a52; }
    button.act:disabled { opacity: .5; }
    .bar { height: 6px; background: #2a2e38; border-radius: 4px; overflow: hidden; margin-top: 18px; }
    .bar i { display: block; height: 100%; width: 0; background: #ff4d4d; transition: width .3s; }
    .status { margin: 10px 0 0; color: #8b90a0; min-height: 20px; white-space: pre-wrap; word-break: break-word; line-height: 1.4; }
    .status.err { color: #ff6b6b; } .status.ok { color: #3ecf8e; }
    .files { display: flex; flex-direction: column; gap: 10px; margin-top: 12px; }
    .note { color: #6b7080; font-size: 12px; margin: 14px 0 0; line-height: 1.45; }
  `;

  function buildMobileUi() {
    const host = h('div', { id: 'acervotube-root' });
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS_MOBILE;

    const fabLabel = h('span', { class: 'hidden' });
    const fab = h('button', { class: 'fab', 'aria-label': 'AcervoTube: salvar este vídeo' }, svgDownload(), fabLabel);
    const backdrop = h('div', { class: 'backdrop hidden' });
    const modeSel = h('select', {}, ...Object.entries(MODES).map(([k, m]) => h('option', { value: k, selected: k === mode }, m.label)));
    const qualitySel = h('select');
    const btnVideo = h('button', { class: 'act' }, 'Salvar vídeo');
    const btnAudio = h('button', { class: 'act sec' }, 'Só o áudio');
    const btnCancel = h('button', { class: 'act sec wide hidden' }, 'Cancelar');
    const plInfo = h('span');
    const btnPlVideo = h('button', { class: 'act' }, 'Salvar playlist');
    const btnPlAudio = h('button', { class: 'act sec' }, 'Playlist só áudio');
    const plBox = h('div', { class: 'hidden' }, h('label', {}, 'Playlist: ', plInfo), h('div', { class: 'row pl' }, btnPlVideo, btnPlAudio));
    const btnClose = h('button', { class: 'close', 'aria-label': 'Fechar' }, '×');
    const barFill = h('i');
    const status = h('p', { class: 'status' });
    const title = h('p', { class: 'title' });
    const files = h('div', { class: 'files hidden' });
    const panel = h(
      'div',
      { class: 'panel hidden', role: 'dialog', 'aria-label': 'AcervoTube' },
      h('div', { class: 'grip' }),
      h('div', { class: 'head' }, h('h3', {}, 'Acervo', h('b', {}, 'Tube')), btnClose),
      title,
      h('label', {}, 'Formato'),
      modeSel,
      h('label', {}, 'Qualidade'),
      qualitySel,
      h('div', { class: 'row' }, btnVideo, btnAudio, btnCancel),
      plBox,
      h('div', { class: 'bar' }, barFill),
      status,
      files,
      h(
        'p',
        { class: 'note' },
        'O vídeo toca do início a 16x, sem som, enquanto é gravado. Deixe a tela ligada e o navegador aberto até terminar. ' +
          'O arquivo é montado na memória do aparelho: prefira vídeos curtos ou qualidades menores.'
      )
    );
    root.append(style, backdrop, panel, fab);
    document.documentElement.appendChild(host);

    let busy = false;
    let progressPct = 0;
    const isOpen = () => !panel.classList.contains('hidden');
    const setStatus = (text, cls = '') => {
      status.textContent = text;
      status.className = `status ${cls}`;
    };
    const updateFab = () => {
      fabLabel.textContent = `${progressPct}%`;
      fabLabel.classList.toggle('hidden', !busy);
    };
    const setBusy = (b) => {
      busy = b;
      btnVideo.disabled = b;
      btnAudio.disabled = b;
      btnPlVideo.disabled = b;
      btnPlAudio.disabled = b;
      modeSel.disabled = b;
      qualitySel.disabled = b;
      btnCancel.classList.toggle('hidden', !b);
      updateFab();
    };


    // Resultado (status, barra, botões) pertence ao vídeo gravado: some ao trocar de vídeo.
    let resultId = null;
    const clearResult = () => {
      resultId = null;
      clearSaved();
      files.replaceChildren();
      files.classList.add('hidden');
      barFill.style.width = '0%';
      setStatus('');
    };
    const clearIfOtherVideo = () => {
      if (!busy && resultId && currentId() !== resultId) clearResult();
    };

    const refresh = () => {
      const p = player();
      title.textContent = p && p.getVideoData ? originalTitle(p) : '—';
      const d = p && p.getVideoData && p.getVideoData();
      shownId = (d && d.video_id) || null;
      if (busy) return;
      const ids = playlistIds();
      plInfo.textContent = `${ids.length} vídeos`;
      plBox.classList.toggle('hidden', ids.length < 2);
      const levels = (p && p.getAvailableQualityLevels && p.getAvailableQualityLevels()) || [];
      const current = qualitySel.value;
      const opts = levels.filter((l) => QUALITY_NAMES[l]);
      qualitySel.replaceChildren(...opts.map((l) => h('option', { value: l }, QUALITY_NAMES[l])));
      if (opts.includes(current)) qualitySel.value = current;
      else if (opts.includes('hd720')) qualitySel.value = 'hd720'; // padrão mais leve para o celular
      else if (opts.length) qualitySel.value = opts[0];
    };

    const open = () => {
      panel.classList.remove('hidden');
      backdrop.classList.remove('hidden');
      fab.classList.add('hidden');
      refresh();
    };
    const close = () => {
      panel.classList.add('hidden');
      backdrop.classList.add('hidden');
      sync();
    };
    fab.addEventListener('click', open);
    btnClose.addEventListener('click', close);
    backdrop.addEventListener('click', close);

    modeSel.addEventListener('change', () => {
      localStorage.setItem(MODE_KEY, modeSel.value);
      setStatus('Recarregando a página para aplicar o formato…');
      location.reload();
    });

    /**
     * Botão de um arquivo pronto. Abre em outra aba: assim o navegador pergunta
     * onde salvar e esta página, com o painel, continua aberta.
     */
    const downloadButton = (f) =>
      h('a', { class: 'ok', href: blobUrl(f), download: f.filename, target: '_blank', rel: 'noopener' }, `Baixar ${f.filename}`);

    let wakeLock = null;
    const keepAwake = async (on) => {
      try {
        if (on && navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
        else if (!on && wakeLock) {
          await wakeLock.release();
          wakeLock = null;
        }
      } catch (e) {
        /* sem Wake Lock: segue sem manter a tela ligada */
      }
    };

    const run = async (kind) => {
      if (!qualitySel.value && kind === 'video') refresh();
      clearResult();
      resultId = currentId();
      setBusy(true);
      progressPct = 0;
      setStatus('Recarregando o vídeo do início…');
      keepAwake(true);
      try {
        await save(kind, qualitySel.value || 'hd720', {
          progress: (ratio, bytes, q) => {
            progressPct = Math.round(ratio * 100);
            barFill.style.width = `${progressPct}%`;
            updateFab();
            setStatus(`Gravando ${progressPct}% · ${(bytes / 1048576).toFixed(1)} MB${q && kind === 'video' ? ` · ${QUALITY_NAMES[q] || q}` : ''}`);
          },
          status: (t) => setStatus(t),
        });
        barFill.style.width = '100%';
        files.replaceChildren(...savedFiles.map(downloadButton));
        files.classList.remove('hidden');
        if (!isOpen()) open();
        setStatus(savedFiles.length > 1 ? `Pronto: toque nos botões abaixo para salvar os ${savedFiles.length} arquivos.` : 'Pronto: toque em Baixar para salvar.', 'ok');
      } catch (e) {
        setStatus(e.canceled ? 'Cancelado.' : `Erro: ${e.message}`, e.canceled ? '' : 'err');
        if (!e.canceled && !isOpen()) open();
      } finally {
        setBusy(false);
        keepAwake(false);
      }
    };
    /**
     * Celular: o navegador só baixa com um toque, então cada vídeo pronto vira
     * um botão "Baixar e continuar"; o toque salva e passa para o próximo.
     */
    const waitForTap = (i, n) =>
      new Promise((resolve, reject) => {
        const last = i === n - 1;
        files.replaceChildren(
          ...savedFiles.map((f, k) => {
            const a = downloadButton(f);
            a.textContent = `Baixar ${f.filename}${last || k < savedFiles.length - 1 ? '' : ' e continuar'}`;
            if (k === savedFiles.length - 1) {
              a.addEventListener('click', () => {
                waiter = null;
                setTimeout(resolve, 300); // deixa o download começar antes de gravar o próximo
              });
            }
            return a;
          })
        );
        files.classList.remove('hidden');
        if (!isOpen()) open();
        setStatus(`Vídeo ${i + 1} de ${n} pronto. Toque abaixo para salvar${last ? '.' : ' e seguir para o próximo.'}`, 'ok');
        waiter = { reject };
      });

    const runPlaylist = async (kind) => {
      const ids = playlistIds();
      if (ids.length < 2) return;
      if (!qualitySel.value && kind === 'video') refresh();
      clearResult();
      resultId = currentId();
      setBusy(true);
      progressPct = 0;
      keepAwake(true);
      try {
        const res = await savePlaylist(kind, qualitySel.value || 'hd720', ids, {
          progress: (i, n, ratio, bytes, q) => {
            progressPct = Math.round(((i + ratio) / n) * 100);
            barFill.style.width = `${progressPct}%`;
            updateFab();
            files.classList.add('hidden');
            setStatus(`Vídeo ${i + 1} de ${n} · gravando ${Math.round(ratio * 100)}% · ${(bytes / 1048576).toFixed(1)} MB${q && kind === 'video' ? ` · ${QUALITY_NAMES[q] || q}` : ''}`);
          },
          status: (t) => setStatus(t),
          afterItem: async (i, n) => {
            await waitForTap(i, n);
            releaseSaved();
          },
        });
        barFill.style.width = '100%';
        files.replaceChildren();
        files.classList.add('hidden');
        setStatus(playlistSummary(res, ids.length), res.failed.length ? 'err' : 'ok');
      } catch (e) {
        setStatus(e.canceled ? 'Playlist cancelada.' : `Erro: ${e.message}`, e.canceled ? '' : 'err');
      } finally {
        waiter = null;
        resultId = null; // o resumo da playlist não pertence a um vídeo: fica até a próxima gravação
        setBusy(false);
        keepAwake(false);
      }
    };

    btnVideo.addEventListener('click', () => run('video'));
    btnAudio.addEventListener('click', () => run('audio'));
    btnPlVideo.addEventListener('click', () => runPlaylist('video'));
    btnPlAudio.addEventListener('click', () => runPlaylist('audio'));
    btnCancel.addEventListener('click', cancelAll);

    const visible = () => /^\/(watch|shorts\/)/.test(location.pathname) && !document.fullscreenElement;
    // Só recarrega a lista de qualidades quando o vídeo muda: refazê-la a cada
    // ciclo fecharia o seletor nativo do celular enquanto o usuário escolhe.
    let shownId = null;
    function sync() {
      const on = visible() || busy;
      host.style.display = on ? '' : 'none';
      clearIfOtherVideo();
      fab.classList.toggle('hidden', isOpen());
      const p = player();
      const d = p && p.getVideoData && p.getVideoData();
      const id = d && d.video_id;
      if (on && isOpen() && id !== shownId) refresh();
      shownId = id || null;
    }
    window.addEventListener('state-navigateend', sync);
    window.addEventListener('yt-navigate-finish', sync);
    document.addEventListener('fullscreenchange', sync);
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
    if (!ui && document.body) ui = MOBILE ? buildMobileUi() : buildUi();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}
