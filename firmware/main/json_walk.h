// Tiny allocation-free JSON walker: calls back for every scalar value with its path.
#pragma once
#include <stdbool.h>

#define JW_DEPTH 10

typedef struct {
    const char *key[JW_DEPTH];  // NULL for array elements
    short klen[JW_DEPTH];
    short idx[JW_DEPTH];        // array index (or -1)
    int depth;
} jw_path_t;

// type: 's' string (v/len exclude quotes, escapes NOT decoded), 'n' number, 'b' bool, 'z' null
typedef void (*jw_cb)(const jw_path_t *p, const char *v, int len, char type, void *ctx);

int jw_parse(const char *s, int len, jw_cb cb, void *ctx);
// pattern: dot separated keys, '#' matches any array index. e.g. "print.ams.ams.#.tray.#.tray_type"
bool jw_match(const jw_path_t *p, const char *pattern);
// value of the n-th array index in the path (0 based), -1 if none
int jw_index(const jw_path_t *p, int n);
// copy string value (decoding simple escapes) into out
void jw_copy(char *out, int n, const char *v, int len);
