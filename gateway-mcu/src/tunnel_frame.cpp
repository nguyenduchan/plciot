#include "tunnel_frame.h"
#include <algorithm>
#include <cstring>

namespace tunnel {
namespace {
constexpr uint8_t kSof0 = 0xAAU;
constexpr uint8_t kSof1 = 0x55U;

uint16_t read16(const uint8_t* p) {
  return static_cast<uint16_t>((static_cast<uint16_t>(p[0]) << 8U) | p[1]);
}

void write16(uint8_t* p, uint16_t value) {
  p[0] = static_cast<uint8_t>(value >> 8U);
  p[1] = static_cast<uint8_t>(value & 0xFFU);
}

uint16_t crc16(const uint8_t* data, size_t size) {
  uint16_t crc = 0xFFFFU;
  for (size_t i = 0; i < size; i++) {
    crc ^= data[i];
    for (uint8_t bit = 0; bit < 8U; bit++) {
      crc = (crc & 1U) != 0U ? static_cast<uint16_t>((crc >> 1U) ^ 0xA001U) : static_cast<uint16_t>(crc >> 1U);
    }
  }
  return crc;
}
}  // namespace

bool encode(const Frame& frame, uint8_t* output, size_t capacity, size_t& written) {
  written = 0;
  if (output == nullptr || frame.size > kMaxPayload || capacity < kHeaderSize + frame.size + kCrcSize) { return false; }
  output[0] = kSof0;
  output[1] = kSof1;
  write16(output + 2, frame.connectionId);
  output[4] = static_cast<uint8_t>(frame.type);
  write16(output + 5, frame.sequence);
  write16(output + 7, frame.size);
  if (frame.size > 0U) { std::copy_n(frame.payload.data(), frame.size, output + kHeaderSize); }
  const uint16_t crc = crc16(output, kHeaderSize + frame.size);
  write16(output + kHeaderSize + frame.size, crc);
  written = kHeaderSize + frame.size + kCrcSize;
  return true;
}

void Parser::reset() {
  size_ = 0;
  expected_ = 0;
}

void Parser::resync() {
  const bool tailSof = size_ > 0U && buffer_[size_ - 1U] == kSof0;
  size_ = tailSof ? 1U : 0U;
  if (tailSof) { buffer_[0] = kSof0; }
  expected_ = 0;
}

bool Parser::feed(uint8_t byte, Frame& frame) {
  if (size_ >= buffer_.size()) { reset(); }
  buffer_[size_++] = byte;
  if (size_ == 1U && buffer_[0] != kSof0) { reset(); return false; }
  if (size_ == 2U && buffer_[1] != kSof1) { resync(); return false; }
  if (size_ == kHeaderSize) {
    const uint16_t payloadSize = read16(buffer_.data() + 7);
    if (payloadSize > kMaxPayload) { resync(); return false; }
    expected_ = kHeaderSize + static_cast<size_t>(payloadSize) + kCrcSize;
  }
  if (expected_ == 0U || size_ < expected_) { return false; }
  const uint16_t gotCrc = read16(buffer_.data() + expected_ - kCrcSize);
  if (gotCrc != crc16(buffer_.data(), expected_ - kCrcSize)) { resync(); return false; }
  const uint8_t rawType = buffer_[4];
  if (rawType < static_cast<uint8_t>(Type::Open) || rawType > static_cast<uint8_t>(Type::Close)) { resync(); return false; }
  frame.connectionId = read16(buffer_.data() + 2);
  frame.type = static_cast<Type>(rawType);
  frame.sequence = read16(buffer_.data() + 5);
  frame.size = read16(buffer_.data() + 7);
  if (frame.size > 0U) { std::copy_n(buffer_.data() + kHeaderSize, frame.size, frame.payload.data()); }
  reset();
  return true;
}

}  // namespace tunnel