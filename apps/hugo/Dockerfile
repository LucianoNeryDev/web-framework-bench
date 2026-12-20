# Build context: repository root. docker build -f apps/hugo/Dockerfile --target static -t wfb/hugo:static .
FROM ghcr.io/gohugoio/hugo:v0.169.0@sha256:a146e0639230bbc73358e6563240f0a6103466f0390b80a457c775068ec802a9 AS build
USER root
WORKDIR /src
COPY apps/hugo/ ./
# Shared inputs are copied in at build time, never committed under apps/hugo:
#   posts as the Hugo `blog` section, posts.json as a data file, shared/public as static/.
COPY content/posts/ content/blog/
COPY content/posts.json data/posts.json
COPY shared/public/ static/
RUN hugo --environment production --gc

FROM nginx:1.30-alpine@sha256:83cc137be6094da4a311e2882a048eb15d463ff06250f4c05dd611d27468bdce AS static
COPY shared/nginx/static.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/public/ /usr/share/nginx/html/
# The host umask is 077; make the copied files readable by the nginx worker.
RUN chmod -R a+rX /usr/share/nginx/html
