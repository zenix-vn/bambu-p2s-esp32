# Bambu Studio command line + a small HTTP API (slicer.py), used by the P2S Bridge server.
FROM ubuntu:24.04 AS extract
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
ARG BS_URL=https://github.com/bambulab/BambuStudio/releases/download/v02.09.02.62/BambuStudio_ubu24-v02.09.02.62-20261124164959.AppImage
RUN curl -sSL -o /tmp/bs.AppImage "$BS_URL" && chmod +x /tmp/bs.AppImage \
 && cd /opt && /tmp/bs.AppImage --appimage-extract >/dev/null && mv squashfs-root bambu \
 && chmod -R a+rX /opt/bambu && rm /tmp/bs.AppImage

FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      libgtk-3-0t64 libwebkit2gtk-4.1-0 libgl1 libegl1 libglu1-mesa libgstreamer1.0-0 libgstreamer-plugins-base1.0-0 \
      libsoup-3.0-0 libsecret-1-0 libosmesa6 ca-certificates locales fonts-dejavu-core python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=extract /opt/bambu /opt/bambu
COPY slicer.py /app/slicer.py
RUN useradd -m slicer && mkdir -p /work && chown slicer /work
USER slicer
EXPOSE 8470
CMD ["python3", "/app/slicer.py"]
