export const MAX_PAYLOAD = 1024;
const HEADER_SIZE = 9;
const CRC_SIZE = 2;
const MAX_FRAME = HEADER_SIZE + MAX_PAYLOAD + CRC_SIZE;

function crc16(data) {
  let crc = 0xffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc;
}

export function encodeFrame({ connectionId, type, sequence, payload = Buffer.alloc(0) }) {
  if (!Number.isInteger(connectionId) || connectionId < 0 || connectionId > 0xffff ||
      !Number.isInteger(sequence) || sequence < 0 || sequence > 0xffff ||
      !Number.isInteger(type) || type < 1 || type > 4 ||
      !Buffer.isBuffer(payload) || payload.length > MAX_PAYLOAD) {
    throw new RangeError('invalid tunnel frame');
  }
  const frame = Buffer.alloc(HEADER_SIZE + payload.length + CRC_SIZE);
  frame[0] = 0xaa;
  frame[1] = 0x55;
  frame.writeUInt16BE(connectionId, 2);
  frame[4] = type;
  frame.writeUInt16BE(sequence, 5);
  frame.writeUInt16BE(payload.length, 7);
  payload.copy(frame, HEADER_SIZE);
  frame.writeUInt16BE(crc16(frame.subarray(0, -CRC_SIZE)), frame.length - CRC_SIZE);
  return frame;
}

export class FrameParser {
  constructor() {
    this.buffer = Buffer.alloc(MAX_FRAME);
    this.size = 0;
    this.expected = 0;
  }

  reset() {
    this.size = 0;
    this.expected = 0;
  }

  resync() {
    const tailSof = this.size > 0 && this.buffer[this.size - 1] === 0xaa;
    this.size = tailSof ? 1 : 0;
    if (tailSof) this.buffer[0] = 0xaa;
    this.expected = 0;
  }

  feed(data) {
    const frames = [];
    for (const byte of data) {
      if (this.size >= MAX_FRAME) this.reset();
      this.buffer[this.size++] = byte;
      if (this.size === 1 && byte !== 0xaa) { this.reset(); continue; }
      if (this.size === 2 && byte !== 0x55) { this.resync(); continue; }
      if (this.size === HEADER_SIZE) {
        const length = this.buffer.readUInt16BE(7);
        if (length > MAX_PAYLOAD) { this.resync(); continue; }
        this.expected = HEADER_SIZE + length + CRC_SIZE;
      }
      if (this.expected === 0 || this.size < this.expected) continue;
      const frame = this.buffer.subarray(0, this.expected);
      const type = frame[4];
      if (type < 1 || type > 4 || frame.readUInt16BE(frame.length - CRC_SIZE) !== crc16(frame.subarray(0, -CRC_SIZE))) {
        this.resync();
        continue;
      }
      frames.push({
        connectionId: frame.readUInt16BE(2),
        type,
        sequence: frame.readUInt16BE(5),
        payload: Buffer.from(frame.subarray(HEADER_SIZE, -CRC_SIZE)),
      });
      this.reset();
    }
    return frames;
  }
}