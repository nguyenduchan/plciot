#pragma once

#include <array>
#include <stddef.h>
#include <stdint.h>

namespace tunnel {

constexpr size_t kMaxPayload = 1024;
constexpr size_t kHeaderSize = 9;
constexpr size_t kCrcSize = 2;
constexpr size_t kMaxFrameSize = kHeaderSize + kMaxPayload + kCrcSize;

enum class Type : uint8_t { Open = 1, Data = 2, Ack = 3, Close = 4 };

struct Frame {
  uint16_t connectionId = 0;
  Type type = Type::Data;
  uint16_t sequence = 0;
  uint16_t size = 0;
  std::array<uint8_t, kMaxPayload> payload{};
};

bool encode(const Frame& frame, uint8_t* output, size_t capacity, size_t& written);

class Parser {
 public:
  bool feed(uint8_t byte, Frame& frame);
  void reset();

 private:
  void resync();
  std::array<uint8_t, kMaxFrameSize> buffer_{};
  size_t size_ = 0;
  size_t expected_ = 0;
};

}  // namespace tunnel