# The fair point service with its data inside, so that running it is one step:
#   docker run -p 8080:8080 -e FAIR_POINT_TOKEN=<a long secret> <image>
# Build it after the data build: the context needs a `data` folder (see README.md).
FROM python:3.13-slim

LABEL org.opencontainers.image.source="https://github.com/Zeevmala/meet-me-halfway"
LABEL org.opencontainers.image.description="Fair point service with Israel routing data. Data (c) OpenStreetMap contributors, ODbL 1.0"

WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir --disable-pip-version-check -r requirements.txt \
  && useradd --system --no-create-home fairpoint

# OSRM writes some of its files readable by their owner only.
COPY --chown=fairpoint data /data
COPY gunicorn.conf.py ./
COPY fair_point ./fair_point

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 FAIR_POINT_DATA=/data
USER fairpoint
EXPOSE 8080
CMD ["gunicorn"]
