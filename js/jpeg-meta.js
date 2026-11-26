'use strict';
/**
 * jpeg-meta.js — работа с метаданными JPEG без внешних зависимостей.
 *
 * Метаданные в JPEG хранятся в «маркерных сегментах» APP0..APP15 и COM,
 * пиксельные данные — в сегментах DQT/SOF/DHT/SOS(+энтропийные данные)/EOI.
 * Модуль умеет:
 *   1. Разбирать JPEG на сегменты.
 *   2. Переносить ВСЕ метаданные из одного JPEG в другой,
 *      предварительно полностью вычистив метаданные целевого файла.
 *   3. Читать основные метаданные «для человека» (EXIF, XMP, IPTC, ICC, комментарии).
 *
 * Код не зависит от DOM и работает и в браузере, и в Node (для тестов).
 */
const MetaImg = (() => {

  // ---------- Низкоуровневый разбор JPEG ----------

  /** APP0..APP15 и COM считаем «метаданными» — именно их мы переносим/вычищаем. */
  function isMetadataMarker(m) {
    return (m >= 0xE0 && m <= 0xEF) || m === 0xFE;
  }

  function isStandaloneMarker(m) {
    return m === 0x01 || m === 0xD8 || m === 0xD9 || (m >= 0xD0 && m <= 0xD7);
  }

  function isSOFMarker(m) {
    return (m >= 0xC0 && m <= 0xC3) || (m >= 0xC5 && m <= 0xC7) ||
           (m >= 0xC9 && m <= 0xCB) || (m >= 0xCD && m <= 0xCF);
  }

  /**
   * Разбирает JPEG на сырые сегменты.
   * @param {Uint8Array} bytes
   * @returns {{marker:number, raw:Uint8Array}[]} raw включает маркер и тело сегмента.
   */
  function parseJpegSegments(bytes) {
    if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) {
      throw new Error('Это не JPEG-файл (нет сигнатуры FF D8).');
    }
    const n = bytes.length;
    const segments = [];
    segments.push({ marker: 0xD8, raw: bytes.subarray(0, 2) }); // SOI
    let offset = 2;

    while (offset < n) {
      if (bytes[offset] !== 0xFF) {
        throw new Error('Повреждённый файл: байт вне сегмента (0x' + bytes[offset].toString(16) + ').');
      }
      let m = offset;
      while (m < n && bytes[m] === 0xFF) m++;      // пропуск заполнительных FF
      if (m >= n) break;
      const marker = bytes[m];

      if (isStandaloneMarker(marker)) {
        segments.push({ marker, raw: bytes.subarray(offset, m + 1) });
        offset = m + 1;
        if (marker === 0xD9) break;                // EOI — конец значимой части файла
        continue;
      }
      if (m + 2 >= n) throw new Error('Повреждённый файл: обрезана длина сегмента.');
      const segLen = (bytes[m + 1] << 8) | bytes[m + 2];   // включает сами 2 байта длины
      if (segLen < 2) throw new Error('Повреждённый файл: некорректная длина сегмента.');
      const segEnd = m + 1 + segLen;
      if (segEnd > n) throw new Error('Повреждённый файл: сегмент выходит за пределы файла.');

      if (marker === 0xDA) {                        // SOS: за заголовком идут энтропийные данные
        let p = segEnd;
        while (p < n) {
          if (bytes[p] === 0xFF) {
            const next = bytes[p + 1];
            if (next === 0x00) { p += 2; continue; }                    // FF 00 — экранированный ноль
            if (next >= 0xD0 && next <= 0xD7) { p += 2; continue; }     // RSTn
            if (next === 0xFF) { p += 1; continue; }                    // заполнительный FF
            break;                                                      // настоящий следующий маркер
          }
          p++;
        }
        segments.push({ marker, raw: bytes.subarray(offset, p) });
        offset = p;
        continue;
      }
      segments.push({ marker, raw: bytes.subarray(offset, segEnd) });
      offset = segEnd;
    }
    return segments;
  }

  /**
   * Главная операция: вернуть новый JPEG, состоящий из
   * SOI + ВСЕХ метаданных источника + «безметаданных» области целевого файла.
   * Метаданные целевого файла полностью удаляются.
   */
  function transplantMetadata(sourceBytes, targetBytes) {
    const sourceSegs = parseJpegSegments(sourceBytes);
    const targetSegs = parseJpegSegments(targetBytes);

    const sourceMeta = sourceSegs.filter(s => isMetadataMarker(s.marker));
    const targetBody = targetSegs.filter(s => !isMetadataMarker(s.marker));
    const removedFromTarget = targetSegs.length - targetBody.length;

    if (!targetSegs.some(s => s.marker === 0xD9)) {
      throw new Error('Повреждённый файл: не найден маркер EOI у целевого изображения.');
    }

    const parts = [];
    for (const seg of targetBody) {
      parts.push(seg.raw);
      if (seg.marker === 0xD8) {                    // сразу после SOI
        for (const meta of sourceMeta) parts.push(meta.raw);
      }
    }
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) { out.set(p, pos); pos += p.length; }

    return { bytes: out, copied: sourceMeta, removedFromTarget };
  }

  /** Полезная часть сегмента APP/COM (без маркера и 2 байт длины). */
  function payloadOf(seg) { return seg.raw.subarray(4); }

  /** Первые байты полезной нагрузки как строка (латиница). */
  function asciiPrefix(p, len) {
    let s = '';
    for (let i = 0; i < Math.min(len, p.length); i++) s += String.fromCharCode(p[i]);
    return s;
  }

  function bytesStartWith(p, str) {
    for (let i = 0; i < str.length; i++) {
      if (i >= p.length || p[i] !== str.charCodeAt(i)) return false;
    }
    return true;
  }

  // ---------- Классификация метаданных ----------

  /**
   * @returns {{kind:string, label:string, detail:string}}
   */
  function classifySegment(seg) {
    const m = seg.marker;
    const p = payloadOf(seg);

    if (m === 0xFE) {
      const text = new TextDecoder('utf-8', { fatal: false }).decode(p).replace(/\0+$/, '').trim();
      return { kind: 'comment', label: 'Комментарий (COM)', detail: text.slice(0, 200) };
    }
    if (m === 0xE0) {
      if (bytesStartWith(p, 'JFIF\0')) return { kind: 'jfif', label: 'JFIF (APP0)', detail: 'плотность/превью JFIF' };
      if (bytesStartWith(p, 'JFXX\0')) return { kind: 'jfif', label: 'JFXX (APP0)', detail: 'расширение JFIF' };
      if (bytesStartWith(p, 'http://ns.adobe.com/')) return { kind: 'xmp', label: 'XMP (APP0)', detail: '' };
      return { kind: 'app', label: 'APP0', detail: '' };
    }
    if (m === 0xE1) {
      if (bytesStartWith(p, 'Exif\0\0')) return { kind: 'exif', label: 'EXIF (APP1)', detail: 'камера, дата, GPS, настройки съёмки' };
      if (bytesStartWith(p, 'http://ns.adobe.com/xap/1.0/\0')) return { kind: 'xmp', label: 'XMP (APP1)', detail: 'расширенные свойства' };
      if (bytesStartWith(p, 'http://ns.adobe.com/xmp/extension/\0')) return { kind: 'xmp', label: 'XMP Extended (APP1)', detail: 'расширенное хранилище XMP' };
      if (bytesStartWith(p, 'http://ns.adobe.com/xap/1.0/')) return { kind: 'xmp', label: 'XMP (APP1)', detail: '' };
      if (bytesStartWith(p, 'http://ns.exiftool.org/')) return { kind: 'exiftool', label: 'ExifTool-комментарий (APP1/APP2)', detail: '' };
      return { kind: 'app', label: 'APP1', detail: '' };
    }
    if (m === 0xE2) {
      if (bytesStartWith(p, 'ICC_PROFILE\0')) {
        const seq = p[12] || 1, count = p[13] || 1;
        return { kind: 'icc', label: 'ICC-профиль (APP2)', detail: `часть ${seq} из ${count}` };
      }
      if (bytesStartWith(p, 'MPF\0')) return { kind: 'mpf', label: 'MPF (APP2)', detail: 'многокартинный файл' };
      if (bytesStartWith(p, 'FPXR')) return { kind: 'flashpix', label: 'FlashPix (APP2)', detail: '' };
      if (bytesStartWith(p, 'http://ns.adobe.com/xmp/ext')) return { kind: 'xmp', label: 'XMP Extended (APP2)', detail: '' };
      return { kind: 'app', label: 'APP2', detail: '' };
    }
    if (m === 0xED) {
      if (bytesStartWith(p, 'Photoshop 3.0\0')) return { kind: 'iptc', label: 'IPTC / Photoshop IRB (APP13)', detail: 'подпись, описание, ключевые слова' };
      if (bytesStartWith(p, 'Adobe_Photoshop')) return { kind: 'iptc', label: 'IPTC / Photoshop IRB (APP13)', detail: '' };
      return { kind: 'app', label: 'APP13', detail: '' };
    }
    if (m === 0xEE) {
      if (bytesStartWith(p, 'Adobe')) return { kind: 'adobe', label: 'Adobe (APP14)', detail: 'цветовая трансформация Adobe' };
      return { kind: 'app', label: 'APP14', detail: '' };
    }
    if (m >= 0xE3 && m <= 0xEC) return { kind: 'app', label: 'APP' + (m - 0xE0), detail: '' };
    if (m === 0xEF) return { kind: 'app', label: 'APP15', detail: '' };
    return { kind: 'app', label: 'APP' + (m - 0xE0), detail: '' };
  }

  // ---------- EXIF (минимальный TIFF-ридер) ----------

  const EXIF_TAG_NAMES = {
    0x010F: 'Производитель', 0x0110: 'Модель', 0x0131: 'Программа', 0x0132: 'Дата изменения',
    0x0112: 'Ориентация', 0x0213: 'ISP', 0x829A: 'Выдержка', 0x829D: 'Диафрагма',
    0x8827: 'ISO', 0x9003: 'Дата съёмки', 0x920A: 'Фокусное расстояние', 0xA434: 'Объектив',
    0xA433: 'Производитель объектива',
  };

  const ORIENTATIONS = {
    1: 'Нормальная', 2: 'Зеркало по горизонтали', 3: 'Поворот 180°',
    4: 'Зеркало по вертикали', 5: 'Зеркало + поворот 90°', 6: 'Повернута на 90° по часовой',
    7: 'Зеркало + поворот 270°', 8: 'Повернута на 270° по часовой',
  };

  function parseExifPayload(p) {
    const result = {};
    try {
      if (!bytesStartWith(p, 'Exif\0\0')) return result;
      const tiff = p.subarray(6);
      if (tiff.length < 8) return result;
      const le = tiff[0] === 0x49 && tiff[1] === 0x49;      // «II» — little-endian
      const dv = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
      const u16 = o => dv.getUint16(o, le);
      const u32 = o => dv.getUint32(o, le);
      const i32 = o => dv.getInt32(o, le);
      const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8, 12: 8 };

      const readValue = (type, count, valueOffset) => {
        const total = (TYPE_SIZE[type] || 1) * count;
        const base = total <= 4 ? valueOffset : u32(valueOffset);
        if (base == null || base < 0 || base + total > tiff.length) return null;
        switch (type) {
          case 2: { // ASCII
            let s = '';
            for (let i = 0; i < count; i++) { const c = tiff[base + i]; if (c === 0) break; s += String.fromCharCode(c); }
            return s.trim();
          }
          case 3: {
            if (count === 1) return dv.getUint16(base, le);
            return Array.from({ length: count }, (_, i) => dv.getUint16(base + 2 * i, le));
          }
          case 4: {
            if (count === 1) return dv.getUint32(base, le);
            return Array.from({ length: count }, (_, i) => dv.getUint32(base + 4 * i, le));
          }
          case 5: {
            const rat = o => { const d = dv.getUint32(o + 4, le); return d === 0 ? 0 : dv.getUint32(o, le) / d; };
            if (count === 1) return rat(base);
            return Array.from({ length: count }, (_, i) => rat(base + 8 * i));
          }
          case 10: {
            const sRat = o => { const d = i32(o + 4); return d === 0 ? 0 : i32(o) / d; };
            if (count === 1) return sRat(base);
            return Array.from({ length: count }, (_, i) => sRat(base + 8 * i));
          }
          case 9: {
            if (count === 1) return i32(base);
            return Array.from({ length: count }, (_, i) => i32(base + 4 * i));
          }
          default: return null;
        }
      };

      const readIFD = offset => {
        const out = {};
        if (!offset || offset + 2 > tiff.length) return out;
        const count = u16(offset);
        for (let i = 0; i < count; i++) {
          const e = offset + 2 + i * 12;
          if (e + 12 > tiff.length) break;
          const tag = u16(e), type = u16(e + 2), num = u32(e + 4);
          out[tag] = readValue(type, num, e + 8);
        }
        return out;
      };

      const ifd0 = readIFD(u32(4));
      if (ifd0[0x010F]) result['Камера: производитель'] = String(ifd0[0x010F]);
      if (ifd0[0x0110]) result['Камера: модель'] = String(ifd0[0x0110]);
      if (ifd0[0x0131]) result['Программа'] = String(ifd0[0x0131]);
      if (ifd0[0x0132]) result['Дата изменения'] = String(ifd0[0x0132]);
      if (ifd0[0x0112] != null) result['Ориентация'] = ORIENTATIONS[ifd0[0x0112]] || String(ifd0[0x0112]);

      if (ifd0[0x8769]) { // Exif-подкаталог
        const ex = readIFD(ifd0[0x8769]);
        if (ex[0x9003]) result['Дата съёмки'] = String(ex[0x9003]);
        if (ex[0xA434]) result['Объектив'] = String(ex[0xA434]);
        else if (ex[0xA433]) result['Объектив'] = String(ex[0xA433]);
        if (ex[0x829A] != null) {
          const v = ex[0x829A];
          result['Выдержка'] = v >= 1 ? `${v} с` : `1/${Math.round(1 / v)} с`;
        }
        if (ex[0x829D] != null) result['Диафрагма'] = 'f/' + (Math.round(ex[0x829D] * 10) / 10);
        if (ex[0x8827] != null) result['ISO'] = String(Array.isArray(ex[0x8827]) ? ex[0x8827][0] : ex[0x8827]);
        if (ex[0x920A] != null) result['Фокусное расстояние'] = (Math.round(ex[0x920A] * 10) / 10) + ' мм';
      }

      if (ifd0[0x8825]) { // GPS-подкаталог
        const gps = readIFD(ifd0[0x8825]);
        const toDec = (v, ref) => {
          if (!Array.isArray(v) || v.length < 3) return null;
          let dec = v[0] + v[1] / 60 + v[2] / 3600;
          if (ref === 'S' || ref === 'W') dec = -dec;
          return dec;
        };
        const lat = toDec(gps[0x0002], String(gps[0x0001] || '').trim());
        const lon = toDec(gps[0x0004], String(gps[0x0003] || '').trim());
        if (lat != null && lon != null) {
          result['GPS'] = `${Math.abs(lat).toFixed(6)}° ${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(6)}° ${lon >= 0 ? 'E' : 'W'}`;
        }
      }
    } catch (e) {
      // EXIF читать не обязательно — в случае ошибки просто возвращаем то, что успели
    }
    return result;
  }

  // ---------- XMP (быстрый скан строк) ----------

  function parseXmpPayload(p) {
    const out = {};
    try {
      // пропускаем префикс "http://ns.adobe.com/xap/1.0/\0" при наличии
      let start = 0;
      const nul = p.indexOf(0);
      if (nul !== -1 && nul < 64) start = nul + 1;
      const xml = new TextDecoder('utf-8', { fatal: false }).decode(p.subarray(start));
      const esc = (tag) => tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // свойства XMP могут быть и элементами <xmp:Rating>4</xmp:Rating>, и атрибутами xmp:Rating="4"
      const pick = (tag) => {
        const e = xml.match(new RegExp(`<${esc(tag)}>([^<]+)</${esc(tag)}>`));
        if (e) return e[1].trim();
        const a = xml.match(new RegExp(`${esc(tag)}="([^"]*)"`));
        return a ? a[1].trim() : null;
      };
      const pickRdf = (tag) => {
        const e = xml.match(new RegExp(`<${esc(tag)}>([\\s\\S]*?)</${esc(tag)}>`));
        if (!e) { const a = xml.match(new RegExp(`${esc(tag)}="([^"]*)"`)); return a ? a[1].trim() : null; }
        const li = e[1].match(/<rdf:li[^>]*>([^<]+)<\/rdf:li>/);
        return li ? li[1].trim() : e[1].trim();
      };
      const creatorTool = pick('xmp:CreatorTool');
      const createDate = pick('xmp:CreateDate') || pick('photoshop:DateCreated');
      const creator = pickRdf('dc:creator');
      const rights = pickRdf('dc:rights');
      const description = pickRdf('dc:description');
      const rating = pick('xmp:Rating');
      const title = pickRdf('dc:title');
      if (title) out['Заголовок'] = title;
      if (creatorTool) out['Создано в'] = creatorTool;
      if (createDate) out['Дата создания'] = createDate;
      if (creator) out['Автор'] = creator;
      if (rights) out['Права'] = rights;
      if (description) out['Описание'] = description.slice(0, 300);
      if (rating && rating !== '-1') out['Рейтинг'] = rating + ' / 5';
    } catch (e) { /* не критично */ }
    return out;
  }

  // ---------- IPTC внутри Photoshop IRB (APP13) ----------

  const IPTC_DATASETS = {
    '2:5': 'Заголовок', '2:25': 'Ключевые слова', '2:55': 'Дата',
    '2:80': 'Автор', '2:105': 'Заголовок (Headline)', '2:110': 'Кредит',
    '2:116': 'Копирайт', '2:120': 'Описание',
  };

  function parseIptcFromIrb(p) {
    const out = {};
    try {
      let off = bytesStartWith(p, 'Photoshop 3.0\0') ? 14 : 0;
      while (off + 12 <= p.length) {
        if (asciiPrefix(p.subarray(off, off + 4), 4) !== '8BIM') break;
        off += 4;
        const resourceId = (p[off] << 8) | p[off + 1]; off += 2;
        // Pascal-строка с именем ресурса (поле дополняется до чётной границы)
        const nameLen = p[off]; off += 1 + nameLen;
        if ((1 + nameLen) % 2 !== 0) off += 1;
        const size = ((p[off] << 24) | (p[off + 1] << 16) | (p[off + 2] << 8) | p[off + 3]) >>> 0; off += 4;
        if (off + size > p.length) break;
        if (resourceId === 0x0404) {
          // IPTC-NAA: набор датасетов 0x1C record element length data
          let q = off;
          const end = off + size;
          const keywords = [];
          while (q + 5 <= end) {
            if (p[q] !== 0x1C) { q++; continue; }
            const record = p[q + 1], element = p[q + 2];
            let len = (p[q + 3] << 8) | p[q + 4];
            let header = 5;
            if (len & 0x8000) { // расширенная длина: младшие 7 бит — число байт длины
              const nBytes = len & 0x7F;
              len = 0;
              for (let i = 0; i < nBytes; i++) len = (len << 8) | p[q + 5 + i];
              header = 5 + nBytes;
            }
            const dataStart = q + header, dataEnd = dataStart + len;
            if (dataEnd > end) break;
            const key = record + ':' + element;
            const text = new TextDecoder('utf-8', { fatal: false }).decode(p.subarray(dataStart, dataEnd)).trim();
            if (key === '2:25') keywords.push(text);
            else if (IPTC_DATASETS[key] && !out[IPTC_DATASETS[key]]) out[IPTC_DATASETS[key]] = text;
            q = dataEnd;
          }
          if (keywords.length) out['Ключевые слова'] = keywords.join(', ');
        }
        off += size;
        if (size % 2 !== 0) off += 1; // данные ресурса дополняются до чётной границы
      }
    } catch (e) { /* не критично */ }
    return out;
  }

  // ---------- ICC: собираем части и читаем описание профиля ----------

  function parseIccParts(segments) {
    let count = 0;
    const parts = [];
    for (const seg of segments) {
      const p = payloadOf(seg);
      if (seg.marker === 0xE2 && bytesStartWith(p, 'ICC_PROFILE\0')) {
        count = p[13] || count || 1;
        parts.push({ seq: p[12] || 1, data: p.subarray(14) });
      }
    }
    const info = { parts: count, totalBytes: parts.reduce((a, b) => a + b.data.length, 0), description: null };
    try {
      parts.sort((a, b) => a.seq - b.seq);
      const profile = new Uint8Array(info.totalBytes);
      let pos = 0;
      for (const part of parts) { profile.set(part.data, pos); pos += part.data.length; }
      if (profile.length >= 132) {
        const dv = new DataView(profile.buffer, profile.byteOffset, profile.byteLength);
        const tagCount = dv.getUint32(128, false);
        for (let i = 0; i < tagCount; i++) {
          const e = 132 + i * 12;
          if (e + 12 > profile.length) break;
          const sig = asciiPrefix(profile.subarray(e, e + 4), 4);
          const off = dv.getUint32(e + 4, false), size = dv.getUint32(e + 8, false);
          if (sig === 'desc' && off + 12 <= profile.length) {
            const type = asciiPrefix(profile.subarray(off, off + 4), 4);
            if (type === 'desc') {
              const strLen = dv.getUint32(off + 8, false);
              info.description = new TextDecoder('utf-8', { fatal: false })
                .decode(profile.subarray(off + 12, Math.min(off + 12 + strLen, profile.length)))
                .replace(/\0+$/, '').trim();
            }
            break;
          }
        }
      }
    } catch (e) { /* профиль нечитабелен — не страшно */ }
    return info;
  }

  // ---------- Сводка по файлу для UI ----------

  /**
   * @param {Uint8Array} bytes
   */
  function summarizeJpeg(bytes) {
    const segments = parseJpegSegments(bytes);

    // размеры изображения из первого SOF
    let width = null, height = null;
    for (const seg of segments) {
      if (isSOFMarker(seg.marker)) {
        const p = seg.raw.subarray(4); // marker + len
        const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
        height = dv.getUint16(1, false);
        width = dv.getUint16(3, false);
        break;
      }
    }

    const meta = segments.filter(s => isMetadataMarker(s.marker));
    const rows = [];
    const flat = {};

    for (const seg of meta) {
      const cls = classifySegment(seg);
      const payload = payloadOf(seg);
      let detail = cls.detail || '';
      let parsed = null;
      if (cls.kind === 'exif') parsed = parseExifPayload(payload);
      else if (cls.kind === 'xmp') parsed = parseXmpPayload(payload);
      else if (cls.kind === 'iptc') parsed = parseIptcFromIrb(payload);
      else if (cls.kind === 'comment') parsed = null;
      if (parsed) Object.assign(flat, parsed);
      rows.push({ label: cls.label, kind: cls.kind, bytes: payload.length, detail, parsed });
    }

    // ICC: агрегируем по всем частям
    const iccSegs = meta.filter(s => classifySegment(s).kind === 'icc');
    let icc = null;
    if (iccSegs.length) {
      icc = parseIccParts(iccSegs);
      if (icc.description) flat['Цветовой профиль'] = icc.description;
      else flat['Цветовой профиль'] = `ICC (${icc.parts} ч., ${(icc.totalBytes / 1024).toFixed(1)} КБ)`;
    }

    return {
      width, height,
      metadataCount: meta.length,
      rows,
      fields: flat,
      hasMetadata: meta.length > 0,
      totalBytes: bytes.length,
    };
  }

  return {
    parseJpegSegments,
    transplantMetadata,
    classifySegment,
    summarizeJpeg,
    isMetadataMarker,
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = MetaImg;
