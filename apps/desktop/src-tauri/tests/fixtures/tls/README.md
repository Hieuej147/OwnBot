# Local WebSocket TLS fixtures

The leaf key is public test data. Never install this CA or use these keys outside tests.
Run these commands in this directory with Bash and OpenSSL 3 to regenerate the fixtures.

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc -days 36525 \
  -subj '/CN=OwnBot WSS test CA' -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign' -keyout ca.key -out ca.pem
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc \
  -subj '/CN=localhost' -keyout localhost-key.pem -out localhost.csr
openssl x509 -req -in localhost.csr -CA ca.pem -CAkey ca.key -set_serial 2 \
  -days 36524 -out localhost.pem -extfile <(printf '%s\n' \
  'basicConstraints=critical,CA:FALSE' 'keyUsage=critical,digitalSignature' \
  'extendedKeyUsage=serverAuth' 'subjectAltName=DNS:localhost,IP:127.0.0.1')
rm ca.key localhost.csr
```
