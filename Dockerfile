FROM node:22-alpine

WORKDIR /app

# Official 7-Zip CLI (static build), used to extract .7z and .rar archives for the
# zip converter. Alpine's own 7zip package is built without RAR support.
ARG TARGETARCH
ARG SEVENZIP_VERSION=2606
ARG SEVENZIP_SHA256_X64=2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e
ARG SEVENZIP_SHA256_ARM64=edcc408aacce77da5223728f2eceb5e9f6dc713b8a9df934ad21e2a7f7560627
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in \
      amd64) arch=x64; sha="$SEVENZIP_SHA256_X64" ;; \
      arm64) arch=arm64; sha="$SEVENZIP_SHA256_ARM64" ;; \
      *) echo "No 7-Zip build configured for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    ver="$SEVENZIP_VERSION"; \
    dotted="$(echo "$ver" | sed -E 's/^([0-9]+)([0-9]{2})$/\1.\2/')"; \
    wget -q -O /tmp/7z.tar.xz "https://github.com/ip7z/7zip/releases/download/${dotted}/7z${ver}-linux-${arch}.tar.xz"; \
    echo "${sha}  /tmp/7z.tar.xz" | sha256sum -c -; \
    apk add --no-cache --virtual .sevenzip-fetch xz; \
    mkdir /tmp/7z; \
    xz -dc /tmp/7z.tar.xz | tar -x -C /tmp/7z 7zzs; \
    install -m 755 /tmp/7z/7zzs /usr/local/bin/7zz; \
    rm -rf /tmp/7z /tmp/7z.tar.xz; \
    apk del .sevenzip-fetch; \
    7zz i | grep -q Rar5

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY . .

EXPOSE 3000

ENV PORT=3000
ENV ZIP_ROOT=/data
ENV ZIP_OUTPUT_DIR=/output
ENV MAX_BROWSE_DEPTH=5

CMD ["npm", "start"]
