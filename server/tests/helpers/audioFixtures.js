/**
 * Synthetic container-header fixtures for automated backend validation tests.
 *
 * IMPORTANT: These buffers carry minimal valid container headers (EBML/WebM,
 * OggS v0, ISO BMFF ftyp) for testing container-header verification. They are
 * NOT complete, playable audio recordings.
 */

const buildEbmlHeaderWithDocType = (docType) => {
  const docTypeBytes = Buffer.from(docType, 'ascii');
  const body = Buffer.concat([
    Buffer.from([0x42, 0x86, 0x81, 0x01]), // EBMLVersion = 1
    Buffer.from([0x42, 0xf7, 0x81, 0x01]), // EBMLReadVersion = 1
    Buffer.from([0x42, 0xf2, 0x81, 0x04]), // EBMLMaxIDLength = 4
    Buffer.from([0x42, 0xf3, 0x81, 0x08]), // EBMLMaxSizeLength = 8
    Buffer.from([0x42, 0x82, 0x80 | docTypeBytes.length]),
    docTypeBytes,
    Buffer.from([0x42, 0x87, 0x81, 0x04]), // DocTypeVersion = 4
    Buffer.from([0x42, 0x85, 0x81, 0x02])  // DocTypeReadVersion = 2
  ]);

  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), // EBML Element ID
    Buffer.from([0x80 | body.length]),     // 1-byte VINT size
    body
  ]);
};

export const makeSyntheticWebmBuffer = (payload = 'synthetic-webm-payload') =>
  Buffer.concat([buildEbmlHeaderWithDocType('webm'), Buffer.from(payload)]);

export const makeSyntheticMatroskaBuffer = (payload = 'synthetic-mkv-payload') =>
  Buffer.concat([buildEbmlHeaderWithDocType('matroska'), Buffer.from(payload)]);

export const makeSyntheticOggBuffer = (payload = 'OpusHead\x01\x01') => {
  const header = Buffer.alloc(28, 0);
  header.write('OggS', 0, 'ascii'); // Capture pattern
  header[4] = 0x00;                 // Stream structure version 0
  header[5] = 0x02;                 // BOS (beginning of stream) flag
  header[26] = 0x01;                // page_segments = 1
  header[27] = payload.length;      // segment table entry
  return Buffer.concat([header, Buffer.from(payload)]);
};

export const makeSyntheticMp4Buffer = (majorBrand = 'mp42', payload = 'synthetic-mp4') => {
  const ftyp = Buffer.alloc(24, 0);
  ftyp.writeUInt32BE(24, 0);             // box size = 24 bytes (16 + 1 compat brand)
  ftyp.write('ftyp', 4, 'ascii');        // box type
  ftyp.write(majorBrand, 8, 'ascii');    // major brand (4 bytes)
  ftyp.writeUInt32BE(0, 12);             // minor version
  ftyp.write('isom', 16, 'ascii');       // compatible brand
  return Buffer.concat([ftyp, Buffer.from(payload)]);
};

export const makeSyntheticBufferForMime = (mimeType, payload) => {
  const base = String(mimeType).split(';')[0].trim().toLowerCase();
  if (base === 'audio/webm') return makeSyntheticWebmBuffer(payload);
  if (base === 'audio/ogg') return makeSyntheticOggBuffer(payload);
  if (base === 'audio/mp4') return makeSyntheticMp4Buffer('mp42', payload);
  return Buffer.from(payload || 'unsupported-bytes');
};
