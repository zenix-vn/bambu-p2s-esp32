// Implicit FTPS client (port 990) for the Bambu printer (vsftpd, requires TLS session reuse).
#pragma once
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>

typedef struct ftps ftps_t;

ftps_t *ftps_connect(const char *ip, const char *user, const char *pass, char *err, size_t errlen);
void ftps_close(ftps_t *f);
const char *ftps_last(ftps_t *f);  // last server reply line

// Open a data transfer: cmd is e.g. "STOR /a.3mf" or "LIST /". Returns 0 on success.
int ftps_data_begin(ftps_t *f, const char *cmd);
int ftps_data_write(ftps_t *f, const uint8_t *buf, int len);   // returns len or <0
int ftps_data_read(ftps_t *f, uint8_t *buf, int len);          // returns bytes, 0 = EOF, <0 error
int ftps_data_end(ftps_t *f);                                  // closes data, waits for 226. 0 = ok
int ftps_data_abort(ftps_t *f);                                // stop a partial read early
int ftps_cmd(ftps_t *f, const char *cmd);                      // simple command, returns reply code
