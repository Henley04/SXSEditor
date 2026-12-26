'use strict';

class WavDecodeError extends Error {
  constructor(message, code = 'INVALID_WAV') {
    super(message);
    this.code = code;
  }
}

function readTag(view, offset) {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3));
}

/** Decode an inference result at its native rate, downmixing to mono. */
function decodeMonoWav(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.byteLength < 44 || readTag(view, 0) !== 'RIFF' || readTag(view, 8) !== 'WAVE') {
    throw new WavDecodeError('Invalid WAV header');
  }
  let fmt = null;
  let data = null;
  for (let pos = 12; pos + 8 <= view.byteLength;) {
    const tag = readTag(view, pos);
    const size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (body + size > view.byteLength) break;
    if (tag === 'fmt ' && size >= 16) {
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        rate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (tag === 'data') {
      data = { offset: body, size };
    }
    if (data && fmt) break;
    pos = body + size + (size % 2);
  }
  if (!data || !fmt?.channels || !fmt.rate || ![1, 3].includes(fmt.format)
      || ![16, 32].includes(fmt.bits) || (fmt.format === 3 && fmt.bits !== 32)) {
    throw new WavDecodeError('Unsupported WAV format');
  }
  const bytesPerSample = fmt.bits / 8;
  const frameCount = data.size / (bytesPerSample * fmt.channels);
  if (!Number.isInteger(frameCount)) throw new WavDecodeError('Incomplete WAV frame');
  if (!frameCount) throw new WavDecodeError('Empty WAV', 'EMPTY_WAV');

  const mono = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    let acc = 0;
    for (let c = 0; c < fmt.channels; c++) {
      const off = data.offset + (i * fmt.channels + c) * bytesPerSample;
      if (fmt.format === 3) acc += view.getFloat32(off, true);
      else if (fmt.bits === 16) acc += view.getInt16(off, true) / 32768;
      else acc += view.getInt32(off, true) / 2147483648;
    }
    if (!Number.isFinite(acc)) throw new WavDecodeError('Non-finite WAV sample');
    mono[i] = acc / fmt.channels;
  }
  return { audio: mono, sampleRate: fmt.rate };
}

module.exports = { decodeMonoWav, WavDecodeError };
