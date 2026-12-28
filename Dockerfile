# gyroidhub: a GyroidVault release, converted for OpenPrintHQ by convert/convert.py.
#
# The release comes from upstream.env (passed as build arguments by openprinthq-deploy's build/release.sh):
# the tag is fetched and must be the commit named there, so a moved tag fails the build instead of changing
# what is built.

FROM python:3.12-alpine AS convert
ARG GYROIDVAULT_REPO
ARG GYROIDVAULT_VERSION
ARG GYROIDVAULT_COMMIT
RUN apk add --no-cache git
RUN test -n "$GYROIDVAULT_VERSION" && test -n "$GYROIDVAULT_COMMIT" \
 && git clone -q --depth 1 --branch "$GYROIDVAULT_VERSION" "$GYROIDVAULT_REPO" /src \
 && test "$(git -C /src rev-parse HEAD)" = "$GYROIDVAULT_COMMIT" \
 && rm -rf /src/.git /src/screenshots
COPY convert /convert
RUN python3 /convert/convert.py /src

FROM node:22-alpine
ARG GYROIDVAULT_VERSION
# The system's own updates. A new date here is what brings newer ones in: the scan for known vulnerabilities says when.
ARG OS_UPDATES=2026-12-28
RUN apk upgrade --no-cache
WORKDIR /app
COPY --from=convert /src/package*.json ./
# better-sqlite3 builds from source on Alpine; the compilers are removed again in the same layer.
# GyroidVault's own list still names libraries with known weaknesses in reading uploads and sending mail; these are
# the versions with the fixes, for the same calls. Drop a line once GyroidVault asks for that version or a newer one.
# express and jsonwebtoken name qs and semver themselves, so those two are overrides.
# npm and its companions are only needed for this step, so they do not ship.
ARG LIBRARIES="multer@2.5.0 nodemailer@10.1.4 adm-zip@0.6.1"
RUN apk add --no-cache --virtual .build python3 make g++ \
 && npm ci --omit=dev \
 && npm pkg set overrides.qs=6.17.2 overrides.semver=7.8.6 \
 && npm install --omit=dev --no-audit --no-fund $LIBRARIES \
 && npm update --omit=dev --no-audit --no-fund proxy-addr body-parser ip-address \
 && apk del .build \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-v*
COPY --from=convert /src/ ./
COPY LICENSE /app/LICENSE.gyroidhub
RUN mkdir -p /app/data/uploads
ENV NODE_ENV=production PORT=3000 LIBRARY_PATH=/library
LABEL org.opencontainers.image.title="gyroidhub" \
      org.opencontainers.image.description="OpenPrintHQ's model library, built from GyroidVault ${GYROIDVAULT_VERSION}" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${GYROIDVAULT_VERSION}"
EXPOSE 3000
VOLUME ["/app/data"]
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=6 \
  CMD wget -qO- http://127.0.0.1:3000/healthz >/dev/null || exit 1
CMD ["/app/ahi-start.sh"]
