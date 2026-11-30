#include <string.h>
#include "json_walk.h"

typedef struct {
    const char *p, *e;
    jw_path_t path;
    jw_cb cb;
    void *ctx;
} jw_t;

static void ws(jw_t *j)
{
    while (j->p < j->e && (*j->p == ' ' || *j->p == '\n' || *j->p == '\r' || *j->p == '\t')) j->p++;
}

static int str(jw_t *j, const char **s, int *l)
{
    if (j->p >= j->e || *j->p != '"') return -1;
    j->p++;
    *s = j->p;
    while (j->p < j->e && *j->p != '"') {
        if (*j->p == '\\') j->p++;
        j->p++;
    }
    if (j->p >= j->e) return -1;
    *l = j->p - *s;
    j->p++;
    return 0;
}

static void push(jw_t *j, const char *k, int kl, int idx)
{
    int d = j->path.depth;
    if (d < JW_DEPTH) {
        j->path.key[d] = k;
        j->path.klen[d] = kl;
        j->path.idx[d] = idx;
    }
    j->path.depth++;
}

static int value(jw_t *j, int level)
{
    if (level > 32) return -1;
    ws(j);
    if (j->p >= j->e) return -1;
    char c = *j->p;
    if (c == '{') {
        j->p++;
        ws(j);
        if (j->p < j->e && *j->p == '}') { j->p++; return 0; }
        for (;;) {
            const char *k; int kl;
            ws(j);
            if (str(j, &k, &kl)) return -1;
            ws(j);
            if (j->p >= j->e || *j->p != ':') return -1;
            j->p++;
            push(j, k, kl, -1);
            if (value(j, level + 1)) return -1;
            j->path.depth--;
            ws(j);
            if (j->p >= j->e) return -1;
            if (*j->p == ',') { j->p++; continue; }
            if (*j->p == '}') { j->p++; return 0; }
            return -1;
        }
    }
    if (c == '[') {
        j->p++;
        ws(j);
        if (j->p < j->e && *j->p == ']') { j->p++; return 0; }
        for (int i = 0;; i++) {
            push(j, NULL, 0, i);
            if (value(j, level + 1)) return -1;
            j->path.depth--;
            ws(j);
            if (j->p >= j->e) return -1;
            if (*j->p == ',') { j->p++; continue; }
            if (*j->p == ']') { j->p++; return 0; }
            return -1;
        }
    }
    if (c == '"') {
        const char *s; int l;
        if (str(j, &s, &l)) return -1;
        if (j->path.depth <= JW_DEPTH) j->cb(&j->path, s, l, 's', j->ctx);
        return 0;
    }
    const char *s = j->p;
    while (j->p < j->e && *j->p != ',' && *j->p != '}' && *j->p != ']' && *j->p != ' ' && *j->p != '\n' && *j->p != '\r' && *j->p != '\t') j->p++;
    if (j->p == s) return -1;
    char t = (c == 't' || c == 'f') ? 'b' : (c == 'n') ? 'z' : 'n';
    if (j->path.depth <= JW_DEPTH) j->cb(&j->path, s, j->p - s, t, j->ctx);
    return 0;
}

int jw_parse(const char *s, int len, jw_cb cb, void *ctx)
{
    jw_t j = {.p = s, .e = s + len, .cb = cb, .ctx = ctx};
    j.path.depth = 0;
    return value(&j, 0);
}

bool jw_match(const jw_path_t *p, const char *pat)
{
    int d = 0;
    const char *s = pat;
    while (*s) {
        const char *e = strchr(s, '.');
        int l = e ? (int)(e - s) : (int)strlen(s);
        if (d >= p->depth || d >= JW_DEPTH) return false;
        if (l == 1 && s[0] == '#') {
            if (p->key[d]) return false;
        } else {
            if (!p->key[d] || p->klen[d] != l || memcmp(p->key[d], s, l)) return false;
        }
        d++;
        s += l;
        if (*s == '.') s++;
    }
    return d == p->depth;
}

int jw_index(const jw_path_t *p, int n)
{
    for (int d = 0; d < p->depth && d < JW_DEPTH; d++) {
        if (!p->key[d]) {
            if (n == 0) return p->idx[d];
            n--;
        }
    }
    return -1;
}

void jw_copy(char *out, int n, const char *v, int len)
{
    int o = 0;
    for (int i = 0; i < len && o < n - 1; i++) {
        char c = v[i];
        if (c == '\\' && i + 1 < len) {
            c = v[++i];
            if (c == 'n') c = ' ';
            else if (c == 't') c = ' ';
            else if (c == 'u') { i += 4; c = '?'; }
        }
        out[o++] = c;
    }
    out[o] = 0;
}
