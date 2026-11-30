// Grab one H.264 key frame from the printer camera (RTSPS :322, LIVE555, digest auth).
#pragma once
#include <stdint.h>
#include <stddef.h>

// Called with Annex-B H.264 bytes (SPS, PPS, IDR slices). Return <0 to abort.
typedef int (*rtsp_sink_t)(const uint8_t *data, int len, void *ctx);

// Returns number of bytes delivered (>0) or -1 on error (err filled).
int rtsp_snapshot(const char *ip, const char *user, const char *pass, rtsp_sink_t sink, void *ctx, char *err, size_t errlen);
