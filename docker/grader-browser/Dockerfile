# Grader-Image `browser` (C.4/R2, Runner-Vertrag C.4): Node 22, Playwright mit genau einem Chromium (Headless Shell)
# und axe-core für Suite-Grader mit `image: "browser"` (A5). Kein Suiteinhalt im Image.
# Bau: `npm run setup:grader-images` (braucht einmal Netz). Der Runner nutzt das Image nur mit `--network none`.
#
# Basis: dasselbe Node 22.23.3 wie Runner und A6-Image, aber Debian (bookworm-slim) statt Alpine,
# weil Playwright für Alpine kein Chromium liefert. Per Digest gepinnt (Multi-Arch-Index, 2026-11-19 gelesen).
FROM node:22.23.3-bookworm-slim@sha256:3ed98443660ff48413b5af19ecefce3b9d50845a901a43420d47cc63a9fddbe9

# Browser liegen außerhalb des Nutzerverzeichnisses, lesbar für uid 1000 (Grader laufen nicht als root)
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

COPY package.json package-lock.json write-versions.mjs /opt/t01/build/

# 1. playwright und axe-core exakt nach Lockfile, danach nach /node_modules: Node findet Pakete auch im
#    Wurzelverzeichnis, ein Grader unter /suite/graders/… kann also `import { chromium } from "playwright"` nutzen.
# 2. Chromium-Headless-Shell in der zu Playwright gehörenden Version samt Systembibliotheken (apt; deren
#    Paketstände sind nicht gepinnt, siehe SPEC).
# 3. Versionsdatei /opt/t01/grader-image.json; der Runner setzt ihren Inhalt als T01_GRADER_IMAGE_VERSIONS.
RUN cd /opt/t01/build \
 && npm ci --omit=dev --no-audit --no-fund \
 && mv node_modules /node_modules \
 && /node_modules/.bin/playwright install --with-deps --only-shell chromium \
 && node /opt/t01/build/write-versions.mjs > /opt/t01/grader-image.json \
 && chmod -R a+rX /ms-playwright /node_modules /opt/t01 \
 && rm -rf /root/.npm /root/.cache /var/lib/apt/lists/*

USER 1000:1000
WORKDIR /tmp
