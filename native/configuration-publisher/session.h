#pragma once
#include <cstdio>
#include <string>

// Ownership spans all requests on this private pipe. A partial frame (including
// parent exit during a write) must never be treated as a complete replacement.
template <class Publish>
int servePublisher(Publish publish) {
  std::puts("{\"outcome\":\"ready\"}");
  std::fflush(stdout);
  unsigned char header[4];
  while (std::fread(header, 1, sizeof(header), stdin) == sizeof(header)) {
    size_t length = 0;
    for (unsigned char byte : header) length = (length << 8) | byte;
    if (!length) return 2;
    std::string bytes(length, '\0');
    if (std::fread(bytes.data(), 1, length, stdin) != length) return 2;
    publish(bytes);
    std::fflush(stdout);
  }
  return 0;
}
